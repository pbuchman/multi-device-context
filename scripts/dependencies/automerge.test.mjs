import assert from 'node:assert/strict';
import test from 'node:test';
import { stringify } from 'yaml';
import { mergeDependencyUpdate } from './automerge.mjs';

const repository = 'pbuchman/multi-device-context';
const head = 'a'.repeat(40), base = 'b'.repeat(40), other = 'c'.repeat(40), majorAction = 'd'.repeat(40);
const bot = { login: 'dependabot[bot]', id: 49699333, type: 'Bot' };
const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
const beforeLock = { lockfileVersion: '9.0', importers: { '.': {} }, packages: { 'hono@4.13.12': {} }, snapshots: {} };
const lock = (versions, config = {}) => stringify({ ...beforeLock, ...config,
  packages: Object.fromEntries(versions.map(([name, version]) => [`${name}@${version}`, { resolution: { integrity } }])) });
const npmFiles = (versions = [['hono', '4.13.17']]) => ({
  'package.json': [JSON.stringify({ dependencies: { hono: '4.13.12' } }),
    JSON.stringify({ dependencies: Object.fromEntries(versions) })],
  'pnpm-lock.yaml': [stringify(beforeLock), lock(versions)],
});
const workflow = pin => `name: Quality\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${pin}\n      - run: pnpm test\n`;
const dependency = (name = 'hono', version = '4.13.17', update = 'patch') => ({
  'dependency-name': name, 'dependency-version': version, 'update-type': `version-update:semver-${update}`,
});

function fixture({ ecosystem = 'npm_and_yarn', dependencies = [dependency()], fileContents = npmFiles(), group,
  ci = 'success', platform = {}, laterEvent, mergeError, mutateCommit, mutateCurrent, mutateFiles, mutateTree, branch, beforeAdvisories = [], afterAdvisories = [] } = {}) {
  const headBranch = `dependabot/${ecosystem}/update`;
  const calls = [];
  const workflowRun = { id: 98, run_attempt: 2, path: '.github/workflows/quality.yml', event: 'pull_request',
    conclusion: 'success', status: 'completed', run_number: 1, head_sha: head, head_branch: headBranch, head_repository: { full_name: repository }, pull_requests: [] };
  const platformRuns = [
    { ...workflowRun, path: '.github/workflows/native-installers.yml', id: 99, ...platform.native },
    { ...workflowRun, path: '.github/workflows/android.yml', id: 100, ...platform.android },
  ].filter(run => run.id !== null);
  const event = { workflow_run: platformRuns.find(run => run.id === laterEvent) ?? workflowRun };
  const identities = { full_name: repository };
  const pr = { number: 7, user: bot, state: 'open', draft: false, changed_files: Object.keys(fileContents).length,
    base: { ref: 'main', sha: base, repo: identities }, head: { ref: headBranch, sha: head, repo: identities } };
  const files = Object.keys(fileContents).map((filename, index) => ({ filename, status: 'modified', sha: String(index + 1).repeat(40) }));
  const trees = [base, head].map(side => files.map(file => ({ path: file.filename, mode: '100644', type: 'blob',
    sha: side === head ? file.sha : `e${file.sha.slice(1)}` })));
  const message = `Dependabot\n\n---\n${stringify({ 'updated-dependencies': dependencies, ...(group && { 'dependency-group': group }) })}...\n`;
  return { calls, event, pr, env: { MDC_GITHUB_REPOSITORY: repository, MDC_GITHUB_TOKEN: 'test-token' },
    run(command, args, options) {
      calls.push(args);
      assert.equal(command, 'gh');
      assert.equal(options.env.GH_TOKEN, 'test-token');
      assert.equal(args[0], 'api');
      const target = args.at(-1), url = new URL(target, 'https://api.github.com/');
      if (url.pathname.endsWith('/pulls')) {
        assert.equal(url.searchParams.get('head'), `pbuchman:${headBranch}`);
        assert.equal(url.searchParams.get('base'), 'main');
        const { changed_files, ...summary } = pr;
        return JSON.stringify([summary]);
      }
      if (url.pathname.endsWith('/pulls/7')) {
        const current = structuredClone(pr);
        mutateCurrent?.(current);
        return JSON.stringify(current);
      }
      if (url.pathname.includes('/compare/')) {
        assert.ok(url.pathname.endsWith(`/compare/${base}...${head}`));
        const commit = { sha: head, author: bot, parents: [{ sha: base }], commit: { message, verification: { verified: true, reason: 'valid' }, tree: { sha: head } } };
        mutateCommit?.(commit);
        const report = { base_commit: { sha: base }, merge_base_commit: { sha: base, commit: { tree: { sha: base } } }, total_commits: 1, commits: [commit], files };
        mutateFiles?.(report);
        return JSON.stringify(report);
      }
      if (url.pathname.includes('/git/trees/')) {
        const tree = url.pathname.endsWith(base) ? trees[0] : trees[1];
        mutateTree?.(tree, url.pathname.endsWith(head));
        return JSON.stringify({ sha: url.pathname.split('/').at(-1), truncated: false, tree });
      }
      if (url.pathname.includes('/git/blobs/')) {
        const sha = url.pathname.split('/').at(-1);
        const side = sha.startsWith('e') ? 0 : 1;
        const file = trees[side].find(entry => entry.sha === sha);
        const content = Buffer.from(fileContents[file.path][side]);
        return JSON.stringify({ sha, size: content.length, encoding: 'base64', content: content.toString('base64') });
      }
      if (url.pathname.endsWith('/actions/runs')) {
        assert.equal(url.searchParams.get('head_sha'), head);
        const workflow_runs = [workflowRun, ...platformRuns];
        return JSON.stringify({ total_count: workflow_runs.length, workflow_runs });
      }
      const checkedRun = url.pathname.match(/\/actions\/runs\/(98|99|100)\/attempts\/2\/jobs$/);
      if (checkedRun) {
        const run_id = Number(checkedRun[1]);
        const job = { name: run_id === 98 ? 'ci' : 'build', head_sha: head, run_id, status: 'completed',
          conclusion: run_id === 98 ? ci : (run_id === 99 ? platform.native?.job : platform.android?.job) ?? 'success' };
        return JSON.stringify({ total_count: 1, jobs: [job] });
      }
      if (url.pathname === '/repos/actions/checkout/tags') {
        return JSON.stringify([[{ name: 'v4.1.1', commit: { sha: base } }, { name: 'v4.1.2', commit: { sha: head } },
          { name: 'v4.2.0', commit: { sha: other } }, { name: 'v5.0.0', commit: { sha: majorAction } }]]);
      }
      if (url.pathname === '/advisories') {
        const affected = url.searchParams.get('affects');
        return JSON.stringify([/@(?:4\.13\.12|4\.1\.1)$/.test(affected) ? beforeAdvisories : afterAdvisories]);
      }
      if (url.pathname.endsWith('/branches/main')) {
        return JSON.stringify(branch ?? { protected: true, commit: { sha: base },
          protection: { required_status_checks: { enforcement_level: 'everyone', checks: [{ context: 'ci', app_id: 15368 }] } } });
      }
      if (url.pathname.endsWith('/pulls/7/merge')) {
        if (mergeError) throw Object.assign(new Error('GitHub withheld merge'), { stderr: mergeError });
        return JSON.stringify({ merged: true });
      }
      throw new Error(`Unexpected API request: ${target}`);
    },
  };
}
const merges = fixture => fixture.calls.filter(args => args.at(-1).endsWith('/pulls/7/merge'));

