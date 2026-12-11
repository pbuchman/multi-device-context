import { readFile } from "node:fs/promises";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, serverTimestamp, setDoc, Timestamp, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, it } from "vitest";
import { emulatorAddress } from "./emulator-address.js";

const owner = "isolated_ipad_owner";
const device = "32000000-0000-4000-8000-000000000001";
const context = "32000000-0000-4000-8000-000000000002";
const newContext = "32000000-0000-4000-8000-000000000003";
const item = "32000000-0000-4000-8000-000000000004";
const devicePath = `users/${owner}/devices/${device}`;
const contextPath = `users/${owner}/contexts/${context}`;
let env: RulesTestEnvironment;
const contextRecord = () => ({ originDeviceId: device, title: "Synthetic only", createdAt: serverTimestamp(),
  updatedAt: serverTimestamp(), deleting: false });
const text = { kind: "text", text: "Synthetic only" };
const attachment = { kind: "attachment", name: "fixture.bin", size: 2, contentType: "application/octet-stream" };

async function grant(value: Record<string, unknown>) {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), devicePath),
      { name: "Synthetic", mode: "own", version: 1, createdAt: Timestamp.now(), updatedAt: Timestamp.now(), ...value });
  });
}
beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: "demo-mdc",
    firestore: { ...emulatorAddress(process.env.FIRESTORE_EMULATOR_HOST), rules: await readFile("infra/firestore.rules", "utf8") } });
});
beforeEach(async () => {
  await env.clearFirestore();
  await grant({ platform: "ios" });
  await env.withSecurityRulesDisabled(async fixture => {
    await setDoc(doc(fixture.firestore(), contextPath), contextRecord());
  });
});
afterAll(async () => { await env.cleanup(); });

const db = () => env.authenticatedContext(owner, { mdcDeviceId: device, mdcPlatform: "desktop", mdcWrite: true }).firestore();
const mutations = [
  ["create context", () => { const client = db(); return setDoc(doc(client, `users/${owner}/contexts/${newContext}`), contextRecord()); }],
  ["rename context", () => { const client = db(); return updateDoc(doc(client, contextPath), { title: "Rename", updatedAt: serverTimestamp() }); }],
  ["pin context", () => { const client = db(); return updateDoc(doc(client, contextPath), { pinnedAt: serverTimestamp() }); }],
  ["reply", () => { const client = db(); return setDoc(doc(client, `${contextPath}/items/${item}`), {
    content: text, device: { id: device, name: "Fixture" }, createdAt: serverTimestamp(), ready: true, deleting: false }); }],
  ["start attachment", () => { const client = db(); return setDoc(doc(client, `${contextPath}/items/${item}`), {
    content: attachment, device: { id: device, name: "Fixture" }, createdAt: serverTimestamp(), ready: false, deleting: false }); }],
] as const;
it.each(mutations)("rejects an iPad's direct Firebase %s while allowing own read", async (_label, mutate) => {
  await assertSucceeds(getDoc(doc(db(), contextPath)));
  await assertFails(mutate());
});
it.each(["browser", "desktop", "android"])("preserves %s writes but an already-issued grant cannot write after a live downgrade", async platform => {
  await grant({ platform });
  const client = db();
  const target = doc(client, contextPath);
  await assertSucceeds(updateDoc(target, { title: "Allowed", updatedAt: serverTimestamp() }));
  await grant({ platform: "ios" });
  await assertFails(updateDoc(target, { title: "Denied", updatedAt: serverTimestamp() }));
  await assertSucceeds(getDoc(target));
  await grant({ platform: "ios", mode: "revoked" });
  await assertFails(getDoc(target));
  await assertFails(updateDoc(target, { title: "Denied", updatedAt: serverTimestamp() }));
});
it.each([{}, { platform: "web" }, { platform: null }])("does not grant writes to missing or malformed server metadata %j", async platform => {
  await grant(platform);
  await assertFails(mutations[1][1]());
});

it("does not turn a consumed test admission into a product grant", async () => {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), `internalIosWriteAdmissions/${device}`), {
      protocolVersion: 1, uid: owner, deviceId: device, grantVersion: 1, phase: "consumed",
      proofDigest: "a".repeat(64), operationDigest: "b".repeat(64), admissionId: "32000000-0000-4000-8000-000000000005",
    });
  });
  await assertFails(mutations[1][1]());
});

const pilotEpoch = "32000000-0000-4000-8000-000000000006";
const foreignEpoch = "32000000-0000-4000-8000-000000000007";
const pilotPath = `internalIosPilotInstallations/${device}`;
const slotPath = `internalIosPilotOwners/${owner}`;
async function pilotSlot(value?: { deviceId: string; epoch: string }) {
  await env.withSecurityRulesDisabled(async context => {
    const slot = doc(context.firestore(), slotPath);
    if (value) await setDoc(slot, value); else await deleteDoc(slot);
  });
}
async function markPilot(state: "active" | "retired", epoch = pilotEpoch) {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), pilotPath), { uid: owner, deviceId: device, state, epoch });
  });
}
function pilotContext(epoch?: string) {
  const token = { mdcDeviceId: device, ...(epoch ? { mdcIosPilotEpoch: epoch } : {}) };
  return env.authenticatedContext(owner, token).firestore();
}
it("requires the exact active pilot epoch and denies all-scope drift with an issued token", async () => {
  await markPilot("active");
  await pilotSlot({ deviceId: device, epoch: pilotEpoch });
  const target = doc(pilotContext(pilotEpoch), contextPath);
  await assertSucceeds(getDoc(target));
  await assertFails(getDoc(doc(pilotContext(), contextPath)));
  await assertFails(getDoc(doc(pilotContext(foreignEpoch), contextPath)));
  await grant({ platform: "ios", mode: "all" });
  await assertFails(getDoc(target));
  await grant({ platform: "ios", mode: "own" });
  await markPilot("retired");
  await assertFails(getDoc(target));
});
it("denies a signed pilot token whose marker vanished without affecting an unmarked iPad", async () => {
  await grant({ platform: "ios", mode: "all" });
  await assertFails(getDoc(doc(pilotContext(pilotEpoch), contextPath)));
  await assertSucceeds(getDoc(doc(pilotContext(), contextPath)));
});

it("denies an issued pilot token when its owner slot is missing or points to another epoch", async () => {
  await markPilot("active");
  const target = doc(pilotContext(pilotEpoch), contextPath);
  const grant = doc(pilotContext(pilotEpoch), devicePath);
  await assertFails(getDoc(target));
  await assertFails(getDoc(grant));
  await pilotSlot({ deviceId: device, epoch: foreignEpoch });
  await assertFails(getDoc(target));
  await pilotSlot({ deviceId: device, epoch: pilotEpoch });
  await assertSucceeds(getDoc(target));
  await assertFails(getDoc(doc(pilotContext(pilotEpoch), slotPath)));
  await assertFails(getDoc(doc(pilotContext(pilotEpoch), pilotPath)));
  await pilotSlot();
  await assertFails(getDoc(target));
});
