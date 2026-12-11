import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { build } from "esbuild";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, expect, it } from "vitest";
import { emulatorAddress } from "../../../infra/emulator-address.js";
import { assertDeviceContext, DeviceAccessStore, deviceIdentity } from "./device-access.js";
import { iosPilotMarkerPath, iosPilotSlotPath } from "./ios-pilot.js";

const address = emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST);
const root = dirname(fileURLToPath(import.meta.url));
const app = initializeApp({ projectId: "demo-mdc" }, "ios-pilot-operator-tests");
const db = getFirestore(app);
let local: string;
let built: string;
let cli: string;
let env: RulesTestEnvironment;
const owner = (label: string) => createHash("sha256").update(label).digest("base64url");
const ref = (uid: string, id: string) => db.doc(`users/${uid}/devices/${id}`);
const input = () => ({ name: "Fixture pilot", platform: "ios" as const, operationId: randomBytes(32).toString("base64url") });
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const proofPath = (id: string) => `internalDeviceCredentials/${id}`;
const enrollmentPath = (digest: string) => `internalIosEnrollments/${digest}`;

beforeAll(async () => {
  local = await mkdtemp(join(await realpath(tmpdir()), "mdc-operator-pilot-test-"));
  built = await mkdtemp(join(root, ".mdc-operator-bundle-"));
  cli = join(built, "cli.mjs");
  await build({ entryPoints: [join(root, "ios-pilot-operator.ts")], outfile: cli, bundle: true, platform: "node", format: "esm", target: "node24", external: ["firebase-admin/*"] });
  env = await initializeTestEnvironment({ projectId: "demo-mdc", firestore: { ...address, rules: await readFile(resolve(root, "../../../infra/firestore.rules"), "utf8") } });
});
afterAll(async () => {
  await env?.cleanup();
  await deleteApp(app);
  if (local) await rm(local, { recursive: true, force: true });
  if (built) await rm(built, { recursive: true, force: true });
});

const details = (uid: string, project = "demo-mdc", target = "emulator") =>
  `mdc-ipad-pilot-operator-v1\nenvironment=${target}\nproject=${project}\nowner=${uid}\n`;
const witness = (id: string, epoch: string, digest: string) =>
  `device=${id}\nepoch=${epoch}\nenrollmentDigest=${digest}\n`;
async function approval(text: string) {
  const room = await mkdtemp(join(local, "approval-"));
  const path = join(room, "operation.txt");
  await writeFile(path, text, { flag: "wx", mode: 0o600 });
  return path;
}
function invoke(path: string, args: string[] = [], extra: Record<string, string> = {}, entry = cli) {
  const child = spawnSync(process.execPath, [entry, path, ...args], { encoding: "utf8", timeout: 12_000,
    env: { PATH: process.env.PATH ?? "", FIRESTORE_EMULATOR_HOST: `127.0.0.1:${address.port}`, ...extra } });
  if (child.error) throw child.error;
  return { code: child.status, stdout: child.stdout, stderr: child.stderr };
}
function refused(path: string, args: string[] = [], extra: Record<string, string> = {}) {
  expect(invoke(path, args, extra)).toEqual({ code: 1, stdout: "", stderr: '{"status":"refused"}\n' });
}

it("reports only coherent owner aggregate counts and blocks unknown, historical and prior-pilot state", async () => {
  const uid = owner("operator-preflight"), foreign = owner("operator-foreign");
  const store = new DeviceAccessStore(db, {} as never);
  const file = await approval(details(uid));
  const expectCounts = (code: number, patch: Record<string, number> = {}) => {
    const result = invoke(file);
    expect(result.code).toBe(code);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ status: code === 0 ? "eligible" : "blocked", counts: {
      total: 3, browser: 1, desktop: 1, android: 1, ios: 0, unknown: 0, markers: 0, slots: 0, ...patch,
    } });
    expect(result.stdout).not.toContain(uid);
    expect(result.stdout).not.toContain(foreign);
  };
  const grantIds: string[] = [];
  const unknown = ref(uid, randomUUID()), priorDevice = randomUUID();
  const foreignDevice = ref(foreign, randomUUID());
  const slot = db.doc(iosPilotSlotPath(uid));
  const marker = db.doc(iosPilotMarkerPath(priorDevice));
  try {
    expectCounts(2, { total: 0, browser: 0, desktop: 0, android: 0 });
    for (const platform of ["browser", "desktop", "android"] as const) {
      const peer = await store.enroll(uid, { name: "fixture-peer", platform });
      grantIds.push(peer.device.id);
    }
    await foreignDevice.set({ platform: "ios" });
    expectCounts(0);
    await unknown.set({ name: "fixture-missing-platform" });
    expectCounts(2, { total: 4, unknown: 1 });
    await unknown.update({ platform: "ios" });
    expectCounts(2, { total: 4, ios: 1 });
    await unknown.delete();
    await marker.set({ uid, deviceId: priorDevice, epoch: randomUUID(), state: "retired" });
    await slot.set({ invalid: true });
    expectCounts(2, { markers: 1, slots: 1 });
  } finally {
    await Promise.all([unknown.delete(), foreignDevice.delete(), slot.delete(), marker.delete(),
      db.recursiveDelete(db.doc(`users/${uid}`)), ...grantIds.map(id => db.doc(proofPath(id)).delete())]);
  }
});

