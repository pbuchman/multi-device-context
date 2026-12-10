import assert from 'node:assert/strict';
import test from 'node:test';
import { changeType, lockChanges, manifestChanges, requiredCiProtection } from './policy.mjs';

test('version classification requires a forward stable version', () => {
  assert.equal(changeType('1.2.3', '1.2.4'), 'patch');
  assert.equal(changeType('1.2.3', '1.3.0'), 'minor');
  assert.equal(changeType('1.2.3', '2.0.0'), 'major');
  for (const [a, b] of [['2.2.4', '1.2.3'], ['1.2.3', '1.2.2'], ['1.2.3', '1.2.3'], ['1.2.3', '1.2.4-beta.1'],
    ['1.2.3', '1.2.4 || *'], ['01.2.3', '01.2.4'], ['workspace:*', '1.2.4'], [null, '1.2.4'], ['1.2.3', 4]]) {
    assert.equal(changeType(a, b), undefined, `${a} -> ${b}`);
  }
});

test('manifest validation accepts existing dependency bumps and rejects other edits', () => {
  const before = { name: 'test', scripts: { test: 'node test.mjs' }, pnpm: { overrides: { dep: '1.0.0' } },
    dependencies: { dep: '^1.2.3', local: 'workspace:*' }, devDependencies: { dev: '~2.3.4' },
    peerDependencies: { peer: '3.4.5' }, optionalDependencies: { optional: '4.5.6' } };
  const after = structuredClone(before);
  after.dependencies.dep = '^1.2.4'; after.devDependencies.dev = '~2.4.0';
  after.peerDependencies.peer = '3.4.6'; after.optionalDependencies.optional = '4.5.7';
  assert.deepEqual(manifestChanges(before, after), [
    { name: 'dep', before: '1.2.3', after: '1.2.4' }, { name: 'dev', before: '2.3.4', after: '2.4.0' },
    { name: 'peer', before: '3.4.5', after: '3.4.6' }, { name: 'optional', before: '4.5.6', after: '4.5.7' },
  ]);
  const major = structuredClone(before);
  major.dependencies.dep = '^2.0.0';
  assert.deepEqual(manifestChanges(before, major), [{ name: 'dep', before: '1.2.3', after: '2.0.0' }]);
  const mutations = [
    value => { value.scripts.test = 'other-script'; },
    value => { value.pnpm.overrides.dep = '1.0.1'; },
    value => { value.dependencies.new = '1.2.4'; },
    value => { delete value.dependencies.dep; },
    value => { value.dependencies.dep = '^0.9.9'; },
    value => { value.dependencies.dep = '~1.2.4'; },
    value => { value.dependencies = []; },
    value => { value.dependencies = null; },
    value => { value.newConfig = true; },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(after);
    mutate(changed);
    assert.equal(manifestChanges(before, changed), undefined);
  }
});

test('lock validation rejects unrelated importer versions, new importers and resolution rewrites', () => {
  const before = { lockfileVersion: '9.0', importers: { '.': { dependencies: {
    a: { specifier: '1.1.0', version: '1.1.0' }, b: { specifier: '^2.1.0', version: '2.1.0(a@1.1.0)' },
  } } }, packages: { 'a@1.1.0': {}, 'b@2.1.0': {} }, snapshots: {} };
  const after = structuredClone(before);
  const deps = after.importers['.'].dependencies;
  deps.a = { specifier: '1.1.1', version: '1.1.1' };
  deps.b.version = '2.1.0(a@1.1.1)';
  delete after.packages['a@1.1.0'];
  after.packages['a@1.1.1'] = { resolution: { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } };
  const targets = new Map([['a', { version: '1.1.1', type: 'patch' }]]);
  assert.deepEqual(lockChanges(before, after, targets), Array(2).fill({ name: 'a', before: '1.1.0', after: '1.1.1' }));
  for (const mutate of [value => { value.importers['.'].dependencies.b.version = '2.2.0'; },
    value => { value.importers.new = {}; }, value => { value.packages['b@2.1.0'].resolution = { integrity: 'replaced' }; },
    value => { delete value.packages['a@1.1.1'].resolution; },
    value => { value.packages['a@1.1.1'].resolution = { tarball: 'https://example.invalid/a.tgz' }; }]) {
    const changed = structuredClone(after);
    mutate(changed);
    assert.equal(lockChanges(before, changed, targets), undefined);
  }
});

test('branch protection must require the GitHub Actions ci check for everyone', () => {
  const branch = { protected: true, protection: { required_status_checks: { enforcement_level: 'everyone', checks: [{ context: 'ci', app_id: 15368 }] } } };
  assert.equal(requiredCiProtection(branch), true);
  for (const bad of [null, {}, { protected: true }, { ...branch, protected: false },
    { protected: true, protection: { required_status_checks: { enforcement_level: 'non_admins', checks: [{ context: 'ci', app_id: 15368 }] } } },
    { protected: true, protection: { required_status_checks: { enforcement_level: 'everyone', checks: [{ context: 'verify', app_id: 15368 }] } } },
    { protected: true, protection: { required_status_checks: { enforcement_level: 'everyone', checks: [{ context: 'ci', app_id: null }] } } }]) {
    assert.equal(requiredCiProtection(bad), false);
  }
});