function blocked(input) {
  assert.equal(mergeDependencyUpdate(input).merged, false);
  assert.deepEqual(merges(input), []);
}

test('a successful Quality event with empty pull_requests can merge only the verified head', () => {
  const input = fixture();
  assert.equal(mergeDependencyUpdate(input).merged, true);
  assert.deepEqual(merges(input), [['api', '--method', 'PUT', '-f', `sha=${head}`, '-f', 'merge_method=squash', `repos/${repository}/pulls/7/merge`]]);
});

test('incomplete metadata and nondependency diffs stay for review', () => {
  for (const options of [
    { dependencies: [dependency(), { 'dependency-name': 'unclassified' }] },
    { mutateFiles: report => report.files.pop() },
    { mutateFiles: report => { report.files[0].filename = 'scripts/dependencies/policy.mjs'; } },
    { mutateTree: (entries, isHead) => { if (isHead) entries[0].mode = '120000'; } },
    { mutateCommit: commit => { commit.commit.verification.verified = false; } },
  ]) blocked(fixture(options));
});

test('ordinary minors merge after the same validation without requiring an advisory', () => {
  const npm = fixture({ dependencies: [dependency('hono', '4.14.0', 'minor')], fileContents: npmFiles([['hono', '4.14.0']]) });
  const actions = fixture({ ecosystem: 'github_actions', dependencies: [dependency('actions/checkout', '4.2.0', 'minor')],
    fileContents: { '.github/workflows/quality.yml': [workflow(base), workflow(other)] } });
  for (const input of [npm, actions]) {
    assert.equal(mergeDependencyUpdate(input).merged, true);
    assert.equal(input.calls.some(args => args.at(-1).startsWith('advisories?')), false);
  }
});

