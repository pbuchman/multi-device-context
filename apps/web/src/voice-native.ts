import { ContentSchema, IdSchema, type Id } from "@mdc/contracts";
import type { ItemIdentity } from "./model.js";

export type NativeVoiceItem = ItemIdentity & {
  createdAt: number;
  contentType: string;
  size: number;
  name: string;
  durationMs?: number;
  originDeviceId?: Id;
  createsContext?: boolean;
  status: "pending" | "uploading" | "paused" | "failed";
};
export type NativeVoiceState = {
  recording: boolean;
  starting?: boolean;
  saving?: boolean;
  itemId?: Id;
  contextId?: Id;
  createdAt?: number;
  pending: NativeVoiceItem[];
  accepted?: Array<ItemIdentity & { durationMs?: number }>;
  savedChat?: ItemIdentity;
  heldItemIds?: Id[];
  reviewToken?: string;
  error?: string;
  notice?: string;
  needsLogin?: boolean;
  handsFreeEnabled?: boolean;
  recordingVisibility?: "app-blocked" | "channel-blocked";
};
export type NativeVoiceBridge = {
  configure(options: { chatOpen?: boolean; uid: string; deviceId: Id; contextId: Id; createsContext: boolean; originDeviceId?: Id }): Promise<unknown>;
  state(): Promise<NativeVoiceState>;
  toggle(options: Record<string, never>): Promise<unknown>;
  cancel(options: ItemIdentity): Promise<{ cancelled: boolean }>;
  read(options: ItemIdentity & { offset: number; length: number }): Promise<{ data: string }>;
  delete(options: ItemIdentity & { forgetContext?: true }): Promise<unknown>;
  retry(options: ItemIdentity): Promise<unknown>;
  invalidate(): Promise<unknown>;
  reviewSignOut?(options: { uid: string; deviceId: Id }): Promise<NativeVoiceReview>;
  acknowledgeSavedChat?(options: ItemIdentity): Promise<unknown>;
  openShortcutSettings?(): Promise<unknown>;
  openRecordingNotificationSettings?(): Promise<unknown>;
  setMeterVisible?(options: { itemId: Id; visible: boolean }): Promise<unknown>;
  addListener(event: "voiceChanged", callback: () => void): Promise<{ remove(): Promise<void> }>;
  addListener(event: "voiceLevel", callback: (event: { itemId: Id; level: number }) => void): Promise<{ remove(): Promise<void> }>;
};

export type NativeVoiceReview = { pending: readonly Id[]; active: readonly Id[]; reviewToken?: string };

export const emptyNativeVoiceState: NativeVoiceState = { recording: false, pending: [] };

export function nativeVoiceVisible(item: NativeVoiceItem, mode: "all" | "own", deviceId: Id): boolean {
  return (mode === "all" || (item.originDeviceId ? item.originDeviceId === deviceId : item.createsContext === true))
    && IdSchema.safeParse(item.contextId).success && IdSchema.safeParse(item.itemId).success
    && Number.isFinite(item.createdAt) && typeof item.contentType === "string" && item.contentType.startsWith("audio/")
    && ContentSchema.safeParse({ kind: "attachment", name: item.name, size: item.size, contentType: item.contentType }).success;
}

export async function nativeVoiceBytes(bridge: NativeVoiceBridge, item: ItemIdentity, size: number, current: () => boolean): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size;) {
    if (!current()) throw new Error("This recording is unavailable on this device.");
    const length = Math.min(512 * 1024, size - offset);
    const { data } = await bridge.read({ ...item, offset, length });
    if (!current()) throw new Error("This recording is unavailable on this device.");
    const decoded = atob(data);
    if (decoded.length !== length) throw new Error("The local audio file changed. Try again after it syncs.");
    for (let index = 0; index < decoded.length; index++) bytes[offset + index] = decoded.charCodeAt(index);
    offset += length;
  }
  return bytes;
}

export function nativeVoiceInventory(state: NativeVoiceState) {
  return {
    pending: [...new Set([...state.pending.map(item => item.itemId), ...state.heldItemIds ?? []])],
    active: (state.recording || state.starting || state.saving) && state.itemId ? [state.itemId] : [],
    ...(state.reviewToken ? { reviewToken: state.reviewToken } : {}),
  };
}
