import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { posix as path } from 'node:path';
import { parseArgs } from 'node:util';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';

const map = 'docs/README.md';
const matrix = 'docs/maintenance.md';
const required = [
  'README.md', 'AGENTS.md', 'CONTRIBUTING.md', '.github/pull_request_template.md',
  map, matrix, 'docs/architecture.md', 'docs/decisions.md', 'docs/development.md',
  'docs/showcase/README.md',
];

const fragment = text => JSDOM.fragment(marked.parse(text));
const read = file => readFileSync(file, 'utf8');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const paths = (...args) => git(...args).split('\0').filter(Boolean);

export function changes(base, head) {
  // A rename is a deletion and an addition so both owners get a prompt.
  const ancestor = git('merge-base', '--', base, head ?? 'HEAD').trim();
  const files = paths('diff', '--name-only', '--no-renames', '-z', ancestor, ...(head ? [head] : []), '--');
  if (!head) files.push(...paths('ls-files', '-z', '--others', '--exclude-standard'));
  return files;
}

export function areasFor(table, files) {
  const rules = new Map();
  for (const row of table.querySelectorAll('tbody tr')) {
    const id = row.cells[0].textContent.trim();
    const patterns = [...row.cells[1].querySelectorAll('code')].map(code => code.textContent);
    if (!/^[a-z][a-z-]*$/.test(id) || rules.has(id) || !patterns.length) {
      throw new Error(`Invalid area in ${matrix}: ${id}`);
    }
    rules.set(id, patterns);
  }
  if (!rules.size) throw new Error(`Missing change matrix in ${matrix}`);
  const result = new Set();
  for (const file of files) {
    let matched = false;
    for (const [id, patterns] of rules) {
      if (patterns.some(glob => glob.endsWith('/**')
        ? file.startsWith(glob.slice(0, -2))
        : path.matchesGlob(file, glob))) {
        result.add(id);
        matched = true;
      }
    }
    if (!matched) throw new Error(`Map ${file} in ${matrix}`);
  }
  return [...result].sort();
}

export function checkImpact(body, areas) {
  const blocks = marked.lexer(body ?? '');
  const index = blocks.findIndex(block => block.type === 'heading' &&
    block.depth === 2 && block.text === 'Documentation impact');
  if (index < 0) throw new Error('Missing PR section: ## Documentation impact');
  const covered = new Set();
  for (const block of blocks.slice(index + 1)) {
    if (block.type === 'heading' && block.depth <= 2) break;
    if (block.type !== 'list' || block.ordered) continue;
    for (const item of block.items) {
      // A nested bullet or code sample cannot supply the parent's explanation.
      const first = item.tokens[0];
      if (!['text', 'paragraph'].includes(first?.type)) continue;
      const line = fragment(first.text).textContent.trim().replace(/\s+/gu, ' ');
      const entry = /^([a-z-]+): (?:Updated|Unchanged because) (.+)$/s.exec(line);
      if (entry && entry[2].trim().split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word)).length >= 4 &&
          !/^(?:no (?:docs? |documentation )?impact\b|n\/a\b|tbd\b|todo\b|<)/i.test(entry[2])) {
        covered.add(entry[1]);
      }
    }
  }
  const missing = areas.filter(area => !covered.has(area));
  if (missing.length) throw new Error(`Explain Documentation impact for: ${missing.join(', ')}. See ${matrix}.`);
}

function anchors(page) {
  const ids = new Set();
  for (const heading of page.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const slug = heading.textContent.trim().toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
    let id = slug;
    for (let i = 1; ids.has(id); i++) id = `${slug}-${i}`;
    ids.add(id);
  }
  for (const element of page.querySelectorAll('[id],a[name]')) ids.add(element.id || element.name);
  return ids;
}

