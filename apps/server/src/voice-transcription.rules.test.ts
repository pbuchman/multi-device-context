import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { initializeApp as initializeClient, deleteApp as deleteClient } from "firebase/app";
import { connectFirestoreEmulator, getFirestore as clientFirestore, WriteBatch } from "firebase/firestore";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { FirebaseCloud } from "../../web/src/cloud.js";
import type { QueuedShare } from "../../web/src/outbox.js";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { VoiceStore } from "./voice-store.js";
import { voiceCollection, voiceObjectPath, voiceRefs } from "./voice-data.js";
import { FirebaseBackend } from "./firebase.js";
import { AttachmentStore } from "./attachments.js";
import { AgentStore } from "./agent-store.js";
import { TranscriptionWorker } from "./voice-worker.js";
import { ProviderFailure } from "./speechmatics.js";
import { AccountSettings } from "./settings.js";
import { TitleWorker } from "./titles.js";

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) throw new Error("Emulators required");
const admin = initializeApp({ projectId: "demo-mdc", storageBucket: "demo-mdc.appspot.com" }, "voice-integration");
const db = getFirestore(admin), bucket = getStorage(admin).bucket(), store = new VoiceStore(db, bucket);
const backend = new FirebaseBackend({ firestore: db, bucket, auth: getAuth(admin) });
const settings = new AccountSettings(db);
let uid: string, deviceId: string, contextId: string, itemId: string;
const identity = () => ({ uid, deviceId });
const refs = () => voiceRefs(db, uid, contextId, itemId);
const put = (text = "fixture bytes", fresh = true) => store.put(identity(), contextId, itemId, fresh, "audio/webm", Readable.from([text]));
const policy = { mode: "all", name: "Test desk", platform: "desktop", createdAt: 1, updatedAt: 1, version: 1 } as const;
const provider = () => ({
  submitJob: vi.fn(async (_reference?: string, _dictionary?: unknown, audio?: Readable) => { if (audio) for await (const _chunk of audio) { /* consume fixture */ } return "fixture-job"; }),
  pollJob: vi.fn(async () => "done" as const), reconcile: vi.fn(async (_reference?: string) => ({} as { id?: string })),
  getTranscript: vi.fn(async () => "Test transcription."),
});
beforeEach(async () => {
  uid = "voice-" + randomUUID(); deviceId = randomUUID(); contextId = randomUUID(); itemId = randomUUID();
  await db.doc(`users/${uid}/devices/${deviceId}`).set(policy);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const job of (await db.collection(voiceCollection).where("uid", "==", uid).get()).docs) await job.ref.delete();
  await db.collection("internalVoiceDictionaries").doc(uid).delete();
  await db.recursiveDelete(db.doc(`users/${uid}`));
  await bucket.deleteFiles({ prefix: `users/${uid}/` });
});
afterAll(async () => { await backend.close(); await deleteApp(admin); });
it("accepts concurrent identical bytes once and rejects changed or cross-device replay", async () => {
  expect((await Promise.all([put(), put()])).sort()).toEqual([false, true]);
  await expect(put("fixture other")).rejects.toThrow();
  const { item, parent, job } = refs();
  expect((await item.get()).data()).toMatchObject({ voiceNote: true, ready: true,
    content: { kind: "attachment", contentType: "audio/webm", size: 13 }, transcription: { state: "queued" } });
  expect((await parent.collection("items").get()).size).toBe(1);
  expect((await job.get()).data()?.state).toBe("queued");
  const object = bucket.file(voiceObjectPath(uid, contextId, itemId));
  expect((await object.getMetadata())[0].metadata?.firebaseStorageDownloadTokens).toBeFalsy();
  const file = await new AttachmentStore(db, bucket, backend).download(uid, contextId, itemId, identity());
  const bytes = []; for await (const chunk of file.stream) bytes.push(chunk);
  expect(Buffer.concat(bytes).toString()).toBe("fixture bytes");
  deviceId = randomUUID();
  await db.doc(`users/${uid}/devices/${deviceId}`).set(policy);
  await expect(put("fixture bytes", false)).rejects.toThrow();
});
it("keeps the original reported duration on the job and synced recording after a replay", async () => {
  const upload = (durationMs?: number) => store.put(identity(), contextId, itemId, true, "audio/webm", Readable.from(["fixture"]), durationMs);
  expect(await upload(9032)).toBe(true);
  expect(await upload()).toBe(false);
  expect(await upload(1000)).toBe(false);
  const { item, job } = refs();
  expect((await item.get()).get("durationMs")).toBe(9032);
  expect((await job.get()).get("durationMs")).toBe(9032);
});
it("keeps one stable voice item while queued, processing, completed and deleted", async () => {
  await put(); const { parent, item, job } = refs();
  const first = (await item.get()).data()!;
  await new TranscriptionWorker(store).runPass();
  expect((await item.get()).data()?.transcription).toEqual({ state: "queued" });
  expect((await parent.collection("items").get()).size).toBe(1);
  const api = provider(), worker = new TranscriptionWorker(store, api);
  await Promise.all([worker.runPass(), new TranscriptionWorker(store, api).runPass()]);
  expect((await item.get()).data()?.transcription).toEqual({ state: "processing" });
  expect(api.submitJob).toHaveBeenCalledTimes(1);
  await job.update({ dueAt: 0 });
  await new TranscriptionWorker(store, api).runPass();
  expect((await item.get()).data()).toEqual({ ...first, transcription: { state: "completed", text: "Test transcription." } });
  expect((await parent.get()).data()?.title).toBe("Test transcription.");
  expect((await parent.collection("items").get()).docs.map(doc => doc.id)).toEqual([itemId]);
  expect((await new AgentStore(db, bucket, backend).listItems(uid, contextId)).records).toEqual([
    expect.objectContaining({ id: itemId, content: first.content, transcription: { state: "completed", text: "Test transcription." } }),
  ]);
  await backend.deleteItem(uid, contextId, itemId, identity());
  expect((await item.get()).exists).toBe(false);
  expect((await job.get()).exists).toBe(false);
  expect((await bucket.file(voiceObjectPath(uid, contextId, itemId)).exists())[0]).toBe(false);
  await expect(put()).rejects.toThrow();
});
it.each(["voice", "text"] as const)("keeps both messages and the first chat title when %s commits first", async first => {
  const client = initializeClient({ projectId: "demo-mdc", apiKey: "synthetic" }, uid);
  const { parent, job } = refs();
  const device = { ...policy, id: deviceId, mode: "own", platform: "android" } as const;
  await db.doc(`users/${uid}/devices/${deviceId}`).update({ mode: device.mode, platform: device.platform });
  const cloud = new FirebaseCloud(client, uid, async () => { throw new Error("Unexpected HTTP request"); }, device);
  const { host, port } = emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
  connectFirestoreEmulator(clientFirestore(client), host, port, { mockUserToken: { sub: uid, mdcDeviceId: deviceId } });
  const text: QueuedShare = { contextId, itemId: randomUUID(), device: { id: device.id, name: device.name }, createsContext: true,
    title: "First text", content: { kind: "text", text: "First text" }, namespace: uid, key: "text", queuedAt: 1,
    status: "pending", attempts: 0, nextAttemptAt: 0 };
  try {
    if (first === "voice") {
      // Commit the audio after the text client observed an empty chat, before its initial batch reaches Firestore.
      const commit = WriteBatch.prototype.commit;
      vi.spyOn(WriteBatch.prototype, "commit").mockImplementationOnce(async function(this: WriteBatch) {
        await put();
        return commit.call(this);
      });
    }
    await cloud.publish(text);
    if (first === "text") {
      await parent.update({ titleState: "generated", title: "A text-derived title" });
      await put();
    }
    const worker = new TranscriptionWorker(store, provider());
    await worker.runPass(); await job.update({ dueAt: 0 }); await worker.runPass();
    const contexts = await cloud.refreshContexts();
    expect(contexts.records.map(context => [context.id, context.title])).toEqual([[contextId,
      first === "voice" ? "Test transcription." : "A text-derived title"]]);
    const records = (await cloud.refreshItems(contextId)).records;
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: itemId, voiceNote: true, ready: true, transcription: { state: "completed", text: "Test transcription." } }),
      expect.objectContaining({ id: text.itemId, content: text.content, ready: true }),
    ]));
    // Replay a queued first text carrying a name chosen before either writer was acknowledged.
    await cloud.publish({ ...text, title: "Name chosen before sync", manualTitle: true });
    await cloud.renameContext(contextId, "Stale draft name", "voice-draft");
    expect((await parent.get()).data()).toMatchObject(first === "voice"
      ? { title: "Name chosen before sync", titleState: "manual" }
      : { title: "A text-derived title", titleState: "generated" });
  } finally { vi.restoreAllMocks(); await deleteClient(client); }
});

