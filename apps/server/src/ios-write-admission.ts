import { createHash } from "node:crypto";
import { DeviceCredentialSchema, IdSchema, IosEnrollmentSchema } from "@mdc/contracts";

const canonicalDeviceId = IdSchema.refine(id => id === id.toLowerCase());
const canonicalSecret = IosEnrollmentSchema.shape.operationId.length(43);
const ownerPattern = /^[A-Za-z0-9_-]{1,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export const IosWriteAdmissionRequestSchema = DeviceCredentialSchema.extend({
  deviceId: canonicalDeviceId,
  credential: canonicalSecret,
  operationId: canonicalSecret,
}).strict();

export const IosWriteStatusRequestSchema = IosWriteAdmissionRequestSchema.omit({ operationId: true }).extend({
  admissionId: canonicalDeviceId,
}).strict();

export const IOS_WRITE_STATUS_PATH = "/api/device/ios-write-status";
export const IOS_WRITE_PROTOCOL_HEADER = "x-mdc-ios-write-protocol";
export const IOS_WRITE_FRESH_HEADER = "x-mdc-ios-write-fresh";
export const IOS_WRITE_ENROLL_NEGOTIATION = "3";

export type IosWriteAdmissionRequest = ReturnType<typeof IosWriteAdmissionRequestSchema.parse>;
export type IosWriteStatusRequest = ReturnType<typeof IosWriteStatusRequestSchema.parse>;
export type IosWriteStatusResponse = { protocolVersion: 1; grantVersion: 1 };
export type IosWriteAdmissionResponse = { protocolVersion: 1; admissionId: string };

export class IosWriteAdmissionUnavailable extends Error {
  readonly statusCode = 409;
}

type Common = {
  protocolVersion: 1;
  uid: string;
  deviceId: string;
  proofDigest: string;
  grantVersion: 1;
};
export type IosWriteAdmissionMarker =
  | (Common & { phase: "eligible" })
  | (Common & { phase: "consumed"; operationDigest: string; admissionId: string });

export const validAdmissionOwner = (uid: string) => ownerPattern.test(uid);

export const iosWriteAdmissionPath = (deviceId: string) => `internalIosWriteAdmissions/${deviceId}`;

export function initialIosWriteAdmission(uid: string, deviceId: string, proofDigest: string): IosWriteAdmissionMarker {
  return { protocolVersion: 1, uid, deviceId, proofDigest, grantVersion: 1, phase: "eligible" };
}

export function parseIosWriteAdmission(value: Record<string, unknown> | undefined): IosWriteAdmissionMarker | undefined {
  if (!value || value.protocolVersion !== 1 || typeof value.uid !== "string" || !validAdmissionOwner(value.uid) ||
      typeof value.deviceId !== "string" || !canonicalDeviceId.safeParse(value.deviceId).success ||
      typeof value.proofDigest !== "string" || value.proofDigest.length !== 64 || !digestPattern.test(value.proofDigest) ||
      value.grantVersion !== 1) return undefined;
  const common: Common = {
    protocolVersion: 1, uid: value.uid, deviceId: value.deviceId, proofDigest: value.proofDigest, grantVersion: value.grantVersion,
  };
  if (value.phase === "eligible" && Object.keys(value).length === 6) return { ...common, phase: "eligible" };
  if (value.phase === "consumed" && Object.keys(value).length === 8 &&
      typeof value.operationDigest === "string" && value.operationDigest.length === 64 && digestPattern.test(value.operationDigest) &&
      typeof value.admissionId === "string" && canonicalDeviceId.safeParse(value.admissionId).success) {
    return { ...common, phase: "consumed", operationDigest: value.operationDigest, admissionId: value.admissionId };
  }
  return undefined;
}

export function iosWriteAdmissionOperationDigest(uid: string, deviceId: string, operationId: string): string {
  return createHash("sha256").update(JSON.stringify(["mdc-native-ios-write-admission-v1", uid, deviceId, operationId])).digest("hex");
}