const reviewedAdvisory = (name, ecosystem, patched) => ({
  ghsa_id: 'GHSA-abcd-efgh-2345', type: 'reviewed', withdrawn_at: null,
  vulnerabilities: [{ package: { ecosystem, name }, first_patched_version: patched }],
});

test('a verified security major may merge, but ordinary or unproven majors may not', () => {
  const options = { dependencies: [dependency('hono', '5.0.0', 'major')],
    fileContents: npmFiles([['hono', '5.0.0']]) };
  const advisory = reviewedAdvisory('hono', 'npm', '5.0.0');
  assert.equal(mergeDependencyUpdate(fixture({ ...options, beforeAdvisories: [advisory] })).merged, true);
  for (const extra of [{}, { group: 'npm-security' }, { beforeAdvisories: [advisory], afterAdvisories: [advisory] },
    { beforeAdvisories: [reviewedAdvisory('hono', 'npm', '5.0.1')] },
    { beforeAdvisories: [reviewedAdvisory('other', 'npm', '5.0.0')] },
    { beforeAdvisories: [{ ...advisory, type: 'unreviewed' }] },
    { beforeAdvisories: [{ ...advisory, withdrawn_at: '2026-01-01' }] },
    { beforeAdvisories: [advisory], dependencies: [dependency('hono', '5.0.0', 'minor')] },
    { beforeAdvisories: [advisory], ci: 'failure' },
  ]) blocked(fixture({ ...options, ...extra }));
});

test('an action major must fix a reviewed advisory for the installed action and exact target', () => {
  const options = { ecosystem: 'github_actions', dependencies: [dependency('actions/checkout', '5.0.0', 'major')],
    fileContents: { '.github/workflows/quality.yml': [workflow(base), workflow(majorAction)] } };
  const advisory = reviewedAdvisory('actions/checkout', 'actions', '5.0.0');
  assert.equal(mergeDependencyUpdate(fixture({ ...options, beforeAdvisories: [advisory] })).merged, true);
  blocked(fixture(options));
  blocked(fixture({ ...options, beforeAdvisories: [advisory], afterAdvisories: [advisory] }));
});

test('action patch changes can only replace verified pins in existing uses fields', () => {
  const path = '.github/workflows/quality.yml';
  const options = { ecosystem: 'github_actions', dependencies: [dependency('actions/checkout', '4.1.2')],
    fileContents: { [path]: [workflow(base), workflow(head)] } };
  assert.equal(mergeDependencyUpdate(fixture(options)).merged, true);
  for (const modified of [workflow(other), workflow(head).replace('pnpm test', 'true'),
    workflow(head).replace('actions/checkout', 'third-party/checkout')]) {
    blocked(fixture({ ...options, fileContents: { [path]: [workflow(base), modified] } }));
  }
  const literal = pin => `name: Quality\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          - uses: actions/checkout@${pin}\n`;
  blocked(fixture({ ...options, fileContents: { [path]: [literal(base), literal(head)] } }));
  const denied = fixture({ ...options, mergeError: 'gh: refusing to allow a GitHub App to update a workflow without `workflows` permission (HTTP 403)' });
  const result = mergeDependencyUpdate(denied);
  assert.equal(result.merged, false);
  assert.equal(result.warning, true);
  assert.match(result.reason, /workflow-file permission/);
});

test('failed, skipped, unrelated, stale or unprotected runs cannot merge', () => {
  for (const ci of ['failure', 'skipped', 'cancelled']) blocked(fixture({ ci }));
  for (const mutate of [event => { event.workflow_run.path = '.github/workflows/spoof.yml'; },
    event => { event.workflow_run.head_sha = other; }, event => { event.workflow_run.conclusion = 'failure'; }]) {
    const input = fixture(); mutate(input.event); blocked(input);
  }
  for (const conditions of [{ branch: {} }, { mutateCurrent: pr => { pr.head.sha = other; } },
    { mutateCurrent: pr => { pr.base.sha = other; } }, { mutateCurrent: pr => { pr.draft = true; } }]) blocked(fixture(conditions));
});


test('all platform checks selected by trusted workflow paths must pass before the last completion merges', () => {
  for (const platform of [{ native: { conclusion: 'failure' } }, { android: { status: 'in_progress' } },
    { native: { id: null } }, { android: { job: 'skipped' } }]) {
    blocked(fixture({ platform }));
  }
  assert.equal(mergeDependencyUpdate(fixture({ laterEvent: 100 })).merged, true);
  const path = '.github/workflows/quality.yml';
  const qualityOnly = fixture({ ecosystem: 'github_actions', dependencies: [dependency('actions/checkout', '4.1.2')],
    fileContents: { [path]: [workflow(base), workflow(head)] }, platform: { native: { id: null }, android: { id: null } } });
  assert.equal(mergeDependencyUpdate(qualityOnly).merged, true);
});
