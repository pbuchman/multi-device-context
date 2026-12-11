#!/usr/bin/env python3
"""Assemble an unsigned iPad-only read-only pilot from offline, independently pinned inputs."""

import ctypes
import errno
from functools import lru_cache
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import re
import runpy
import stat
import struct
import sys
import tempfile
from urllib.parse import urlsplit
from xml.parsers.expat import ExpatError

BUNDLE = "com.multidevicecontext.ipad"
PROFILE = "mdc-ipad-readonly-pilot-v1"
AUTH = {"origin", "issuer", "clientID", "audience", "redirect"}
FIREBASE_REQUIRED = {"API_KEY", "GOOGLE_APP_ID", "PROJECT_ID", "BUNDLE_ID"}
FIREBASE_OPTIONAL = {"GCM_SENDER_ID", "PLIST_VERSION"}
SOURCE = {"profile", "sourceCommit", "marketingVersion", "buildNumber", "minimumOS", "bundleFiles"}
SHA256 = re.compile(r"[0-9a-f]{64}")
MANIFEST_LIMIT = 256 * 1024
FILE_LIMIT = 64 * 1024 * 1024
BUNDLE_LIMIT = 256 * 1024 * 1024
ENTRY_LIMIT = 2048
RESTRICTED_NAMES = {
    "_codesignature", "coderesources", "mobile-config.json", "googleservice-info.plist",
    "mdcnativefirebase-info.plist", "credentials.json", "secrets.json",
}
RESTRICTED_SUFFIXES = (".mobileprovision", ".provisionprofile", ".mobileconfig", ".p12", ".pfx", ".pem", ".key", ".env")


def require(value):
    if not value:
        raise ValueError("unsafe or unapproved pilot input")


class UniquePlistDict(dict):
    def __setitem__(self, key, value):
        require(key not in self)
        super().__setitem__(key, value)


def json_object(pairs):
    value = {}
    for key, item in pairs:
        require(key not in value)
        value[key] = item
    return value


def json_bytes(data):
    return json.loads(data, object_pairs_hook=json_object)


def plist_bytes(data):
    return plistlib.loads(data, dict_type=UniquePlistDict)


@lru_cache(maxsize=1)
def darwin_acl():
    lib = ctypes.CDLL(None, use_errno=True)
    pointer = ctypes.c_void_p
    for name, args, result in (
        ("acl_get_fd_np", [ctypes.c_int, ctypes.c_int], pointer),
        ("acl_get_entry", [pointer, ctypes.c_int, ctypes.POINTER(pointer)], ctypes.c_int),
        ("acl_get_tag_type", [pointer, ctypes.POINTER(ctypes.c_int)], ctypes.c_int),
        ("acl_free", [pointer], ctypes.c_int),
    ):
        function = getattr(lib, name)
        function.argtypes, function.restype = args, result
    return lib


def require_no_acl_grants(fd):
    if sys.platform == "darwin":
        lib = darwin_acl()
        # Darwin extended ACLs can grant write without changing POSIX mode bits.
        acl = lib.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
        if not acl:
            require(ctypes.get_errno() == errno.ENOENT)
            return
        try:
            entry, selector = ctypes.c_void_p(), 0  # ACL_FIRST_ENTRY
            while True:
                ctypes.set_errno(0)
                result = lib.acl_get_entry(acl, selector, ctypes.byref(entry))
                if result == -1 and ctypes.get_errno() == errno.EINVAL:  # no remaining entries
                    break
                require(result == 0 and entry.value)
                tag = ctypes.c_int()
                require(lib.acl_get_tag_type(entry, ctypes.byref(tag)) == 0 and tag.value == 2)  # EXTENDED_DENY
                selector = -1  # ACL_NEXT_ENTRY
        finally:
            lib.acl_free(acl)
    else:
        require(sys.platform == "linux")
        try:
            require(not any(name.startswith("system.posix_acl_") for name in os.listxattr(fd)))
        except OSError as error:
            if error.errno != errno.ENOTSUP:
                raise


def verify_owner(info):
    require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) & 0o7022 == 0)


DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def approved_ancestors(path):
    require(path.anchor == "/" and path.resolve(strict=True) == path)
    fd = os.open("/", DIR_FLAGS)
    current = Path("/")
    try:
        for part in (None, *path.parts[1:]):
            if part is not None:
                child = os.open(part, DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd, current = child, current / part
            info = os.fstat(fd)
            mode = stat.S_IMODE(info.st_mode)
            sticky = current in (Path("/tmp"), Path("/private/tmp")) and info.st_uid == 0 and mode == 0o1777
            require(info.st_uid in (0, os.getuid()) and (mode & 0o7022 == 0 or sticky))
            require_no_acl_grants(fd)
            if current == path:
                require(info.st_uid == os.getuid() and mode == 0o700)
    finally:
        os.close(fd)


def directory(path, private=False):
    fd = os.open(path, DIR_FLAGS)
    try:
        info = os.fstat(fd)
        verify_owner(info)
        require(not private or stat.S_IMODE(info.st_mode) == 0o700)
        require_no_acl_grants(fd)
    finally:
        os.close(fd)


def file_identity(info):
    # Opening a regular file can legitimately change its access timestamp.
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def read_file(path, limit, private=False):
    linked = path.lstat()
    verify_owner(linked)
    require(stat.S_ISREG(linked.st_mode) and linked.st_nlink == 1 and linked.st_size <= limit)
    require(not private or stat.S_IMODE(linked.st_mode) == 0o600)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        opened = os.fstat(file.fileno())
        require(file_identity(opened) == file_identity(linked))
        require_no_acl_grants(file.fileno())
        data = file.read(limit + 1)
        after = os.fstat(file.fileno())
        require(len(data) == opened.st_size <= limit and file_identity(after) == file_identity(opened))
    return data, stat.S_IMODE(linked.st_mode)


def private_data(path):
    return read_file(path, MANIFEST_LIMIT, private=True)[0]


def digest_is(data, expected):
    return isinstance(expected, str) and hmac.compare_digest(hashlib.sha256(data).hexdigest(), expected)


def endpoint(value, bare_origin, slash=False):
    require(bare_origin(value, slash))
    host = urlsplit(value).hostname
    labels = host.split(".")
    # The independent exact binding is authoritative; recognizable fixture
    # hosts are additionally rejected even when somebody pins the same bytes.
    require(labels[0] not in {"localhost", "local", "staging", "test", "fixture", "demo"})
    require(labels[-1] not in {"local", "localhost", "test", "invalid", "example", "internal"}
            and not labels[-1].isdigit())
    require(not any(host == name or host.endswith("." + name) for name in ("example.com", "example.org", "example.net")))


def approved_bindings(oauth, options_data, review, bare_origin):
    require(isinstance(oauth, dict) and set(oauth) == {"profile", "auth"} and oauth["profile"] == PROFILE)
    auth = oauth["auth"]
    require(isinstance(auth, dict) and set(auth) == AUTH and all(isinstance(v, str) and v for v in auth.values()))
    require(isinstance(review, dict) and set(review) == {"auth", "firebase", "publicAssets"} and auth == review["auth"])
    endpoint(auth["origin"], bare_origin)
    endpoint(auth["issuer"], bare_origin, slash=True)
    host = urlsplit(auth["issuer"]).hostname
    require(auth["redirect"] == f"{BUNDLE}://{host}/ios/{BUNDLE}/callback")
    require(re.fullmatch(r"[A-Za-z0-9_-]{1,256}", auth["clientID"]))
    require(len(auth["audience"].encode()) <= 1024 and all(ord(ch) >= 32 and ord(ch) != 127 for ch in auth["audience"]))

    firebase = plist_bytes(options_data)
    require(isinstance(firebase, dict) and FIREBASE_REQUIRED <= set(firebase) <= FIREBASE_REQUIRED | FIREBASE_OPTIONAL)
    require(all(isinstance(value, str) for value in firebase.values()))
    require(firebase["BUNDLE_ID"] == BUNDLE and re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", firebase["PROJECT_ID"]))
    app_id = re.fullmatch(r"1:([1-9][0-9]{0,19}):ios:[a-f0-9]{8,64}", firebase["GOOGLE_APP_ID"])
    require(app_id and re.fullmatch(r"AIza[A-Za-z0-9_-]{35}", firebase["API_KEY"]))
    require(firebase.get("GCM_SENDER_ID", app_id[1]) == app_id[1] and firebase.get("PLIST_VERSION", "1") == "1")
    expected = review["firebase"]
    require(isinstance(expected, dict) and set(expected) == {"projectID", "appID", "apiKeySHA256", "optionsSHA256"})
    require(firebase["PROJECT_ID"] == expected["projectID"] and firebase["GOOGLE_APP_ID"] == expected["appID"]
            and digest_is(options_data, expected["optionsSHA256"]) and digest_is(firebase["API_KEY"].encode(), expected["apiKeySHA256"]))
    return auth, firebase


def version_parts(value, maximum=3):
    require(isinstance(value, str) and re.fullmatch(r"(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){1,2}", value))
    parts = tuple(map(int, value.split(".")))
    require(len(parts) <= maximum)
    return parts + (0,) * (3 - len(parts))


def validate_source_approval(approved):
    require(isinstance(approved, dict) and set(approved) == SOURCE and approved["profile"] == PROFILE)
    require(isinstance(approved["sourceCommit"], str) and re.fullmatch(r"[0-9a-f]{40}", approved["sourceCommit"]))
    version_parts(approved["marketingVersion"])
    version_parts(approved["minimumOS"])
    require(isinstance(approved["buildNumber"], str) and re.fullmatch(r"[1-9][0-9]{0,15}", approved["buildNumber"]))
    files = approved["bundleFiles"]
    require(isinstance(files, dict) and 3 <= len(files) <= ENTRY_LIMIT and {"Info.plist", "public/index.html"} <= set(files))
    require(all(isinstance(value, str) and SHA256.fullmatch(value) for value in files.values()))


def copy_approved_bundle(source, destination, approved_files):
    remaining = set(approved_files)
    allowed_dirs = set()
    for name in remaining:
        leaf = PurePosixPath(name)
        require(str(leaf) == name and not leaf.is_absolute() and leaf.name and ".." not in leaf.parts)
        allowed_dirs.update(parent.as_posix() for parent in leaf.parents)
    count, total = 0, 0

    def copy_folder(folder, target, depth):
        nonlocal count, total
        require(depth <= 16)
        directory(folder)
        target.mkdir(mode=0o700)
        target.chmod(0o755)  # Outer private staging/output directories protect the bundle.
        for entry in folder.iterdir():
            count += 1
            name = entry.name.casefold()
            require(count <= ENTRY_LIMIT and not any(ord(ch) < 32 or ord(ch) == 127 or ch == "\\" for ch in entry.name))
            require(name not in RESTRICTED_NAMES and not name.endswith(RESTRICTED_SUFFIXES))
            item = target / entry.name
            rel = entry.relative_to(source).as_posix()
            if stat.S_ISDIR(entry.lstat().st_mode):
                require(rel in allowed_dirs)
                copy_folder(entry, item, depth + 1)
                continue
            require(rel in remaining)
            data, mode = read_file(entry, min(FILE_LIMIT, BUNDLE_LIMIT - total))
            require(digest_is(data, approved_files[rel]))
            total += len(data)
            remaining.remove(rel)
            with item.open("xb") as file:
                file.write(data)
            item.chmod(0o755 if mode & 0o100 else 0o644)

    copy_folder(source, destination, 0)
    require(not remaining)


def require_unsigned_ios_executable(app, info):
    name = info.get("CFBundleExecutable")
    require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9_-]+", name))
    # Inspect the single arm64 Mach-O slice; never execute candidate contents.
    data, mode = read_file(app / name, FILE_LIMIT)
    require(mode & 0o100 and len(data) >= 32)
    magic, arch, _, filetype, count, size, _, _ = struct.unpack_from("<8I", data)
    require(magic == 0xFEEDFACF and arch == 0x0100000C and filetype == 2)
    require(0 < count <= 1024 and 0 < size <= min(len(data) - 32, 1024 * 1024))
    at, platform_seen = 32, False
    for _ in range(count):
        require(at + 8 <= 32 + size)
        command, length = struct.unpack_from("<2I", data, at)
        require(command != 0x1D and 8 <= length <= 32 + size - at and length % 8 == 0)  # LC_CODE_SIGNATURE
        if command == 0x32:  # LC_BUILD_VERSION: distinguishes iOS device from arm64 simulator.
            require(not platform_seen and length >= 24)
            platform, minimum, _, ntools = struct.unpack_from("<4I", data, at + 8)
            require(platform == 2 and length == 24 + ntools * 8)
            require((minimum >> 16, minimum >> 8 & 255, minimum & 255) == version_parts(info["MinimumOSVersion"]))
            platform_seen = True
        at += length
    require(platform_seen and at == 32 + size)


def validate_unsigned_info(app, approved):
    info = plist_bytes(read_file(app / "Info.plist", MANIFEST_LIMIT)[0])
    require(isinstance(info, dict) and info.get("CFBundleIdentifier") == BUNDLE)
    family = info.get("UIDeviceFamily")
    require(isinstance(family, list) and len(family) == 1 and type(family[0]) is int and family[0] == 2)
    require(info.get("CFBundleSupportedPlatforms") == ["iPhoneOS"] and info.get("DTPlatformName") == "iphoneos")
    require(info.get("CFBundleShortVersionString") == approved["marketingVersion"]
            and info.get("CFBundleVersion") == approved["buildNumber"] and info.get("MinimumOSVersion") == approved["minimumOS"])
    require(info.get("CFBundleURLTypes") == [{"CFBundleURLName": f"{BUNDLE}.oidc", "CFBundleURLSchemes": [BUNDLE]}])
    require(info.get("MdcNativeIpadWritesEnabled", False) is False)
    require(not any(key.startswith(("MdcNativeIpad", "MdcNativeFirebase")) for key in info if key != "MdcNativeIpadWritesEnabled"))
    require_unsigned_ios_executable(app, info)
    return info


def assemble(root):
    require("MDC_MOBILE_CONFIG_FIXTURE" not in os.environ)
    approved_ancestors(root)
    for child in ("candidate", "binding", "approval"):
        directory(root / child, private=True)
    output = root / "assembled"
    require(not output.exists() and not output.is_symlink())
    config = json_bytes(private_data(root / "binding/oauth.json"))
    options = private_data(root / "binding/firebase-options.plist")
    review = private_data(root / "approval/metadata.json")
    source = json_bytes(private_data(root / "approval/source.json"))
    verify = runpy.run_path(str(Path(__file__).with_name("verify-ipad-readonly-pilot.py")))
    auth, firebase = approved_bindings(config, options, json_bytes(review), verify["bare_origin"])
    validate_source_approval(source)
    with tempfile.TemporaryDirectory(prefix=".pilot-assembly-", dir=root) as temporary:
        stage = Path(temporary)
        app = stage / "App.app"
        copy_approved_bundle(root / "candidate/App.app", app, source["bundleFiles"])
        info = validate_unsigned_info(app, source)
        info.update(MdcNativeIpadAuth=auth, MdcNativeFirebaseProjectID=firebase["PROJECT_ID"], MdcNativeFirebaseAppID=firebase["GOOGLE_APP_ID"])
        (app / "Info.plist").write_bytes(plistlib.dumps(info, fmt=plistlib.FMT_BINARY))
        options_file = app / "MdcNativeFirebase-Info.plist"
        options_file.write_bytes(options)
        options_file.chmod(0o644)  # This is public client metadata, not a credential file.
        pinned_metadata = stage / "metadata.json"
        pinned_metadata.write_bytes(review)
        verify["validate"](app, pinned_metadata)
        # Reserve a fresh output directory only after all checks. The bundle
        # becomes visible in one rename; never replace any existing output.
        approved_ancestors(root)
        output.mkdir(mode=0o700)
        try:
            app.rename(output / "App.app")
        except OSError:
            output.rmdir()
            raise


def main():
    if len(sys.argv) != 2:
        sys.exit("Usage: assemble-ipad-readonly-pilot.py PRIVATE_WORKSPACE")
    os.umask(0o077)
    try:
        assemble(Path(sys.argv[1]))
    except (OSError, ValueError, UnicodeError, plistlib.InvalidFileException, TypeError, RecursionError, OverflowError, struct.error, ExpatError):
        sys.exit("Pilot assembly refused; no configuration values printed. Keep the candidate unavailable.")
    print("Unsigned read-only pilot assembled and metadata verified. Not an installable or signed release.")


if __name__ == "__main__":
    main()
