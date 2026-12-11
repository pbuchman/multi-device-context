import { createHash, randomBytes, randomUUID } from "node:crypto";
import { attachmentPath } from "@mdc/contracts";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { getAuth } from "firebase-admin/auth";
import { beforeAll, afterAll, expect, it } from "vitest";
import { iosPilotMarkerPath, iosPilotSlotPath } from "./ios-pilot.js";
import { DeviceAccessStore } from "./device-access.js";
import { AttachmentStore } from "./attachments.js";
import { FirebaseBackend } from "./firebase.js";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { ContextOriginsStore } from "./context-origins.js";
import { buildServer, type BuildServerOptions } from "./server.js";
emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
emulatorAddress(process.env.FIREBASE_STORAGE_EMULATOR_HOST);
const app = initializeApp({ projectId: "demo-mdc", storageBucket: "demo-mdc.appspot.com" }, "device-streaming-integration");
const db = getFirestore(app), bucket = getStorage(app).bucket();
const uid = "device-streaming-owner", deviceId = randomUUID(), ipadId = randomUUID(), peerId = randomUUID();
const backend = new FirebaseBackend({ firestore: db, bucket, auth: getAuth(app) });
const pilotTokens = new Map<string, { mdcDeviceId: string; mdcIosPilotEpoch: string }>();
const devices = new DeviceAccessStore(db, { verifyIdToken: async (token: string) => {
  const pilot = pilotTokens.get(token);
  if (pilot) return { uid, ...pilot };
  const claimed = new Map([["firebase",deviceId],["synthetic-ipad",ipadId],["synthetic-peer",peerId]]).get(token);
  if (!claimed) throw new Error();
  return { uid, mdcDeviceId: claimed };
} } as never);
const serverOptions: BuildServerOptions = {
  publicConfig: { appOrigin: "https://app.example.test", auth0: { domain: "login.example.test", audience: "api", webClientId: "web", nativeClientId: "native", connection: "google-oauth2" as const }, firebase: { apiKey: "public", authDomain: "demo-mdc.firebaseapp.com", projectId: "demo-mdc", storageBucket: "demo-mdc.appspot.com" }, limits: { maxTextBytes: 262144, maxAttachmentBytes: 104857600 }, bridgeVersion: 1 as const },
  verifier: async () => { throw new Error(); },
  iosAuth: { allowedOwners:new Set([uid]), publicConfig:{auth0:{domain:"login.example.test",audience:"api",clientId:"ios",connection:"google-oauth2" as const},redirectUri:"com.multidevicecontext.ipad://login.example.test/ios/com.multidevicecontext.ipad/callback"} },
  iosVerifier: async () => { throw new Error(); },
  backend, devices, attachments: new AttachmentStore(db, bucket, backend), contextOrigins: new ContextOriginsStore(db),
};
const server = buildServer(serverOptions);
beforeAll(async () => {
  await db.recursiveDelete(db.doc(`users/${uid}`));
  await db.doc(`users/${uid}/devices/${deviceId}`).set({ name: "Phone", platform: "android", mode: "own", version: 1, createdAt: 1, updatedAt: 1 });
});
afterAll(async () => { await server.close(); await db.recursiveDelete(db.doc(`users/${uid}`)); await bucket.deleteFiles({ prefix: `users/${uid}/` }); await deleteApp(app); });
it.each([
  ["text/plain", Buffer.from("Zażółć gęślą jaźń\n", "utf8")],
  ["image/png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6gAAAABJRU5ErkJggg==", "base64")],
])("round-trips %s through actual app streaming routes, preserving bytes and stored MIME", async (contentType, bytes) => {
  const contextId = randomUUID(), itemId = randomUUID(), parent = db.doc(`users/${uid}/contexts/${contextId}`);
  await parent.set({ title: "Synthetic", originDeviceId: deviceId, deleting: false, firstItemId: itemId, ready: false });
  await parent.collection("items").doc(itemId).set({ content: { kind: "attachment", name: "test-file", contentType, size: bytes.length }, deleting: false, ready: false });
  const url = `/api/contexts/${contextId}/items/${itemId}/content`, headers = { authorization: "Bearer firebase" };
  expect((await server.inject({ method: "PUT", url, headers: { ...headers, "content-type": "application/octet-stream" }, payload: bytes })).statusCode).toBe(204);
  const response = await server.inject({ url, headers });
  expect(response.statusCode).toBe(200); expect(response.rawPayload).toEqual(bytes);
  expect(response.headers["content-type"]).toBe(contentType);
  expect(response.headers["content-disposition"]).toMatch(/^attachment;/);
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
  await db.doc(`users/${uid}/devices/${deviceId}`).update({ mode: "all" });
  await parent.update({ originDeviceId: randomUUID() });
  expect((await server.inject({ url, headers })).statusCode).toBe(200);
  await db.doc(`users/${uid}/devices/${deviceId}`).update({ mode: "own" });
  expect((await server.inject({ url, headers })).statusCode).toBe(404);
});

