import { describe, expect, it, vi } from "vitest";
import { DeviceAccessStore } from "./device-access.js";

function fixture() {
  const documents = new Map<string, Record<string, unknown>>();
  let transactionTail: Promise<unknown> = Promise.resolve();
  const db = {
    doc(path: string) {
      return { path, id: path.split("/").at(-1), get: async () => ({ exists: documents.has(path), data: () => documents.get(path) }),
        create: async (data: Record<string, unknown>) => { if (documents.has(path)) throw new Error("exists"); documents.set(path, data); } };
    },
    runTransaction<T>(operation: (tx: unknown) => Promise<T>) {
      const run = transactionTail.catch(() => {}).then(async () => {
        const writes: (() => void)[] = [];
        const result = await operation({ get: (ref: { get(): unknown }) => ref.get(), create: (ref: { path: string }, data: Record<string, unknown>) => writes.push(() => { if (documents.has(ref.path)) throw new Error("exists"); documents.set(ref.path, data); }), update: (ref: { path: string }, data: Record<string, unknown>) => writes.push(() => documents.set(ref.path, { ...documents.get(ref.path), ...data })) });
        writes.forEach(write => write()); return result;
      });
      transactionTail = run;
      return run;
    },
  };
  let claims: Record<string, unknown> = { uid: "owner" };
  const auth = { verifyIdToken: vi.fn(async (token: string) => { if (token !== "firebase") throw new Error("token"); return claims; }) };
  const store = new DeviceAccessStore(db as never, auth as never);
  return { store, documents, auth, claims: (value: Record<string, unknown>) => { claims = value; } };
}

