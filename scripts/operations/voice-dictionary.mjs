import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { VoiceDictionarySchema, VoiceWordSchema, voiceWordKey } from '../../packages/contracts/src/voice.ts';
import { checkPrivateDirectory, readPrivateJSON } from '../runtime/config.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const requireServer = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const error = message => new Error(message);

async function privatePath(path) {
  if (!path || !isAbsolute(path) || path !== resolve(path)) throw error('Use an absolute private path');
  const inside = relative(root, path);
  if (!inside.startsWith('..' + sep) && inside !== '..') throw error('Private files must be outside the repository');
  await checkPrivateDirectory(dirname(path));
  let directory = dirname(path);
  while (directory !== dirname(directory)) {
    const marker = await lstat(resolve(directory, '.git')).catch(cause => {
      if (cause?.code !== 'ENOENT') throw cause;
    });
    if (marker) throw error('Private files must be outside Git worktrees');
    directory = dirname(directory);
  }
}

export async function readVoiceHandoff(path) {
  await privatePath(path);
  const input = await readPrivateJSON(path, 16 * 1024 * 1024);
  const payload = input?.dictionary?.payloadBase64;
  if (input?.schemaVersion !== 1 || typeof payload !== 'string' || !payload ||
      typeof input.speechmatics?.apiKey !== 'string' || !input.speechmatics.apiKey.trim()) throw error('Invalid handoff schema');
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.toString('base64') !== payload) throw error('Invalid dictionary encoding');
  if (!['json', 'application/json'].includes(String(input.dictionary.format).toLowerCase())) throw error('Expected JSON dictionary export');
  let rows;
  try { rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw error('Invalid UTF-8 JSON dictionary'); }
  if (!Array.isArray(rows)) throw error('Expected an array of dictionary entries');
  return { rows, apiKey: input.speechmatics.apiKey };
}

// A source correction is a string replacement, which is not necessarily a pronunciation.
export function convertDictionary(rows) {
  const words = new Map(), review = [];
  let duplicates = 0, skipped = 0;
  for (const row of rows) {
    if (!row || typeof row.phrase !== 'string' || (row.replacement != null && typeof row.replacement !== 'string')) {
      skipped++;
      continue;
    }
    const original = row.phrase.trim();
    const target = row.replacement?.trim() || original;
    const parsed = VoiceWordSchema.safeParse({ content: target });
    if (!original || !parsed.success) { skipped++; continue; }
    if (row.replacement?.trim() && original !== target) review.push({ original, preferred: target });
    const key = voiceWordKey(target);
    if (words.has(key)) {
      duplicates++;
      if (words.get(key).content !== target) review.push({ original: target, preferred: words.get(key).content });
    } else words.set(key, parsed.data);
  }
  const validated = VoiceDictionarySchema.safeParse({ revision: 0, entries: [...words.values()] });
  if (!validated.success) throw error('Converted dictionary exceeds the account dictionary limits');
  return { entries: validated.data.entries, review, counts: { read: rows.length, unique: words.size, duplicates, skipped, review: review.length } };
}

export function mergeDictionary(previous, imported) {
  const checked = VoiceDictionarySchema.safeParse(previous);
  if (!checked.success) throw error('Stored dictionary needs attention');
  const existing = new Set(checked.data.entries.map(entry => voiceWordKey(entry.content)));
  const added = imported.filter(entry => !existing.has(voiceWordKey(entry.content)));
  if (!added.length) return { value: checked.data, added: 0 };
  const next = VoiceDictionarySchema.safeParse({ revision: checked.data.revision + 1, entries: [...checked.data.entries, ...added] });
  if (!next.success) throw error('Merged dictionary exceeds the account dictionary limits');
  return { value: next.data, added: added.length };
}

async function writeReview(path, data) {
  await privatePath(path);
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(data, null, 2)); await file.sync(); } finally { await file.close(); }
}

async function applyImport(projectId, uid, entries) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw error('Invalid project or MDC owner');
  const { applicationDefault, deleteApp, initializeApp } = requireServer('firebase-admin/app');
  const { getFirestore } = requireServer('firebase-admin/firestore');
  const app = initializeApp({ projectId, credential: applicationDefault() }, 'voice-dictionary-import');
  try {
    const db = getFirestore(app);
    const ref = db.collection('internalVoiceDictionaries').doc(uid);
    return await db.runTransaction(async tx => {
      const devices = await tx.get(db.collection('users').doc(uid).collection('devices').limit(1));
      if (devices.empty) throw error('Unknown MDC owner');
      const current = await tx.get(ref);
      const next = mergeDictionary(current.exists ? current.data() : { revision: 0, entries: [] }, entries);
      if (next.added) tx.set(ref, next.value);
      return { added: next.added, revision: next.value.revision };
    });
  } finally { await deleteApp(app); }
}

async function main(args) {
  const flags = {}, allowed = ['--handoff', '--review-output', '--project', '--owner'];
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--apply') { apply = true; continue; }
    if (!allowed.includes(flag) || !args[i + 1] || args[i+1].startsWith('--') || flags[flag]) throw error('Invalid import arguments');
    flags[flag] = args[++i];
  }
  const { rows } = await readVoiceHandoff(flags['--handoff']);
  const result = convertDictionary(rows);
  if (flags['--review-output']) await writeReview(flags['--review-output'], result.review);
  const summary = { ...result.counts, applied: apply };
  if (apply) {
    if (!flags['--project'] || !flags['--owner']) throw error('Apply requires an explicit project and owner');
    Object.assign(summary, await applyImport(flags['--project'], flags['--owner'], result.entries));
  }
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Import failed. Verify the private file, supported schema, project, owner and existing access.');
    process.exitCode = 1;
  });
}