it("denies iPad uploads and revokes only the removed iPad installation from the Storage-backed attachment API", async () => {
  const ipadGrant=db.doc(`users/${uid}/devices/${ipadId}`), peerGrant=db.doc(`users/${uid}/devices/${peerId}`);
  const common={version:1,createdAt:1,updatedAt:1};
  await ipadGrant.set({...common,name:"Synthetic iPad",platform:"ios",mode:"own"});
  await peerGrant.set({...common,name:"Synthetic peer",platform:"desktop",mode:"all"});
  const peerBefore=(await peerGrant.get()).data();
  const contextId=randomUUID(), itemId=randomUUID();
  const parent=db.doc(`users/${uid}/contexts/${contextId}`);
  const bytes=Buffer.from("Synthetic installation-scoped attachment");
  await parent.set({title:"Synthetic",originDeviceId:ipadId,deleting:false,firstItemId:itemId,ready:false});
  await parent.collection("items").doc(itemId).set({content:{kind:"attachment",name:"synthetic",contentType:"text/plain",size:bytes.length},deleting:false,ready:false});
  const url=`/api/contexts/${contextId}/items/${itemId}/content`;
  const ipad={authorization:"Bearer synthetic-ipad"}, peer={authorization:"Bearer synthetic-peer"};
  const object = bucket.file(attachmentPath(uid, contextId, itemId));
  expect((await object.exists())[0]).toBe(false);
  expect((await server.inject({method:"PUT",url,headers:{...ipad,"content-type":"application/octet-stream"},payload:bytes})).statusCode).toBe(403);
  expect((await object.exists())[0]).toBe(false);
  expect((await server.inject({url,headers:ipad})).statusCode).toBe(409);
  expect((await server.inject({method:"PUT",url,headers:{...peer,"content-type":"application/octet-stream"},payload:bytes})).statusCode).toBe(204);
  const initial=await server.inject({url,headers:ipad});
  expect(initial.statusCode).toBe(200);
  expect(initial.rawPayload).toEqual(bytes);
  await ipadGrant.delete();
  expect((await server.inject({url,headers:ipad})).statusCode).toBe(401);
  const unaffected=await server.inject({url,headers:peer});
  expect(unaffected.statusCode).toBe(200);
  expect(unaffected.rawPayload).toEqual(bytes);
  expect((await peerGrant.get()).data()).toEqual(peerBefore);
});

it("cannot allocate palette metadata when the iPad has a visible context", async () => {
  const account = db.doc(`internalContextOriginAccounts/${uid}`);
  const allocation = account.collection("origins").doc(ipadId);
  const contextId = randomUUID();
  await db.doc(`users/${uid}/devices/${ipadId}`).set({ name: "Synthetic iPad", platform: "ios", mode: "own", version: 1, createdAt: 1, updatedAt: 1 });
  await db.doc(`users/${uid}/devices/${peerId}`).set({ name: "Synthetic peer", platform: "desktop", mode: "all", version: 1, createdAt: 1, updatedAt: 1 });
  await db.doc(`users/${uid}/contexts/${contextId}`).set({ title: "Synthetic", originDeviceId: ipadId, deleting: false });
  try {
    expect((await account.get()).exists).toBe(false);
    expect((await allocation.get()).exists).toBe(false);
    const request = { method: "POST" as const, url: "/api/context-origins", payload: { contextIds: [contextId] } };
    const ios = await server.inject({ ...request, headers: { authorization: "Bearer synthetic-ipad" } });
    expect({ status: ios.statusCode, account: (await account.get()).exists, allocation: (await allocation.get()).exists })
      .toEqual({ status: 403, account: false, allocation: false });
    const legacy = await server.inject({ ...request, headers: { authorization: "Bearer synthetic-peer" } });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toMatchObject({ records: [{ id: ipadId, name: "Synthetic iPad" }] });
    expect((await account.get()).exists).toBe(true);
    expect((await allocation.get()).exists).toBe(true);
  } finally { await db.recursiveDelete(account); }
});

