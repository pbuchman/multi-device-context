import { expect, it } from "vitest";
import { nativeVoiceInventory, nativeVoiceVisible, type NativeVoiceItem } from "./voice-native.js";

const ownDevice = "11111111-1111-4111-8111-111111111111";
const otherDevice = "22222222-2222-4222-8222-222222222222";
const recording: NativeVoiceItem = {
  contextId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", itemId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  createdAt: 1, contentType: "audio/mp4", size: 1, name: "Voice note.m4a", status: "pending",
};

it("allows only native recordings with matching context provenance in restricted mode", () => {
  expect(nativeVoiceVisible({ ...recording, originDeviceId: otherDevice }, "all", ownDevice)).toBe(true);
  expect(nativeVoiceVisible(recording, "own", ownDevice)).toBe(false);
  expect(nativeVoiceVisible({ ...recording, originDeviceId: otherDevice }, "own", ownDevice)).toBe(false);
  expect(nativeVoiceVisible({ ...recording, originDeviceId: ownDevice }, "own", ownDevice)).toBe(true);
  expect(nativeVoiceVisible({ ...recording, createsContext: true }, "own", ownDevice)).toBe(true);
});

it("uses opaque held IDs only for reviewed sign-out", () => {
  expect(nativeVoiceInventory({ recording: false, pending: [], heldItemIds: [recording.itemId] })).toEqual({ pending: [recording.itemId], active: [] });
});
