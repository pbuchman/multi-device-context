import hashlib
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest

CHECKER = Path(__file__).resolve().parents[1] / 'scripts/verify-ipad-readonly-pilot.py'
BUNDLE = 'com.multidevicecontext.ipad'
FIREBASE = {'PROJECT_ID': 'example-synthetic', 'GOOGLE_APP_ID': '1:12345:ios:0123456789abcdef',
            'BUNDLE_ID': BUNDLE, 'API_KEY': 'synthetic-only'}
INDEX = b'<!doctype html><html><head></head><body>Inert fixture</body></html>'
AUTH = {'origin': 'https://mdc.example.test', 'issuer': 'https://identity.example.test/',
        'clientID': 'syntheticPublicClient', 'audience': 'https://audience.example.test',
        'redirect': f'{BUNDLE}://identity.example.test/ios/{BUNDLE}/callback'}

class PilotAssembly(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.app = base / 'App.app'
        self.app.mkdir()
        (self.app / 'public').mkdir()
        (self.app / 'public/index.html').write_bytes(INDEX)
        self.trust = base / 'trust.json'
        self.metadata = {'auth': AUTH, 'firebase': {'projectID': FIREBASE['PROJECT_ID'],
            'appID': FIREBASE['GOOGLE_APP_ID'],
            'apiKeySHA256': hashlib.sha256(FIREBASE['API_KEY'].encode()).hexdigest(),
            'optionsSHA256': hashlib.sha256(plistlib.dumps(FIREBASE)).hexdigest()},
            'publicAssets': {'index.html': hashlib.sha256(INDEX).hexdigest()}}
        self.native = {'CFBundleIdentifier': BUNDLE, 'CFBundleExecutable': 'App',
            'CFBundleURLTypes': [{'CFBundleURLName': f'{BUNDLE}.oidc', 'CFBundleURLSchemes': [BUNDLE]}],
            'MdcNativeIpadAuth': AUTH.copy(), 'MdcNativeFirebaseProjectID': FIREBASE['PROJECT_ID'],
            'MdcNativeFirebaseAppID': FIREBASE['GOOGLE_APP_ID']}
        (self.app / 'App').write_bytes(b'inert fixture (never executable)')
        self.save()

    def save(self):
        self.trust.write_text(json.dumps(self.metadata))
        (self.app / 'Info.plist').write_bytes(plistlib.dumps(self.native))
        (self.app / 'MdcNativeFirebase-Info.plist').write_bytes(plistlib.dumps(FIREBASE))

    def result(self, ok):
        result = subprocess.run([sys.executable, '-B', str(CHECKER), str(self.app), str(self.trust)],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0 if ok else 1, result.stdout + result.stderr)
        self.assertNotIn(FIREBASE['API_KEY'], result.stdout + result.stderr)
        self.assertNotIn(AUTH['clientID'], result.stdout + result.stderr)

    def test_exact_metadata_and_disabled_writes_pass(self):
        self.result(True)
        self.native['MdcNativeIpadWritesEnabled'] = False
        self.save()
        self.result(True)

    def test_opt_in_and_non_boolean_value_rejected(self):
        for value in (True, 'false', 0):
            self.native['MdcNativeIpadWritesEnabled'] = value
            self.save()
            self.result(False)

    def test_client_or_firebase_pin_mismatch_rejected(self):
        self.native['MdcNativeIpadAuth']['clientID'] = 'mismatched'
        self.save()
        self.result(False)
        self.native['MdcNativeIpadAuth']['clientID'] = AUTH['clientID']
        self.metadata['firebase']['apiKeySHA256'] = 'a' * 64
        self.save()
        self.result(False)

    def test_requires_canonical_callback_and_exact_scheme(self):
        bad = AUTH['redirect'] + '?code=fixture'
        self.native['MdcNativeIpadAuth']['redirect'] = bad
        self.metadata['auth'] = {**AUTH, 'redirect': bad}
        self.save()
        self.result(False)
        self.native['MdcNativeIpadAuth']['redirect'] = AUTH['redirect']
        self.metadata['auth'] = AUTH
        self.native['CFBundleURLTypes'][0]['CFBundleURLSchemes'].append('other-scheme')
        self.save()
        self.result(False)

    def test_refuses_renderer_config_or_native_plist_symlink(self):
        exposed = self.app / 'public/mobile-config.json'
        exposed.write_text('{}')
        self.result(False)
        exposed.unlink()
        plist = self.app / 'MdcNativeFirebase-Info.plist'
        outside = self.trust.with_name('outside.plist')
        plist.rename(outside)
        plist.symlink_to(outside)
        self.result(False)

    def test_requires_index_and_exact_renderer_asset_manifest(self):
        index = self.app / 'public/index.html'
        index.unlink()
        self.result(False)
        index.write_bytes(b'')
        self.metadata['publicAssets']['index.html'] = hashlib.sha256(b'').hexdigest()
        self.save()
        self.result(False)
        index.write_bytes(INDEX)
        self.metadata['publicAssets']['index.html'] = hashlib.sha256(INDEX).hexdigest()
        self.save()
        extra = self.app / 'public/extra.bin'
        extra.write_bytes(b'inert asset')
        self.result(False)
        self.metadata['publicAssets']['extra.bin'] = hashlib.sha256(b'inert asset').hexdigest()
        self.save()
        self.result(True)
        extra.write_bytes(b'substituted asset')
        self.result(False)

    def test_firebase_options_full_digest_includes_unknown_fields(self):
        options = self.app / 'MdcNativeFirebase-Info.plist'
        options.write_bytes(plistlib.dumps({**FIREBASE, 'UNREVIEWED_EXTRA': 'inert fixture'}))
        self.result(False)

    def test_renderer_with_known_metadata_fails_even_when_pinned(self):
        exposed = self.app / 'public/test.js'
        body = f'const value = "{AUTH["clientID"]}";'.encode()
        exposed.write_bytes(body)
        self.metadata['publicAssets']['test.js'] = hashlib.sha256(body).hexdigest()
        self.save()
        self.result(False)


if __name__ == '__main__':
    unittest.main()