it("binds exactly one pilot enrollment, never grants all, and fences issued tokens and streaming at retirement", async () => {
  const markerPaths: string[] = [];
  const pilotServer = buildServer({
    ...serverOptions,
    iosAuth: { ...serverOptions.iosAuth!, readonlyPilotOwner: uid },
    iosWriteAdmissionTestOwners: new Set([uid]),
    settings: { get: async () => { throw new Error("pilot must not see account settings"); }, set: async () => { throw new Error(); } },
    iosVerifier: async token => { if (token !== "synthetic-pilot-oidc") throw new Error();
      return { uid, subject: "google-oauth2|synthetic", azp: "ios" }; },
    backend: { ...backend, checkReady: () => backend.checkReady(), close: async () => {},
      createCustomToken: async (owner, id, epoch) => {
        if (owner !== uid || !epoch) throw new Error();
        const token = randomUUID(); pilotTokens.set(token, { mdcDeviceId: id, mdcIosPilotEpoch: epoch });
        return token;
      }, completeUpload: backend.completeUpload.bind(backend), deleteContext: backend.deleteContext.bind(backend), deleteItem: backend.deleteItem.bind(backend) },
  });
  const auth = { authorization: "Bearer synthetic-pilot-oidc", "x-mdc-ios-write-protocol": "3" };
  const enrollment = { method: "POST" as const, url: "/api/devices/enroll", headers: auth,
    payload: { name: "Synthetic own pilot", platform: "ios" as const, operationId: randomBytes(32).toString("base64url") } };
  const session = (deviceId: string, credential: string) => pilotServer.inject({ method: "POST", url: "/api/session", headers: auth, payload: { deviceId, credential } });
  try {
    const enrolled = await pilotServer.inject(enrollment);
    expect(enrolled.statusCode).toBe(201);
    const { device, credential } = enrolled.json();
    markerPaths.push(iosPilotMarkerPath(device.id), "internalDeviceCredentials/" + device.id);
    expect(device).toMatchObject({ platform: "ios", mode: "own" });
    expect(enrolled.json()).not.toHaveProperty("freshEnrollment");
    expect((await pilotServer.inject(enrollment)).json()).toEqual(enrolled.json());
    const replacement = { ...enrollment, payload: { ...enrollment.payload, operationId: randomBytes(32).toString("base64url") } };
    expect((await pilotServer.inject(replacement)).statusCode).toBe(403);
    expect((await pilotServer.inject({ method: "POST", url: "/api/device/ios-write-admission", headers: auth, payload: {} })).statusCode).toBe(404);

    const legacy = await devices.enrollIos(uid, { ...enrollment.payload, operationId: randomBytes(32).toString("base64url") });
    markerPaths.push("internalDeviceCredentials/" + legacy.device.id);
    expect((await session(legacy.device.id, legacy.credential)).statusCode).toBe(403);
    await expect(devices.exchange(uid, device.id, credential, true)).rejects.toMatchObject({ statusCode: 403 });
    const connected = await session(device.id, credential);
    expect(connected.statusCode).toBe(200);
    const token = connected.json().customToken;
    const grant = pilotTokens.get(token)!;
    const issuedTokens = pilotTokens.size;
    const signed = { authorization: "Bearer " + token };
    const grantRef = db.doc(`users/${uid}/devices/${device.id}`);
    const contextId = randomUUID(), itemId = randomUUID(), foreignContext = randomUUID();
    const contextRef = (id: string) => db.doc(`users/${uid}/contexts/${id}`);
    const bytes = Buffer.from("synthetic private pilot attachment");
    await contextRef(contextId).set({ originDeviceId: device.id, deleting: false });
    await contextRef(foreignContext).set({ originDeviceId: legacy.device.id, deleting: false });
    await contextRef(contextId).collection("items").doc(itemId).set({
      content: { kind: "attachment", name: "fixture", contentType: "text/plain", size: bytes.length }, ready: true, deleting: false,
    });
    await bucket.file(attachmentPath(uid, contextId, itemId)).save(bytes);
    const url = (id: string) => `/api/contexts/${id}/items/${itemId}/content`;
    expect((await pilotServer.inject({ url: "/api/settings", headers: signed })).statusCode).toBe(403);
    expect((await pilotServer.inject({ url: "/api/device", headers: signed })).json()).toMatchObject({ id: device.id, mode: "own" });
    expect((await pilotServer.inject({ url: url(contextId), headers: signed })).rawPayload).toEqual(bytes);
    expect((await pilotServer.inject({ url: url(foreignContext), headers: signed })).statusCode).toBe(404);

    await grantRef.update({ mode: "all" });
    expect((await pilotServer.inject({ url: url(contextId), headers: signed })).statusCode).toBe(401);
    expect((await session(device.id, credential)).statusCode).toBe(403);
    await grantRef.update({ mode: "own" });
    const alreadyAuthenticated = { uid, deviceId: device.id, iosPilotEpoch: grant.mdcIosPilotEpoch };
    const slotRef = db.doc(iosPilotSlotPath(uid));
    const exactSlot = (await slotRef.get()).data()!;
    await slotRef.set({ deviceId: device.id, epoch: randomUUID() });
    expect((await pilotServer.inject({ url: url(contextId), headers: signed })).statusCode).toBe(401);
    expect((await pilotServer.inject({ url: "/api/device", headers: signed })).statusCode).toBe(401);
    await expect(serverOptions.attachments!.download(uid, contextId, itemId, alreadyAuthenticated)).rejects.toMatchObject({ statusCode: 401 });
    await slotRef.delete();
    expect((await pilotServer.inject({ url: url(contextId), headers: signed })).statusCode).toBe(401);
    await expect(devices.enrollIosPilot(uid, replacement.payload)).rejects.toMatchObject({ statusCode: 403 });
    await expect(devices.retireIosPilot(uid, device.id, randomUUID())).rejects.toMatchObject({ statusCode: 403 });
    await devices.retireIosPilot(uid, device.id, grant.mdcIosPilotEpoch);
    await devices.retireIosPilot(uid, device.id, grant.mdcIosPilotEpoch);
    expect((await slotRef.get()).exists).toBe(false);
    await slotRef.set(exactSlot); // correcting the slot is not reauthorization.
    expect((await pilotServer.inject({ url: url(contextId), headers: signed })).statusCode).toBe(401);
    await expect(serverOptions.attachments!.download(uid, contextId, itemId, alreadyAuthenticated)).rejects.toMatchObject({ statusCode: 401 });
    expect((await session(device.id, credential)).statusCode).toBe(403);
    expect((await pilotServer.inject(enrollment)).statusCode).toBe(403);
    expect((await pilotServer.inject(replacement)).statusCode).toBe(403);
    await db.doc(iosPilotMarkerPath(device.id)).delete();
    expect((await pilotServer.inject({ url: url(contextId), headers: signed })).statusCode).toBe(401);
    expect((await session(device.id, credential)).statusCode).toBe(403);
    expect(pilotTokens.size).toBe(issuedTokens); // denied proofs did not reach signing
    expect((await server.inject({ url: url(contextId), headers: { authorization: "Bearer synthetic-peer" } })).rawPayload).toEqual(bytes);
  } finally {
    await pilotServer.close();
    for (const path of [...markerPaths, iosPilotSlotPath(uid)]) await db.doc(path).delete();
  }
});

