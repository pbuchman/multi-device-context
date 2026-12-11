import hashlib
import json
import os
from pathlib import Path
import plistlib
import stat
import struct
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
ASSEMBLER = SCRIPTS / "assemble-ipad-readonly-pilot.py"
CHECKER = SCRIPTS / "verify-ipad-readonly-pilot.py"
BUNDLE_ID = "com.multidevicecontext.ipad"
PROFILE = "mdc-ipad-readonly-pilot-v1"
AUTH = {
    "origin": "https://mdc-assembler-unit.net", "issuer": "https://issuer-assembler-unit.net/",
    "clientID": "syntheticPublicClientNotASecret", "audience": "https://audience-assembler-unit.net",
    "redirect": f"{BUNDLE_ID}://issuer-assembler-unit.net/ios/{BUNDLE_ID}/callback",
}
OPTIONS = {
    "API_KEY": "AIza" + "t" * 35, "GOOGLE_APP_ID": "1:12345:ios:0123456789abcdef",
    "PROJECT_ID": "assembler-fixture", "BUNDLE_ID": BUNDLE_ID, "GCM_SENDER_ID": "12345",
    "PLIST_VERSION": "1",
}
INDEX = b"<!doctype html><html><head></head><body>Offline fixture</body></html>"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fake_macho(platform=2, signed=False):
    # Header + load commands only: not executable and never launched.
    commands = [struct.pack("<6I", 0x32, 24, platform, 16 << 16, (27 << 16) | (2 << 8), 0)]
    if signed:
        commands.append(struct.pack("<4I", 0x1D, 16, 0, 0))
    return struct.pack("<8I", 0xFEEDFACF, 0x0100000C, 0, 2, len(commands), sum(map(len, commands)), 0, 0) + b"".join(commands)


