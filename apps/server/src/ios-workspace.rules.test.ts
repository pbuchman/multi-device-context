import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDocFromServer, serverTimestamp, setDoc, updateDoc, writeBatch } from "firebase/firestore";
import { deleteApp, initializeApp } from "firebase-admin/app";
import type { Auth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { afterAll, beforeAll, expect, it } from "vitest";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { FirestoreAccessAdministration } from "./access.js";
import { AttachmentStore } from "./attachments.js";
import { DeviceAccessStore, deviceIdentity } from "./device-access.js";
import { FirebaseBackend } from "./firebase.js";
import { IOS_WORKSPACE_APPROVAL_PATH, IOS_WORKSPACE_HEADER, iosWorkspaceInstallationPath, setIosWorkspaceApproval } from "./ios-workspace.js";
import { buildServer } from "./server.js";
import { AccountSettings } from "./settings.js";
import { VoiceStore } from "./voice-store.js";
import { dictionaryRef, voiceCollection, voiceRefs } from "./voice-data.js";

const firestore = emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
emulatorAddress(process.env.FIREBASE_STORAGE_EMULATOR_HOST);
const projectId = "demo-mdc";
const storageBucket = "demo-mdc.appspot.com";
const admin = initializeApp({ projectId, storageBucket }, "ios-workspace-integration");
const db = getFirestore(admin), bucket = getStorage(admin).bucket();
const owner = randomBytes(32).toString("base64url"), pilotOwner = randomBytes(32).toString("base64url");
const origin = "https://app.example.test";
const config = {
  appOrigin: origin,
  auth0: { domain: "login.example.test", audience: "api", webClientId: "web", nativeClientId: "native", connection: "google-oauth2" as const },
  firebase: { apiKey: "fixture", authDomain: "demo-mdc.firebaseapp.com", projectId, storageBucket },
  limits: { maxTextBytes: 262144, maxAttachmentBytes: 104857600 }, bridgeVersion: 1 as const,
} as const;
type Claims = { mdcDeviceId: string; mdcIosPilotEpoch?: string; mdcIosWorkspaceEpoch?: string };
const tokens = new Map<string, { uid: string } & Claims>();
const auth = {
  createCustomToken: async (uid: string, claims: Claims) => {
    const token = randomUUID();
    tokens.set(token, { uid, ...claims });
    return token;
  },
  verifyIdToken: async (token: string) => {
    const claims = tokens.get(token);
    if (!claims) throw new Error("Unrecognized fixture token");
    return claims;
  },
} as unknown as Auth;
const backend = new FirebaseBackend({ firestore: db, bucket, auth });
const devices = new DeviceAccessStore(db, auth);
const voice = new VoiceStore(db, bucket);
const createServer = (pilot: boolean) => buildServer({
  publicConfig: config, backend, devices, voice,
  verifier: async () => { throw new Error("Expected iOS credentials"); },
  iosAuth: { allowedOwners: new Set([owner, pilotOwner]), ...(pilot ? { readonlyPilotOwner: pilotOwner } : {}),
    publicConfig: { auth0: { domain: config.auth0.domain, audience: "api", clientId: "ios", connection: "google-oauth2" },
      redirectUri: "com.multidevicecontext.ipad://login.example.test/ios/com.multidevicecontext.ipad/callback" } },
  iosVerifier: async token => {
    const uid = token === "workspace-owner" ? owner : token === "pilot-owner" ? pilotOwner : undefined;
    if (!uid) throw new Error("Unrecognized fixture identity");
    return { uid, subject: "synthetic", azp: "ios" };
  },
  attachments: new AttachmentStore(db, bucket, backend), settings: new AccountSettings(db),
});
const server = createServer(true);
const cleanup = new Set([IOS_WORKSPACE_APPROVAL_PATH]);
let rules: RulesTestEnvironment;

const authHeader = (token: string) => ({ authorization: `Bearer ${token}` });
async function enroll(oidc: string, operationId = randomBytes(32).toString("base64url")) {
  cleanup.add(`internalIosEnrollments/${createHash("sha256").update(operationId).digest("hex")}`);
  const response = await server.inject({ method: "POST", url: "/api/devices/enroll", headers: authHeader(oidc),
    payload: { name: "Fixture iPad", platform: "ios", operationId } });
  expect(response.statusCode).toBe(201);
  const { device, credential } = response.json<{ device: { id: string }; credential: string }>();
  cleanup.add(`internalDeviceCredentials/${device.id}`);
  return { deviceId: device.id, credential };
}
async function exchange(proof: Awaited<ReturnType<typeof enroll>>, negotiation = "1", oidc = "workspace-owner") {
  const response = await server.inject({ method: "POST", url: "/api/session",
    headers: { ...authHeader(oidc), ...(negotiation ? { [IOS_WORKSPACE_HEADER]: negotiation } : {}) }, payload: proof });
  expect(response.statusCode).toBe(200);
  const data = response.json<{ customToken: string; workspace?: true }>();
  const { uid, ...claims } = tokens.get(data.customToken)!;
  return { ...data, claims, client: rules.authenticatedContext(uid, claims).firestore() };
}

beforeAll(async () => {
  rules = await initializeTestEnvironment({ projectId, firestore: {
    ...firestore, rules: await readFile("infra/firestore.rules", "utf8"),
  } });
});
afterAll(async () => {
  await server.close();
  await Promise.all([...cleanup].map(path => db.doc(path).delete()));
  await Promise.all([owner, pilotOwner].map(uid => db.recursiveDelete(db.doc(`users/${uid}`))));
  for (const job of (await db.collection(voiceCollection).where("uid", "==", owner).get()).docs) await job.ref.delete();
  await dictionaryRef(db, owner).delete();
  await bucket.deleteFiles({ prefix: `users/${owner}/` });
  await rules?.cleanup();
  await deleteApp(admin);
});

it("grants the exact negotiated installation the product workspace and revokes older tokens in both data planes", async () => {
  const version = await server.inject({ url: "/api/ios/workspace-version" });
  expect(version.statusCode).toBe(200);
  expect(version.json()).toEqual({ version: 1 });
  const proof = await enroll("workspace-owner"), peer = await enroll("workspace-owner");
  const target = { uid: owner, deviceId: proof.deviceId };
  const sibling = { uid: owner, deviceId: peer.deviceId };
  cleanup.add(iosWorkspaceInstallationPath(proof.deviceId));
  const before = await exchange(proof);
  expect(before).not.toHaveProperty("workspace");
  expect(before.claims).not.toHaveProperty("mdcIosWorkspaceEpoch");
  await expect(setIosWorkspaceApproval(db, target, "status")).resolves.toBe("inactive");
  await expect(setIosWorkspaceApproval(db, { ...target, uid: pilotOwner }, "approve")).rejects.toThrow();
  await expect(setIosWorkspaceApproval(db, target, "approve")).resolves.toBe("approved");
  await expect(setIosWorkspaceApproval(db, sibling, "approve")).rejects.toThrow();
  await expect(setIosWorkspaceApproval(db, sibling, "revoke")).rejects.toThrow();
  expect((await exchange(peer)).workspace).toBeUndefined();
  const legacy = await exchange(proof, "");
  const unknown = await exchange(proof, "1, 1");
  expect(legacy.workspace).toBeUndefined();
  expect(unknown.workspace).toBeUndefined();

  const active = await exchange(proof);
  const headers = authHeader(active.customToken);
  expect(active.workspace).toBe(true);
  expect(active.claims.mdcIosWorkspaceEpoch).toBeDefined();
  await expect(setIosWorkspaceApproval(db, target, "approve")).resolves.toBe("approved");
  expect((await exchange(proof)).claims).toEqual(active.claims);
  await assertFails(getDocFromServer(doc(active.client, IOS_WORKSPACE_APPROVAL_PATH)));
  await assertFails(setDoc(doc(active.client, IOS_WORKSPACE_APPROVAL_PATH), { ...target, epoch: randomUUID() }));
  const wrongCredential = await server.inject({ method: "POST", url: "/api/session",
    headers: { ...authHeader("workspace-owner"), [IOS_WORKSPACE_HEADER]: "1" },
    payload: { deviceId: proof.deviceId, credential: peer.credential } });
  expect(wrongCredential.statusCode).toBe(403);

  const ownId = randomUUID(), peerId = randomUUID(), itemId = randomUUID(), fileId = randomUUID();
  const contextPath = (id: string) => `users/${owner}/contexts/${id}`;
  const own = doc(active.client, contextPath(ownId)), other = doc(active.client, contextPath(peerId));
  const record = (originDeviceId: string) => ({ title: "Fixture", originDeviceId, deleting: false,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  const itemRecord = { device: { id: proof.deviceId, name: "Fixture iPad" }, createdAt: serverTimestamp(), deleting: false };
  const batch = writeBatch(active.client);
  batch.set(own, record(proof.deviceId));
  batch.set(doc(active.client, `${own.path}/items/${itemId}`), {
    ...itemRecord, content: { kind: "text", text: "Workspace message" }, ready: true,
  });
  await assertSucceeds(batch.commit());
  await assertSucceeds(updateDoc(own, { title: "Renamed", updatedAt: serverTimestamp() }));
  await assertSucceeds(updateDoc(own, { pinnedAt: serverTimestamp() }));
  await db.doc(other.path).set({ ...record(peer.deviceId), createdAt: new Date(), updatedAt: new Date() });
  await assertFails(getDocFromServer(other));
  for (const old of [before, legacy, unknown]) {
    await assertFails(updateDoc(doc(old.client, own.path), { title: "Denied", updatedAt: serverTimestamp() }));
    expect((await server.inject({ method: "PATCH", url: "/api/device", headers: authHeader(old.customToken), payload: { name: "Denied" } })).statusCode).toBe(403);
  }
  const wrongInstallation = rules.authenticatedContext(owner, { ...active.claims, mdcDeviceId: peer.deviceId }).firestore();
  await assertFails(getDocFromServer(doc(wrongInstallation, other.path)));

  const bytes = Buffer.from("Fixture file");
  await assertSucceeds(setDoc(doc(active.client, `${own.path}/items/${fileId}`), {
    ...itemRecord, content: { kind: "attachment", name: "sample.bin", contentType: "application/octet-stream", size: bytes.length }, ready: false,
  }));
  const file = `/api/contexts/${ownId}/items/${fileId}/content`;
  expect((await server.inject({ method: "PUT", url: file, headers: { ...headers, "content-type": "application/octet-stream" }, payload: bytes })).statusCode).toBe(204);
  expect((await server.inject({ url: file, headers })).rawPayload).toEqual(bytes);

  const voiceId = randomUUID(), voiceItem = randomUUID();
  const recording = `/api/contexts/${voiceId}/voice-notes/${voiceItem}?new=1&durationMs=120`;
  expect((await server.inject({ method: "PUT", url: recording, headers: { ...headers, "content-type": "audio/mp4" }, payload: Buffer.from("Fixture recording") })).statusCode).toBe(201);
  expect((await voiceRefs(db, owner, voiceId, voiceItem).item.get()).get("durationMs")).toBe(120);
  const preferences = () => server.inject({ method: "PATCH", url: "/api/settings", headers, payload: { aiTitlesEnabled: true } });
  expect((await preferences()).statusCode).toBe(403);

  const passkey = new FirestoreAccessAdministration(db, { origin, webauthn: {
    generateAuthenticationOptions: async () => ({ challenge: randomUUID() }),
    verifyAuthenticationResponse: async () => ({ verified: true, authenticationInfo: { newCounter: 1 } }),
  } as never });
  await db.doc(`users/${owner}/accessSecurity/passkey`).set({ id: "fixture", publicKey: "AQI", counter: 0, revision: "fixture" });
  const changeMode = async (mode: "own" | "all", expectedVersion: number) => {
    const challenge = await passkey.challenge(owner, { action: "set-device-access", targetId: proof.deviceId, expectedVersion, mode }, 2);
    await expect(passkey.complete(owner, challenge.challengeId, {} as never, 2)).resolves.toMatchObject({ device: { mode, version: expectedVersion + 1 } });
  };
  await changeMode("all", 1);
  await assertSucceeds(getDocFromServer(other));
  await assertSucceeds(updateDoc(other, { pinnedAt: serverTimestamp() }));
  for (const old of [before, legacy, await exchange(proof, "")]) {
    await assertFails(getDocFromServer(doc(old.client, other.path)));
    expect((await devices.authenticate(old.customToken)).device.mode).toBe("own");
  }
  expect((await preferences()).statusCode).toBe(200);
  expect((await server.inject({ method: "PUT", url: "/api/voice/dictionary", headers, payload: { revision: 0, entries: [] } })).statusCode).toBe(200);
  await changeMode("own", 2);
  await assertFails(getDocFromServer(other));
  expect((await preferences()).statusCode).toBe(403);
  expect((await server.inject({ method: "DELETE", url: `/api/contexts/${peerId}`, headers })).statusCode).toBe(404);
  expect((await server.inject({ method: "DELETE", url: `/api/contexts/${ownId}/items/${itemId}`, headers })).statusCode).toBe(204);

  await changeMode("all", 3);
  const authenticated = deviceIdentity(await devices.authenticate(active.customToken));
  const interruptedId = randomUUID(), interruptedItem = randomUUID();
  const interrupted = Readable.from((async function* () {
    yield "Fixture recording starts";
    await expect(setIosWorkspaceApproval(db, target, "revoke")).resolves.toBe("revoked");
    yield " and continues after revocation";
  })());
  await expect(voice.put(authenticated, interruptedId, interruptedItem, true, "audio/mp4", interrupted))
    .rejects.toMatchObject({ statusCode: 401 });
  expect((await voiceRefs(db, owner, interruptedId, interruptedItem).job.get()).exists).toBe(false);
  expect((await server.inject({ url: "/api/device", headers })).statusCode).toBe(401);
  expect((await server.inject({ url: file, headers })).statusCode).toBe(401);
  await expect(devices.rename(authenticated, { name: "Denied stale request" })).rejects.toMatchObject({ statusCode: 401 });
  await assertFails(getDocFromServer(own));
  await assertFails(updateDoc(own, { pinnedAt: null }));
  const fallback = await exchange(proof);
  expect(fallback.workspace).toBeUndefined();
  await assertSucceeds(getDocFromServer(doc(fallback.client, own.path)));
  await assertFails(getDocFromServer(doc(fallback.client, other.path)));
  await expect(setIosWorkspaceApproval(db, target, "approve")).resolves.toBe("approved");
  expect((await exchange(proof)).claims.mdcIosWorkspaceEpoch).not.toBe(active.claims.mdcIosWorkspaceEpoch);
  expect((await server.inject({ url: "/api/device", headers })).statusCode).toBe(401);
  await assertFails(getDocFromServer(own));
});

it("keeps the existing pilot separate even when its client requests workspace protocol", async () => {
  const operationId = randomBytes(32).toString("base64url");
  const proof = await enroll("pilot-owner", operationId);
  cleanup.add(`internalIosPilotInstallations/${proof.deviceId}`);
  cleanup.add(`internalIosPilotOwners/${pilotOwner}`);
  const session = await exchange(proof, "1", "pilot-owner");
  expect(session.workspace).toBeUndefined();
  expect(session.claims.mdcIosPilotEpoch).toBeDefined();
  expect(session.claims).not.toHaveProperty("mdcIosWorkspaceEpoch");
  await db.doc(IOS_WORKSPACE_APPROVAL_PATH).delete();
  await expect(setIosWorkspaceApproval(db, { uid: pilotOwner, deviceId: proof.deviceId }, "approve")).rejects.toThrow();
  expect((await server.inject({ method: "PATCH", url: "/api/device", headers: authHeader(session.customToken), payload: { name: "Denied" } })).statusCode).toBe(403);
  const freshOperation = randomBytes(32).toString("base64url");
  const workspaceServer = createServer(false);
  const enrollment = await workspaceServer.inject({ method: "POST", url: "/api/devices/enroll", headers: authHeader("pilot-owner"),
    payload: { name: "Workspace", platform: "ios", operationId: freshOperation } });
  expect(enrollment.statusCode).toBe(201);
  const fresh = enrollment.json<{ device: { id: string }; credential: string }>();
  const next = { uid: pilotOwner, deviceId: fresh.device.id };
  cleanup.add(`internalIosEnrollments/${createHash("sha256").update(freshOperation).digest("hex")}`);
  cleanup.add(`internalDeviceCredentials/${next.deviceId}`);
  cleanup.add(iosWorkspaceInstallationPath(next.deviceId));
  await expect(setIosWorkspaceApproval(db, next, "approve")).rejects.toThrow();
  await devices.retireIosPilot(pilotOwner, proof.deviceId, session.claims.mdcIosPilotEpoch!);
  expect((await server.inject({ url: "/api/device", headers: authHeader(session.customToken) })).statusCode).toBe(401);
  const pilotHeaders = { ...authHeader("pilot-owner"), [IOS_WORKSPACE_HEADER]: "1" };
  expect((await server.inject({ method: "POST", url: "/api/session", headers: pilotHeaders, payload: proof })).statusCode).toBe(403);
  expect((await server.inject({ method: "POST", url: "/api/devices/enroll", headers: pilotHeaders,
    payload: { name: "Fixture iPad", platform: "ios", operationId } })).statusCode).toBe(403);
  await expect(setIosWorkspaceApproval(db, { uid: pilotOwner, deviceId: proof.deviceId }, "approve")).rejects.toThrow();
  expect(await setIosWorkspaceApproval(db, next, "approve")).toBe("approved");
  expect((await server.inject({ method: "POST", url: "/api/session", headers: pilotHeaders, payload: proof })).statusCode).toBe(403);
  const enabled = await workspaceServer.inject({ method: "POST", url: "/api/session", headers: pilotHeaders,
    payload: {deviceId: next.deviceId, credential: fresh.credential} });
  expect(enabled.json()).toMatchObject({ workspace: true });
  expect((await workspaceServer.inject({ method: "POST", url: "/api/session", headers: pilotHeaders, payload: proof })).statusCode).toBe(403);
  expect(await setIosWorkspaceApproval(db, next, "revoke")).toBe("revoked");
  await workspaceServer.close();
});