it("fails closed on permissive, linked, duplicate and wrong-target approvals without exposing inputs", async () => {
  const uid = owner("operator-file-boundary");
  const valid = await approval(details(uid));
  const linked = join(dirname(valid), "linked.txt");
  await symlink(valid, linked);
  refused(linked);
  await chmod(valid, 0o640);
  refused(valid);
  await chmod(valid, 0o600);
  refused(valid, ["--retire-exact"]);
  refused(valid, [], { FIRESTORE_EMULATOR_HOST: "example.invalid:9999" });
  refused(await approval(details(uid, "incorrect-project")));
  refused(await approval(details(uid, "fake-operator-project", "operator")), [], { MDC_IOS_OPERATOR_PROJECT: "fake-operator-project" });
  refused(await approval(details("not-a-canonical-owner")));
  refused(await approval(details(uid) + `owner=${uid}\n`));
  const shared = join(local, "permissive");
  await mkdir(shared, { mode: 0o755 });
  await chmod(shared, 0o755); // Exercise denial even under an operator umask of 077.
  const unsafe = join(shared, "approval.txt");
  await writeFile(unsafe, details(uid), { mode: 0o600 });
  refused(unsafe);
});

it("does not silently succeed when invoked through a symlink", async () => {
  const link = join(built, "operator-link.mjs");
  await symlink(cli, link);
  const result = invoke(join(local, "absent-approval.txt"), [], {}, link);
  expect(result).toEqual({ code: 1, stdout: "", stderr: '{"status":"refused"}\n' });
});

it.skipIf(process.platform !== "darwin")("rejects Darwin granting ACLs on the approval file and its ancestors", async () => {
  const file = await approval(details(owner("operator-ACL")));
  const command = (operation: string, entry: string, path: string) => {
    const result = spawnSync("/bin/chmod", [operation, entry, path], { encoding: "utf8", timeout: 5000 });
    expect(result.status).toBe(0);
  };
  const leaf = "everyone allow read,write";
  command("+a", leaf, file);
  const first = invoke(file);
  command("-a", leaf, file);
  const ancestor = dirname(file), acl = "everyone allow add_file,delete_child";
  command("+a", acl, ancestor);
  const second = invoke(file);
  command("-a", acl, ancestor);
  for (const result of [first, second]) {
    expect(result).toEqual({ code: 1, stdout: "", stderr: '{"status":"refused"}\n' });
  }
});

