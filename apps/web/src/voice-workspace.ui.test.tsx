// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ContextWorkspace, type WorkspaceServices } from "./App.js";
import { ContextOperations } from "./operations.js";
import { DurableOutbox } from "./outbox.js";
import type { ContextRecord } from "./model.js";
import type { NativeVoiceBridge, NativeVoiceState } from "./voice-native.js";

const device = { id: "00000000-0000-4000-8000-000000000001", name: "Android fixture" };
const foreignDeviceId = "00000000-0000-4000-8000-000000000002";
const foreignContextId = "00000000-0000-4000-8000-000000000003";
const foreignItemId = "00000000-0000-4000-8000-000000000004";
afterEach(() => { cleanup(); localStorage.clear(); history.replaceState({}, "", "/"); vi.restoreAllMocks(); });

function renderAndroidRecorder(contexts: ContextRecord[] = []) {
  const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const setOnline = (online: boolean) => {
    connection.mockReturnValue(online);
    fireEvent(window, new Event(online ? "online" : "offline"));
  };
  const viewer = { uid: crypto.randomUUID(), name: "Synthetic account" };
  const outbox = new DurableOutbox({ projectId: "voice-native", uid: viewer.uid });
  const operations = new ContextOperations(outbox, { deletionMarkers: async () => ({ contexts: [], items: [] }), publish: async () => {}, deleteItem: async () => {}, deleteContext: async () => {} });
  operations.runner.stop();
  let destination: Parameters<NativeVoiceBridge["configure"]>[0];
  let emit: (() => void) | undefined;
  const audio = { createdAt: Date.now(), contentType: "audio/mp4", size: 2, name: "Voice note.m4a", status: "pending" as const };
  const foreign = { ...audio, contextId: foreignContextId, itemId: foreignItemId, originDeviceId: foreignDeviceId, createsContext: false };
  let state: NativeVoiceState = { recording: false, pending: [foreign] };
  const remove = vi.fn<NativeVoiceBridge["delete"]>(async ({ contextId, itemId }) => {
    expect(await outbox.cancelled()).toMatchObject({ items: [{ contextId, itemId }] });
    state = { ...state, pending: state.pending.filter(record => record.itemId !== itemId) }; emit?.();
  });
  const read = vi.fn(async () => ({ data: "AAA=" }));
  const voice: NativeVoiceBridge = {
    configure: async options => { destination = options; }, state: async () => state,
    toggle: async () => {
      if (!state.recording) state = { ...state, recording: true, contextId: destination.contextId, itemId: crypto.randomUUID() };
      else state = { recording: false, pending: [...state.pending, { ...audio, contextId: state.contextId!, itemId: state.itemId!, createsContext: true, originDeviceId: device.id }] };
      emit?.();
    }, read, delete: remove,
    retry: async ({ contextId, itemId }) => {
      state = { ...state, pending: state.pending.map(record => record.contextId === contextId && record.itemId === itemId
        ? { ...record, status: "uploading" } : record) };
      emit?.();
    }, invalidate: async () => {},
    addListener: async (_event, listener) => { emit = listener; return { async remove() { emit = undefined; } }; },
  };
  localStorage.setItem(`mdc-voice-intro:${outbox.namespace}:${device.id}`, "1");
  const services: WorkspaceServices = { platformKind: "android", accessMode: "own", viewer, device, outbox, nativeVoice: voice,
    cloud: { subscribeContexts: emit => { emit({ records: contexts, fromCache: false, hasPendingWrites: false }); return () => {}; }, subscribeItems: () => () => {},
      async renameContext() {}, async deleteContext() {}, async deleteItem() {}, async attachmentBytes() { return new Uint8Array(); } },
    remove: (contextId, itemId, empty, local) => operations.remove(contextId, itemId, empty, local),
    async drain() {}, async copyText() {}, async copyFile() {}, async saveFile() { return true; }, async signOut() {},
  };
  const { container } = render(<ContextWorkspace services={services} />);
  const capture = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Record voice note" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
    await screen.findByRole("button", { name: "Delete Voice note.m4a" });
    return state.pending.find(record => record.itemId !== foreignItemId)!;
  };
  return { capture, container, outbox, read, remove, setOnline };
}

it("keeps a local Android recording below pinned chats and above unpinned history", async () => {
  const now = Date.now();
  const { capture, outbox } = renderAndroidRecorder([
    { id: crypto.randomUUID(), title: "Recent chat", createdAt: now - 2_000, updatedAt: now - 1_000, syncState: "synced", originDeviceId: device.id },
    { id: crypto.randomUUID(), title: "Pinned chat", createdAt: now - 4_000, updatedAt: now - 3_000, pinnedAt: now - 2_000, syncState: "synced", originDeviceId: device.id },
    { id: crypto.randomUUID(), title: "Older chat", createdAt: now - 6_000, updatedAt: now - 5_000, syncState: "synced", originDeviceId: device.id },
  ]);
  try {
    await capture();
    const chats = within(screen.getByRole("navigation", { name: "Your chats" }));
    fireEvent.click(chats.getByRole("button", { name: "Recent chat" }));
    await screen.findByRole("heading", { name: "Recent chat" });
    const voiceChat = chats.getByRole("button", { name: "Voice note" });
    expect(chats.getAllByRole("button", { name: /^(Pinned chat|Voice note|Recent chat|Older chat)$/ }).map(button => button.textContent))
      .toEqual(["Pinned chat", "Voice note", "Recent chat", "Older chat"]);
    fireEvent.click(voiceChat);
    await screen.findByRole("heading", { name: "Voice note" });
    await screen.findByRole("button", { name: /^Play voice note/ });
  } finally { outbox.close(); }
});

it("offers retry only when a pending Android recording can be requeued online", async () => {
  const { capture, outbox, setOnline } = renderAndroidRecorder();
  try {
    await capture();
    expect(screen.queryByRole("button", { name: "Retry upload" })).toBeNull();
    setOnline(true);
    fireEvent.click(await screen.findByRole("button", { name: "Retry upload" }));
    await screen.findByText("Uploading recording…");
    expect(screen.queryByRole("button", { name: "Retry upload" })).toBeNull();
  } finally { outbox.close(); }
});

it("hides restricted Android audio and rotates a new offline chat after deleting its only saved recording", async () => {
  const { capture, container, outbox, read, remove } = renderAndroidRecorder();
  const old = await capture();
  expect(container.querySelector(`[data-item-id="${foreignItemId}"]`)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Delete Voice note.m4a" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith({ contextId: old.contextId, itemId: old.itemId, forgetContext: true }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Delete Voice note.m4a" })).toBeNull());
  expect(await outbox.deletions()).toMatchObject([{ contextId: old.contextId, itemId: old.itemId, deleteEmptyContext: true }]);
  const next = await capture();
  expect(next.contextId).not.toBe(old.contextId);
  expect((await outbox.cancelled()).items).toEqual([{ contextId: old.contextId, itemId: old.itemId }]);
  outbox.close();
});
