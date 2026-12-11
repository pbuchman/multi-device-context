import { IdSchema, type AccessDevice } from "@mdc/contracts";

export const iosPilotMarkerPath = (deviceId: string) => "internalIosPilotInstallations/" + deviceId;
export const iosPilotSlotPath = (uid: string) => "internalIosPilotOwners/" + uid;

export function isActiveIosPilot(
  uid: string, device: AccessDevice, epoch: unknown, marker: Record<string, unknown> | undefined,
): epoch is string {
  return device.platform === "ios" && device.mode === "own" && IdSchema.safeParse(epoch).success &&
    !!marker && Object.keys(marker).length === 4 && marker.uid === uid &&
    marker.deviceId === device.id && marker.epoch === epoch && marker.state === "active";
}
