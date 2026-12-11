import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AccessDeviceSchema, DeviceEnrollmentSchema, DeviceRenameSchema, IosEnrollmentSchema, IdSchema, type AccessDevice, type IosEnrollment } from "@mdc/contracts";
import type { Auth } from "firebase-admin/auth";
import { Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { DependencyUnavailable, IoWatchdog, type DependencyGuard } from "./io-watchdog.js";

export class DeviceUnauthorized extends Error { statusCode = 401; }
export class DeviceForbidden extends Error { statusCode = 403; }
export class DeviceContextNotFound extends Error { statusCode = 404; }
export type DevicePrincipal = { uid: string; device: AccessDevice };
export type DeviceIdentity = Pick<DevicePrincipal, "uid"> & { deviceId: string };
export const deviceIdentity = (principal: DevicePrincipal): DeviceIdentity => ({ uid: principal.uid, deviceId: principal.device.id });
export interface DeviceAccessPort {
  enroll(uid: string, input: { name: string; platform: "browser" | "desktop" | "android" }): Promise<{ device: AccessDevice; credential: string }>;
  enrollIos?(uid: string, input: IosEnrollment): Promise<{ device: AccessDevice; credential: string }>;
  exchange(uid: string, id: string, credential: string, ios?: true): Promise<AccessDevice>;
  rename(identity: DeviceIdentity, input: { name: string }): Promise<AccessDevice>;
  authenticate(token: string): Promise<DevicePrincipal>;
}
const digest = (value: string) => createHash("sha256").update(value).digest();
export function accessDevice(id: string, value: Record<string, unknown> | undefined): AccessDevice {
  const millis = (v: unknown) => v && typeof v === "object" && "toMillis" in v && typeof v.toMillis === "function" ? v.toMillis() : v;
  return AccessDeviceSchema.parse({ id, ...value, createdAt: millis(value?.createdAt), updatedAt: millis(value?.updatedAt) });
}

/** Live policy is read again inside writes; a request's earlier mode is not a grant. */
export async function assertDeviceContext(db: Firestore, identity: DeviceIdentity, context: Record<string, unknown> | undefined, transaction?: Transaction): Promise<void> {
  const ref = db.doc(`users/${identity.uid}/devices/${identity.deviceId}`);
  const snapshot = await (transaction ? transaction.get(ref) : ref.get());
  let device: AccessDevice;
  try { device = accessDevice(identity.deviceId, snapshot.data()); } catch { throw new DeviceUnauthorized(); }
  if (!context || (device.mode !== "all" && context.originDeviceId !== device.id)) throw new DeviceContextNotFound();
}

/** Authorize deletion against live policy and any retained provenance. Only a wholly
 * absent resource may acquire the caller's origin; an orphan item is not a grant. */
export async function assertDeviceDeletion(db: Firestore, uid: string, identity: DeviceIdentity,
  evidence: (Record<string, unknown> | undefined)[], resourceAbsent: boolean, transaction: Transaction): Promise<string | undefined> {
  if (identity.uid !== uid) throw new DeviceUnauthorized();
  const snapshot = await transaction.get(db.doc(`users/${uid}/devices/${identity.deviceId}`));
  let device: AccessDevice;
  try { device = accessDevice(identity.deviceId, snapshot.data()); } catch { throw new DeviceUnauthorized(); }
  const retained = evidence.filter((record): record is Record<string, unknown> => record !== undefined);
  if ((!retained.length && !resourceAbsent) || (device.mode !== "all" && retained.some(record => record.originDeviceId !== device.id)))
    throw new DeviceContextNotFound();
  const origin = retained.length ? retained[0]!.originDeviceId : device.id;
  return typeof origin === "string" ? origin : undefined;
}

export async function assertFullDevice(db: Firestore, identity: DeviceIdentity, transaction: Transaction): Promise<void> {
  const snapshot = await transaction.get(db.doc(`users/${identity.uid}/devices/${identity.deviceId}`));
  let device: AccessDevice;
  try { device = accessDevice(identity.deviceId, snapshot.data()); } catch { throw new DeviceUnauthorized(); }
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
  async enrollIos(uid: string, input: IosEnrollment) {
    const { name, operationId } = IosEnrollmentSchema.parse(input);
    // The operation ID is a high-entropy secret, retained by the device until
    // proof is durably stored. Firestore retains digests, never either capability.
    const operationRef = this.db.doc(`internalIosEnrollments/${digest(operationId).toString("hex")}`);
    const restoreProof = (id: string) => createHmac("sha256", Buffer.from(operationId, "base64url"))
      .update(JSON.stringify(["mdc-ios-device-proof-v1", uid, id])).digest("base64url");
    const freshId = randomUUID(), now = Timestamp.now();
    return this.iosFirestore(() => this.db.runTransaction(async tx => {
      const prior = await tx.get(operationRef);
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
        return {device, credential};
      }
      const credential = restoreProof(freshId);
      const data = {name, platform:"ios", mode:"own", version:1, createdAt:now, updatedAt:now};
      tx.create(this.db.doc(`users/${uid}/devices/${freshId}`), data);
      tx.create(this.db.doc(`internalDeviceCredentials/${freshId}`), {uid, digest:digest(credential).toString("hex")});
      tx.create(operationRef, {uid, platform:"ios", originalName:name, deviceId:freshId});
      return {device:accessDevice(freshId,data),credential};
    }));
  }
  async exchange(uid: string, id: string, credential: string, ios?: true): Promise<AccessDevice> {
    return ios ? this.iosFirestore(() => this.readProof(uid, id, credential)) : this.readProof(uid, id, credential);
  }
  private async iosFirestore<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await this.io.run("device-auth-firestore", call);
    } catch (error) {
      if (error instanceof DeviceForbidden || error instanceof DeviceUnauthorized || error instanceof DependencyUnavailable) throw error;
      throw new DependencyUnavailable();
    }
  }
  private async readProof(uid: string, id: string, credential: string): Promise<AccessDevice> {
    if (!IdSchema.safeParse(id).success || !/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new DeviceUnauthorized();
    const stored = (await this.db.doc(`internalDeviceCredentials/${id}`).get()).data();
    if (stored?.uid !== uid || typeof stored.digest !== "string" || !/^[a-f0-9]{64}$/.test(stored.digest)) throw new DeviceUnauthorized();
    if (!timingSafeEqual(Buffer.from(stored.digest, "hex"), digest(credential))) throw new DeviceUnauthorized();
    const device = (await this.db.doc(`users/${uid}/devices/${id}`).get()).data();
    try { return accessDevice(id, device); }
    catch { throw new DeviceUnauthorized(); }
  }
  async authenticate(token: string): Promise<DevicePrincipal> {
    try {
      const claims = await this.io.run("device-auth-token", () => this.auth.verifyIdToken(token));
      const id = IdSchema.parse(claims.mdcDeviceId);
      const snapshot = await this.io.run("device-auth-firestore", () => this.db.doc(`users/${claims.uid}/devices/${id}`).get());
      const device = accessDevice(id, snapshot.data());
      return { uid: claims.uid, device };
    } catch (error) {
      if (error instanceof DependencyUnavailable) throw error;
      throw new DeviceUnauthorized();
    }
  }
  async rename(identity: DeviceIdentity, input: { name: string }): Promise<AccessDevice> {
    const { name } = DeviceRenameSchema.parse(input);
    const ref = this.db.doc(`users/${identity.uid}/devices/${identity.deviceId}`);
    return this.db.runTransaction(async tx => {
      const current = await tx.get(ref);
      let device: AccessDevice;
      try { device = accessDevice(identity.deviceId, current.data()); } catch { throw new DeviceUnauthorized(); }
      const updatedAt = Timestamp.now();
      tx.update(ref, { name, updatedAt });
      return { ...device, name, updatedAt: updatedAt.toMillis() };
    });
  }
}