describe("registered installation access", () => {
  it("persists trimmed aliases across exchange while preserving grants and credential material", async () => {
    const f = fixture(); const { device, credential } = await f.store.enroll("owner", { name: "Phone", platform: "android" });
    const path = `users/owner/devices/${device.id}`;
    f.documents.set(path, { ...f.documents.get(path), mode: "all", version: 9 });
    const before = f.documents.get(path)!; const credentials = f.documents.get(`internalDeviceCredentials/${device.id}`);
    const renamed = await f.store.rename({ uid: "owner", deviceId: device.id }, { name: "  Łódź MacBook  " });
    expect(renamed).toMatchObject({ id: device.id, name: "Łódź MacBook", mode: "all", version: 9, createdAt: device.createdAt });
    expect(f.documents.get(path)).toEqual({ ...before, name: "Łódź MacBook", updatedAt: expect.anything() });
    expect(f.documents.get(`internalDeviceCredentials/${device.id}`)).toEqual(credentials);
    expect(await f.store.exchange("owner", device.id, credential)).toEqual(renamed);
  });

  it("renames own-only devices without elevation and rejects missing or other-owner identities", async () => {
    const f = fixture(); const { device } = await f.store.enroll("owner", { name: "Phone", platform: "android" });
    expect(await f.store.rename({ uid: "owner", deviceId: device.id }, { name: "Radio" })).toMatchObject({ name: "Radio", mode: "own", version: 1 });
    await expect(f.store.rename({ uid: "other", deviceId: device.id }, { name: "Stolen" })).rejects.toMatchObject({ statusCode: 401 });
    f.documents.delete(`users/owner/devices/${device.id}`);
    await expect(f.store.rename({ uid: "owner", deviceId: device.id }, { name: "Missing" })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects malformed rename metadata before mutating a device", async () => {
    const f = fixture(); const { device } = await f.store.enroll("owner", { name: "Phone", platform: "android" });
    for (const input of [{ name: " " }, { name: "x".repeat(81) }, { name: "Phone", mode: "all" }]) {
      await expect(f.store.rename({ uid: "owner", deviceId: device.id }, input)).rejects.toThrow();
    }
    expect(f.documents.get(`users/owner/devices/${device.id}`)).toMatchObject({ name: "Phone", mode: "own", version: 1 });
  });
  it("enrolls with server ID and own-only access; stores no raw credential", async () => {
    const f = fixture(); const result = await f.store.enroll("owner", { name: "Radio", platform: "android" });
    expect(result.device).toMatchObject({ name: "Radio", mode: "own", version: 1 });
    expect(result.device.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify([...f.documents])).not.toContain(result.credential);
    expect(await f.store.exchange("owner", result.device.id, result.credential)).toEqual(result.device);
    await expect(f.store.exchange("other", result.device.id, result.credential)).rejects.toMatchObject({ statusCode: 401 });
    await expect(f.store.exchange("owner", result.device.id, "a".repeat(43))).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects legacy/user-only and forged installation tokens and reads the current grant on every request", async () => {
    const f = fixture(); const { device } = await f.store.enroll("owner", { name: "Phone", platform: "android" });
    await expect(f.store.authenticate("firebase")).rejects.toMatchObject({ statusCode: 401 });
    f.claims({ uid: "owner", mdcDeviceId: device.id });
    expect((await f.store.authenticate("firebase")).device.mode).toBe("own");
    const path = `users/owner/devices/${device.id}`;
    f.documents.set(path, { ...f.documents.get(path), mode: "all", version: 2 });
    expect((await f.store.authenticate("firebase")).device.mode).toBe("all");
    f.documents.set(path, { ...f.documents.get(path), mode: "own", version: 3 });
    expect((await f.store.authenticate("firebase")).device.mode).toBe("own");
    f.claims({ uid: "other", mdcDeviceId: device.id });
    await expect(f.store.authenticate("firebase")).rejects.toMatchObject({ statusCode: 401 });
    await expect(f.store.authenticate("auth0")).rejects.toMatchObject({ statusCode: 401 });
  });
});

it("recovers a lost iPad enrollment response through concurrent replay without resetting authority", async () => {
  const {store, documents}=fixture();
  const input={name:"Fixture iPad",platform:"ios" as const,operationId:Buffer.alloc(32,13).toString("base64url")};
  const [lost,recovery]=await Promise.all([store.enrollIos("owner",input),store.enrollIos("owner",input)]);
  expect(recovery).toEqual(lost);
  expect(lost.device).toMatchObject({platform:"ios",mode:"own",version:1});
  expect(documents.size).toBe(3);
  const bytes=JSON.stringify([...documents]);
  expect(bytes).not.toContain(input.operationId); expect(bytes).not.toContain(lost.credential);
  await expect(store.enrollIos("other",input)).rejects.toMatchObject({statusCode:403});
  await expect(store.enrollIos("owner",{...input,name:"Different operation intent"})).rejects.toMatchObject({statusCode:403});
  await expect(store.exchange("other",lost.device.id,lost.credential,true)).rejects.toMatchObject({statusCode:401});
  const path=`users/owner/devices/${lost.device.id}`;
  documents.set(path,{...documents.get(path),name:"Renamed",mode:"all",version:9});
  await expect(store.enrollIos("owner",input)).resolves.toMatchObject({credential:lost.credential,device:{id:lost.device.id,name:"Renamed",mode:"all",version:9}});
  documents.delete(path);
  await expect(store.enrollIos("owner",input)).rejects.toMatchObject({statusCode:403});
  await expect(store.exchange("owner",lost.device.id,lost.credential,true)).rejects.toMatchObject({statusCode:401});
  expect(documents.size).toBe(2);
});

it("classifies native Firestore transport failure as retryable instead of revoked proof", async () => {
  const db={doc:()=>({get:async()=>{throw new Error("synthetic transport");}}),runTransaction:async()=>{throw new Error("synthetic dependency");}};
  const store=new DeviceAccessStore(db as never,{} as never);
  const input={name:"Fixture iPad",platform:"ios" as const,operationId:Buffer.alloc(32,13).toString("base64url")};
  await expect(store.enrollIos("owner",input)).rejects.toMatchObject({statusCode:503});
  await expect(store.exchange("owner","00000000-0000-4000-8000-000000000001","a".repeat(43),true)).rejects.toMatchObject({statusCode:503});
  await expect(store.exchange("owner","00000000-0000-4000-8000-000000000001","a".repeat(43))).rejects.toThrow("synthetic transport");
});
