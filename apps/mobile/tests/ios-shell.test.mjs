import assert from 'node:assert/strict';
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
  assert.match(sync, /\['run', 'build', '--platform=ios'\][\s\S]*\['exec', 'cap', 'sync', 'ios'\]/);
  assert.doesNotMatch(sync, /xcodebuild|archive|exportArchive|provisioning/);
});