export function checkPages(files, load = readFileSync) {
  const pages = new Map();
  const folders = new Set();
  for (const file of files) {
    for (let dir = path.dirname(file); dir !== '.'; dir = path.dirname(dir)) folders.add(dir);
    if (file.endsWith('.md')) {
      const page = fragment(load(file, 'utf8'));
      pages.set(file, { page, ids: anchors(page), links: new Set() });
    }
  }
  const errors = [];
  const images = new Set();
  for (const file of required) {
    if (!pages.get(file)?.page.textContent.trim()) errors.push(`Missing or empty: ${file}`);
  }
  const template = pages.get('.github/pull_request_template.md')?.page;
  if (![...template?.querySelectorAll('h2') ?? []].some(h => h.textContent === 'Documentation impact')) {
    errors.push('PR template must contain ## Documentation impact');
  }
  for (const [file, { page, links }] of pages) {
    for (const tag of page.querySelectorAll('a[href],img')) {
      const image = tag.localName === 'img';
      const url = tag.getAttribute(image ? 'src' : 'href')?.trim();
      if (image && !tag.alt.trim()) errors.push(`${file}: missing image alt text (${url})`);
      if (!url) {
        errors.push(`${file}: empty link or image source`);
        continue;
      }
      if (/^(?:https?:|mailto:|\/\/)/i.test(url)) continue;
      const [address, hash] = url.split('#');
      const name = decodeURIComponent(address.split('?')[0]);
      const target = !name ? file : path.normalize(name.startsWith('/') ? name.slice(1)
        : path.join(path.dirname(file), name)).replace(/\/$/, '');
      const destination = folders.has(target) ? `${target}/README.md` : target;
      if (image) {
        if (!files.has(target) || !/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(target)) {
          errors.push(`${file}: missing or invalid image ${url}`);
        }
        images.add(target);
      } else {
        if (!files.has(target) && !folders.has(target)) errors.push(`${file}: missing ${url}`);
        if (hash && pages.has(destination) && !pages.get(destination).ids.has(decodeURIComponent(hash))) {
          errors.push(`${file}: missing anchor ${url}`);
        }
        links.add(destination);
      }
    }
  }
  if (!pages.get('README.md')?.links.has(map)) errors.push(`README.md must link to ${map}`);
  const reachable = new Set([map]);
  for (const entry of reachable) {
    for (const link of pages.get(entry)?.links ?? []) reachable.add(link);
  }
  for (const file of files) {
    if (file.startsWith('docs/') && file.endsWith('.md') && !reachable.has(file)) {
      errors.push(`${file} is unreachable from ${map}`);
    }
    if (/^docs\/showcase\/.*\.png$/i.test(file)) {
      if (!images.has(file)) errors.push(`Unused screenshot: ${file}`);
      const png = load(file);
      if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          png.toString('ascii', 12, 16) !== 'IHDR' || png.subarray(-8, -4).toString() !== 'IEND') {
        errors.push(`Invalid PNG: ${file}`);
      }
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return pages.get(matrix).page.querySelector('table');
}

function main() {
  const { values } = parseArgs({ options: {
    base: { type: 'string' }, body: { type: 'string' }, event: { type: 'string' }, structure: { type: 'boolean' },
  } });
  if ((values.structure && (values.base || values.body || values.event)) ||
      (values.event && (values.base || values.body))) throw new Error('Use --structure, --event or [--base] [--body] separately.');
  const files = paths('ls-files', '-z', '--cached', '--others', '--exclude-standard')
    .filter(file => lstatSync(file, { throwIfNoEntry: false })?.isFile());
  const table = checkPages(new Set(files));
  if (values.structure) return;
  const pr = values.event ? JSON.parse(read(values.event)).pull_request : undefined;
  if (values.event && (!pr?.base?.sha || !pr?.head?.sha)) throw new Error('Missing event base or head.');
  const areas = areasFor(table, changes(pr?.base.sha ?? values.base ?? 'origin/main', pr?.head.sha));
  console.log(`Documentation impact: ${areas.join(', ') || 'no changed files'}`);
  if (pr || values.body) checkImpact(pr ? pr.body : read(values.body), areas);
  else console.log('Use --body <file> to check a PR description.');
}

if (import.meta.main) {
  try {
    main();
    console.log('Documentation checks passed.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
