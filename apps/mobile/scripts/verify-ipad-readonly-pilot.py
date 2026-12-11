#!/usr/bin/env python3
"""Read-only preflight for an assembled private iPad pilot; never installs or signs."""
import hashlib
import hmac
import json
from pathlib import Path
import plistlib
import re
import sys
from urllib.parse import urlsplit

BUNDLE = "com.multidevicecontext.ipad"
AUTH_FIELDS = {"origin", "issuer", "clientID", "audience", "redirect"}
FIREBASE_FIELDS = {"projectID", "appID", "apiKeySHA256", "optionsSHA256"}
MAX_CONFIG_BYTES = 256 * 1024
MAX_ASSET_BYTES = 32 * 1024 * 1024
MAX_PUBLIC_ASSETS = 1024
MAX_PUBLIC_BYTES = 128 * 1024 * 1024
SHA256 = re.compile(r"[0-9a-f]{64}")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def json_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate trust manifest field")
        result[key] = value
    return result


def read_config(path):
    require(not path.is_symlink() and path.is_file(), "missing or linked configuration file")
    with path.open("rb") as file:
        data = file.read(MAX_CONFIG_BYTES + 1)
    require(len(data) <= MAX_CONFIG_BYTES, "oversized configuration file")
    return data


def bare_origin(value, trailing_slash=False):
    parsed = urlsplit(value)
    host = parsed.hostname
    return (
        host is not None
        and re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", host, flags=re.ASCII)
        and value == f"https://{host}{'/' if trailing_slash else ''}"
    )


def validate(app, trusted_path):
    require(app.suffix == ".app" and not app.is_symlink() and app.is_dir(), "expected a local .app directory")
    require(app.resolve() not in trusted_path.resolve().parents, "trust manifest must be external")
    trust = json.loads(read_config(trusted_path), object_pairs_hook=json_object)
    require(isinstance(trust, dict) and set(trust) == {"auth", "firebase", "publicAssets"}, "invalid trust manifest shape")
    auth, firebase, assets = trust["auth"], trust["firebase"], trust["publicAssets"]
    require(isinstance(auth, dict) and set(auth) == AUTH_FIELDS
            and all(isinstance(value, str) and value for value in auth.values()), "invalid trusted native auth shape")
    require(isinstance(firebase, dict) and set(firebase) == FIREBASE_FIELDS
            and all(isinstance(value, str) and value for value in firebase.values()), "invalid trusted Firebase shape")
    require(bare_origin(auth["origin"]) and bare_origin(auth["issuer"], True), "invalid trusted HTTPS endpoints")
    issuer_host = urlsplit(auth["issuer"]).hostname
    require(auth["redirect"] == f"{BUNDLE}://{issuer_host}/ios/{BUNDLE}/callback"
            and re.fullmatch(r"[A-Za-z0-9_-]{1,256}", auth["clientID"])
            and len(auth["audience"].encode()) <= 1024
            and not any(ord(ch) < 32 or ord(ch) == 127 for ch in auth["audience"]),
            "invalid public native OAuth binding")
    require(all(SHA256.fullmatch(firebase[key]) for key in ("apiKeySHA256", "optionsSHA256")),
            "invalid trusted Firebase pin")
    require(isinstance(assets, dict) and "index.html" in assets and len(assets) <= MAX_PUBLIC_ASSETS
            and all(isinstance(digest, str) and SHA256.fullmatch(digest) for digest in assets.values()),
            "invalid trusted renderer manifest")

    info = plistlib.loads(read_config(app / "Info.plist"))
    options_bytes = read_config(app / "MdcNativeFirebase-Info.plist")
    require(hmac.compare_digest(hashlib.sha256(options_bytes).hexdigest(), firebase["optionsSHA256"]),
            "native Firebase options file differs from approved bytes")
    options = plistlib.loads(options_bytes)
    require(isinstance(info, dict) and isinstance(options, dict), "invalid plist shape")
    require(info.get("CFBundleIdentifier") == BUNDLE, "wrong application bundle ID")
    require(info.get("CFBundleURLTypes") == [{"CFBundleURLName": f"{BUNDLE}.oidc", "CFBundleURLSchemes": [BUNDLE]}],
            "wrong callback registration")
    require("MdcNativeIpadWritesEnabled" not in info or info["MdcNativeIpadWritesEnabled"] is False,
            "write admission is not disabled")
    require(info.get("MdcNativeIpadAuth") == auth, "native OAuth metadata differs from approved input")
    require(info.get("MdcNativeFirebaseProjectID") == firebase["projectID"] == options.get("PROJECT_ID")
            and info.get("MdcNativeFirebaseAppID") == firebase["appID"] == options.get("GOOGLE_APP_ID")
            and options.get("BUNDLE_ID") == BUNDLE, "native Firebase metadata differs from approved input")
    api_key = options.get("API_KEY")
    require(isinstance(api_key, str) and bool(api_key)
            and hmac.compare_digest(hashlib.sha256(api_key.encode()).hexdigest(), firebase["apiKeySHA256"]),
            "native Firebase API key differs from approved pin")
    executable = info.get("CFBundleExecutable")
    require(isinstance(executable, str) and re.fullmatch(r"[A-Za-z0-9_-]+", executable)
            and (app / executable).is_file() and not (app / executable).is_symlink(), "invalid executable location")
    public = app / "public"
    require(public.is_dir() and not public.is_symlink(), "missing or linked bundled renderer")
    remaining = set(assets)
    total_bytes = 0
    for path in public.rglob("*"):
        require(not path.is_symlink(), "linked renderer resource")
        require(path.name not in {"mobile-config.json", "GoogleService-Info.plist", "MdcNativeFirebase-Info.plist"},
                "native config present in renderer")
        if path.is_dir():
            continue
        rel = path.relative_to(public).as_posix()
        require(path.is_file() and rel in remaining, "unapproved or nonregular renderer asset")
        remaining.remove(rel)
        with path.open("rb") as file:
            data = file.read(MAX_ASSET_BYTES + 1)
        total_bytes += len(data)
        require(len(data) <= MAX_ASSET_BYTES and total_bytes <= MAX_PUBLIC_BYTES, "renderer asset limits exceeded")
        require(hmac.compare_digest(hashlib.sha256(data).hexdigest(), assets[rel]), "renderer asset digest differs")
        if rel == "index.html":
            require(re.search(rb"<html(?:\s|>)", data[:4096], re.IGNORECASE), "renderer index is not readable HTML")
        if path.suffix in {".js", ".json", ".html", ".map", ".plist"}:
            require(all(value.encode() not in data for value in (api_key, auth["clientID"], auth["redirect"])),
                    "native config value present in renderer")
    require(not remaining, "approved renderer assets are missing")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: verify-ipad-readonly-pilot.py APP_BUNDLE TRUSTED_METADATA_JSON")
    try:
        validate(Path(sys.argv[1]), Path(sys.argv[2]))
    except (OSError, ValueError, UnicodeError, plistlib.InvalidFileException, TypeError):
        sys.exit("Pilot metadata check failed; keep the app unavailable. No configuration values printed.")
    print("PASS: native metadata and renderer asset bytes match approved input; local writes are disabled.")
    print("Not proof of signing, provider acceptance, server scope, login, or physical installation.")