class AssemblerTests(unittest.TestCase):
    def setUp(self):
        room = tempfile.TemporaryDirectory()
        self.addCleanup(room.cleanup)
        self.root = Path(room.name).resolve()
        for name in ("candidate", "binding", "approval"):
            (self.root / name).mkdir(mode=0o700)
        self.app = self.root / "candidate/App.app"
        (self.app / "public").mkdir(parents=True)
        self.executable = self.app / "App"
        self.executable.write_bytes(fake_macho())
        self.executable.chmod(0o755)
        self.index = self.app / "public/index.html"
        self.index.write_bytes(INDEX)
        self.native = {
            "CFBundleIdentifier": BUNDLE_ID, "CFBundleExecutable": "App", "CFBundleVersion": "1",
            "CFBundleShortVersionString": "0.10.3", "MinimumOSVersion": "16.0", "UIDeviceFamily": [2],
            "CFBundleSupportedPlatforms": ["iPhoneOS"], "DTPlatformName": "iphoneos",
            "CFBundleURLTypes": [{"CFBundleURLName": f"{BUNDLE_ID}.oidc", "CFBundleURLSchemes": [BUNDLE_ID]}],
        }
        self.oauth_path = self.root / "binding/oauth.json"
        self.options_path = self.root / "binding/firebase-options.plist"
        self.trusted_path = self.root / "approval/metadata.json"
        self.approved_source_path = self.root / "approval/source.json"
        self.output = self.root / "assembled/App.app"
        self.oauth = {"profile": PROFILE, "auth": AUTH.copy()}
        self.options = OPTIONS.copy()
        self.trust = {"auth": AUTH.copy(), "firebase": {}, "publicAssets": {"index.html": digest(INDEX)}}
        self.save_public()
        self.pin_source()

    def private(self, path, body):
        path.write_bytes(body)
        path.chmod(0o600)

    def save_public(self):
        body = plistlib.dumps(self.options)
        self.private(self.options_path, body)
        self.trust["firebase"] = {
            "projectID": self.options["PROJECT_ID"], "appID": self.options["GOOGLE_APP_ID"],
            "apiKeySHA256": digest(self.options["API_KEY"].encode()), "optionsSHA256": digest(body),
        }
        self.private(self.oauth_path, json.dumps(self.oauth).encode())
        self.private(self.trusted_path, json.dumps(self.trust).encode())

    def pin_source(self):
        (self.app / "Info.plist").write_bytes(plistlib.dumps(self.native))
        self.approval = {
            "profile": PROFILE, "sourceCommit": "f" * 40, "marketingVersion": "0.10.3",
            "buildNumber": "1", "minimumOS": "16.0", "bundleFiles": {
                p.relative_to(self.app).as_posix(): digest(p.read_bytes())
                for p in self.app.rglob("*") if p.is_file()
            },
        }
        self.private(self.approved_source_path, json.dumps(self.approval).encode())

    def invoke(self, good=False, env=None):
        proc = subprocess.run([sys.executable, "-B", str(ASSEMBLER), str(self.root)],
                              capture_output=True, text=True, env=env, timeout=15)
        self.assertEqual(proc.returncode, 0 if good else 1, proc.stdout + proc.stderr)
        for value in (AUTH["origin"], AUTH["clientID"], OPTIONS["API_KEY"], "redact-me-secret"):
            self.assertNotIn(value, proc.stdout + proc.stderr)
        self.assertIn("Unsigned" if good else "Pilot assembly refused", proc.stdout + proc.stderr)
        self.assertFalse(any(self.root.glob(".pilot-assembly-*")))
        if not good:
            self.assertFalse(self.output.exists())
        return proc

    def test_exact_fresh_assembly_passes_existing_checker_and_never_mutates_input(self):
        initial = (self.app / "Info.plist").read_bytes()
        self.invoke(good=True)
        result = subprocess.run([sys.executable, "-B", str(CHECKER), str(self.output), str(self.trusted_path)],
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        expected = {**self.native, "MdcNativeIpadAuth": AUTH, "MdcNativeFirebaseProjectID": OPTIONS["PROJECT_ID"],
                    "MdcNativeFirebaseAppID": OPTIONS["GOOGLE_APP_ID"]}
        self.assertEqual(plistlib.loads((self.output / "Info.plist").read_bytes()), expected)
        self.assertEqual((self.app / "Info.plist").read_bytes(), initial)
        self.assertFalse((self.app / "MdcNativeFirebase-Info.plist").exists())
        self.assertEqual((self.output / "App").read_bytes(), self.executable.read_bytes())
        self.assertEqual((self.output / "MdcNativeFirebase-Info.plist").read_bytes(), self.options_path.read_bytes())
        self.assertEqual(stat.S_IMODE(self.output.parent.stat().st_mode), 0o700)
        self.assertFalse((self.output / "embedded.mobileprovision").exists())

    def test_wrong_profile_remains_unconfigured(self):
        self.oauth["profile"] = "other-native-client"
        self.save_public()
        self.invoke()

    def test_independent_origin_and_dedicated_client_must_match(self):
        for key, value in (("origin", "https://mdc-unapproved-unit.net"), ("clientID", "differentClient")):
            with self.subTest(key=key):
                self.oauth["auth"] = {**AUTH, key: value}
                self.save_public()
                self.invoke()

    def test_fixture_endpoints_and_environment_refused_even_with_matching_pins(self):
        self.invoke(env={**os.environ, "MDC_MOBILE_CONFIG_FIXTURE": ""})
        self.oauth["auth"]["origin"] = self.trust["auth"]["origin"] = "https://mdc.example.test"
        self.save_public()
        self.invoke()

    def test_unknown_public_fields_and_plist_secrets_are_rejected_even_if_pinned(self):
        self.options["private_key"] = "redact-me-secret"
        self.save_public()
        self.invoke()
        self.options.pop("private_key")
        self.oauth["auth"]["clientSecret"] = self.trust["auth"]["clientSecret"] = "redact-me-secret"
        self.save_public()
        self.invoke()

    def test_rejects_both_simulator_slice_and_signature_load_command(self):
        for binary in (fake_macho(platform=7), fake_macho(signed=True)):
            with self.subTest(binary=binary):
                self.executable.write_bytes(binary)
                self.pin_source()
                self.invoke()

    def test_wrong_provisioning_profile_and_preenabled_write_are_never_carried(self):
        provision = self.app / "embedded.mobileprovision"
        provision.write_bytes(b"not a real profile")
        self.pin_source()
        self.invoke()
        provision.unlink()
        self.native["MdcNativeIpadWritesEnabled"] = True
        self.pin_source()
        self.invoke()

    def test_source_bundle_and_version_are_independently_pinned(self):
        (self.app / "extra.txt").write_bytes(b"unapproved payload")
        self.invoke()
        (self.app / "extra.txt").unlink()
        self.approval["buildNumber"] = "2"
        self.private(self.approved_source_path, json.dumps(self.approval).encode())
        self.invoke()

    def test_verifier_failure_is_not_published_even_if_source_and_renderer_are_pinned(self):
        self.index.write_bytes(b"<html>" + AUTH["clientID"].encode() + b"</html>")
        self.trust["publicAssets"]["index.html"] = digest(self.index.read_bytes())
        self.save_public()
        self.pin_source()
        self.invoke()

    def test_refuses_links_in_input_or_manifest_and_permissions(self):
        os.link(self.executable, self.root / "outside-executable")
        self.invoke()
        (self.root / "outside-executable").unlink()
        self.trusted_path.chmod(0o640)
        self.invoke()
        self.trusted_path.chmod(0o600)
        renamed = self.trusted_path.with_name("other-trust.json")
        self.trusted_path.rename(renamed)
        self.trusted_path.symlink_to(renamed)
        self.invoke()

    def test_unapproved_empty_directory_is_not_copied(self):
        (self.app / "unapproved-empty").mkdir()
        self.invoke()

    def test_invalid_firebase_xml_refuses_with_redacted_operator_message(self):
        body = b'<?xml version="1.0"?><plist><dict><key>redact-me-secret</key>'
        self.private(self.options_path, body)
        self.trust["firebase"]["optionsSHA256"] = digest(body)
        self.private(self.trusted_path, json.dumps(self.trust).encode())
        self.invoke()

    def test_oversized_xml_integer_is_refused_without_raw_value_or_workspace_traceback(self):
        special = 3141592653589793238462643383279502884197
        info = self.app / "Info.plist"
        entry = f"<dict><key>integerFixture</key><integer>{special}</integer>".encode()
        body = info.read_bytes().replace(b"<dict>", entry, 1)
        info.write_bytes(body)
        self.approval["bundleFiles"]["Info.plist"] = digest(body)
        self.private(self.approved_source_path, json.dumps(self.approval).encode())
        result = self.invoke()
        self.assertNotIn(str(special), result.stderr)
        self.assertNotIn(str(self.root), result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_real_number_is_not_an_exact_ipad_family_integer(self):
        self.native["UIDeviceFamily"] = [2.0]
        self.pin_source()
        self.invoke()

    def test_nonsticky_writable_ancestor_refuses_even_while_direct_workspace_is_private(self):
        ancestor = self.root / "mutable-parent"
        ancestor.mkdir()
        ancestor.chmod(0o777)
        workspace = ancestor / "private-room"
        workspace.mkdir(mode=0o700)
        for path in ("candidate", "binding", "approval"):
            (self.root / path).rename(workspace / path)
        self.root = workspace
        self.output = workspace / "assembled/App.app"
        self.invoke()

    @unittest.skipUnless(sys.platform == "darwin", "Darwin extended ACL fixture")
    def test_darwin_grant_acl_refuses_even_when_the_mode_is_private(self):
        subprocess.run(["/bin/chmod", "+a", "everyone allow add_file,delete_child", str(self.root)],
                       check=True, capture_output=True)
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
        self.invoke()

    def test_existing_output_directory_is_never_replaced(self):
        self.output.parent.mkdir(mode=0o700)
        proof = self.output.parent / "sentinel"
        proof.write_bytes(b"must be kept")
        self.invoke()
        self.assertEqual(proof.read_bytes(), b"must be kept")

    def test_duplicate_keys_reject_even_if_digests_are_approved(self):
        body = self.options_path.read_bytes().replace(b"<key>API_KEY</key>", b"<key>API_KEY</key><string>redact-me-secret</string><key>API_KEY</key>", 1)
        self.private(self.options_path, body)
        self.trust["firebase"]["optionsSHA256"] = digest(body)
        self.private(self.trusted_path, json.dumps(self.trust).encode())
        self.invoke()


if __name__ == "__main__":
    unittest.main()
