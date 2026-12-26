import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import { parse } from 'yaml';
import { areasFor, checkImpact, checkPages } from './documentation.mjs';

const read = file => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const heading = '## Documentation impact\n\n';
const web = '- web: Updated the chat capture and screenshot instructions.';
const server = '- server: Unchanged because the documented response still includes all messages.';

test('coverage is per area, inside the section and outside comments and code examples', () => {
  const areas = ['web', 'server'];
  checkImpact(heading + web + '\n' + server, areas);
  assert.throws(() => checkImpact(null, areas), /Missing PR section/);
  assert.throws(() => checkImpact(read('.github/pull_request_template.md'), areas), /web, server/);
  for (const bad of ['', '- server: no impact', '- server: Updated TBD', '- server: Unchanged because no impact on the app',
    '- server: Updated  no impact for this change', '- server: Updated only\n  - ci: Updated the pipeline to check docs',
    `<!-- ${server} -->`, `\x60\x60\x60md\n${server}\n\x60\x60\x60`, `## Tests\n\n${server}`]) {
    assert.throws(() => checkImpact(heading + web + '\n\n' + bad, areas), /for: server\./);
  }
});

test('one file can affect several guides and every tracked path has an owner', () => {
  const table = JSDOM.fragment(marked.parse(read('docs/maintenance.md'))).querySelector('table');
  assert.deepEqual(areasFor(table, ['apps/server/src/agent-routes.ts']), ['agent', 'server']);
  assert.deepEqual(areasFor(table, ['apps/mobile/ios/.gitignore']), ['ipad', 'mobile']);
  for (const file of ['infra/ios-readonly.rules.test.ts', 'infra/terraform/gcp/ipad.tf']) {
    assert.deepEqual(areasFor(table, [file]), ['ipad', 'operations']);
  }
  assert.deepEqual(areasFor(table, ['apps/mobile/android/voice-toggle/build.gradle']), ['mobile', 'voice']);
  assert.throws(() => areasFor(table, ['apps/new-client/index.ts']), /Map apps\/new-client/);
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  areasFor(table, files);
});

function fixture() {
  return {
    'README.md': '[Map](docs/README.md)\n\n![A chat](docs/showcase/chat.png)',
    'AGENTS.md': 'Agent checks',
    'CONTRIBUTING.md': 'Contributor checks',
    '.github/pull_request_template.md': heading,
    'docs/README.md': '[Architecture](architecture.md#api-v2-1) [Guide](development.md) [Gallery](showcase/) [Impact](maintenance.md)',
    'docs/architecture.md': '## API v2\n\n## API v2\n\n[Decision][id]\n\n[id]: decisions.md',
    'docs/decisions.md': 'Example `[unresolved](not-real.md)`',
    'docs/development.md': '<a href="../README.md">Home</a>',
    'docs/maintenance.md': '| Area | Paths |\n| --- | --- |\n| web | `apps/web/**` |\n| server | `apps/server/**` |',
    'docs/showcase/README.md': '# Gallery\n\n<img src="chat.png" alt="Example chat">',
    'docs/showcase/chat.png': png,
  };
}

test('check Markdown, reference links and HTML including duplicate headings and directory indexes', () => {
  const run = pages => checkPages(new Set(Object.keys(pages)), file => pages[file]);
  run(fixture());
  for (const [file, value, error] of [
    ['AGENTS.md', '', /Missing or empty/],
    ['README.md', '[Guide](docs/development.md)', /must link to/],
    ['docs/decisions.md', '[missing](#gone)', /missing anchor/],
    ['docs/development.md', '<a href="missing.md">Broken link</a>', /missing missing.md/],
    ['docs/orphan.md', '# Missing from map', /unreachable/],
    ['docs/showcase/README.md', '![](chat.png)', /alt text/],
    ['docs/showcase/README.md', '<img src="gone.png" alt="Chat">', /invalid image/],
    ['docs/showcase/old.png', png, /Unused screenshot/],
    ['docs/showcase/chat.png', png.subarray(0, 22), /Invalid PNG/],
    ['.github/pull_request_template.md', '## Tests', /template.*impact/],
  ]) assert.throws(() => run({ ...fixture(), [file]: value }), error);
});

test('Quality checks PR edits with full history inside the required aggregate', () => {
  const workflow = parse(read('.github/workflows/quality.yml'));
  assert.ok(workflow.on.pull_request.types.includes('edited'));
  const { quality, ci } = workflow.jobs;
  assert.ok(ci.needs.includes('quality'));
  assert.equal(quality.steps[0].with['fetch-depth'], 0);
  assert.ok(quality.steps.some(step => step.run?.includes('documentation.mjs --event "$GITHUB_EVENT_PATH"')));
});

test('PR events use the true merge base and both sides of renames, local checks include pending changes', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'mdc-docs-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL('documentation.mjs', import.meta.url));
  const options = { cwd, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], options).trim();
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], options);
  git('init', '-b', 'main');
  for (const [file, value] of Object.entries({ ...fixture(), 'apps/web/file': 'move' })) {
    mkdirSync(join(cwd, file, '..'), { recursive: true });
    writeFileSync(join(cwd, file), value);
  }
  git('add', '.');
  git('commit', '-m', 'common ancestor');
  git('branch', 'topic');
  writeFileSync(join(cwd, 'base-only'), 'unmapped change on target');
  git('add', '.');
  git('commit', '-m', 'base moved');
  const base = { sha: git('rev-parse', 'HEAD') };
  git('switch', 'topic');
  mkdirSync(join(cwd, 'apps/server'));
  renameSync(join(cwd, 'apps/web/file'), join(cwd, 'apps/server/file'));
  git('add', '.');
  git('commit', '-m', 'rename');
  const head = { sha: git('rev-parse', 'HEAD') };
  writeFileSync(join(cwd, 'apps/web/untracked'), 'pending');
  writeFileSync(join(cwd, 'apps/server/file'), 'pending edit');
  const event = body => {
    writeFileSync(join(cwd, '.git/event.json'), JSON.stringify({ pull_request: { base, head, body } }));
    return run('--event', '.git/event.json');
  };
  assert.match(event(heading + web + '\n' + server), /server, web/);
  assert.throws(() => event(heading + server), /for: web/);
  assert.match(run('--base', 'HEAD'), /server, web/);
});
