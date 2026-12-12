import { iosPilotMarkerPath, iosPilotSlotPath, isActiveIosPilot, matchesIosPilotSlot } from "./ios-pilot.js";
import { activeIosWorkspaceEpoch, iosWorkspaceInstallationPath } from "./ios-workspace.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AccessDeviceSchema, DeviceEnrollmentSchema, DeviceRenameSchema, IosEnrollmentSchema, IdSchema, type AccessDevice, type IosEnrollment } from "@mdc/contracts";
import type { Auth } from "firebase-admin/auth";
import { Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { DependencyUnavailable, IoWatchdog, type DependencyGuard } from "./io-watchdog.js";
import {
  IosWriteAdmissionRequestSchema, IosWriteAdmissionUnavailable, IosWriteStatusRequestSchema, initialIosWriteAdmission,
  iosWriteAdmissionOperationDigest, iosWriteAdmissionPath, parseIosWriteAdmission, validAdmissionOwner,
  type IosWriteAdmissionRequest, type IosWriteAdmissionResponse, type IosWriteStatusRequest, type IosWriteStatusResponse,
} from "./ios-write-admission.js";

export class DeviceUnauthorized extends Error { statusCode = 401; }
export class DeviceForbidden extends Error { statusCode = 403; }
export class DeviceContextNotFound extends Error { statusCode = 404; }
export type DevicePrincipal = { uid: string; device: AccessDevice; iosPilotEpoch?: string; iosWorkspaceEpoch?: string };
export type DeviceIdentity = Pick<DevicePrincipal, "uid" | "iosPilotEpoch" | "iosWorkspaceEpoch"> & { deviceId: string };
export function allowsDeviceMutation({ device, iosPilotEpoch, iosWorkspaceEpoch }: DevicePrincipal): boolean {
  return device.platform === "ios" ? iosPilotEpoch === undefined && iosWorkspaceEpoch !== undefined
    : device.platform === "browser" || device.platform === "desktop" || device.platform === "android";
}
export const deviceIdentity = ({ uid, device, iosPilotEpoch, iosWorkspaceEpoch }: DevicePrincipal): DeviceIdentity => ({
  uid, deviceId: device.id,
  ...(iosPilotEpoch ? { iosPilotEpoch } : {}),
  ...(iosWorkspaceEpoch ? { iosWorkspaceEpoch } : {}),
});
type IosEnrollmentResult = { device: AccessDevice; credential: string; freshWriteAdmission?: true };

export interface DeviceAccessPort {
  enroll(uid: string, input: { name: string; platform: "browser" | "desktop" | "android" }): Promise<{ device: AccessDevice; credential: string }>;
  enrollIos?(uid: string, input: IosEnrollment, eligibleForWriteAdmission?: true): Promise<IosEnrollmentResult>;
  enrollIosPilot?(uid: string, input: IosEnrollment): Promise<IosEnrollmentResult>;
  exchangeIosPilot?(uid: string, id: string, credential: string): Promise<{ device: AccessDevice; epoch: string }>;
  exchangeIosWorkspace?(uid: string, id: string, credential: string): Promise<{ device: AccessDevice; epoch?: string }>;
  admitIosWrite?(uid: string, input: IosWriteAdmissionRequest): Promise<IosWriteAdmissionResponse>;
  statusIosWrite?(uid: string, input: IosWriteStatusRequest): Promise<IosWriteStatusResponse>;
  exchange(uid: string, id: string, credential: string, ios?: true): Promise<AccessDevice>;
  rename(identity: DeviceIdentity, input: { name: string }): Promise<AccessDevice>;
  authenticate(token: string): Promise<DevicePrincipal>;
}
const digest = (value: string) => createHash("sha256").update(value).digest();
export function accessDevice(id: string, value: Record<string, unknown> | undefined): AccessDevice {
  const millis = (v: unknown) => v && typeof v === "object" && "toMillis" in v && typeof v.toMillis === "function" ? v.toMillis() : v;
  return AccessDeviceSchema.parse({ id, ...value, createdAt: millis(value?.createdAt), updatedAt: millis(value?.updatedAt) });
}

function liveAccessDevice(id: string, value: Record<string, unknown> | undefined): AccessDevice {
  try { return accessDevice(id, value); } catch { throw new DeviceUnauthorized(); }
}

/** Read pilot authority at one current transaction point, even when the caller
 * only reads. Separate reads can combine an active marker from before retirement
 * with a corrected slot from after it. Use the default transaction mode without
 * writes rather than the SDK's potentially stale read-only option. */
async function readIosPilotAuthority(db: Firestore, tx: Transaction, uid: string, id: string) {
  const [grant, marker, slot] = await tx.getAll(
    db.doc(`users/${uid}/devices/${id}`), db.doc(iosPilotMarkerPath(id)), db.doc(iosPilotSlotPath(uid)),
  );
  const device = liveAccessDevice(id, grant?.data());
  if (device.id !== id) throw new DeviceUnauthorized();
  return { device, marker: marker?.data(), markerExists: marker?.exists === true, slot: slot?.data() };
}

async function assertWorkspaceEpoch(db: Firestore, tx: Transaction, identity: DeviceIdentity, device: AccessDevice) {
  const { iosWorkspaceEpoch } = identity;
  if (!IdSchema.safeParse(iosWorkspaceEpoch).success || identity.iosPilotEpoch !== undefined ||
      device.platform !== "ios" || device.id !== identity.deviceId ||
      (await tx.get(db.doc(iosPilotMarkerPath(device.id)))).exists ||
      await activeIosWorkspaceEpoch(db, tx, identity) !== iosWorkspaceEpoch) throw new DeviceUnauthorized();
}

// A signed token without the workspace claim keeps own-context access after
// enrollment, including when a later passkey operation promotes the workspace.
async function readonlyDeviceScope(db: Firestore, device: AccessDevice, tx?: Transaction): Promise<AccessDevice> {
  if (device.platform !== "ios" || device.mode !== "all") return device;
  const history = db.doc(iosWorkspaceInstallationPath(device.id));
  return (await (tx ? tx.get(history) : history.get())).exists ? { ...device, mode: "own" } : device;
}

/** Re-read live policy inside each Admin mutation, including writes performed
 * after streaming and committed by a recovery worker. */
export async function assertMutableDevice(db: Firestore, identity: DeviceIdentity, tx: Transaction): Promise<AccessDevice> {
  const device = liveAccessDevice(identity.deviceId, (await tx.get(db.doc(`users/${identity.uid}/devices/${identity.deviceId}`))).data());
  if (identity.iosPilotEpoch !== undefined) throw new DeviceForbidden();
  if (device.platform === "ios" && identity.iosWorkspaceEpoch === undefined) throw new DeviceForbidden();
  if (identity.iosWorkspaceEpoch !== undefined) await assertWorkspaceEpoch(db, tx, identity, device);
  return device;
}

function assertContextScope(device: AccessDevice, context: Record<string, unknown> | undefined) {
  if (!context || (device.mode !== "all" && context.originDeviceId !== device.id)) throw new DeviceContextNotFound();
}

export async function assertDeviceWriteContext(db: Firestore, identity: DeviceIdentity,
  context: Record<string, unknown> | undefined, transaction?: Transaction): Promise<void> {
  const authorize = async (tx: Transaction) => assertContextScope(await assertMutableDevice(db, identity, tx), context);
  await (transaction ? authorize(transaction) : db.runTransaction(authorize));
}

export async function assertDeviceContext(db: Firestore, identity: DeviceIdentity, context: Record<string, unknown> | undefined, transaction?: Transaction): Promise<void> {
  const { uid, deviceId, iosPilotEpoch: epoch } = identity;
  if (identity.iosWorkspaceEpoch !== undefined) return assertDeviceWriteContext(db, identity, context, transaction);
  if (epoch !== undefined) {
    const authorize = async (tx: Transaction) => {
      const { device, marker, slot } = await readIosPilotAuthority(db, tx, uid, deviceId);
      if (!isActiveIosPilot(uid, device, epoch, marker) || !matchesIosPilotSlot(deviceId, epoch, slot)) {
        throw new DeviceUnauthorized();
      }
      if (!context || context.originDeviceId !== device.id) throw new DeviceContextNotFound();
    };
    await (transaction ? authorize(transaction) : db.runTransaction(authorize));
    return;
  }
  const ref = db.doc(`users/${uid}/devices/${deviceId}`);
  const snapshot = await (transaction ? transaction.get(ref) : ref.get());
  assertContextScope(await readonlyDeviceScope(db, liveAccessDevice(deviceId, snapshot.data()), transaction), context);
}

/** Authorize deletion against live policy and any retained provenance. Only a wholly
 * absent resource may acquire the caller's origin; an orphan item is not a grant. */
export async function assertDeviceDeletion(db: Firestore, uid: string, identity: DeviceIdentity,
  evidence: (Record<string, unknown> | undefined)[], resourceAbsent: boolean, transaction: Transaction): Promise<string | undefined> {
  if (identity.uid !== uid) throw new DeviceUnauthorized();
  const device = await assertMutableDevice(db, identity, transaction);
  const retained = evidence.filter((record): record is Record<string, unknown> => record !== undefined);
  if ((!retained.length && !resourceAbsent) || (device.mode !== "all" && retained.some(record => record.originDeviceId !== device.id)))
    throw new DeviceContextNotFound();
  const origin = retained.length ? retained[0]!.originDeviceId : device.id;
  return typeof origin === "string" ? origin : undefined;
}

export async function assertFullDevice(db: Firestore, identity: DeviceIdentity, transaction: Transaction, write = true): Promise<void> {
  if (identity.iosPilotEpoch !== undefined) throw new DeviceForbidden();
  const device = write || identity.iosWorkspaceEpoch !== undefined
    ? await assertMutableDevice(db, identity, transaction)
    : await readonlyDeviceScope(db, liveAccessDevice(identity.deviceId,
        (await transaction.get(db.doc(`users/${identity.uid}/devices/${identity.deviceId}`))).data()), transaction);
  if (device.mode !== "all") throw new DeviceForbidden();
}

export class DeviceAccessStore implements DeviceAccessPort {
  constructor(readonly db: Firestore, private readonly auth: Auth, private readonly io: DependencyGuard = new IoWatchdog()) {}
  async enroll(uid: string, input: { name: string; platform: "browser" | "desktop" | "android" }) {
    const parsed = DeviceEnrollmentSchema.parse(input);
    const id = randomUUID(), credential = randomBytes(32).toString("base64url"), now = Timestamp.now();
    const data = { ...parsed, mode: "own", version: 1, createdAt: now, updatedAt: now };
    await this.db.runTransaction(async transaction => {
      transaction.create(this.db.doc(`users/${uid}/devices/${id}`), data);
      transaction.create(this.db.doc(`internalDeviceCredentials/${id}`), { uid, digest: digest(credential).toString("hex") });
    });
    return { device: accessDevice(id, data), credential };
  }
  enrollIos(uid: string, input: IosEnrollment, eligibleForWriteAdmission?: true): Promise<IosEnrollmentResult> {
    return this.enrollIosInternal(uid, input, eligibleForWriteAdmission, false);
  }
  enrollIosPilot(uid: string, input: IosEnrollment): Promise<IosEnrollmentResult> {
    return this.enrollIosInternal(uid, input, undefined, true);
  }
  private async enrollIosInternal(uid: string, input: IosEnrollment, eligibleForWriteAdmission: true | undefined, pilot: boolean): Promise<IosEnrollmentResult> {
    const { name, operationId } = IosEnrollmentSchema.parse(input);
    if ((eligibleForWriteAdmission === true || pilot) && !validAdmissionOwner(uid)) throw new DeviceForbidden();
    // The operation ID is a high-entropy secret, retained by the device until
    // proof is durably stored. Firestore retains digests, never either capability.
    const operationRef = this.db.doc(`internalIosEnrollments/${digest(operationId).toString("hex")}`);
    const restoreProof = (id: string) => createHmac("sha256", Buffer.from(operationId, "base64url"))
      .update(JSON.stringify(["mdc-ios-device-proof-v1", uid, id])).digest("base64url");
    const freshId = randomUUID(), now = Timestamp.now();
    const epoch = pilot ? randomUUID() : undefined;
    const slot = pilot ? this.db.doc(iosPilotSlotPath(uid)) : undefined;
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const prior = await tx.get(operationRef);
      const existingSlot = slot ? (await tx.get(slot)).data() : undefined;
      if (prior.exists) {
        const previous = prior.data();
        if (previous?.uid !== uid || previous.platform !== "ios" || previous.originalName !== name ||
            !IdSchema.safeParse(previous.deviceId).success) throw new DeviceForbidden();
        const id: string = previous.deviceId;
        const credential = restoreProof(id);
        const [deviceDoc, secretDoc] = await Promise.all([
          tx.get(this.db.doc(`users/${uid}/devices/${id}`)),
          tx.get(this.db.doc(`internalDeviceCredentials/${id}`)),
        ]);
        const secret = secretDoc.data();
        if (secret?.uid !== uid || secret.digest !== digest(credential).toString("hex")) throw new DeviceForbidden();
        let device: AccessDevice;
        try { device = accessDevice(id, deviceDoc.data()); }
        catch { throw new DeviceForbidden(); }
        if (device.platform !== "ios") throw new DeviceForbidden();
        const priorEpoch = previous.iosPilotEpoch;
        if (pilot) {
          const marker = (await tx.get(this.db.doc(iosPilotMarkerPath(id)))).data();
          if (!matchesIosPilotSlot(id, priorEpoch, existingSlot) ||
              secret.iosPilotEpoch !== priorEpoch || !isActiveIosPilot(uid, device, priorEpoch, marker)) throw new DeviceForbidden();
        } else if (priorEpoch !== undefined || secret.iosPilotEpoch !== undefined) throw new DeviceForbidden();
        return { device: await readonlyDeviceScope(this.db, device, tx), credential };
      }
      const credential = restoreProof(freshId);
      const data = {name, platform:"ios", mode:"own", version:1, createdAt:now, updatedAt:now};
      const proofDigest = digest(credential).toString("hex");
      if (slot && epoch) {
        if (existingSlot !== undefined) throw new DeviceForbidden();
        // A missing slot is not fresh enrollment evidence if this owner has
        // ever had a retained marker. Never infer permission to recreate.
        const history = await tx.get(this.db.collection("internalIosPilotInstallations").where("uid", "==", uid).limit(1));
        if (!history.empty) throw new DeviceForbidden();
        tx.create(slot, { deviceId: freshId, epoch });
        tx.create(this.db.doc(iosPilotMarkerPath(freshId)), { uid, deviceId: freshId, epoch, state: "active" });
      }
      tx.create(this.db.doc(`users/${uid}/devices/${freshId}`), data);
      tx.create(this.db.doc(`internalDeviceCredentials/${freshId}`), {uid, digest:proofDigest, ...(epoch ? { iosPilotEpoch: epoch } : {})});
      tx.create(operationRef, {uid, platform:"ios", originalName:name, deviceId:freshId, ...(epoch ? { iosPilotEpoch: epoch } : {})});
      if (eligibleForWriteAdmission === true) {
        // Fresh, explicitly approved enrollment only. The replay branch above
        // does not backfill eligibility, even if a test cohort changes later.
        tx.create(this.db.doc(iosWriteAdmissionPath(freshId)), initialIosWriteAdmission(uid, freshId, proofDigest));
      }
      return {
        device: accessDevice(freshId, data), credential,
        // runTransaction returns this hint only after the actual create commits.
        ...(eligibleForWriteAdmission === true ? { freshWriteAdmission: true as const } : {}),
      };
    }));
  }
  async admitIosWrite(uid: string, input: IosWriteAdmissionRequest): Promise<IosWriteAdmissionResponse> {
    const parsed = IosWriteAdmissionRequestSchema.safeParse(input);
    if (!validAdmissionOwner(uid) || !parsed.success) throw new DeviceForbidden();
    const {deviceId, credential, operationId} = parsed.data;
    const admission = this.db.doc(iosWriteAdmissionPath(deviceId));
    const operationDigest = iosWriteAdmissionOperationDigest(uid, deviceId, operationId);
    const freshAdmissionId = randomUUID();
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const marker = await this.readIosWriteBinding(tx, uid, deviceId, credential);
      if (!marker) throw new IosWriteAdmissionUnavailable();
      if (marker.phase === "consumed") {
        if (!timingSafeEqual(Buffer.from(marker.operationDigest, "hex"), Buffer.from(operationDigest, "hex"))) {
          throw new IosWriteAdmissionUnavailable();
        }
        return { protocolVersion: 1, admissionId: marker.admissionId };
      }
      tx.update(admission, { phase: "consumed", operationDigest, admissionId: freshAdmissionId });
      return { protocolVersion: 1, admissionId: freshAdmissionId };
    }));
  }
  async statusIosWrite(uid: string, input: IosWriteStatusRequest): Promise<IosWriteStatusResponse> {
    const parsed = IosWriteStatusRequestSchema.safeParse(input);
    if (!validAdmissionOwner(uid) || !parsed.success) throw new DeviceForbidden();
    const {deviceId, credential, admissionId} = parsed.data;
    // A current consistent transaction snapshot, not an optionally stale
    // read-only-mode transaction. This path never adds any transaction write.
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const marker = await this.readIosWriteBinding(tx, uid, deviceId, credential);
      if (marker?.phase !== "consumed" || marker.admissionId !== admissionId) throw new DeviceForbidden();
      return { protocolVersion: 1, grantVersion: marker.grantVersion };
    }));
  }

  private async readIosWriteBinding(tx: Transaction, uid: string, deviceId: string, credential: string) {
    // All three records are read together. Neither earlier policy checks,
    // a receipt on its own, nor a cached Firebase identity is authority.
    const [deviceDoc, secretDoc, admissionDoc] = await Promise.all([
      tx.get(this.db.doc(`users/${uid}/devices/${deviceId}`)),
      tx.get(this.db.doc(`internalDeviceCredentials/${deviceId}`)),
      tx.get(this.db.doc(iosWriteAdmissionPath(deviceId))),
    ]);
    const stored = secretDoc.data();
    if (stored?.uid !== uid || stored.iosPilotEpoch !== undefined || typeof stored.digest !== "string" || stored.digest.length !== 64 ||
        !/^[a-f0-9]{64}$/.test(stored.digest) ||
        !timingSafeEqual(Buffer.from(stored.digest, "hex"), digest(credential))) throw new DeviceForbidden();
    let device: AccessDevice;
    try { device = accessDevice(deviceId, deviceDoc.data()); }
    catch { throw new DeviceForbidden(); }
    if (device.id !== deviceId || device.platform !== "ios" || device.mode !== "own") throw new DeviceForbidden();

    const marker = parseIosWriteAdmission(admissionDoc.data());
    if (marker && (marker.uid !== uid || marker.deviceId !== device.id || marker.proofDigest !== stored.digest ||
        marker.grantVersion !== device.version)) throw new DeviceForbidden();
    return marker;
  }

  async exchange(uid: string, id: string, credential: string, ios?: true): Promise<AccessDevice> {
    const read = async (tx?: Transaction) => {
      const stored = await this.readCredential(uid, id, credential, tx);
      const ref = this.db.doc(`users/${uid}/devices/${id}`);
      const device = liveAccessDevice(id, (await (tx ? tx.get(ref) : ref.get())).data());
      if (stored.iosPilotEpoch !== undefined) throw new DeviceForbidden();
      return readonlyDeviceScope(this.db, device, tx);
    };
    return ios ? this.iosFirestore(() => this.db.runTransaction(read)) : read();
  }
  async exchangeIosPilot(uid: string, id: string, credential: string): Promise<{ device: AccessDevice; epoch: string }> {
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const stored = await this.readCredential(uid, id, credential, tx);
      const { device, marker, slot } = await readIosPilotAuthority(this.db, tx, uid, id);
      const epoch: unknown = stored.iosPilotEpoch;
      if (!isActiveIosPilot(uid, device, epoch, marker) || !matchesIosPilotSlot(id, epoch, slot)) {
        throw new DeviceForbidden();
      }
      // The route may issue a token only after runTransaction has returned.
      // Every use of that token still independently checks the live binding.
      return { device, epoch };
    }));
  }
  async exchangeIosWorkspace(uid: string, id: string, credential: string): Promise<{ device: AccessDevice; epoch?: string }> {
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const stored = await this.readCredential(uid, id, credential, tx);
      const grant = await tx.get(this.db.doc(`users/${uid}/devices/${id}`));
      const device = liveAccessDevice(id, grant.data());
      if (device.platform !== "ios" || device.id !== id || stored.iosPilotEpoch !== undefined ||
          (await tx.get(this.db.doc(iosPilotMarkerPath(id)))).exists) throw new DeviceForbidden();
      const epoch = await activeIosWorkspaceEpoch(this.db, tx, { uid, deviceId: id });
      return epoch ? { device, epoch } : { device: await readonlyDeviceScope(this.db, device, tx) };
    }));
  }
  /** Operator integration only; not exposed as an application endpoint. The
   * normal CLI supplies the original enrollment digest. Marker-only recovery
   * after slot loss remains an internal operation, unavailable in that CLI. */
  async retireIosPilot(uid: string, deviceId: string, epoch: string, enrollmentDigest?: string): Promise<void> {
    if (!validAdmissionOwner(uid) || !IdSchema.safeParse(deviceId).success || !IdSchema.safeParse(epoch).success ||
        (enrollmentDigest !== undefined && !/^[a-f0-9]{64}$/.test(enrollmentDigest))) throw new DeviceForbidden();
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const ref = this.db.doc(iosPilotMarkerPath(deviceId));
      const data = (await tx.get(ref)).data();
      if (!data || Object.keys(data).length !== 4 ||
          data.uid !== uid || data.deviceId !== deviceId || data.epoch !== epoch ||
          (data.state !== "active" && data.state !== "retired")) throw new DeviceForbidden();
      if (enrollmentDigest !== undefined) {
        const slot = await tx.get(this.db.doc(iosPilotSlotPath(uid)));
        const [op, grant, proof] = await tx.getAll(
          this.db.doc(`internalIosEnrollments/${enrollmentDigest}`),
          this.db.doc(`users/${uid}/devices/${deviceId}`), this.db.doc(`internalDeviceCredentials/${deviceId}`),
          { fieldMask: ["uid", "deviceId", "epoch", "platform", "mode", "iosPilotEpoch", "digest"] },
        );
        const enrollment = op?.data(), device = grant?.data(), credential = proof?.data();
        if (!matchesIosPilotSlot(deviceId, epoch, slot.data()) || enrollment?.uid !== uid ||
            enrollment.deviceId !== deviceId || enrollment.platform !== "ios" || enrollment.iosPilotEpoch !== epoch ||
            device?.platform !== "ios" || device.mode !== "own" || credential?.uid !== uid || credential.iosPilotEpoch !== epoch ||
            typeof credential.digest !== "string" || !/^[a-f0-9]{64}$/.test(credential.digest)) throw new DeviceForbidden();
      }
      if (data.state === "active") tx.update(ref, { state: "retired" });
    }));
  }
  private async iosFirestore<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await this.io.run("device-auth-firestore", call);
    } catch (error) {
      if (error instanceof DeviceForbidden || error instanceof DeviceUnauthorized ||
          error instanceof IosWriteAdmissionUnavailable || error instanceof DependencyUnavailable) throw error;
      throw new DependencyUnavailable();
    }
  }
  private async readCredential(uid: string, id: string, credential: string, tx?: Transaction) {
    if (!IdSchema.safeParse(id).success || !/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new DeviceUnauthorized();
    const ref = this.db.doc(`internalDeviceCredentials/${id}`);
    const stored = (await (tx ? tx.get(ref) : ref.get())).data();
    if (stored?.uid !== uid || typeof stored.digest !== "string" || !/^[a-f0-9]{64}$/.test(stored.digest)) throw new DeviceUnauthorized();
    if (!timingSafeEqual(Buffer.from(stored.digest, "hex"), digest(credential))) throw new DeviceUnauthorized();
    return stored;
  }
  async authenticate(token: string): Promise<DevicePrincipal> {
    try {
      const claims = await this.io.run("device-auth-token", () => this.auth.verifyIdToken(token));
      const { uid } = claims;
      const id = IdSchema.parse(claims.mdcDeviceId);
      const epoch: unknown = claims.mdcIosPilotEpoch;
      const workspace: unknown = claims.mdcIosWorkspaceEpoch;
      if (workspace !== undefined) {
        const iosWorkspaceEpoch = IdSchema.parse(workspace);
        const identity = { uid, deviceId: id, iosWorkspaceEpoch };
        if (epoch !== undefined) throw new DeviceUnauthorized();
        return await this.iosFirestore(() => this.db.runTransaction(async tx => ({
          uid, iosWorkspaceEpoch, device: await assertMutableDevice(this.db, identity, tx),
        })));
      }
      if (epoch === undefined) {
        const snapshot = await this.io.run("device-auth-firestore", () => this.db.doc(`users/${uid}/devices/${id}`).get());
        const device = liveAccessDevice(id, snapshot.data());
        if (device.platform !== "ios") return { uid, device };
      }
      return await this.iosFirestore(() => this.db.runTransaction(async tx => {
        const { device, marker, markerExists, slot } = await readIosPilotAuthority(this.db, tx, uid, id);
        if (epoch === undefined) {
          if (device.platform !== "ios" || markerExists) throw new DeviceUnauthorized();
          return { uid, device: await readonlyDeviceScope(this.db, device, tx) };
        }
        if (!isActiveIosPilot(uid, device, epoch, marker) || !matchesIosPilotSlot(id, epoch, slot)) {
          throw new DeviceUnauthorized();
        }
        return { uid, device, iosPilotEpoch: epoch };
      }));
    } catch (error) {
      if (error instanceof DependencyUnavailable) throw error;
      throw new DeviceUnauthorized();
    }
  }
  async rename(identity: DeviceIdentity, input: { name: string }): Promise<AccessDevice> {
    const { name } = DeviceRenameSchema.parse(input);
    const ref = this.db.doc(`users/${identity.uid}/devices/${identity.deviceId}`);
    return this.db.runTransaction(async tx => {
      const device = await assertMutableDevice(this.db, identity, tx);
      const updatedAt = Timestamp.now();
      tx.update(ref, { name, updatedAt });
      return { ...device, name, updatedAt: updatedAt.toMillis() };
    });
  }
}
