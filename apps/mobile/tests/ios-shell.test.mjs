import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('both iPad build configurations set family 2, the same bundle ID and iPadOS 16+ minimum', async () => {
  const project = await read('ios/App/App.xcodeproj/project.pbxproj');
  const families = Array.from(project.matchAll(/TARGETED_DEVICE_FAMILY = ([^;]+);/g), (match) => match[1]);
  assert.deepEqual(families, ['2', '2']);
  assert.equal(Array.from(project.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = com\.multidevicecontext\.ipad;/g)).length, 2);
  assert.equal(Array.from(project.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = 16\.0;/g)).length, 4);
  assert.doesNotMatch(project, /DEVELOPMENT_TEAM|PROVISIONING_PROFILE_SPECIFIER/);
});

test('iPad synchronization builds its bundled assets before Capacitor sync without signing', async () => {
  const manifest = JSON.parse(await read('package.json'));
  assert.equal(manifest.dependencies['@capacitor/ios'], manifest.dependencies['@capacitor/core']);
  assert.equal(manifest.scripts['ios:sync'], 'node scripts/ios-sync.mjs');
  const sync = await read('scripts/ios-sync.mjs');
  assert.match(sync, /\['run', 'build', '--platform=ios'[\s\S]*\['exec', 'cap', 'sync', 'ios'\]/);
  assert.doesNotMatch(sync, /xcodebuild|archive|exportArchive|provisioning/);
});

test('iPad bundles deny renderer network and frames without changing Android CSP', async () => {
  const { ipadCsp, mobileCsp } = await import('../scripts/config.mjs');
  const actual = ipadCsp();
  assert.match(actual, /(?:^|; )connect-src 'none'(?:;|$)/);
  assert.match(actual, /(?:^|; )frame-src 'none'(?:;|$)/);
  assert.match(actual, /(?:^|; )child-src 'none'(?:;|$)/);
  assert.doesNotMatch(actual, /https?:/);
  const android = mobileCsp({ appOrigin: 'https://mdc.example.com', auth0: { domain: 'id.example.com' } });
  assert.match(android, /connect-src 'self' https:\/\/mdc\.example\.com https:\/\/id\.example\.com/);
  assert.match(await read('scripts/build.mjs'), /platform === 'ios' \? ipadCsp\(\) : mobileCsp\(config\)/);
});

test('iPad WebKit direct bridge and navigation require real independent main-frame checks', async () => {
  const bridge = await read('ios/App/App/CapacitorView.swift');
  assert.match(bridge, /message\.frameInfo/);
  assert.match(bridge, /frame\.isMainFrame/);
  assert.match(bridge, /frame\.securityOrigin/);
  assert.match(bridge, /navigationAction\.targetFrame\?\.isMainFrame == true/);
  assert.match(bridge, /navigationResponse\.isForMainFrame/);
  assert.doesNotMatch(bridge, /registerPluginInstance/);
});

test('iPad disables Capacitor HTTP and cookie plug-ins without modifying Android', async () => {
  const { createCapacitorConfig } = await import('../capacitor.config.js');
  const ipad = createCapacitorConfig('ios');
  const baseline = JSON.parse(await read('capacitor.config.json'));
  assert.deepEqual(ipad.plugins.CapacitorHttp, { enabled: false, disabled: true });
  assert.deepEqual(ipad.plugins.CapacitorCookies, { enabled: false, disabled: true });
  assert.deepEqual(createCapacitorConfig('android'), baseline);
});

test('iPad release sync rejects fixture configuration before building assets', () => {
  const script = new URL('../scripts/ios-sync.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [decodeURIComponent(script.pathname), '--release'], {
    env: { ...process.env, CI: 'true', MDC_MOBILE_CONFIG_FIXTURE: 'must-not-be-read.json' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release refuses fixture configuration/);
});

test('iPad renderer build never requests or keeps the shared mobile configuration', async () => {
  const build = await read('scripts/build.mjs');
  assert.match(build, /platform === 'ios' \? undefined : await generateConfig/);
  assert.match(build, /if \(platform === 'ios'\) await rm\(new URL\('mobile-config.json', dist\), \{ force: true \}\)/);
});

test('iPad write dispatch is opt-in and rechecks the exact foreground WebView scene', async () => {
  const bundle = await read('ios/App/App/Info.plist');
  assert.doesNotMatch(bundle, /MdcNativeIpadWritesEnabled/);
  const bridge = await read('ios/App/App/CapacitorView.swift');
  assert.match(bridge, /object\(forInfoDictionaryKey: "MdcNativeIpadWritesEnabled"\)/);
  assert.match(bridge, /writeDriver: writeEnabled \? sdk : nil/);
  const dispatch = bridge.split('case "write":')[1].split('default:')[0];
  assert.match(dispatch, /windowScene\?\.activationState == \.foregroundActive/);
  assert.match(dispatch, /deliverWrite\(command, foregroundActive:/);
});