it("retires only the exact accepted pilot once, denies already-issued claims, and leaves its peer intact", async () => {
  const uid = owner("operator-retire"), foreign = owner("operator-foreign-retire");
  let pilotId: string | undefined, peerId: string | undefined, foreignId: string | undefined;
  let epoch: string | undefined;
  const store = new DeviceAccessStore(db, { verifyIdToken: async (token: string) => token === "issued-pilot"
    ? { uid, mdcDeviceId: pilotId, mdcIosPilotEpoch: epoch }
    : { uid, mdcDeviceId: peerId } } as never);
  const pilotOp = input(), foreignOp = input();
  const opDigest = hash(pilotOp.operationId), foreignDigest = hash(foreignOp.operationId);
  try {
    const pilot = await store.enrollIosPilot(uid, pilotOp);
    const peer = await store.enroll(uid, { name: "fixture unaffected peer", platform: "desktop" });
    const unrelated = await store.enrollIosPilot(foreign, foreignOp);
    pilotId = pilot.device.id; peerId = peer.device.id; foreignId = unrelated.device.id;
    epoch = (await store.exchangeIosPilot(uid, pilotId, pilot.credential)).epoch;
    const marker = db.doc(iosPilotMarkerPath(pilotId));
    const slot = db.doc(iosPilotSlotPath(uid));
    const original = (await marker.get()).data()!, slotData = (await slot.get()).data()!;
    const kept = [slot, ref(uid, pilotId), ref(uid, peerId), db.doc(proofPath(pilotId)), db.doc(proofPath(peerId)), db.doc(enrollmentPath(opDigest)), db.doc(iosPilotMarkerPath(foreignId))];
    const snapshots = await Promise.all(kept.map(async item => (await item.get()).data()));
    const pilotContext = db.collection(`users/${uid}/contexts`).doc(randomUUID());
    const peerContext = db.collection(`users/${uid}/contexts`).doc(randomUUID());
    await pilotContext.set({ originDeviceId: pilotId, deleting: false, title: "fixture" });
    await peerContext.set({ originDeviceId: peerId, deleting: false, title: "peer fixture" });
    const oldPilot = env.authenticatedContext(uid, { mdcDeviceId: pilotId, mdcIosPilotEpoch: epoch }).firestore();
    const oldPeer = env.authenticatedContext(uid, { mdcDeviceId: peerId }).firestore();
    await expect(oldPilot.doc(pilotContext.path).get()).resolves.toMatchObject({ exists: true });
    const alreadyAuthenticated = deviceIdentity(await store.authenticate("issued-pilot"));
    expect(alreadyAuthenticated.iosPilotEpoch).toBe(epoch);
    await expect(assertDeviceContext(db, alreadyAuthenticated, (await pilotContext.get()).data())).resolves.toBeUndefined();
    const retire = await approval(details(uid) + witness(pilotId, epoch, opDigest));
    expect(invoke(retire).code).toBe(2); // exact approval file alone cannot retire
    refused(await approval(details(uid) + witness(pilotId, randomUUID(), opDigest)), ["--retire-exact"]);
    refused(await approval(details(uid) + witness(pilotId, epoch, foreignDigest)), ["--retire-exact"]);
    refused(await approval(details(foreign) + witness(pilotId, epoch, opDigest)), ["--retire-exact"]);
    await slot.set({ deviceId: pilotId, epoch: randomUUID() });
    refused(retire, ["--retire-exact"]);
    await slot.delete();
    refused(retire, ["--retire-exact"]);
    await slot.set({ ...slotData, unexpected: true });
    refused(retire, ["--retire-exact"]);
    expect((await marker.get()).data()).toEqual(original);
    await slot.set(slotData);
    for (let reuse = 0; reuse < 2; reuse++) {
      expect(invoke(retire, ["--retire-exact"])).toEqual({ code: 0, stdout: '{"status":"retired"}\n', stderr: "" });
    }
    expect((await marker.get()).data()).toEqual({ ...original, state: "retired" });
    expect(await Promise.all(kept.map(async item => (await item.get()).data()))).toEqual(snapshots);
    await expect(oldPilot.doc(pilotContext.path).get({ source: "server" })).rejects.toMatchObject({ code: "permission-denied" });
    await expect(oldPeer.doc(peerContext.path).get({ source: "server" })).resolves.toMatchObject({ exists: true });
    await expect(store.authenticate("issued-pilot")).rejects.toMatchObject({ statusCode: 401 });
    await expect(assertDeviceContext(db, alreadyAuthenticated, (await pilotContext.get()).data())).rejects.toMatchObject({ statusCode: 401 });
    await expect(store.authenticate("issued-peer")).resolves.toMatchObject({ device: peer.device });
    await expect(store.exchangeIosPilot(uid, pilotId, pilot.credential)).rejects.toMatchObject({ statusCode: 403 });
    await expect(store.enrollIosPilot(uid, pilotOp)).rejects.toMatchObject({ statusCode: 403 });
    await expect(store.enrollIosPilot(uid, input())).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    await Promise.all([db.recursiveDelete(db.doc(`users/${uid}`)), db.recursiveDelete(db.doc(`users/${foreign}`)),
      db.doc(iosPilotSlotPath(uid)).delete(), db.doc(iosPilotSlotPath(foreign)).delete(), db.doc(enrollmentPath(opDigest)).delete(), db.doc(enrollmentPath(foreignDigest)).delete(),
      ...[pilotId, peerId, foreignId].flatMap(id => id ? [db.doc(iosPilotMarkerPath(id)).delete(), db.doc(proofPath(id)).delete()] : [])]);
  }
});