it.each(["pending", "generated"])("keeps a delayed voice draft name when the automated title is %s", async state => {
  await settings.set(uid, { aiTitlesEnabled: true });
  await put();
  const { parent } = refs();
  const titles = new TitleWorker(db, "test-only", undefined, settings);
  await completeVoice(new TranscriptionWorker(store, provider(), undefined, true));
  if (state === "generated") {
    vi.stubGlobal("fetch", vi.fn(async () => modelResponse()));
    await titles.process(parent);
    vi.unstubAllGlobals();
  }
  expect((await parent.get()).get("titleState")).toBe(state);
  const client = initializeClient({ projectId: "demo-mdc", apiKey: "synthetic" }, uid);
  const cloud = new FirebaseCloud(client, uid, async () => { throw new Error("Unexpected HTTP request"); }, { ...policy, id: deviceId });
  const { host, port } = emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
  connectFirestoreEmulator(clientFirestore(client), host, port, { mockUserToken: { sub: uid, mdcDeviceId: deviceId } });
  try {
    await cloud.renameContext(contextId, "Name chosen before sync", "voice-draft");
    await cloud.renameContext(contextId, "Stale draft name", "voice-draft");
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    await titles.process(parent);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await parent.get()).data()).toMatchObject({ title: "Name chosen before sync", titleState: "manual" });
  } finally { await deleteClient(client); }
});

