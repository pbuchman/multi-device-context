import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { convertDictionary, mergeDictionary, readVoiceHandoff } from './voice-dictionary.mjs';

test('converts source vocabulary and spelling corrections without guessing pronunciation', () => {
  const result = convertDictionary([
    { phrase: 'Synthetic River', replacement: null }, { phrase: 'spoken variant', replacement: 'Synthetic River' },
    { phrase: 'synthetic river', replacement: null }, { phrase: null }, { phrase: ' ' },
  ]);
  assert.deepEqual(result.entries, [{content: 'Synthetic River'}]);
  assert.deepEqual(result.counts, {read:5,unique:1,duplicates:2,skipped:2,review:2});
  const previous = {revision: 7, entries: [{content: 'Synthetic River', sounds_like:['existing pronunciation']}]};
  assert.deepEqual(mergeDictionary(previous, result.entries), {value: previous, added: 0});
  assert.equal(mergeDictionary(previous, [{content:'New word'}]).value.revision, 8);
});

test('accepts a protected handoff, rejects symlinks and readable permissions, prints counts only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mdc-test-voice-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir,'handoff.json');
  const rows = [{phrase:'Synthetic only',replacement:null}];
  await writeFile(path, JSON.stringify({schemaVersion:1,dictionary:{format:'json',payloadBase64:Buffer.from(JSON.stringify(rows)).toString('base64')},speechmatics:{apiKey:'fixture-not-a-credential'}}), {mode:0o600});
  assert.deepEqual((await readVoiceHandoff(path)).rows,rows);
  const run = spawnSync(process.execPath,['--experimental-strip-types','scripts/operations/voice-dictionary.mjs','--handoff',path],{encoding:'utf8'});
  assert.equal(run.status,0);
  assert.deepEqual(JSON.parse(run.stdout),{read:1,unique:1,duplicates:0,skipped:0,review:0,applied:false});
  assert.doesNotMatch(run.stdout + run.stderr,/fixture-not-a-credential|Synthetic only/);
  const other = join(dir,'link.json');
  await symlink(path,other);
  await assert.rejects(readVoiceHandoff(other));
  await chmod(path,0o640);
  await assert.rejects(readVoiceHandoff(path));
});