it("atomically reserves only one pilot slot under concurrent fresh enrollment", async () => {
  const raceOwner = uid + "-race";
  const inputs = [0, 1].map(() => ({ name: "Synthetic race", platform: "ios" as const, operationId: randomBytes(32).toString("base64url") }));
  try {
    const attempts = await Promise.allSettled(inputs.map(input => devices.enrollIosPilot(raceOwner, input)));
    expect(attempts.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const stored = await db.collection(`users/${raceOwner}/devices`).get();
    expect(stored.size).toBe(1);
    expect((await db.doc(iosPilotSlotPath(raceOwner)).get()).data()?.deviceId).toBe(stored.docs[0]?.id);
  } finally {
    const stored = await db.collection(`users/${raceOwner}/devices`).get();
    for (const device of stored.docs) await Promise.all([
      db.doc(iosPilotMarkerPath(device.id)).delete(), db.doc("internalDeviceCredentials/" + device.id).delete(),
    ]);
    await Promise.all([
      ...inputs.map(input => db.doc("internalIosEnrollments/" + createHash("sha256").update(input.operationId).digest("hex")).delete()),
      db.doc(iosPilotSlotPath(raceOwner)).delete(), db.recursiveDelete(db.doc("users/" + raceOwner)),
    ]);
  }
});
