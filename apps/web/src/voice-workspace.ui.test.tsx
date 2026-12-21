// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

function renderAndroidRecorder(contexts: ContextRecord[] = [], recordingVisibility?: NativeVoiceState["recordingVisibility"]) {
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
  let emitLevel: ((event: { itemId: string; level: number }) => void) | undefined;
  const setMeterVisible = vi.fn(async (_options: { itemId: string; visible: boolean }) => {});
  const audio = { createdAt: Date.now(), contentType: "audio/mp4", size: 2, name: "Voice note.m4a", durationMs: 18_400, status: "pending" as const };
  const foreign = { ...audio, contextId: foreignContextId, itemId: foreignItemId, originDeviceId: foreignDeviceId, createsContext: false };
  let state: NativeVoiceState = { recording: false, pending: [foreign] };
  const remove = vi.fn<NativeVoiceBridge["delete"]>(async ({ contextId, itemId }) => {
    expect(await outbox.cancelled()).toMatchObject({ items: [{ contextId, itemId }] });
    state = { ...state, pending: state.pending.filter(record => record.itemId !== itemId) }; emit?.();
  });
  const read = vi.fn(async () => ({ data: "AAA=" }));
  const acknowledgeSavedChat = vi.fn(async () => {});
  const openRecordingNotificationSettings = vi.fn(async () => {});
  const cancel = vi.fn(async ({ contextId, itemId }: { contextId: string; itemId: string }) => {
    if (!state.recording || state.contextId !== contextId || state.itemId !== itemId) return { cancelled: false };
    state = { recording: false, pending: state.pending };
    emit?.();
    return { cancelled: true };
  });
  const finish = () => {
    state = { recording: false, pending: [...state.pending, { ...audio, contextId: state.contextId!, itemId: state.itemId!, createsContext: true, originDeviceId: device.id }] };
    emit?.();
  };
  const voice: NativeVoiceBridge = {
    acknowledgeSavedChat, cancel, openRecordingNotificationSettings,
    configure: async options => { destination = options; }, state: async () => state,
    toggle: async () => {
      if (state.recording) { finish(); return; }
      state = { ...state, recording: true, ...(recordingVisibility ? { recordingVisibility } : {}), contextId: destination.contextId, itemId: crypto.randomUUID() };
      emit?.();
    }, read, delete: remove,
    retry: async ({ contextId, itemId }) => {
      state = { ...state, pending: state.pending.map(record => record.contextId === contextId && record.itemId === itemId
        ? { ...record, status: "uploading" } : record) };
      emit?.();
    }, invalidate: async () => {},
    setMeterVisible,
    addListener: async (event: "voiceChanged" | "voiceLevel", listener: (() => void) | ((event: { itemId: string; level: number }) => void)) => {
      if (event === "voiceLevel") {
        emitLevel = listener;
        return { async remove() { emitLevel = undefined; } };
      }
      emit = listener as () => void;
      return { async remove() { emit = undefined; } };
    },
  };
  localStorage.setItem(`mdc-voice-intro:${outbox.namespace}:${device.id}`, "1");
  const rename = vi.fn(async () => {});
  let publishContexts: (records: ContextRecord[]) => void;
  const services: WorkspaceServices = { platformKind: "android", accessMode: "own", viewer, device, outbox, nativeVoice: voice,
    cloud: { subscribeContexts: notify => { publishContexts = records => notify({ records, fromCache: false, hasPendingWrites: false }); publishContexts(contexts); return () => {}; }, subscribeItems: () => () => {},
      renameContext: rename, async deleteContext() {}, async deleteItem() {}, async attachmentBytes() { return new Uint8Array(); } },
    remove: (contextId, itemId, empty, local) => operations.remove(contextId, itemId, empty, local),
    async drain() {}, async copyText() {}, async copyFile() {}, async saveFile() { return true; }, async signOut() {},
  };
  const { container } = render(<ContextWorkspace services={services} />);
  const start = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Record voice note" }));
    const stop = await screen.findByRole("button", { name: "Stop and save recording" });
    return { itemId: state.itemId!, contextId: state.contextId!, stop };
  };
  const capture = async () => {
    const { stop } = await start();
    fireEvent.click(stop);
    await screen.findByRole("button", { name: "Options for Voice note.m4a" });
    return state.pending.find(record => record.itemId !== foreignItemId)!;
  };
  const syncVoice = (contextId: string, title: string) => act(() => {
    const accepted = state.pending.filter(item => item.contextId === contextId);
    state = { recording: false, pending: state.pending.filter(item => item.contextId !== contextId), accepted };
    emit?.();
    publishContexts([...contexts, { id: contextId, title, createdAt: 1, updatedAt: 2, syncState: "synced", originDeviceId: device.id }]);
  });
  const savedShortcut = (contextId: string, itemId: string) => act(() => {
    state = { recording: false, pending: [{ ...audio, contextId, itemId, createsContext: true, originDeviceId: device.id }],
      savedChat: { contextId, itemId } };
    emit?.();
  });
  return { destination: () => destination, start, capture, container, outbox, read, remove, setOnline, syncVoice, rename, setMeterVisible, savedShortcut, acknowledgeSavedChat, cancel, finish, openRecordingNotificationSettings,
    sendLevel: (itemId: string, level: number) => act(() => emitLevel?.({ itemId, level })) };
}