it("preserves a voice chat name edited while transcription was pending", async () => {
  await settings.set(uid, { aiTitlesEnabled: true });
  await put();
  const { parent, job } = refs();
  const worker = new TranscriptionWorker(store, provider(), undefined, true);
  await worker.runPass();
  await parent.update({ title: "My trip", titleState: "manual" });
  await job.update({ dueAt: 0 });
  await worker.runPass();
  expect((await job.get()).data()?.state).toBe("completed");
  expect((await parent.get()).data()).toMatchObject({ title: "My trip", titleState: "manual" });
});

const modelResponse = () => Response.json({ choices: [{ message: { content: "Weekend trip plans" } }] });
async function completeVoice(worker: TranscriptionWorker) {
  await worker.runPass();
  await refs().job.update({ dueAt: 0 });
  await worker.runPass();
}

it("keeps the first-line fallback while a completed voice transcript waits for its AI title", async () => {
  await settings.set(uid, { aiTitlesEnabled: true });
  await put();
  const { parent, item } = refs();
  const firstLine = `Weekend trip ${"x".repeat(100)}`;
  const transcript = `${firstLine}\nOther details for the trip. ${"y".repeat(8000)} End marker`;
  const api = provider(); api.getTranscript.mockResolvedValue(transcript);
  const imageReader = vi.fn(async () => new Uint8Array());
  const fetcher = vi.fn(async (_url: string, _request: RequestInit) => modelResponse());
  vi.stubGlobal("fetch", fetcher);
  const titles = new TitleWorker(db, "test-only", undefined, settings, imageReader);
  await titles.process(parent);
  expect(fetcher).not.toHaveBeenCalled();
  await completeVoice(new TranscriptionWorker(store, api, undefined, true));
  expect((await parent.get()).data()).toMatchObject({ title: `Weekend trip ${"x".repeat(67)}`, titleState: "pending" });
  await Promise.all([titles.process(parent), new TitleWorker(db, "test-only", undefined, settings).process(parent)]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetcher.mock.calls[0]![1].body as string).messages[1].content).toBe(transcript.slice(0, 8000));
  expect(imageReader).not.toHaveBeenCalled();
  expect((await parent.get()).data()).toMatchObject({ title: "Weekend trip plans", titleState: "generated" });
  expect((await item.get()).data()?.transcription).toEqual({ state: "completed", text: transcript });
});

