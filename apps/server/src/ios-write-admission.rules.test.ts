import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { assertFails, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { doc, getDocFromServer, setDoc } from "firebase/firestore";
import { afterAll, beforeAll, expect, it } from "vitest";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { DeviceAccessStore } from "./device-access.js";
import { iosWriteAdmissionPath } from "./ios-write-admission.js";

const projectId = "demo-mdc";
const firestore = emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
const hub = emulatorAddress(process.env.FIREBASE_EMULATOR_HUB);
const uid = `ipad-admission-fixture-${randomUUID()}`;
const app = initializeApp({ projectId }, uid);
const db = getFirestore(app);
const store = new DeviceAccessStore(db, {} as never);
const cleanupPaths = new Set<string>();
let environment: RulesTestEnvironment | undefined;
const operationId = () => randomBytes(32).toString("base64url");
const enrollmentPath = (operation: string) => `internalIosEnrollments/${createHash("sha256").update(operation).digest("hex")}`;

beforeAll(async () => {
  const running = await (await fetch(`http://${hub.host}:${hub.port}/emulators`, {
    redirect: "error", signal: AbortSignal.timeout(3_000),
  })).json() as { firestore?: { host: string; port: number } };
  expect(running.firestore).toMatchObject(firestore);
  environment = await initializeTestEnvironment({ projectId, firestore: {
    ...firestore, rules: await readFile("infra/firestore.rules", "utf8"),
  } });
});

afterAll(async () => {
  if (environment) {
    await Promise.all([...cleanupPaths].map(path => db.doc(path).delete()));
    await environment.cleanup();
  }
  await deleteApp(app);
});

async function enroll(eligible?: true) {
  const operation = { name: "Synthetic iPad", platform: "ios" as const, operationId: operationId() };
  cleanupPaths.add(enrollmentPath(operation.operationId));
  const result = await store.enrollIos(uid, operation, eligible);
  const marker = iosWriteAdmissionPath(result.device.id);
  const grant = `users/${uid}/devices/${result.device.id}`;
  for (const path of [marker, grant, `internalDeviceCredentials/${result.device.id}`]) cleanupPaths.add(path);
  return { ...result, marker, grant, operation };
}

it("allows only one real concurrent admission and denies clients access to its marker", async () => {
  const eligible = await enroll(true);
  const marker = db.doc(eligible.marker);
  const grantBefore = (await db.doc(eligible.grant).get()).data();
  expect(eligible.freshWriteAdmission).toBe(true);
  await expect(store.enrollIos(uid, eligible.operation, true)).resolves.toEqual({
    device: eligible.device, credential: eligible.credential,
  });
  const statusInput = { deviceId: eligible.device.id, credential: eligible.credential, admissionId: randomUUID() };
  await expect(store.statusIosWrite(uid, statusInput)).rejects.toMatchObject({ statusCode: 403 });
  expect((await marker.get()).data()?.phase).toBe("eligible");
  const firestoreClient = environment!.authenticatedContext(uid, { mdcDeviceId: eligible.device.id }).firestore();
  const clientMarker = doc(firestoreClient, eligible.marker);
  await assertFails(getDocFromServer(clientMarker));
  await assertFails(setDoc(clientMarker, { phase: "eligible" }));

  const input = (id: string) => ({ operationId: id, deviceId: eligible.device.id, credential: eligible.credential });
  const commands = [input(operationId()), input(operationId())];
  const attempts = await Promise.allSettled(commands.map(command => store.admitIosWrite(uid, command)));
  const winners = attempts.flatMap((result, index) => result.status === "fulfilled" ? [{ result: result.value, index }] : []);
  expect(winners).toHaveLength(1);
  const winner = winners[0];
  if (!winner) throw new Error("Missing admission winner");
  const { result, index } = winner;
  const loser = attempts[1 - index];
  expect(loser).toMatchObject({ status: "rejected", reason: { statusCode: 409 } });
  // Treat the first success as a lost response: retry the exact saved operation.
  await expect(store.admitIosWrite(uid, commands[index]!)).resolves.toEqual(result);
  const binding = { ...statusInput, admissionId: result.admissionId };
  const tracked = [marker, db.doc(eligible.grant), db.doc(`internalDeviceCredentials/${eligible.device.id}`)];
  const beforeStatus = await db.getAll(...tracked);
  await expect(store.statusIosWrite(uid, binding)).resolves.toEqual({ protocolVersion: 1, grantVersion: 1 });
  await expect(store.statusIosWrite(uid, statusInput)).rejects.toMatchObject({ statusCode: 403 });
  const afterStatus = await db.getAll(...tracked);
  expect(afterStatus.map(snapshot => [snapshot.data(), snapshot.updateTime?.toMillis()]))
    .toEqual(beforeStatus.map(snapshot => [snapshot.data(), snapshot.updateTime?.toMillis()]));
  expect((await marker.get()).data()).toMatchObject({ phase: "consumed", admissionId: result.admissionId });
  expect((await db.doc(eligible.grant).get()).data()).toEqual(grantBefore);
  await assertFails(getDocFromServer(clientMarker));
  await assertFails(setDoc(clientMarker, { phase: "eligible" }));

  await db.doc(eligible.grant).update({ version: 3, mode: "own" });
  await expect(store.statusIosWrite(uid, binding)).rejects.toMatchObject({ statusCode: 403 });
  await expect(store.admitIosWrite(uid, commands[index]!)).rejects.toMatchObject({ statusCode: 403 });
  expect((await marker.get()).data()).toMatchObject({ phase: "consumed", admissionId: result.admissionId });
});

it("does not make a historical installation eligible on enrollment replay", async () => {
  const historical = await enroll();
  await expect(store.enrollIos(uid, historical.operation, true))
    .resolves.toEqual({ device: historical.device, credential: historical.credential });
  expect((await db.doc(historical.marker).get()).exists).toBe(false);
  await expect(store.admitIosWrite(uid, {
    deviceId: historical.device.id, credential: historical.credential, operationId: operationId(),
  })).rejects.toMatchObject({ statusCode: 409 });
});
