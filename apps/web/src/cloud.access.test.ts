import { expect, it, vi } from "vitest";
import type { FirebaseApp } from "firebase/app";
import { FirebaseCloud } from "./cloud.js";
import { DraftStore, emptyDraft } from "./drafts.js";
import { applyLocalAccess, confirmOwnContexts, readLocalAccess } from "./local-access.js";
import type { QueuedShare } from "./outbox.js";
const f = vi.hoisted(() => ({ reads: vi.fn(async () => ({ docs: [], metadata: { hasPendingWrites: false } })), listen: vi.fn(() => () => {}) }));
vi.mock("firebase/firestore", () => ({ initializeFirestore: () => ({}), memoryLocalCache: () => ({}), collection: (_db: unknown, path: string) => ({ path }), doc: () => ({}), where: (...args: unknown[]) => args, query: (ref: unknown, ...constraints: unknown[]) => ({ ref, constraints }), getDocsFromServer: f.reads, getDocs: f.reads, onSnapshot: f.listen, serverTimestamp: () => 1, updateDoc: vi.fn(), writeBatch: vi.fn(), disableNetwork: vi.fn(), enableNetwork: vi.fn(), documentId: () => "__name__", limit: () => 1 }));
vi.mock("firebase/storage", () => ({ getStorage: () => ({}) }));
const device = { id: "11111111-1111-4111-8111-111111111111", name: "Phone", platform: "android" as const, mode: "own" as "own" | "all", version: 1, createdAt: 1, updatedAt: 1 };
it.each(["listener", "refresh"] as const)("saves the empty composer and later edits in an own-device native chat first seen via %s", async source => {
 const namespace = `voice-draft:${crypto.randomUUID()}`;
 const confirmed = crypto.randomUUID(), pending = crypto.randomUUID(), foreign = crypto.randomUUID(), cached = crypto.randomUUID();
 const cloud = new FirebaseCloud({} as FirebaseApp, "uid", async () => "firebase", device);
 const store = new DraftStore(namespace);
 const draft = { ...emptyDraft(), local: false };
 await applyLocalAccess(namespace, device, []);
 cloud.confirmOwnContexts = ids => confirmOwnContexts(namespace, device, ids);
 await expect(store.save(confirmed, draft)).rejects.toThrow(/access/i);
 const document = (id: string, originDeviceId: string, hasPendingWrites = false, fromCache = false) => ({
   id, data: () => ({ title: "Native chat", originDeviceId }), metadata: { hasPendingWrites, fromCache },
 });
 const value = { docs: [document(confirmed, device.id), document(pending, device.id, true),
   document(foreign, crypto.randomUUID()), document(cached, device.id, false, true)], metadata: { fromCache: false, hasPendingWrites: true } };
 if (source === "listener") {
   const firestore = await import("firebase/firestore");
   let publish!: (snapshot: typeof value) => void;
   vi.mocked(firestore.onSnapshot).mockImplementationOnce(((_query: unknown, _options: unknown, next: typeof publish) => {
     publish = next; return () => {};
   }) as typeof firestore.onSnapshot);
   const emit = vi.fn(), fail = vi.fn();
   const stop = cloud.subscribeContexts(emit, fail);
   publish({ ...value, metadata: { fromCache: true, hasPendingWrites: false } });
   await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
   expect((await readLocalAccess(namespace))?.own).toEqual([]);
   publish(value);
   await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(2));
   expect(fail).not.toHaveBeenCalled();
   stop();
 } else {
   vi.mocked((await import("firebase/firestore")).getDocsFromServer).mockResolvedValueOnce(value as never);
   await cloud.refreshContexts();
 }
 expect((await readLocalAccess(namespace))?.own).toEqual([confirmed]);
 await store.save(confirmed, draft);
 expect((await store.list())[confirmed]).toMatchObject({ text: "", local: false });
 await store.save(confirmed, { ...draft, text: "Keep my edit" });
 expect((await new DraftStore(namespace).list())[confirmed]?.text).toBe("Keep my edit");
});
it("scopes context reads and both deletion feeds to the authenticated creator in own mode", async () => {
 f.reads.mockClear();
 const cloud = new FirebaseCloud({} as FirebaseApp, "uid", async () => "firebase", device);
 await cloud.refreshContexts(); await cloud.refreshDeletedContexts(); await cloud.refreshDeletedItems(); await cloud.deletionMarkers();
 expect(f.reads.mock.calls.length).toBe(5);
 for (const [query] of f.reads.mock.calls as unknown as [{ constraints: unknown[][] }][]) expect(query.constraints).toContainEqual(["originDeviceId", "==", device.id]);
});
it("does not accept a late refresh or serve any request after policy invalidation", async () => {
 const cloud = new FirebaseCloud({} as FirebaseApp, "uid", async () => "firebase", device);
 let finish!: (value: { docs: never[]; metadata: { hasPendingWrites: boolean } }) => void; f.reads.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
 const pending = cloud.refreshContexts(); cloud.invalidate(); finish({ docs: [], metadata: { hasPendingWrites: false } });
 await expect(pending).rejects.toThrow(/access/i); await expect(cloud.refreshContexts()).rejects.toThrow(/access/i);
});
it.each([
  ["text/plain", 204, 404, true],
  ["image/png", 204, 404, true],
  ["image/png", 200, 204, true],
  ["image/png", 200, 404, false],
  ["image/png", 500, 204, true],
  ["image/png", 500, 200, false],
] as const)("uploads %s via raw bytes and verifies PUT %i with recovery %i", async (contentType, uploadStatus, recoveryStatus, success) => {
 const firestore = await import("firebase/firestore");
 vi.mocked(firestore.writeBatch).mockReturnValue({ set: vi.fn(), update: vi.fn(), commit: async () => {} } as never);
 const calls: RequestInit[] = []; let completions = 0;
 vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
   calls.push(init);
   if (init.method === "PUT") return new Response(null, { status: uploadStatus });
   return new Response(null, { status: ++completions === 1 ? 404 : recoveryStatus });
 }));
 try {
   const cloud = new FirebaseCloud({} as FirebaseApp, "uid", async () => "firebase", device);
   const result = cloud.publish({ contextId: "11111111-1111-4111-8111-111111111112", itemId: "11111111-1111-4111-8111-111111111113", title: "File", createsContext: true, device: { id: device.id, name: device.name }, content: { kind: "attachment", name: "file", contentType, size: 3 }, bytes: new Uint8Array([0, 255, 1]) } as QueuedShare);
   if (success) await expect(result).resolves.toBeUndefined();
   else await expect(result).rejects.toMatchObject({ retryable: true });
   expect(calls.map(call => call.method)).toEqual(uploadStatus === 204 ? ["POST", "PUT"] : ["POST", "PUT", "POST"]);
   expect(calls.find(call => call.method === "PUT")?.headers).toMatchObject({ authorization: "Bearer firebase", "content-type": "application/octet-stream" });
 } finally { vi.unstubAllGlobals(); }
});
it("renames the authenticated installation through Firebase authorization and parses the persisted device", async () => {
 const renamed={...device,name:"Saved alias",updatedAt:2};
 const fetcher=vi.fn(async()=>new Response(JSON.stringify(renamed)));vi.stubGlobal("fetch",fetcher);
 try {
  const cloud=new FirebaseCloud({} as FirebaseApp,"uid",async()=>"firebase",device);
  await expect(cloud.renameDevice("Saved alias")).resolves.toEqual(renamed);
  expect(fetcher).toHaveBeenCalledWith("/api/device",expect.objectContaining({method:"PATCH",headers:expect.objectContaining({authorization:"Bearer firebase"}),body:JSON.stringify({name:"Saved alias"})}));
 } finally {vi.unstubAllGlobals();}
});