it.each(["disabled", "unconfigured", "opted out after completion", "blank transcript"])("keeps the voice fallback without a model request when %s", async scenario => {
  const { parent } = refs();
  await settings.set(uid, { aiTitlesEnabled: scenario !== "disabled" });
  await put();
  const api = provider();
  if (scenario === "blank transcript") api.getTranscript.mockResolvedValue(" \n  ");
  const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
  await completeVoice(new TranscriptionWorker(store, api, undefined, scenario !== "unconfigured"));
  if (scenario === "opted out after completion") {
    expect((await parent.get()).get("titleState")).toBe("pending");
    await settings.set(uid, { aiTitlesEnabled: false });
  }
  const title = scenario === "blank transcript" ? "Voice note" : "Test transcription.";
  const worker = new TitleWorker(db, scenario === "unconfigured" ? undefined : "test-only", undefined, settings);
  await worker.process(parent);
  expect((await parent.get()).data()).toMatchObject({ title, titleState: "fallback" });
  await settings.set(uid, { aiTitlesEnabled: true });
  await new TitleWorker(db, "test-only", undefined, settings).process(parent);
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps the voice fallback when AI title generation exhausts its retries", async () => {
  await settings.set(uid, { aiTitlesEnabled: true });
  await put();
  await completeVoice(new TranscriptionWorker(store, provider(), undefined, true));
  const { parent } = refs();
  const fetcher = vi.fn(async () => new Response(null, { status: 503 })); vi.stubGlobal("fetch", fetcher);
  const titles = new TitleWorker(db, "test-only", undefined, settings);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await titles.process(parent);
    expect((await parent.get()).data()).toMatchObject({ title: "Test transcription.", titleState: attempt < 3 ? "pending" : "fallback", titleAttempts: attempt });
    if (attempt < 3) await parent.update({ titleLeaseUntil: 0 });
  }
  await titles.process(parent);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("keeps a completed transcript and its fallback available when title settings are temporarily unavailable", async () => {
  await settings.set(uid, { aiTitlesEnabled: true });
  await put();
  const api = provider(), { parent, item } = refs();
  await completeVoice(new TranscriptionWorker(store, api, undefined, true));
  const fetcher = vi.fn(async () => modelResponse()); vi.stubGlobal("fetch", fetcher);
  const readSettings = vi.spyOn(settings, "get").mockRejectedValueOnce(new Error("Settings unavailable"));
  const titles = new TitleWorker(db, "test-only", undefined, settings);
  try {
    await expect(titles.process(parent)).rejects.toThrow("Settings unavailable");
    expect(fetcher).not.toHaveBeenCalled();
    expect((await item.get()).data()?.transcription).toEqual({ state: "completed", text: "Test transcription." });
    expect((await parent.get()).data()).toMatchObject({ title: "Test transcription.", titleState: "pending" });
    await titles.process(parent);
    expect((await parent.get()).data()).toMatchObject({ title: "Weekend trip plans", titleState: "generated" });
    expect(api.submitJob).toHaveBeenCalledTimes(1);
  } finally { readSettings.mockRestore(); }
});

it.each(["rename", "mark item for deletion", "delete item", "delete chat"])("discards an in-flight voice title after %s", async action => {
  await settings.set(uid, { aiTitlesEnabled: true });
  await put();
  await completeVoice(new TranscriptionWorker(store, provider(), undefined, true));
  const { parent, item } = refs();
  let respond!: (result: Response) => void;
  const fetcher = vi.fn(() => new Promise<Response>(resolve => { respond = resolve; })); vi.stubGlobal("fetch", fetcher);
  const work = new TitleWorker(db, "test-only", undefined, settings).process(parent);
  try {
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    if (action === "rename") await new AgentStore(db, bucket, backend).updateContext(uid, contextId, { title: "My chosen title" });
    else if (action === "mark item for deletion") await item.update({ deleting: true });
    else if (action === "delete item") await backend.deleteItem(uid, contextId, itemId, identity());
    else await backend.deleteContext(uid, contextId, identity());
  } finally { respond?.(modelResponse()); await work; }
  const context = await parent.get();
  if (action === "rename") expect(context.data()).toMatchObject({ title: "My chosen title", titleState: "manual" });
  else if (action === "delete chat") expect(context.exists).toBe(false);
  else expect(context.data()).toMatchObject({ title: "Test transcription.", titleState: "fallback" });
});

it.each([false, true])("keeps an appended voice note from retitling its chat after first-item deletion (create intent %s)", async createsContext => {
  await put();
  const firstItemId = itemId;
  itemId = randomUUID();
  await put("appended recording", createsContext);
  await settings.set(uid, { aiTitlesEnabled: true });
  const { parent } = refs();
  await backend.deleteItem(uid, contextId, firstItemId, identity());
  await completeVoice(new TranscriptionWorker(store, provider(), undefined, true));
  expect((await parent.get()).data()).toMatchObject({ title: "Voice note", titleState: "fallback" });
});
it("reclaims a preflight interrupted before the paid submission", async () => {
  await put();
  const api = provider(), { item, job } = refs();
  const interrupted: TranscriptionWorker = new TranscriptionWorker(store, api, {
    async run(operation, call) {
      if (operation === "voice-storage") await interrupted.close();
      return call();
    },
  });
  await interrupted.runPass();
  const first = (await job.get()).data()!;
  expect(first.tracking).toBeUndefined();
  expect(first.submittedAt).toBeUndefined();
  expect(api.submitJob).not.toHaveBeenCalled();
  await job.update({ dueAt: 0 });
  await new TranscriptionWorker(store, api).runPass();
  expect(api.submitJob).toHaveBeenCalledTimes(1);
  expect(api.reconcile).not.toHaveBeenCalled();
  expect((await job.get()).data()).toMatchObject({ state: "polling" });
  expect((await item.get()).data()?.transcription).toEqual({ state: "processing" });
});
it("recovers an ambiguous paid POST without ever reposting, including a manual retry", async () => {
  await put(); const api = provider(), { item, job } = refs();
  api.submitJob.mockImplementationOnce(async (_ref, _dictionary, audio) => { audio?.destroy(); throw new ProviderFailure("uncertain"); });
  const worker = new TranscriptionWorker(store, api);
  await worker.runPass();
  const tracking = (await job.get()).data()!.tracking;
  for (let index = 0; index < 12 && (await job.get()).data()!.state !== "failed"; index++) {
    await job.update({ dueAt: 0 }); await worker.runPass();
  }
  expect((await job.get()).data()!.state).toBe("failed");
  const failed = (await item.get()).data()!;
  expect(failed.transcription).toMatchObject({ state: "failed", retryable: true });
  api.reconcile.mockResolvedValue({ id: "original" });
  await store.retry(identity(), contextId, itemId);
  expect((await item.get()).data()?.transcription).toEqual({ state: "queued" });
  await worker.runPass();
  expect(api.reconcile.mock.calls.at(-1)?.[0]).toBe(tracking);
  await job.update({ dueAt: 0 }); await worker.runPass();
  expect(api.submitJob).toHaveBeenCalledTimes(1);
  expect((await item.get()).data()).toEqual({ ...failed, transcription: { state: "completed", text: "Test transcription." } });
});
it.each(["item", "context"])("never resurrects a voice item when its %s is deleted during a provider read", async target => {
  await put(); const { item, job } = refs(), api = provider(), worker = new TranscriptionWorker(store, api);
  await worker.runPass(); await job.update({ dueAt: 0 });
  api.getTranscript.mockImplementationOnce(async () => {
    if (target === "context") await backend.deleteContext(uid, contextId, identity());
    else await backend.deleteItem(uid, contextId, itemId, identity());
    return "stale result";
  });
  await worker.runPass();
  expect((await item.get()).exists).toBe(false);
  expect((await job.get()).exists).toBe(false);
  expect((await bucket.file(voiceObjectPath(uid, contextId, itemId)).exists())[0]).toBe(false);
});
it("keeps oversized transcripts terminal without resubmitting the audio", async () => {
  await put();
  const api = provider(), worker = new TranscriptionWorker(store, api), { job, item } = refs();
  api.getTranscript.mockRejectedValueOnce(new ProviderFailure("too-long"));
  await worker.runPass();
  await job.update({ dueAt: 0 });
  await worker.runPass();
  expect((await item.get()).data()?.transcription).toMatchObject({ state: "failed", retryable: false, error: expect.stringContaining("exceeds") });
  await expect(store.retry(identity(), contextId, itemId)).rejects.toThrow();
  expect(api.submitJob).toHaveBeenCalledTimes(1);
});
it("restricts dictionaries to full devices, compares revisions and uses the captured owner's dictionary", async () => {
  expect(await store.getDictionary(identity())).toEqual({ revision: 0, entries: [] });
  const value = { revision: 0, entries: [{ content: "Fikcja", sounds_like: ["fik cja"] }] };
  expect((await store.putDictionary(identity(), value)).revision).toBe(1);
  await expect(store.putDictionary(identity(), value)).rejects.toThrow();
  await db.doc(`users/${uid}/devices/${deviceId}`).update({ mode: "own" });
  await expect(store.getDictionary(identity())).rejects.toMatchObject({ statusCode: 403 });
  await expect(store.putDictionary(identity(), { ...value, revision: 1 })).rejects.toMatchObject({ statusCode: 403 });
  await put(); const api = provider(); await new TranscriptionWorker(store, api).runPass();
  expect(api.submitJob.mock.calls[0]?.[1]).toEqual(value.entries);
});
it("imports a protected handoff once for a registered owner and preserves existing pronunciation hints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mdc-import-"));
  const path = join(dir, "handoff.json");
  const existing = { content: "Fikcja", sounds_like: ["fik cja"] };
  await store.putDictionary(identity(), { revision: 0, entries: [existing] });
  const payload = JSON.stringify([{ phrase: existing.content }, { phrase: "Testowy zapis" }]);
  const args = ["--experimental-strip-types", "scripts/operations/voice-dictionary.mjs", "--handoff", path,
    "--apply", "--project", "demo-mdc", "--owner"];
  try {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, dictionary: { format: "json", payloadBase64: Buffer.from(payload).toString("base64") },
      speechmatics: { apiKey: "synthetic-only" } }), { mode: 0o600 });
    const run = (owner: string) => promisify(execFile)(process.execPath, [...args, owner]);
    await expect(run("missing-" + uid)).rejects.toThrow();
    const first = await run(uid);
    expect(JSON.parse(first.stdout)).toMatchObject({ added: 1, revision: 2 });
    expect(first.stdout + first.stderr).not.toMatch(/Fikcja|synthetic-only|Testowy zapis/);
    expect(JSON.parse((await run(uid)).stdout)).toMatchObject({ added: 0, revision: 2 });
    expect(await store.getDictionary(identity())).toEqual({ revision: 2, entries: [existing, { content: "Testowy zapis" }] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
it("finishes an interrupted upload from durable private bytes but discards a tombstoned reservation", async () => {
  const { createHash } = await import("node:crypto");
  const bytes = Buffer.from("staged"), digest = createHash("sha256").update(bytes).digest("hex");
  for (const deleted of [false, true]) {
    contextId = randomUUID(); itemId = randomUUID();
    const { job, item, marker } = refs(), uploadId = randomUUID();
    await job.set({ uid, deviceId, contextId, itemId, digest, size: bytes.length, type: "audio/mp4",
      state: "uploading", lease: randomUUID(), uploadId, createsContext: true, recoverAt: 0 });
    const object = bucket.file(voiceObjectPath(uid, contextId, itemId));
    await object.save(bytes, { metadata: { contentType: "audio/mp4", metadata: { voiceUpload: uploadId, sha256: digest } } });
    if (deleted) await marker(itemId).set({ deleted: true, originDeviceId: deviceId });
    await store.recoverUploads();
    expect((await item.get()).exists).toBe(!deleted);
    expect((await object.exists())[0]).toBe(!deleted);
    expect((await job.get()).data()?.state).toBe(deleted ? undefined : "queued");
  }
});
it("denies missing targets and cancels work when the source installation loses access", async () => {
  await expect(put("fixture bytes", false)).rejects.toThrow();
  const { parent, item, job } = refs();
  await parent.set({ deleting: false, title: "Existing", originDeviceId: randomUUID() });
  await put("fixture bytes", false);
  await db.doc(`users/${uid}/devices/${deviceId}`).update({ mode: "own" });
  const api = provider();
  await new TranscriptionWorker(store, api).runPass();
  expect(api.submitJob).not.toHaveBeenCalled();
  expect((await job.get()).data()?.state).toBe("cancelled");
  expect((await item.get()).data()?.transcription).toMatchObject({ state: "failed", retryable: false, error: expect.stringContaining("access") });
  expect((await parent.collection("items").get()).size).toBe(1);
  await expect(put("fixture bytes", false)).rejects.toThrow();
});
it("fences an expired worker from overwriting the next claim", async () => {
  await put();
  const { job, item } = refs(), api = provider(), worker = new TranscriptionWorker(store, api);
  await worker.runPass(); await job.update({ dueAt: 0 });
  const next = new TranscriptionWorker(store, { ...api, getTranscript: async () => "Authoritative text." });
  api.getTranscript.mockImplementationOnce(async () => {
    await job.update({ dueAt: 0 });
    await next.runPass();
    return "stale text";
  });
  await worker.runPass();
  expect((await item.get()).data()?.transcription).toEqual({ state: "completed", text: "Authoritative text." });
});
it("updates the same voice item when a definitively rejected upload is retried", async () => {
  await put(); const api = provider(), worker = new TranscriptionWorker(store, api), { item, parent, job } = refs();
  api.submitJob.mockImplementationOnce(async (_ref, _dictionary, audio) => {
    audio?.destroy();
    expect((await item.get()).data()?.transcription).toEqual({ state: "processing" });
    throw new ProviderFailure("credentials");
  });
  await worker.runPass();
  const failed = (await job.get()).data()!;
  const before = (await item.get()).data()!;
  expect(failed.state).toBe("failed");
  expect(failed.tracking).toBeUndefined();
  expect(before.transcription).toMatchObject({ state: "failed", retryable: true, error: expect.stringContaining("credentials") });
  await Promise.all([store.retry(identity(), contextId, itemId), store.retry(identity(), contextId, itemId)]);
  expect((await item.get()).data()?.transcription).toEqual({ state: "queued" });
  await worker.runPass(); await job.update({ dueAt: 0 }); await worker.runPass();
  expect((await item.get()).data()).toEqual({ ...before, transcription: { state: "completed", text: "Test transcription." } });
  expect((await parent.collection("items").get()).size).toBe(1);
  expect(api.submitJob).toHaveBeenCalledTimes(2);
});