it("captures a unique scoped enrollment without Firestore writes or exposing identifiers", async () => {
  const uid = owner("handoff-owner"), foreign = owner("handoff-foreign");
  const file = await approval(details(uid));
  const result = `${file}.retirement`;
  const store = new DeviceAccessStore(db, {} as never);
  const own = input(), other = input();
  const options = ["--capture-exact"];
  let device: string | undefined, foreignDevice: string | undefined;
  const ambiguous = db.doc(enrollmentPath(hash("other witness")));
  const leaf = db.doc(enrollmentPath(hash(own.operationId)));
  try {
    refused(file, options);
    const pilot = await store.enrollIosPilot(uid, own);
    device = pilot.device.id;
    foreignDevice = (await store.enrollIosPilot(foreign, other)).device.id;
    const slot = db.doc(iosPilotSlotPath(uid));
    const marker = db.doc(iosPilotMarkerPath(device));
    const epoch = (await store.exchangeIosPilot(uid, device, pilot.credential)).epoch;
    const witnessValue = (await leaf.get()).data()!;
    const originalMarker = (await marker.get()).data()!;
    const slots = (await slot.get()).data()!;
    const grant = ref(uid, device), proof = db.doc(proofPath(device));
    const peer = db.doc(iosPilotMarkerPath(foreignDevice));
    const readpoints = [slot, marker, leaf, grant, proof, peer];
    const original = await Promise.all(readpoints.map(async point => (await point.get()).data()));
    await slot.set({ deviceId: null, epoch });
    refused(file, options);
    await slot.set(slots);
    await marker.set({ ...originalMarker, uid: foreign });
    refused(file, options);
    await marker.set({ ...originalMarker, state: "retired" });
    refused(file, options);
    await marker.set(originalMarker);
    await ambiguous.set({ ...witnessValue, uid: foreign });
    refused(file, options); // Two operations must never resolve by query order.
    await ambiguous.delete();
    await leaf.update({ uid: foreign });
    refused(file, options);
    await leaf.update({ uid });
    await expect(lstat(result)).rejects.toMatchObject({ code: "ENOENT" });
    await symlink(file, result);
    refused(file, options);
    expect((await lstat(result)).isSymbolicLink()).toBe(true);
    await rm(result);
    expect(invoke(file, options)).toEqual({ code: 0, stdout: '{"status":"captured"}\n', stderr: "" });
    const exact = details(uid) + witness(device, epoch, hash(own.operationId));
    expect(await readFile(result, "utf8")).toBe(exact);
    expect(await readFile(file, "utf8")).toBe(details(uid));
    const info = await lstat(result);
    expect([info.mode & 0o7777, info.uid, info.nlink]).toEqual([0o600, process.getuid?.(), 1]);
    refused(file, options);
    refused(result, options);
    expect(await readFile(result, "utf8")).toBe(exact);
    expect(await Promise.all(readpoints.map(async point => (await point.get()).data()))).toEqual(original);
    // Model an interruption after exclusive publication and before unlinking the
    // staging name: the two visible names share one inode and are not usable.
    const orphan = await mkdtemp(join(dirname(file), ".pilot-handoff-crash-"));
    await link(result, join(orphan, "handoff"));
    expect((await lstat(result)).nlink).toBe(2);
    refused(result, ["--retire-exact"]);
    expect(await Promise.all(readpoints.map(async point => (await point.get()).data()))).toEqual(original);
    // Recover from the untouched approval, not by altering the orphan paths.
    const fresh = await approval(await readFile(file, "utf8"));
    const recovered = `${fresh}.retirement`;
    expect(invoke(fresh, options)).toEqual({ code: 0, stdout: '{"status":"captured"}\n', stderr: "" });
    expect(await readFile(recovered, "utf8")).toBe(exact);
    expect((await lstat(recovered)).nlink).toBe(1);
    expect((await lstat(result)).nlink).toBe(2);
    expect(await readFile(result, "utf8")).toBe(exact);
    expect(invoke(recovered, ["--retire-exact"])).toEqual({ code: 0, stdout: '{"status":"retired"}\n', stderr: "" });
  } finally {
    await Promise.all([db.recursiveDelete(db.doc(`users/${uid}`)), db.recursiveDelete(db.doc(`users/${foreign}`)),
      db.doc(iosPilotSlotPath(uid)).delete(), db.doc(iosPilotSlotPath(foreign)).delete(), leaf.delete(),
      db.doc(enrollmentPath(hash(other.operationId))).delete(), ambiguous.delete(),
      ...[device, foreignDevice].flatMap(id => id ? [db.doc(iosPilotMarkerPath(id)).delete(), db.doc(proofPath(id)).delete()] : [])]);
  }
});
