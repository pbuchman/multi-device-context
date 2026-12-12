import { createHash } from "node:crypto";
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

describe("first iPad write admission", () => {
  const operation = (byte: number) => Buffer.alloc(32, byte).toString("base64url");
  const enroll = (n: number) => ({ name: "Fixture iPad", platform: "ios" as const, operationId: operation(n) });
  const marker = (id: string) => `internalIosWriteAdmissions/${id}`;
  const proof = (deviceId: string, credential: string, key: number) => ({ deviceId, credential, operationId: operation(key) });

  it("only creates eligibility within an explicitly admitted fresh iPad enrollment transaction", async () => {
    const { store, documents } = fixture();
    const historical = await store.enrollIos("owner", enroll(10));
    expect(documents.has(marker(historical.device.id))).toBe(false);
    expect(await store.enrollIos("owner", enroll(10), true)).toEqual(historical);
    expect(documents.has(marker(historical.device.id))).toBe(false);
    await expect(store.admitIosWrite("owner", proof(historical.device.id, historical.credential, 11))).rejects.toMatchObject({ statusCode: 409 });

    const current = await store.enrollIos("owner", enroll(12), true);
    expect(documents.get(marker(current.device.id))).toMatchObject({
      protocolVersion: 1, phase: "eligible", uid: "owner", deviceId: current.device.id, grantVersion: 1,
    });
    expect(current.freshWriteAdmission).toBe(true);
    const {device,credential} = current;
    expect(await store.enrollIos("owner", enroll(12), true)).toEqual({device,credential});
    expect(await store.enrollIos("owner", enroll(12))).toEqual({device,credential});
    expect(documents.get(marker(current.device.id))).toMatchObject({ phase: "eligible" });
    const android = await store.enroll("owner", { name: "Phone", platform: "android" });
    expect(documents.has(marker(android.device.id))).toBe(false);
    await expect(store.admitIosWrite("owner", proof(android.device.id, android.credential, 11))).rejects.toMatchObject({ statusCode: 403 });
  });

  it("admits exactly one contender and re-acknowledges the winning operation after a lost response", async () => {
    const { store, documents } = fixture();
    const { device, credential } = await store.enrollIos("owner", enroll(13), true);
    const before = new Map(documents);
    const accepted = proof(device.id, credential, 14), losing = proof(device.id, credential, 15);
    const [winner, loser] = await Promise.allSettled([
      store.admitIosWrite("owner", accepted), store.admitIosWrite("owner", losing),
    ]);
    expect(winner?.status).toBe("fulfilled");
    expect(loser).toMatchObject({ status: "rejected", reason: { statusCode: 409 } });
    const grant = await store.admitIosWrite("owner", accepted);
    expect(winner).toEqual({ status: "fulfilled", value: grant });
    expect(grant).toEqual({ protocolVersion: 1, admissionId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(documents.size).toBe(before.size);
    for (const [path, data] of before) {
      if (path !== marker(device.id)) expect(documents.get(path)).toEqual(data);
    }
    const committed = documents.get(marker(device.id));
    expect(committed).toMatchObject({ phase: "consumed", admissionId: grant.admissionId });
    expect(JSON.stringify([...documents])).not.toContain(credential);
    expect(JSON.stringify([...documents])).not.toContain(accepted.operationId);
    expect(JSON.stringify([...documents])).not.toContain(losing.operationId);
  });

  it("denies missing/malformed, other-owner, rotated, and changed/revoked live grant evidence", async () => {
    const { store, documents } = fixture();
    const { device, credential } = await store.enrollIos("owner", enroll(16), true);
    const path = `users/owner/devices/${device.id}`, privatePath = `internalDeviceCredentials/${device.id}`;
    const initial = documents.get(path)!;
    const eligible = documents.get(marker(device.id))!;
    const secret = documents.get(privatePath)!;
    const request = proof(device.id, credential, 17);
    await expect(store.admitIosWrite("other", request)).rejects.toMatchObject({ statusCode: 403 });
    await expect(store.admitIosWrite("owner", {...request, credential: operation(99)})).rejects.toMatchObject({ statusCode: 403 });
    documents.set(marker(device.id), { ...eligible, unused: "unknown marker field" });
    await expect(store.admitIosWrite("owner", request)).rejects.toMatchObject({ statusCode: 409 });
    documents.set(marker(device.id), { ...eligible, grantVersion: 3 });
    documents.set(path, { ...initial, version: 3 });
    await expect(store.admitIosWrite("owner", request)).rejects.toMatchObject({ statusCode: 409 });
    documents.set(marker(device.id), eligible);

    for (const changed of [{ mode: "all", version: 1 }, { mode: "own", version: 3 }, { platform: "desktop" }]) {
      documents.set(path, {...initial, ...changed});
      await expect(store.admitIosWrite("owner", request)).rejects.toMatchObject({ statusCode: 403 });
      expect(documents.get(marker(device.id))).toEqual(eligible);
    }
    documents.set(path, initial);
    await expect(store.rename({ uid: "owner", deviceId: device.id }, { name: "Denied self-rename" })).rejects.toMatchObject({ statusCode: 403 });
    documents.set(path, { ...initial, name: "Passkey-renamed iPad" });
    const admitted = await store.admitIosWrite("owner", request);
    expect(admitted.protocolVersion).toBe(1);

    documents.set(path,{...initial,mode:"own",version:2});
    await expect(store.admitIosWrite("owner",request)).rejects.toMatchObject({statusCode:403});
    documents.set(path,initial);
    const rotated = operation(88);
    documents.set(privatePath,{...secret,digest:createHash("sha256").update(rotated).digest("hex")});
    await expect(store.admitIosWrite("owner",request)).rejects.toMatchObject({statusCode:403});
    await expect(store.admitIosWrite("owner",{...request,credential:rotated})).rejects.toMatchObject({statusCode:403});
    documents.set(privatePath,secret);
    documents.delete(path);
    await expect(store.admitIosWrite("owner",request)).rejects.toMatchObject({statusCode:403});
    expect(documents.get(marker(device.id))).toMatchObject({phase:"consumed",admissionId:admitted.admissionId});
    await expect(store.enrollIos("owner",enroll(16),true)).rejects.toMatchObject({statusCode:403});
    expect(documents.has(path)).toBe(false);
  });

  it("returns fresh evidence to only one concurrent negotiated enrollment and not on replay", async () => {
    const { store, documents } = fixture();
    const [left,right] = await Promise.all([store.enrollIos("owner", enroll(23), true),store.enrollIos("owner", enroll(23), true)]);
    expect([left,right].filter(row => row.freshWriteAdmission === true)).toHaveLength(1);
    expect(right?.device).toEqual(left?.device);
    expect(documents.size).toBe(4);
  });

  it("reads only exact consumed admission, current proof and own iPad version without touching documents", async () => {
    const { store, documents } = fixture();
    const { device, credential } = await store.enrollIos("owner", enroll(24), true);
    const path = `users/owner/devices/${device.id}`, privatePath = `internalDeviceCredentials/${device.id}`;
    const initial = documents.get(path)!;
    const secret = documents.get(privatePath)!;
    const interim = {deviceId:device.id,credential,admissionId:"abcdef00-0000-4000-8000-000000000022"};
    await expect(store.statusIosWrite("owner",interim)).rejects.toMatchObject({statusCode:403});
    const {admissionId}=await store.admitIosWrite("owner",proof(device.id,credential,25));
    const input={deviceId:device.id,credential,admissionId};
    const stored = documents.get(marker(device.id))!;
    const before = [...documents];
    await expect(store.statusIosWrite("owner",input)).resolves.toEqual({protocolVersion:1,grantVersion:1});
    await expect(store.statusIosWrite("other",input)).rejects.toMatchObject({statusCode:403});
    await expect(store.statusIosWrite("owner",interim)).rejects.toMatchObject({statusCode:403});
    await expect(store.statusIosWrite("owner",{...input,credential:operation(97)})).rejects.toMatchObject({statusCode:403});
    expect([...documents]).toEqual(before);
    for (const changed of [{ mode:"all",version:2 },{ mode:"own",version:3 },{ platform:"desktop" }]) {
      documents.set(path,{...initial,...changed});
      await expect(store.statusIosWrite("owner",input)).rejects.toMatchObject({statusCode:403});
    }
    documents.set(path,{...initial,name:"Renamed"});
    await expect(store.statusIosWrite("owner",input)).resolves.toEqual({protocolVersion:1,grantVersion:1});
    const rotated = operation(76);
    documents.set(privatePath,{...secret,digest:createHash("sha256").update(rotated).digest("hex")});
    await expect(store.statusIosWrite("owner",input)).rejects.toMatchObject({statusCode:403});
    await expect(store.statusIosWrite("owner",{...input,credential:rotated})).rejects.toMatchObject({statusCode:403});
    documents.set(privatePath,secret);
    documents.delete(marker(device.id));
    await expect(store.statusIosWrite("owner",input)).rejects.toMatchObject({statusCode:403});
    documents.set(marker(device.id),{...stored,grantVersion:2});
    await expect(store.statusIosWrite("owner",input)).rejects.toMatchObject({statusCode:403});
    documents.set(marker(device.id),stored);
    documents.delete(path);
    await expect(store.statusIosWrite("owner",input)).rejects.toMatchObject({statusCode:403});
    expect(documents.get(marker(device.id))).toEqual(stored);
  });

  it("fails closed on transport loss rather than reclassifying the installation", async () => {
    const db = { doc: () => ({}), runTransaction: async () => { throw new Error("synthetic transport"); } };
    const store = new DeviceAccessStore(db as never, {} as never);
    await expect(store.admitIosWrite("owner", proof("00000000-0000-4000-8000-000000000001", operation(3), 4)))
      .rejects.toMatchObject({ statusCode: 503 });
  });
});
