import { randomUUID } from "node:crypto";
import { attachmentPath } from "@mdc/contracts";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { getAuth } from "firebase-admin/auth";
import { beforeAll, afterAll, expect, it } from "vitest";
import { DeviceAccessStore } from "./device-access.js";
import { AttachmentStore } from "./attachments.js";
import { FirebaseBackend } from "./firebase.js";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { ContextOriginsStore } from "./context-origins.js";
import { buildServer } from "./server.js";
emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
emulatorAddress(process.env.FIREBASE_STORAGE_EMULATOR_HOST);
const app = initializeApp({ projectId: "demo-mdc", storageBucket: "demo-mdc.appspot.com" }, "device-streaming-integration");
const db = getFirestore(app), bucket = getStorage(app).bucket();
const uid = "device-streaming-owner", deviceId = randomUUID(), ipadId = randomUUID(), peerId = randomUUID();
const backend = new FirebaseBackend({ firestore: db, bucket, auth: getAuth(app) });
const devices = new DeviceAccessStore(db, { verifyIdToken: async (token: string) => {
  const claimed = new Map([["firebase",deviceId],["synthetic-ipad",ipadId],["synthetic-peer",peerId]]).get(token);
  if (!claimed) throw new Error();
  return { uid, mdcDeviceId: claimed };
} } as never);
const server = buildServer({
  publicConfig: { appOrigin: "https://app.example.test", auth0: { domain: "login.example.test", audience: "api", webClientId: "web", nativeClientId: "native", connection: "google-oauth2" }, firebase: { apiKey: "public", authDomain: "demo-mdc.firebaseapp.com", projectId: "demo-mdc", storageBucket: "demo-mdc.appspot.com" }, limits: { maxTextBytes: 262144, maxAttachmentBytes: 104857600 }, bridgeVersion: 1 },
  verifier: async () => { throw new Error(); },
  iosAuth: { allowedOwners:new Set([uid]), publicConfig:{auth0:{domain:"login.example.test",audience:"api",clientId:"ios",connection:"google-oauth2"},redirectUri:"com.multidevicecontext.ipad://login.example.test/ios/com.multidevicecontext.ipad/callback"} },
  iosVerifier: async () => { throw new Error(); },
  backend, devices, attachments: new AttachmentStore(db, bucket, backend), contextOrigins: new ContextOriginsStore(db),
});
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