it("suspends the hands-free chat while the compact chat list covers it", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { destination, outbox } = renderAndroidRecorder();
  try {
    await waitFor(() => expect(destination().chatOpen).toBe(true));
    const { contextId } = destination();
    fireEvent.click(screen.getByRole("button", { name: "Open chats menu" }));
    await waitFor(() => expect(destination()).toMatchObject({ contextId, chatOpen: false }));
    fireEvent.click(screen.getByRole("button", { name: "Close chats menu" }));
    await waitFor(() => expect(destination()).toMatchObject({ contextId, chatOpen: true }));
  } finally { outbox.close(); vi.unstubAllGlobals(); }
});

it.each([
  ["app-blocked", "Open app notification settings"],
  ["channel-blocked", "Open recording notification settings"],
] as const)("shows direct settings during Android recording when notifications are %s", async (visibility, label) => {
  const { start, outbox, openRecordingNotificationSettings } = renderAndroidRecorder([], visibility);
  try {
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    const { stop } = await start();
    expect(screen.getByText("The recording indicator may not be visible outside Multi Device Context.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(openRecordingNotificationSettings).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Stop and save recording" })).toBe(stop);
    fireEvent.click(stop);
    await waitFor(() => expect(screen.queryByRole("button", { name: label })).toBeNull());
    expect(await screen.findAllByRole("button", { name: "Options for Voice note.m4a" })).toHaveLength(1);
  } finally { outbox.close(); }
});

it("keeps Android recording when dismissed, then cancels the exact active take without creating a message or deletion", async () => {
  const { start, outbox, remove, cancel, container } = renderAndroidRecorder();
  try {
    const { contextId, itemId, stop } = await start();
    const cancelButton = screen.getByRole("button", { name: "Cancel recording" });
    fireEvent.click(cancelButton);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(cancelButton));
    expect(screen.getByRole("button", { name: "Stop and save recording" })).toBe(stop);

    fireEvent.click(cancelButton);
    fireEvent.mouseDown(container.querySelector(".modal-backdrop")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cancel).not.toHaveBeenCalled();

    fireEvent.click(cancelButton);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Discard this recording?" })).getByRole("button", { name: "Discard" }));
    await screen.findByText("Recording discarded");
    await screen.findByRole("button", { name: "Record voice note" });
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ contextId, itemId });
    expect(remove).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Options for Voice note.m4a" })).toBeNull();
    expect(await outbox.list()).toEqual([]);
    expect(await outbox.deletions()).toEqual([]);
  } finally { outbox.close(); }
});

