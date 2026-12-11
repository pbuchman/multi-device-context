import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertDeviceContext, DeviceAccessStore } from "./device-access.js";
import { iosPilotMarkerPath, iosPilotSlotPath } from "./ios-pilot.js";

const uid = "synthetic-owner";
const id = "00000000-0000-4000-8000-000000000001";
const epoch = "00000000-0000-4000-8000-000000000002";
const wrongEpoch = "00000000-0000-4000-8000-000000000003";
const devicePath = `users/${uid}/devices/${id}`;
const markerPath = iosPilotMarkerPath(id);
const slotPath = iosPilotSlotPath(uid);
const proofPath = `internalDeviceCredentials/${id}`;
const credential = Buffer.alloc(32, 7).toString("base64url");
const ownerContext = { originDeviceId: id };
const identity = { uid, deviceId: id, iosPilotEpoch: epoch };
const ownSlot = { deviceId: id, epoch };
const activeMarker = { uid, deviceId: id, epoch, state: "active" };

type RecordData = Record<string, unknown>;
type Ref = { path: string };

/** A deterministic admin-operator reconciliation races the request. Before it,
 * the marker is active but the slot does not match. After it, the slot is
 * restored but the marker is retired. A read at either snapshot must deny. */
function fixture() {
  const live = new Map<string, RecordData>([
    [devicePath, { name: "Fixture iPad", platform: "ios", mode: "own", version: 1, createdAt: 1, updatedAt: 1 }],
    [markerPath, activeMarker], [slotPath, ownSlot],
    [proofPath, { uid, iosPilotEpoch: epoch, digest: createHash("sha256").update(credential).digest("hex") }],
  ]);
  let afterPointMarkerRead: (() => void) | undefined;
  const snapshot = (view: ReadonlyMap<string, RecordData>, path: string) => {
    const data = view.get(path);
    return { exists: data !== undefined, data: () => data };
  };
  const db = {
    doc(path: string) { return { path, get: async () => {
      const doc = snapshot(live, path);
      if (path === markerPath) afterPointMarkerRead?.();
      return doc;
    } }; },
    runTransaction<T>(read: (tx: { get: (ref: Ref) => Promise<ReturnType<typeof snapshot>>; getAll: (...refs: Ref[]) => Promise<ReturnType<typeof snapshot>[]> }) => Promise<T>) {
      const view = new Map(live);
      return read({ get: async ref => snapshot(view, ref.path), getAll: async (...refs) => refs.map(ref => snapshot(view, ref.path)) });
    },
  };
  const auth = { verifyIdToken: async () => ({ uid, mdcDeviceId: id, mdcIosPilotEpoch: epoch }) };
  const store = new DeviceAccessStore(db as never, auth as never);
  const retireAndCorrect = () => {
    live.set(markerPath, { ...activeMarker, state: "retired" });
    live.set(slotPath, ownSlot);
    afterPointMarkerRead = undefined;
  };
  return { store, db: db as never, retireAndCorrect, raceRetirement() {
    live.set(slotPath, { deviceId: id, epoch: wrongEpoch });
    afterPointMarkerRead = retireAndCorrect;
  } };
}

describe("coherent live iPad pilot authority", () => {
  it("rejects already-issued Firebase claims during slot reconciliation and after retirement", async () => {
    const f = fixture();
    await expect(f.store.authenticate("synthetic-issued-token")).resolves.toMatchObject({ iosPilotEpoch: epoch });
    f.raceRetirement();
    await expect(f.store.authenticate("synthetic-issued-token")).rejects.toMatchObject({ statusCode: 401 });
    f.retireAndCorrect();
    await expect(f.store.authenticate("synthetic-issued-token")).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects an already-authenticated attachment scope during slot reconciliation", async () => {
    const f = fixture();
    await expect(assertDeviceContext(f.db, identity, ownerContext)).resolves.toBeUndefined();
    f.raceRetirement();
    await expect(assertDeviceContext(f.db, identity, ownerContext)).rejects.toMatchObject({ statusCode: 401 });
    f.retireAndCorrect();
    await expect(assertDeviceContext(f.db, identity, ownerContext)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects installation proof during slot reconciliation before session issuance", async () => {
    const f = fixture();
    await expect(f.store.exchangeIosPilot(uid, id, credential)).resolves.toMatchObject({ epoch });
    f.raceRetirement();
    await expect(f.store.exchangeIosPilot(uid, id, credential)).rejects.toMatchObject({ statusCode: 403 });
    f.retireAndCorrect();
    await expect(f.store.exchangeIosPilot(uid, id, credential)).rejects.toMatchObject({ statusCode: 403 });
  });
});
