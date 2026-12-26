import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { getAuth } from "firebase-admin/auth";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { FirestoreAccessAdministration, type AccessAction } from "./access.js";
import { AgentStore } from "./agent-store.js";
import { FirebaseBackend } from "./firebase.js";
import { AccountSettings } from "./settings.js";
import { TitleWorker } from "./titles.js";
import { BackendConflictError, BackendNotFoundError } from "./server.js";
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) throw new Error("Emulators required");
const app = initializeApp({ projectId: "demo-mdc", storageBucket: "demo-mdc.appspot.com" }, "agent-integration");
const db = getFirestore(app); const bucket = getStorage(app).bucket();
const backend = new FirebaseBackend({ firestore: db, bucket, auth: getAuth(app) });
const store = new AgentStore(db, bucket, backend);
const owner = "agent-integration-owner"; const other = "agent-integration-other";
const content = { kind: "text" as const, text: "Prepare context sharing release" };
const access = new FirestoreAccessAdministration(db, {
  origin: "https://app.example.test",
  webauthn: {
    generateAuthenticationOptions: async () => ({ challenge: randomUUID() }),
    verifyAuthenticationResponse: async () => ({ verified: true, authenticationInfo: { newCounter: 0 } }),
  } as never,
});

async function performKeyAction(action: Extract<AccessAction, { action: "create-agent-key" | "revoke-agent-key" }>) {
  const challenge = await access.challenge(owner, action);
  return access.complete(owner, challenge.challengeId, {} as never);
}

