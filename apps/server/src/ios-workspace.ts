import { randomUUID } from "node:crypto";
import { IdSchema } from "@mdc/contracts";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { iosPilotMarkerPath, iosPilotSlotPath, matchesIosPilotSlot } from "./ios-pilot.js";

export const IOS_WORKSPACE_HEADER = "x-mdc-ios-workspace";
export const IOS_WORKSPACE_PROTOCOL = "1";
export const IOS_WORKSPACE_APPROVAL_PATH = "internalIosWorkspace/approval";
export const iosWorkspaceInstallationPath = (deviceId: string) => `internalIosWorkspaceInstallations/${deviceId}`;
export const isIosWorkspaceOwner = (uid: unknown): uid is string =>
  typeof uid === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(uid);

type WorkspaceInstallation = { uid: string; deviceId: string };
type WorkspaceApproval = WorkspaceInstallation & { epoch: string };

function parseApproval(data: Record<string, unknown> | undefined): WorkspaceApproval | undefined {
  if (!data || Object.keys(data).length !== 3 || !isIosWorkspaceOwner(data.uid)) return undefined;
  const deviceId = IdSchema.safeParse(data.deviceId), epoch = IdSchema.safeParse(data.epoch);
  if (!deviceId.success || !epoch.success) return undefined;
  return { uid: data.uid, deviceId: deviceId.data, epoch: epoch.data };
}

function matches(approval: WorkspaceApproval, { uid, deviceId }: WorkspaceInstallation): boolean {
  return approval.uid === uid && approval.deviceId === deviceId;
}

export async function activeIosWorkspaceEpoch(db: Firestore, tx: Transaction, installation: WorkspaceInstallation) {
  const approval = parseApproval((await tx.get(db.doc(IOS_WORKSPACE_APPROVAL_PATH))).data());
  if (!approval || !matches(approval, installation)) return undefined;
  const history = (await tx.get(db.doc(iosWorkspaceInstallationPath(installation.deviceId)))).data();
  return history?.uid === installation.uid && history.deviceId === installation.deviceId ? approval.epoch : undefined;
}

/** Operators can activate one existing native installation at a time. */
export async function setIosWorkspaceApproval(db: Firestore, installation: WorkspaceInstallation, action: "approve" | "revoke" | "status") {
  const { uid, deviceId } = installation;
  if (!isIosWorkspaceOwner(uid) || !IdSchema.safeParse(deviceId).success) throw new Error("Invalid iPad workspace installation");
  const ref = db.doc(IOS_WORKSPACE_APPROVAL_PATH);
  const epoch = randomUUID();
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    const approval = parseApproval(snapshot.data());
    if (snapshot.exists && (!approval || !matches(approval, installation))) {
      if (action === "status") return "unavailable";
      throw new Error("Different or invalid iPad workspace approval");
    }
    if (action === "status") return approval ? "approved" : "inactive";
    if (action === "revoke") {
      if (approval) tx.delete(ref);
      return "revoked";
    }

    const historyRef = db.doc(iosWorkspaceInstallationPath(deviceId));
    const [grant, proof, pilot, pilotOwner, history] = await tx.getAll(
      db.doc(`users/${uid}/devices/${deviceId}`), db.doc(`internalDeviceCredentials/${deviceId}`),
      db.doc(iosPilotMarkerPath(deviceId)), db.doc(iosPilotSlotPath(uid)), historyRef,
    );
    const device = grant?.data(), credential = proof?.data();
    if (device?.platform !== "ios" || !["own", "all"].includes(device.mode) ||
        credential?.uid !== uid || credential.iosPilotEpoch !== undefined ||
        typeof credential.digest !== "string" || !/^[a-f0-9]{64}$/.test(credential.digest) ||
        pilot?.exists) throw new Error("Ineligible iPad workspace installation");

    // Retirement intentionally preserves the pilot slot and its tombstone.
    // Only an unrelated, freshly enrolled installation may follow that pilot.
    if (pilotOwner?.exists) {
      const prior = pilotOwner.data();
      const priorId = IdSchema.safeParse(prior?.deviceId);
      if (!priorId.success || priorId.data === deviceId ||
          !matchesIosPilotSlot(priorId.data, prior?.epoch, prior)) throw new Error("Invalid pilot slot");
      const marker = (await tx.get(db.doc(iosPilotMarkerPath(priorId.data)))).data();
      if (!marker || Object.keys(marker).length !== 4 || marker.uid !== uid ||
          marker.deviceId !== priorId.data || marker.epoch !== prior?.epoch || marker.state !== "retired")
        throw new Error("Previous pilot must be retired");
    }

    if ((approval && !history?.exists) ||
        (history?.exists && (history.get("uid") !== uid || history.get("deviceId") !== deviceId)))
      throw new Error("Different or invalid iPad workspace installation");
    if (!history?.exists) tx.create(historyRef, { uid, deviceId });
    if (!approval) tx.create(ref, { uid, deviceId, epoch });
    return "approved";
  });
}
