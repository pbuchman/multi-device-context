import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { deviceBuildMetadata, verifyDeviceInfo } from '../scripts/ios-device-metadata.mjs';

const data = { packageVersion: '0.10.3', version: '0.10.3', build: '43', previousBuild: '42' };
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const expected = {
  CFBundleIdentifier: 'com.multidevicecontext.ipad',
  CFBundleShortVersionString: '0.10.3',
  CFBundleVersion: '43',
  CFBundleSupportedPlatforms: ['iPhoneOS'],
  UIDeviceFamily: [2],
  MinimumOSVersion: '16.0',
};

test('explicit version binds the mobile package and build is strictly monotonic', () => {
  const d = deviceBuildMetadata(data);
  assert.deepEqual(d.xcodeOverrides, ['MARKETING_VERSION=0.10.3', 'CURRENT_PROJECT_VERSION=43']);
  assert.equal(deviceBuildMetadata({ ...data, build: '1', previousBuild: '0' }).build, '1');
  for (const diff of [
    { version: '0.10.2' }, { version: 'v0.10.3' }, { packageVersion: '0.10.3-preview.1' },
    { build: '42' }, { build: '1' }, { build: '00043' }, { build: '10000' },
    { previousBuild: '-1' }, { previousBuild: 42 },
  ]) assert.throws(() => deviceBuildMetadata({ ...data, ...diff }));
});

test('metadata verification refuses a simulator, phone target, placeholder, wrong app, or device OS mismatch', () => {
  const d = deviceBuildMetadata(data);
  assert.deepEqual(verifyDeviceInfo(expected, d, '18.5'), { minimumOS: '16.0', deviceOS: '18.5' });
  assert.doesNotThrow(() => verifyDeviceInfo({ ...expected, MinimumOSVersion: '18.5.0' }, d, '18.5'));
  for (const diff of [
    { CFBundleSupportedPlatforms: ['iPhoneSimulator'] }, { UIDeviceFamily: [1, 2] },
    { CFBundleShortVersionString: '1.0' }, { CFBundleVersion: '1' },
    { CFBundleIdentifier: 'other' }, { MinimumOSVersion: '18.5.1' }, { MinimumOSVersion: 'not-an-os' },
  ]) assert.throws(() => verifyDeviceInfo({ ...expected, ...diff }, d, '18.5'));
  assert.throws(() => verifyDeviceInfo(expected, d, '18.05'));
});


test('macOS CLI verifies only built plist metadata, with canned output for unusable input', {
  skip: process.platform !== 'darwin',
}, (t) => {
  const box = mkdtempSync(join(tmpdir(), 'mdc-ipad-device-info-'));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const path = join(box, 'Info.plist');
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.multidevicecontext.ipad</string>
    <key>CFBundleShortVersionString</key><string>${packageVersion}</string>
    <key>CFBundleVersion</key><string>43</string>
    <key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array>
    <key>UIDeviceFamily</key><array><integer>2</integer></array>
    <key>MinimumOSVersion</key><string>16.0</string>
    </dict></plist>`, { mode: 0o600 });
  const script = fileURLToPath(new URL('../scripts/ios-device-metadata.mjs', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [
    script, '--version', packageVersion, '--build', '43', '--previous-build', '42', ...args,
  ], { encoding: 'utf8' });
  const result = invoke('--device-os', '18.5', '--app-info', path);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).verified, 'bundle-metadata-only');
  assert.equal(invoke('--app-info', path).status, 1);
  const unreadable = invoke('--device-os', '18.5', '--app-info', join(box, 'missing-private-name.plist'));
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /Cannot read built application Info.plist/);
  assert.doesNotMatch(unreadable.stderr, /missing-private-name/);
});

test('CLI validates direct, relative, and symlink invocations', (t) => {
  const box = mkdtempSync(join(tmpdir(), 'mdc-ipad-cli-symlink-'));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/ios-device-metadata.mjs', import.meta.url));
  const link = join(box, 'linked-metadata.mjs');
  symlinkSync(script, link);
  const variants = [
    { entry: script, cwd: dirname(script) },
    { entry: './' + basename(script), cwd: dirname(script) },
    { entry: link, cwd: box },
    { entry: './' + basename(link), cwd: box },
  ];
  for (const { entry, cwd } of variants) {
    const run = (build) => spawnSync(process.execPath, [
      entry, '--version', packageVersion, '--build', build, '--previous-build', '42',
    ], { cwd, encoding: 'utf8' });
    const good = run('43');
    assert.equal(good.status, 0, good.stderr);
    assert.notEqual(good.stdout.trim(), '', `CLI skipped its entry: ${entry}`);
    assert.deepEqual(JSON.parse(good.stdout).xcodeOverrides, [
      `MARKETING_VERSION=${packageVersion}`, 'CURRENT_PROJECT_VERSION=43',
    ]);
    const bad = run('42');
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /greater than the explicitly recorded previous build/);
  }
});

test('a synthetic mobile package version bump governs the unchanged CLI', (t) => {
  const box = mkdtempSync(join(tmpdir(), 'mdc-ipad-version-bump-'));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const scripts = join(box, 'scripts');
  mkdirSync(scripts);
  const localScript = join(scripts, 'ios-device-metadata.mjs');
  copyFileSync(new URL('../scripts/ios-device-metadata.mjs', import.meta.url), localScript);
  const manifest = join(box, 'package.json');
  const writeVersion = (version) => writeFileSync(manifest, JSON.stringify({ version }), { mode: 0o600 });
  const invoke = (version) => spawnSync(process.execPath, [
    localScript, '--version', version, '--build', '43', '--previous-build', '42',
  ], { encoding: 'utf8' });
  writeVersion('7.3.1');
  assert.equal(JSON.parse(invoke('7.3.1').stdout).version, '7.3.1');
  writeVersion('7.3.2');
  const old = invoke('7.3.1');
  assert.equal(old.status, 1);
  assert.match(old.stderr, /equal the mobile package version/);
  const next = invoke('7.3.2');
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout).version, '7.3.2');
});