beforeAll(async () => {
  for (const uid of [owner, other]) {
    await db.recursiveDelete(db.doc(`users/${uid}`));
    await db.doc(`users/${uid}/accessSecurity/passkey`).set({
      id: randomUUID(), publicKey: "AQID", counter: 0, revision: randomUUID(), userId: uid,
    });
  }
});
afterAll(async () => {
  vi.unstubAllGlobals();
  for (const uid of [owner, other]) await db.recursiveDelete(db.doc(`users/${uid}`));
  await db.doc(`internalAgentKeyOwners/${owner}`).delete();
  for (const doc of (await db.collection("agentKeys").where("uid", "==", owner).get()).docs) await doc.ref.delete();
  await bucket.deleteFiles({ prefix: `users/${owner}/` }); await deleteApp(app);
});
describe("agent persistence and title races", () => {
  it("queries only timestamp pins, including legacy missing/null records and device-scoped pages", async () => {
    const origin = randomUUID(), foreign = randomUUID(); const ids = Array.from({ length: 6 }, () => randomUUID());
    const pins = [Timestamp.fromMillis(100), Timestamp.fromMillis(200)];
    for (const [n, id] of ids.entries()) {
      await store.context(owner, id).set({ title: "Pin query fixture", deleting: n === 5, originDeviceId: n === 4 ? foreign : origin,
        createdAt: new Timestamp(100, n * 1000), updatedAt: new Timestamp(100, n * 1000),
        ...(n === 0 ? {} : { pinnedAt: n === 1 ? null : pins[n === 2 ? 0 : 1] }) });
    }
    const exact = await db.collection(`users/${owner}/contexts`).where("deleting", "==", false).where("originDeviceId", "==", origin)
      .where("pinnedAt", "!=", null).orderBy("pinnedAt", "desc").get();
    expect(exact.docs.map(d => d.id)).toEqual([ids[3], ids[2]]);
    const page = await store.listContexts(owner, undefined, 1, { sort: "pinned", deviceId: origin });
    expect(page.records.map(r => r.id)).toEqual([ids[3]]);
    const next = await store.listContexts(owner, page.cursor!, 3, { sort: "pinned", deviceId: origin });
    expect(next.records.map(r => r.id)).toEqual([ids[2], ids[0], ids[1]]); expect(next.hasMore).toBe(false);
    expect((await store.listContexts(owner, undefined, 10, { pinned: true, deviceId: origin })).records.map(r => r.id)).toEqual([ids[2], ids[3]]);
    expect((await store.listContexts(owner, undefined, 100, { sort: "pinned", pinned: true })).records.map(r => r.id)).toEqual(expect.arrayContaining([ids[2], ids[3], ids[4]]));
  });
  it("serializes concurrent pin sets, preserves their stamp and activity, and atomically unpins with a manual title", async () => {
    const id = randomUUID(); await store.writeItem(owner, id, { id: randomUUID(), content }, true);
    const ref = store.context(owner, id), before = (await ref.get()).data()!;
    await Promise.all([store.updateContext(owner, id, { pinned: true }), store.updateContext(owner, id, { pinned: true })]);
    const pinned = (await ref.get()).data()!;
    expect(pinned.pinnedAt).toBeInstanceOf(Timestamp); expect(pinned.updatedAt).toEqual(before.updatedAt);
    await store.updateContext(owner, id, { pinned: true }); expect((await ref.get()).data()!.pinnedAt).toEqual(pinned.pinnedAt);
    await store.updateContext(owner, id, { title: "Pinned then renamed", pinned: false });
    const after = (await ref.get()).data()!;
    expect(after).toMatchObject({ title: "Pinned then renamed", titleState: "manual", pinnedAt: null });
    const updateTime = (await ref.get()).updateTime;
    await store.updateContext(owner, id, { pinned: false }); expect((await ref.get()).updateTime).toEqual(updateTime);
    await expect(store.updateContext(other, id, { pinned: true })).rejects.toBeInstanceOf(BackendNotFoundError);
    await ref.update({ deleting: true });
    await expect(store.updateContext(owner, id, { pinned: true })).rejects.toBeInstanceOf(BackendNotFoundError);
  });
  it("stores only key hashes, isolates owners, and revokes immediately", async () => {
    const result = await performKeyAction({ action: "create-agent-key", name: "Integration" });
    if (result.kind !== "agent-key") throw new Error("Expected an agent key");
    const { key } = result;
    expect((await db.doc(`agentKeys/${key.id}`).get()).data()).not.toHaveProperty("key");
    expect(JSON.stringify(await store.listKeys(owner))).not.toContain(key.key);
    expect(await store.authenticate(key.key)).toEqual({ uid: owner, keyId: key.id });
    const revoke = { action: "revoke-agent-key", targetId: key.id } as const;
    await expect(access.challenge(other, revoke)).rejects.toMatchObject({ statusCode: 404 });
    expect(await store.authenticate(key.key)).toEqual({ uid: owner, keyId: key.id });
    await expect(performKeyAction(revoke)).resolves.toEqual({ kind: "revoked", id: key.id });
    expect(await store.authenticate(key.key)).toBeUndefined();
  });
  it("paginates without skips and prevents replay from resurrecting deleted content", async () => {
    const id = randomUUID(); const item = { id: randomUUID(), content };
    await store.writeItem(owner, id, item, true); await store.writeItem(owner, id, item, true);
    expect((await store.listItems(owner, id)).records).toHaveLength(1);
    await expect(store.getContext(other, id)).rejects.toBeInstanceOf(BackendNotFoundError);
    await expect(store.writeItem(owner, id, { ...item, content: { kind: "text", text: "different" } }, true)).rejects.toBeInstanceOf(BackendConflictError);
    const second = randomUUID(); await store.writeItem(owner, second, { id: randomUUID(), content }, true);
    const firstPage = await store.listContexts(owner, undefined, 1); const secondPage = await store.listContexts(owner, firstPage.cursor!, 1);
    expect(firstPage.records[0]!.id).not.toBe(secondPage.records[0]!.id);
    await backend.deleteContext(owner, id); await expect(store.writeItem(owner, id, item, true)).rejects.toBeInstanceOf(BackendNotFoundError);
  });
  it("streams files, enforces size, finalizes the first attachment and deletes originals", async () => {
    const id = randomUUID(); const itemId = randomUUID();
    await store.writeItem(owner, id, { id: itemId, content: { kind: "attachment", name: "test.bin", contentType: "application/octet-stream", size: 3 } }, true);
    await expect(store.upload(owner, id, itemId, Readable.from([Buffer.from([1, 2])]))).rejects.toBeTruthy();
    await store.upload(owner, id, itemId, Readable.from([Buffer.from([0, 255, 1])]));
    expect((await store.getContext(owner, id)).ready).toBe(true);
    const download = await store.download(owner, id, itemId); const chunks: Buffer[] = [];
    for await (const chunk of download.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 255, 1]));
    await expect(store.upload(owner, id, itemId, Readable.from([Buffer.from([0, 255, 1])]))).rejects.toBeInstanceOf(BackendConflictError);
    await backend.deleteContext(owner, id);
    expect((await bucket.getFiles({ prefix: `users/${owner}/contexts/${id}/` }))[0]).toHaveLength(0);
  });
  it("R9: new accounts never send data to a title provider without enabling AI", async () => {
    const settings = new AccountSettings(db); await settings.set(owner, { aiTitlesEnabled: false });
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const id = randomUUID(); await store.writeItem(owner, id, { id: randomUUID(), content }, true);
    await new TitleWorker(db, "test-only", undefined, settings).process(store.context(owner, id));
    expect(fetcher).not.toHaveBeenCalled(); expect((await store.getContext(owner, id)).titleState).toBe("fallback");
    expect(await settings.get(other)).toEqual({ aiTitlesEnabled: false }); vi.unstubAllGlobals();
  });
  it("waits for a private image upload before sending its bytes for an enabled AI title", async () => {
    const settings = new AccountSettings(db); await settings.set(owner, { aiTitlesEnabled: true });
    const id = randomUUID(), itemId = randomUUID(), bytes = new Uint8Array([137, 80, 78, 71]);
    await store.writeItem(owner, id, { id: itemId, content: { kind: "attachment", name: "polish.png", contentType: "image/png", size: bytes.byteLength } }, true);
    const reader = vi.fn(async () => bytes);
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "Polski raport wdrożenia" } }] })));
    vi.stubGlobal("fetch", fetcher);
    const worker = new TitleWorker(db, "test-only", undefined, settings, reader);
    await worker.process(store.context(owner, id));
    expect(reader).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
    await store.upload(owner, id, itemId, Readable.from([Buffer.from(bytes)]));
    await worker.process(store.context(owner, id));
    expect(reader).toHaveBeenCalledWith(expect.objectContaining({ uid: owner, contextId: id, itemId }));
    const options = (fetcher.mock.calls as unknown as [string, RequestInit][])[0]![1];
    const request = JSON.parse(options.body as string);
    expect(request.messages[1].content[1].image_url.url).toBe("data:image/png;base64,iVBORw==");
    expect((await store.getContext(owner, id)).title).toBe("Polski raport wdrożenia");
    vi.unstubAllGlobals();
  });
  it("defaults the enabled title worker to Gemini Flash Lite with its request policy", async () => {
    const settings = new AccountSettings(db); await settings.set(owner, { aiTitlesEnabled: true });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "Default worker title" } }] })));
    vi.stubGlobal("fetch", fetcher);
    try {
      const id = randomUUID(); await store.writeItem(owner, id, { id: randomUUID(), content }, true);
      await new TitleWorker(db, "test-only", undefined, settings).process(store.context(owner, id));
      const options = (fetcher.mock.calls as unknown as [string, RequestInit][])[0]![1];
      expect(JSON.parse(options.body as string)).toEqual({
        model: "google/gemini-3.1-flash-lite",
        provider: { zdr: true, only: ["google-vertex/global"], allow_fallbacks: false },
        max_tokens: 80, temperature: 0.2, reasoning: { enabled: false },
        messages: [{ role: "system", content: expect.any(String) }, { role: "user", content: content.text }],
      });
      expect((await store.getContext(owner, id)).title).toBe("Default worker title");
      expect((await store.getContext(owner, id)).titleState).toBe("generated");
    } finally { vi.unstubAllGlobals(); }
  });
  it("keeps the fallback title after three transient provider failures", async () => {
    const settings = new AccountSettings(db); await settings.set(owner, { aiTitlesEnabled: true });
    const fetcher = vi.fn(async () => new Response("transient provider failure", { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const id = randomUUID(); await store.writeItem(owner, id, { id: randomUUID(), content }, true);
      const original = (await store.getContext(owner, id)).title;
      const ref = store.context(owner, id), worker = new TitleWorker(db, "test-only", undefined, settings);
      for (let attempt = 1; attempt <= 3; attempt++) {
        await worker.process(ref);
        const current = (await ref.get()).data()!;
        expect(current.titleAttempts).toBe(attempt);
        expect(current.titleState).toBe(attempt < 3 ? "pending" : "fallback");
        expect(current.title).toBe(original);
        if (attempt < 3) await ref.update({ titleLeaseUntil: 0 });
      }
      await worker.process(ref);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllGlobals(); }
  });
  it("does not send image bytes deleted while the title worker is reading them", async () => {
    const settings = new AccountSettings(db); await settings.set(owner, { aiTitlesEnabled: true });
    const id = randomUUID(), itemId = randomUUID(), bytes = new Uint8Array([137, 80, 78, 71]);
    await store.writeItem(owner, id, { id: itemId, content: { kind: "attachment", name: "private.png", contentType: "image/png", size: bytes.byteLength } }, true);
    await store.upload(owner, id, itemId, Readable.from([Buffer.from(bytes)]));
    let release!: () => void;
    const reader = vi.fn(() => new Promise<Uint8Array>(resolve => { release = () => resolve(bytes); }));
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const pending = new TitleWorker(db, "test-only", undefined, settings, reader).process(store.context(owner, id));
    await vi.waitFor(() => expect(reader).toHaveBeenCalled());
    await backend.deleteItem(owner, id, itemId);
    release(); await pending;
    expect(fetcher).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  it("R5: deleting the unfinished first attachment promotes a ready sibling", async () => {
    const id = randomUUID(), first = randomUUID(), next = randomUUID();
    await store.writeItem(owner, id, { id: first, content: { kind: "attachment", name: "cancel.bin", contentType: "application/octet-stream", size: 3 } }, true);
    await store.writeItem(owner, id, { id: next, content }, false);
    await backend.deleteItem(owner, id, first);
    const context = await store.getContext(owner, id); expect(context.firstItemId).toBe(next); expect(context.ready).toBe(true);
    await backend.deleteItem(owner, id, first); expect((await store.getContext(owner, id)).firstItemId).toBe(next);
    await backend.deleteItem(owner, id, next); expect((await store.getContext(owner, id)).ready).toBe(true);
  });
  it("R2: ten active keys is an enforced owner limit", async () => {
    for (const doc of (await db.collection("agentKeys").where("uid", "==", owner).get()).docs) await doc.ref.delete();
    for (let i = 0; i < 10; i++) await performKeyAction({ action: "create-agent-key", name: `Key ${i}` });
    await expect(performKeyAction({ action: "create-agent-key", name: "Overflow" })).rejects.toMatchObject({ statusCode: 409 });
    expect(await store.listKeys(owner)).toHaveLength(10);
  });
  it("does not overwrite manual titles or revive a deleted context after an AI response", async () => {
    const settings = new AccountSettings(db); await settings.set(owner, { aiTitlesEnabled: true });
    const worker = new TitleWorker(db, "test-only", undefined, settings);
    for (const action of ["rename", "delete"] as const) {
      const id = randomUUID(); await store.writeItem(owner, id, { id: randomUUID(), content }, true);
      let respond!: (value: Response) => void;
      const fetcher = vi.fn(() => new Promise<Response>(resolve => { respond = resolve; })); vi.stubGlobal("fetch", fetcher);
      const pending = worker.process(store.context(owner, id));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
      if (action === "rename") await store.updateContext(owner, id, { title: "My chosen name" }); else await backend.deleteContext(owner, id);
      respond(new Response(JSON.stringify({ choices: [{ message: { content: "Model title" } }] })));
      await pending;
      if (action === "rename") expect((await store.getContext(owner, id)).title).toBe("My chosen name");
      else await expect(store.getContext(owner, id)).rejects.toBeInstanceOf(BackendNotFoundError);
    }
    vi.unstubAllGlobals();
  });
});