it("dismisses the discard confirmation when an external Android stop saves the take first", async () => {
  const { start, outbox, cancel, finish } = renderAndroidRecorder();
  try {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    expect(screen.getByRole("dialog", { name: "Discard this recording?" })).toBeTruthy();
    await act(async () => { finish(); });
    await screen.findByRole("button", { name: "Options for Voice note.m4a" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
    expect(screen.queryByText("Recording discarded")).toBeNull();
  } finally { outbox.close(); }
});

it("does not announce success when the native recorder reports that a save won the race", async () => {
  const { start, outbox, cancel, finish } = renderAndroidRecorder();
  try {
    const identity = await start();
    cancel.mockImplementationOnce(async () => { finish(); return { cancelled: false }; });
    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard" }));
    await screen.findByRole("button", { name: "Options for Voice note.m4a" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ contextId: identity.contextId, itemId: identity.itemId });
    expect(screen.queryByText("Recording discarded")).toBeNull();
  } finally { outbox.close(); }
});

it("updates the inline waveform only for the active Android recording", async () => {
  const { start, container, outbox, sendLevel, setMeterVisible } = renderAndroidRecorder();
  try {
    const { itemId, stop } = await start();
    await waitFor(() => expect(setMeterVisible).toHaveBeenLastCalledWith({ itemId, visible: true }));
    const wave = container.querySelector<HTMLElement>(".voice-level-wave")!;
    expect(wave.hidden).toBe(true);
    sendLevel(foreignItemId, 0.9);
    expect(wave.hidden).toBe(true);
    sendLevel(itemId, 0);
    expect(wave.hidden).toBe(false);
    expect(wave.getAttribute("aria-hidden")).toBe("true");
    const bars = [...wave.querySelectorAll<HTMLElement>(".voice-level-bar")];
    expect(bars.length).toBeGreaterThanOrEqual(24);
    const baseline = bars.at(-1)!.style.transform;
    sendLevel(itemId, 0.6);
    const crest = bars.at(-1)!.style.transform;
    expect(crest).not.toBe(baseline);
    sendLevel(itemId, 0);
    expect(bars.at(-1)!.style.transform).toBe(baseline);
    expect(bars.at(-2)!.style.transform).toBe(crest);
    fireEvent.click(stop);
    await waitFor(() => expect(setMeterVisible).toHaveBeenLastCalledWith({ itemId, visible: false }));
    expect(container.querySelector(".voice-level-wave")).toBeNull();
  } finally { outbox.close(); }
});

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
  expect(screen.getByText("0:18", { exact: true })).toBeTruthy();
  expect(screen.queryByText("2 B", { exact: true })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Options for Voice note.m4a" }));
  expect(within(screen.getByRole("dialog")).getByText("2 B", { exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Delete message…" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete message" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith({ contextId: old.contextId, itemId: old.itemId, forgetContext: true }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Options for Voice note.m4a" })).toBeNull());
  expect(await outbox.deletions()).toMatchObject([{ contextId: old.contextId, itemId: old.itemId, deleteEmptyContext: true }]);
  const next = await capture();
  expect(next.contextId).not.toBe(old.contextId);
  expect((await outbox.cancelled()).items).toEqual([{ contextId: old.contextId, itemId: old.itemId }]);
  outbox.close();
});

it("opens the confirmed voice chat by link and preserves an unsent message alongside its synced title", async () => {
  const { capture, outbox, syncVoice, rename } = renderAndroidRecorder();
  try {
    const { contextId } = await capture();
    const composer = screen.getByRole("textbox", { name: "Message to yourself" });
    fireEvent.change(composer, { target: { value: "A draft for later" } });
    syncVoice(contextId, "A title from the recording");
    await screen.findByRole("heading", { name: "A title from the recording" });
    expect((composer as HTMLTextAreaElement).value).toBe("A draft for later");
    expect(location.pathname).toBe(`/contexts/${contextId}`);
    fireEvent.click(screen.getByRole("button", { name: "Chat options" }));
    expect(await screen.findByRole("button", { name: /Copy link/ })).toBeTruthy();
    expect(rename).not.toHaveBeenCalled();
  } finally { outbox.close(); }
});

it("queues the follow-up text in the recording's chat and reopens that same chat after confirmation", async () => {
  const { capture, outbox, syncVoice } = renderAndroidRecorder();
  try {
    const { contextId } = await capture();
    const composer = screen.getByRole("textbox", { name: "Message to yourself" });
    fireEvent.change(composer, { target: { value: "Follow-up text" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(async () => expect(await outbox.list()).toMatchObject([{ contextId, content: { text: "Follow-up text" } }]));
    syncVoice(contextId, "A title from the follow-up");
    await screen.findByRole("heading", { name: "A title from the follow-up" });
    expect(location.pathname).toBe(`/contexts/${contextId}`);
    expect(screen.getByRole("button", { name: /^Play voice note/ })).toBeTruthy();
  } finally { outbox.close(); }
});

it("opens the shortcut's saved chat offline, focuses its audio and handles a repeated snapshot only once", async () => {
  const prior = { id: crypto.randomUUID(), title: "Previous chat", createdAt: 1, updatedAt: 2,
    originDeviceId: device.id, syncState: "synced" as const };
  const { outbox, savedShortcut, acknowledgeSavedChat } = renderAndroidRecorder([prior]);
  try {
    const priorButton = await screen.findByRole("button", { name: prior.title });
    fireEvent.click(priorButton);
    const contextId = crypto.randomUUID(), itemId = crypto.randomUUID();
    savedShortcut(contextId, itemId);
    await screen.findByRole("heading", { name: "Voice note" });
    const play = await screen.findByRole("button", { name: /^Play voice note/ });
    expect(location.pathname).toBe(`/contexts/${contextId}`);
    await waitFor(() => expect(document.activeElement?.getAttribute("data-item-id")).toBe(itemId));
    const card = play.closest("article")!;
    expect(card.hasAttribute("data-saved-highlight")).toBe(true);
    expect(card.hasAttribute("data-shortcut-focus")).toBe(true);
    play.focus();
    expect(card.hasAttribute("data-shortcut-focus")).toBe(false);
    expect(card.hasAttribute("data-saved-highlight")).toBe(true);
    expect(acknowledgeSavedChat).toHaveBeenCalledWith({ contextId, itemId });
    fireEvent.click(priorButton);
    savedShortcut(contextId, itemId);
    await screen.findByRole("heading", { name: prior.title });
    expect(acknowledgeSavedChat).toHaveBeenCalledTimes(1);
  } finally { outbox.close(); }
});

it("retries a failed handoff acknowledgement without pulling the user away from a different chat", async () => {
  const prior = { id: crypto.randomUUID(), title: "Other chat", createdAt: 1, updatedAt: 2,
    originDeviceId: device.id, syncState: "synced" as const };
  const { outbox, savedShortcut, acknowledgeSavedChat } = renderAndroidRecorder([prior]);
  try {
    acknowledgeSavedChat.mockRejectedValueOnce(new Error("Native session reloading"));
    const contextId = crypto.randomUUID(), itemId = crypto.randomUUID();
    const other = await screen.findByRole("button", { name: prior.title });
    savedShortcut(contextId, itemId);
    await screen.findByRole("heading", { name: "Voice note" });
    fireEvent.click(other);
    savedShortcut(contextId, itemId);
    await waitFor(() => expect(acknowledgeSavedChat).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("heading", { name: prior.title })).toBeTruthy();
  } finally { outbox.close(); }
});
