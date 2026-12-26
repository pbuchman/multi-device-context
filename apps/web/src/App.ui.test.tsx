// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DraftStore } from "./drafts.js";
import { ContextWorkspace, sharePartsFromSnapshot, type WorkspaceServices } from "./App.js";
import type { CloudSnapshot } from "./cloud.js";
import type { ContextRecord, ItemRecord } from "./model.js";
import type { NativeUpdateClient } from "./updates.js";
import type { UpdateState } from "@mdc/contracts";
import { WebVoiceCapture } from "./voice-capture.js";

const alpha = "00000000-0000-4000-8000-000000000001";
const beta = "00000000-0000-4000-8000-000000000002";
const contexts: ContextRecord[] = [
  { id: alpha, title: "Alpha", createdAt: 1, updatedAt: 20, syncState: "synced" },
  { id: beta, title: "Beta", createdAt: 2, updatedAt: 10, syncState: "synced" },
];

afterEach(() => {
  cleanup(); localStorage.clear(); history.replaceState({}, "", "/"); vi.unstubAllGlobals();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
});

function services(initialContexts = contexts) {
  let contextListener: ((snapshot: CloudSnapshot<ContextRecord>) => void) | undefined;
  let contextSnapshot: CloudSnapshot<ContextRecord> = {
    records: initialContexts,
    fromCache: initialContexts.some((context) => context.syncState === "cached"),
    hasPendingWrites: initialContexts.some((context) => context.syncState === "pending"),
  };
  const items = new Map<string, (snapshot: CloudSnapshot<ItemRecord>) => void>();
  const value: WorkspaceServices = {
    viewer: { uid: "user", name: "Alex", email: "alex@example.com" },
    device: { id: "00000000-0000-4000-8000-000000000010", name: "Dell Pro" },
    cloud: {
      subscribeContexts: vi.fn((emit) => {
        contextListener = emit;
        emit(contextSnapshot);
        return () => undefined;
      }),
      subscribeItems: vi.fn((contextId, emit) => {
        items.set(contextId, emit);
        emit({ records: [], fromCache: false, hasPendingWrites: false });
        return () => undefined;
      }),
      renameContext: vi.fn(async () => undefined),
      deleteContext: vi.fn(async () => undefined),
      deleteItem: vi.fn(async () => undefined),
      attachmentBytes: vi.fn(async () => new Uint8Array()),
    },
    outbox: {
      namespace: `project:user:${crypto.randomUUID()}`,
      enqueue: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      clear: vi.fn(async () => undefined),
      retry: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
    },
    drain: vi.fn(async () => undefined),
    copyText: vi.fn(async () => undefined),
    copyFile: vi.fn(async () => undefined),
    saveFile: vi.fn(async () => true),
    signOut: vi.fn(async () => undefined),
  };
  return { value, items, emitContexts: (records: ContextRecord[], metadata = { fromCache: false, hasPendingWrites: false }) => {
    contextSnapshot = { records, ...metadata };
    contextListener?.(contextSnapshot);
  } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("keeps capturing until discard is confirmed, then preserves the browser composer draft without saving audio", async () => {
  const { value } = services([]);
  const stopTrack = vi.fn();
  class Recorder extends EventTarget {
    static isTypeSupported = () => true;
    state = "inactive";
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["audio"]) }));
      this.dispatchEvent(new Event("stop"));
    }
  }
  const capture = new WebVoiceCapture(record => value.outbox.enqueue(record), {
    Recorder: Recorder as unknown as typeof MediaRecorder,
    open: async () => ({ getTracks: () => [{ stop: stopTrack }] }) as unknown as MediaStream,
  });
  value.webVoice = capture;
  localStorage.setItem(`mdc-voice-intro:${value.outbox.namespace}:${value.device.id}`, "1");
  render(<ContextWorkspace services={value} />);

  const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message to yourself" });
  fireEvent.change(composer, { target: { value: "Draft for later" } });
  try {
    await userEvent.click(screen.getByRole("button", { name: "Record voice note" }));
    const cancel = await screen.findByRole("button", { name: "Cancel recording" });
    const stop = screen.getByRole("button", { name: "Stop and save recording" });
    expect(stop.title).toBe("Stop and save recording");
    await userEvent.click(cancel);
    const dialog = screen.getByRole("dialog", { name: "Discard this recording?" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Keep recording" }));
    expect(capture.state().phase).toBe("recording");
    expect(stopTrack).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(capture.state().phase).toBe("recording");

    await userEvent.click(cancel);
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(capture.state().phase).toBe("idle");
    expect(stopTrack).toHaveBeenCalledOnce();
    expect((await screen.findByText("Recording discarded")).getAttribute("role")).toBe("status");
    await waitFor(() => expect(document.activeElement).toBe(composer));
    expect(composer.value).toBe("Draft for later");
    expect(location.pathname).toBe("/");
    expect(value.outbox.enqueue).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Cancel recording" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Play voice note/ })).toBeNull();
  } finally { capture.discard(); }
});

it.each([
  [1280, "light"],
  [360, "dark"],
] as const)("renders update settings at %spx in %s mode", async (width, theme) => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.matchMedia = vi.fn().mockReturnValue({ matches: width < 840, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const t = services();
  t.value.platformKind = "browser";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ uiBuild: "dev" }))));
  render(<ContextWorkspace services={t.value} />);
  await userEvent.click(screen.getByRole("button", { name: /^Open settings / }));
  await userEvent.selectOptions(screen.getByRole("combobox"), theme);

  expect(document.documentElement.dataset.theme).toBe(theme);
  expect(screen.getByText("UI build")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Check for updates" })).toBeTruthy();
});

it("shows native download progress and keeps update failures separate from sync errors", async () => {
  const t = services();
  t.value.platformKind = "desktop";
  let listener: ((state: UpdateState) => void) | undefined;
  const updateError = { status: "error", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", message: "Signature verification failed" } as const;
  t.value.nativeUpdates = {
    getUpdateState: vi.fn(async () => ({ status: "available", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", progress: { transferred: 0, total: 2048, percent: 0 } })),
    checkForUpdates: vi.fn(async () => updateError),
    startUpdate: vi.fn(async () => updateError), installUpdate: vi.fn(async () => undefined),
    onUpdateState: vi.fn(), subscribe: vi.fn(next => { listener = next; return () => { listener = undefined; }; }),
  } as unknown as NativeUpdateClient;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ uiBuild: "dev" }))));
  render(<ContextWorkspace services={t.value} />);
  await userEvent.click(screen.getByRole("button", { name: /^Open settings / }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("1.1.0 · 2 KB"));
  await act(async () => listener?.({ status: "downloading", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", progress: { transferred: 1024, total: 2048, percent: 50 } }));

  expect(screen.getAllByText(/50%/)).toHaveLength(2);
  await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  expect(screen.getAllByRole("alert").every(alert => alert.textContent?.includes("Signature verification failed"))).toBe(true);
  expect(screen.queryByText(/Operation is not confirmed/)).toBeNull();
});

it("does not install a downloaded update after sign-out starts", async () => {
  const t = services();
  const download = deferred<UpdateState>();
  const available: UpdateState = { status: "available", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", progress: { transferred: 0, total: 2048, percent: 0 } };
  const installUpdate = vi.fn(async () => undefined);
  t.value.platformKind = "desktop";
  t.value.nativeUpdates = {
    getUpdateState: vi.fn(async () => available), checkForUpdates: vi.fn(async () => available),
    startUpdate: vi.fn(() => download.promise), installUpdate,
    onUpdateState: vi.fn(), subscribe: vi.fn(() => () => undefined),
  } as unknown as NativeUpdateClient;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ uiBuild: "dev" }))));
  render(<ContextWorkspace services={t.value} />);

  await userEvent.click(await screen.findByRole("button", { name: "Download DMG" }));
  await userEvent.click(screen.getByRole("button", { name: /^Open settings / }));
  await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByRole("dialog", { name: "Sign out?" })).toBeTruthy();
  await act(async () => download.resolve({ status: "ready", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", progress: { transferred: 2048, total: 2048, percent: 100 } }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry update" }).hasAttribute("disabled")).toBe(false));
  expect(installUpdate).not.toHaveBeenCalled();
});

it("does not install a downloaded update while deletion is awaiting confirmation", async () => {
  const t = services();
  const download = deferred<UpdateState>();
  const deletion = deferred<boolean>();
  const available: UpdateState = { status: "available", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", progress: { transferred: 0, total: 2048, percent: 0 } };
  const installUpdate = vi.fn(async () => undefined);
  t.value.platformKind = "desktop";
  t.value.remove = vi.fn(() => deletion.promise);
  t.value.nativeUpdates = {
    getUpdateState: vi.fn(async () => available), checkForUpdates: vi.fn(async () => available),
    startUpdate: vi.fn(() => download.promise), installUpdate,
    onUpdateState: vi.fn(), subscribe: vi.fn(() => () => undefined),
  } as unknown as NativeUpdateClient;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ uiBuild: "dev" }))));
  render(<ContextWorkspace services={t.value} />);

  await userEvent.click(await screen.findByRole("button", { name: "Download DMG" }));
  await userEvent.click(screen.getByRole("button", { name: "Options for Alpha" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete chat…" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete chat" }));
  expect(screen.getByText("Deleting…")).toBeTruthy();
  await act(async () => download.resolve({ status: "ready", platform: "darwin", currentVersion: "1.0.0", availableVersion: "1.1.0", progress: { transferred: 2048, total: 2048, percent: 100 } }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry update" }).hasAttribute("disabled")).toBe(false));
  expect(installUpdate).not.toHaveBeenCalled();
  await act(async () => deletion.resolve(true));
});

it("flushes the active draft before reloading a newer hosted UI", async () => {
  const t = services();
  t.value.platformKind = "browser";
  t.value.reloadPage = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ uiBuild: "b".repeat(40) }))));
  render(<ContextWorkspace services={t.value} />);
  await userEvent.type(screen.getByLabelText("Message to yourself"), "Keep this draft");
  await userEvent.click(await screen.findByRole("button", { name: "Reload to update" }));
  await waitFor(() => expect(t.value.reloadPage).toHaveBeenCalledOnce());

  const drafts = await new DraftStore(t.value.outbox.namespace).list();
  expect(Object.values(drafts).some(draft => draft.text === "Keep this draft")).toBe(true);
});

describe("ContextWorkspace", () => {
  it("preserves Android shared text and files in one incoming snapshot", () => {
    const parts = sharePartsFromSnapshot({
      text: "caption",
      files: [{ name: "photo.jpg", contentType: "image/jpeg", bytes: new Uint8Array([1, 2]) }],
    });
    expect(parts).toHaveLength(2);
    expect(parts[0]?.content).toEqual({ kind: "text", text: "caption" });
    expect(parts[1]?.content).toEqual({ kind: "attachment", name: "photo.jpg", contentType: "image/jpeg", size: 2 });
  });
  it("refreshes server contexts, tombstones, and selected items without changing selection or draft", async () => {
    const test = services();
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => []);
    test.value.cloud.refreshItems = vi.fn(async () => ({ records: [], fromCache: false, hasPendingWrites: false }));
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.type(screen.getByLabelText("Message to yourself"), "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(test.value.cloud.refreshItems).toHaveBeenCalledWith(alpha));
    expect(test.value.cloud.refreshContexts).toHaveBeenCalledTimes(1);
    expect(test.value.cloud.refreshDeletedContexts).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "Alpha" })).toBeTruthy();
    expect((screen.getByLabelText("Message to yourself") as HTMLTextAreaElement).value).toBe("keep me");
  });

  it("invokes refresh methods with their cloud receiver", async () => {
    const test = services();
    const cloud = test.value.cloud as WorkspaceServices["cloud"] & { receiverToken?: string };
    cloud.receiverToken = "cloud";
    cloud.refreshContexts = vi.fn(async function (this: typeof cloud) {
      if (this.receiverToken !== "cloud") throw new Error("missing cloud receiver");
      return { records: contexts, fromCache: false, hasPendingWrites: false };
    });
    cloud.refreshDeletedContexts = vi.fn(async function (this: typeof cloud) {
      if (this.receiverToken !== "cloud") throw new Error("missing cloud receiver");
      return [];
    });
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(cloud.refreshContexts).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps selection and newer realtime contexts when an older manual refresh finishes late", async () => {
    const test = services();
    let finish!: (snapshot: CloudSnapshot<ContextRecord>) => void;
    test.value.cloud.refreshContexts = vi.fn(() => new Promise<CloudSnapshot<ContextRecord>>(resolve => { finish = resolve; }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => []);
    test.value.cloud.refreshItems = vi.fn(async () => ({ records: [], fromCache: false, hasPendingWrites: false }));
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    act(() => test.emitContexts([
      { ...contexts[0]!, title: "Realtime Alpha", updatedAt: 200 },
      { id: "00000000-0000-4000-8000-000000000003", title: "Incoming", createdAt: 100, updatedAt: 100, syncState: "synced" },
    ]));
    expect(screen.getByRole("heading", { name: "Realtime Alpha" })).toBeTruthy();
    await act(async () => finish({ records: contexts, fromCache: false, hasPendingWrites: false }));
    expect(screen.getByRole("heading", { name: "Realtime Alpha" })).toBeTruthy();
  });

  it("uses successful item refresh metadata instead of retaining cached item status", async () => {
    const test = services();
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => []);
    test.value.cloud.refreshItems = vi.fn(async () => ({ records: [], fromCache: false, hasPendingWrites: false }));
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    act(() => test.items.get(alpha)!({ records: [], fromCache: true, hasPendingWrites: false }));
    expect(screen.getAllByText("Offline history").length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getAllByText("Synced").length).toBeGreaterThan(0));
  });

  it("does not overwrite newer realtime items with an older explicit read", async () => {
    const test = services();
    let finish!: (snapshot: CloudSnapshot<ItemRecord>) => void;
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => []);
    test.value.cloud.refreshItems = vi.fn(() => new Promise<CloudSnapshot<ItemRecord>>(resolve => { finish = resolve; }));
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    act(() => test.items.get(alpha)!({
      records: [{ id: beta, contextId: alpha, content: { kind: "text", text: "new realtime item" }, device: test.value.device, createdAt: 50, ready: true, syncState: "synced" }],
      fromCache: false,
      hasPendingWrites: false,
    }));
    await act(async () => finish({ records: [], fromCache: false, hasPendingWrites: false }));
    expect(screen.getByText("new realtime item")).toBeTruthy();
  });

  it("does not resume after an in-flight foreground catch-up is backgrounded", async () => {
    const test = services();
    let activity!: (active: boolean) => void;
    let finishContexts!: (snapshot: CloudSnapshot<ContextRecord>) => void;
    let finishDeleted!: (ids: string[]) => void;
    test.value.platformKind = "android";
    test.value.activity = { initialActive: true, subscribe: listener => { activity = listener; return () => undefined; } };
    test.value.cloud.setNetworkEnabled = vi.fn(async () => undefined);
    test.value.cloud.refreshContexts = vi.fn(() => new Promise<CloudSnapshot<ContextRecord>>(resolve => { finishContexts = resolve; }));
    test.value.cloud.refreshDeletedContexts = vi.fn(() => new Promise<string[]>(resolve => { finishDeleted = resolve; }));
    test.value.pause = vi.fn();
    test.value.resume = vi.fn();
    render(<ContextWorkspace services={test.value} />);
    await act(async () => undefined);
    act(() => activity(false));
    expect(test.value.pause).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishContexts({ records: contexts, fromCache: false, hasPendingWrites: false });
      finishDeleted([]);
    });
    expect(test.value.resume).not.toHaveBeenCalled();
  });

  it("starts one catch-up for one Android activation", async () => {
    const test = services();
    test.value.platformKind = "android";
    test.value.activity = { initialActive: true, subscribe: () => () => undefined };
    test.value.cloud.setNetworkEnabled = vi.fn(async () => undefined);
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => []);
    test.value.resume = vi.fn();
    render(<ContextWorkspace services={test.value} />);
    await waitFor(() => expect(test.value.resume).toHaveBeenCalledTimes(1));
    expect(test.value.cloud.refreshContexts).toHaveBeenCalledTimes(1);
    expect(test.value.cloud.refreshDeletedContexts).toHaveBeenCalledTimes(1);
  });

  it("durably removes catch-up tombstones before resuming publishing", async () => {
    const test = services();
    let finishRemoval!: () => void;
    test.value.platformKind = "android";
    test.value.activity = { initialActive: true, subscribe: () => () => undefined };
    test.value.cloud.setNetworkEnabled = vi.fn(async () => undefined);
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => [alpha]);
    test.value.outbox.removeContext = vi.fn(() => new Promise<void>(resolve => { finishRemoval = resolve; }));
    test.value.resume = vi.fn();
    render(<ContextWorkspace services={test.value} />);
    await waitFor(() => expect(test.value.outbox.removeContext).toHaveBeenCalledWith(alpha));
    expect(test.value.resume).not.toHaveBeenCalled();
    await act(async () => finishRemoval());
    await waitFor(() => expect(test.value.resume).toHaveBeenCalledTimes(1));
  });

  it("waits for realtime tombstone cleanup before catch-up resumes", async () => {
    const test = services();
    let emitDeleted!: (ids: string[]) => void;
    let finishRead!: (ids: string[]) => void;
    let finishRemoval!: () => void;
    test.value.platformKind = "android";
    test.value.activity = { initialActive: true, subscribe: () => () => undefined };
    test.value.cloud.setNetworkEnabled = vi.fn(async () => undefined);
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(() => new Promise<string[]>(resolve => { finishRead = resolve; }));
    test.value.cloud.subscribeDeletedContexts = vi.fn((emit) => { emitDeleted = emit; return () => undefined; });
    test.value.outbox.removeContext = vi.fn(() => new Promise<void>(resolve => { finishRemoval = resolve; }));
    test.value.resume = vi.fn();
    render(<ContextWorkspace services={test.value} />);
    await act(async () => undefined);
    act(() => emitDeleted([alpha]));
    await act(async () => finishRead([alpha]));
    expect(test.value.resume).not.toHaveBeenCalled();
    await act(async () => finishRemoval());
    await waitFor(() => expect(test.value.resume).toHaveBeenCalledTimes(1));
  });

  it("does not report Synced while tombstone refresh is failed", async () => {
    const test = services();
    test.value.cloud.refreshContexts = vi.fn(async () => ({ records: contexts, fromCache: false, hasPendingWrites: false }));
    test.value.cloud.refreshDeletedContexts = vi.fn(async () => { throw new Error("offline"); });
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("could not be refreshed"));
    expect(screen.queryAllByText("Synced")).toHaveLength(0);
  });

  it("shows explicit Android paste, send, settings, and attachment share controls", async () => {
    const test = services();
    test.value.platformKind = "android";
    test.value.readClipboard = vi.fn(async () => ({ text: "native paste", files: [] }));
    test.value.shareFile = vi.fn(async () => true);
    render(<ContextWorkspace services={test.value} />);
    expect(screen.getByRole("button", { name: "Paste and send" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Open settings / })).toBeTruthy();
    expect(screen.queryByText("Launch at login")).toBeNull();
    expect(screen.getByText("Chat with yourself · Your devices")).toBeTruthy();
    expect(screen.queryByText(/press Enter/)).toBeNull();
  });

  it("waits for a new context to be acknowledged before reading its items", async () => {
    const test = services();
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "New chat" }));
    fireEvent.paste(screen.getByLabelText("Message to yourself"), {
      clipboardData: { files: [], getData: () => "first share" },
    });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(test.value.drain).toHaveBeenCalled());
    const draft = vi.mocked(test.value.outbox.enqueue).mock.calls[0]![0];
    expect(draft.createsContext).toBe(true);
    expect(within(screen.getByLabelText("Messages to yourself")).getByText("first share")).toBeTruthy();
    expect(test.items.has(draft.contextId)).toBe(false);

    const pending: ContextRecord = { id: draft.contextId, title: draft.title, createdAt: 30, updatedAt: 30, syncState: "pending" };
    act(() => test.emitContexts([pending, ...contexts], { fromCache: true, hasPendingWrites: true }));
    expect(test.items.has(draft.contextId)).toBe(false);

    act(() => test.emitContexts([{ ...pending, syncState: "synced" }, ...contexts]));
    await waitFor(() => expect(test.items.has(draft.contextId)).toBe(true));
    act(() => test.items.get(draft.contextId)!({
      records: [{ id: draft.itemId, contextId: draft.contextId, content: draft.content, device: draft.device, createdAt: 30, ready: true, syncState: "synced" }],
      fromCache: false, hasPendingWrites: false,
    }));
    expect(within(screen.getByLabelText("Messages to yourself")).getAllByText("first share")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();

    const subscriptions = vi.mocked(test.value.cloud.subscribeItems).mock.calls.length;
    act(() => test.emitContexts([pending, ...contexts], { fromCache: false, hasPendingWrites: true }));
    expect(test.value.cloud.subscribeItems).toHaveBeenCalledTimes(subscriptions);
  });

  it("reads acknowledged offline history and still reports real permission errors", async () => {
    const test = services([{ ...contexts[0]!, syncState: "cached" }]);
    test.value.cloud.subscribeItems = vi.fn((_contextId, _emit, fail) => {
      fail(new Error("Missing or insufficient permissions."));
      return () => undefined;
    });
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Missing or insufficient permissions.");
    expect(test.value.cloud.subscribeItems).toHaveBeenCalledTimes(1);
  });

  it("keeps established cached history readable after restarting with an offline edit", async () => {
    const test = services();
    const first = render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await waitFor(() => expect(test.value.cloud.subscribeItems).toHaveBeenCalledTimes(1));
    act(() => test.emitContexts([{ ...contexts[0]!, syncState: "pending" }], { fromCache: true, hasPendingWrites: true }));
    first.unmount();
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await waitFor(() => expect(test.value.cloud.subscribeItems).toHaveBeenCalledTimes(2));
    expect(vi.mocked(test.value.cloud.subscribeItems).mock.calls[1]![0]).toBe(alpha);
  });

  it("shares typed content on Enter without trimming and supports explicit code mode", async () => {
    const test = services();
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    const composer = await screen.findByLabelText("Message to yourself");
    await userEvent.click(screen.getByRole("button", { name: "Add files or code" }));
    await userEvent.click(screen.getByRole("button", { name: "Code mode" }));
    fireEvent.change(composer, { target: { value: "  const x = 1;\n" } });
    fireEvent.keyDown(composer, { key: "Enter", ctrlKey: true, shiftKey: false, isComposing: false });

    await waitFor(() => expect(test.value.outbox.enqueue).toHaveBeenCalledTimes(1));
    expect(test.value.outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      contextId: alpha,
      createsContext: false,
      content: { kind: "code", text: "  const x = 1;\n" },
    }));
    expect(test.value.drain).toHaveBeenCalled();
  });

  it("explicitly sends pasted text and updates to existing contexts never change selection or clipboard", async () => {
    const test = services();
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    const composer = await screen.findByLabelText("Message to yourself");
    fireEvent.paste(composer, { clipboardData: { files: [], getData: () => "pasted exactly" } });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(test.value.outbox.enqueue).toHaveBeenCalled());

    test.emitContexts([
      { ...contexts[1]!, updatedAt: 100 },
      contexts[0]!,
    ]);
    expect(screen.getByRole("heading", { name: "Alpha" })).toBeTruthy();
    expect(test.value.copyText).not.toHaveBeenCalled();
  });

  it("keeps context navigation and settings usable while filtering", async () => {
    const test = services();
    render(<ContextWorkspace services={test.value} />);
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    const search = await screen.findByLabelText("Search chat titles");
    await userEvent.type(search, "Beta");
    expect(screen.getAllByRole("button", { name: "Clear search" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Alpha/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Beta" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /^Open settings / }));
    expect(within(screen.getByRole("dialog")).getByText("alex@example.com")).toBeTruthy();
    expect(screen.getByText(/available in the desktop app/i)).toBeTruthy();
  });

  it("uses the native clipboard snapshot for desktop paste, including exact file bytes", async () => {
    const test = services();
    const readClipboard = vi.fn(async () => ({
      text: "file:///ignored.txt",
      files: [{ name: "native.txt", contentType: "text/plain", bytes: new Uint8Array([0, 1, 255]) }],
    }));
    test.value.readClipboard = readClipboard;
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    const composer = await screen.findByLabelText("Message to yourself");
    fireEvent.paste(composer, { clipboardData: { files: [], getData: () => "file:///ignored.txt" } });
    await userEvent.click(await screen.findByRole("button", { name: "Send files" }));
    await waitFor(() => expect(test.value.outbox.enqueue).toHaveBeenCalled());
    expect(readClipboard).toHaveBeenCalledTimes(1);
    expect(test.value.outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      content: { kind: "attachment", name: "native.txt", contentType: "text/plain", size: 3 },
      bytes: new Uint8Array([0, 1, 255]),
    }));
  });

  it("shows and selects a tray-created context even while cloud sync is offline", async () => {
    const test = services();
    let notify: (() => void) | undefined;
    const trayContext = "00000000-0000-4000-8000-000000000099";
    const queued = {
      key: "native",
      namespace: "project:user",
      contextId: trayContext,
      itemId: "00000000-0000-4000-8000-000000000098",
      title: "Tray clipboard",
      content: { kind: "text" as const, text: "from tray" },
      device: test.value.device,
      createsContext: true,
      nativeRequestId: trayContext,
      attempts: 0,
      queuedAt: Date.now(),
      nextAttemptAt: 0,
      status: "pending" as const,
    };
    test.value.subscribeNativeShares = (listener) => { notify = listener; return () => undefined; };
    test.value.drainNativeShares = vi.fn(async () => {
      test.value.outbox.list = vi.fn(async () => [queued]);
      return trayContext;
    });
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await screen.findByRole("heading", { name: "Alpha" });
    notify?.();
    await screen.findByRole("heading", { name: "Tray clipboard" });
    expect(screen.getByText("from tray")).toBeTruthy();
    expect(test.items.has(trayContext)).toBe(false);
  });
  it("opens a new context by default and preserves a draft across an immediate remote switch", async () => {
    const test = services();
    render(<ContextWorkspace services={test.value} />);
    expect(screen.getByRole("heading", { name: "New chat" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open new chat" })).toBeNull();
    const composer = screen.getByLabelText("Message to yourself");
    fireEvent.change(composer, { target: { value: "Unsent local work" } });
    await userEvent.click(screen.getByRole("button", { name: "Add files or code" }));
    await userEvent.click(screen.getByRole("button", { name: "Code mode" }));
    const incoming = { id: "00000000-0000-4000-8000-000000000088", title: "Remote context", createdAt: 30, updatedAt: 30, syncState: "synced" as const, originDeviceId: beta };
    act(() => test.emitContexts([incoming, ...contexts]));
    expect(screen.getByRole("heading", { name: "Remote context" })).toBeTruthy();
    expect((composer as HTMLTextAreaElement).value).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "Draft · Unsent local work" }));
    expect((composer as HTMLTextAreaElement).value).toBe("Unsent local work");
    expect(screen.getByRole("button", { name: "Turn off code mode" })).toBeTruthy();
    act(() => test.emitContexts([{ ...incoming, title: "AI title" }, ...contexts]));
    expect((composer as HTMLTextAreaElement).value).toBe("Unsent local work");
    expect(test.value.copyText).not.toHaveBeenCalled();
    expect(test.value.cloud.subscribeContexts).toHaveBeenCalledTimes(1);
  });

  it("does not switch to a file until it is ready, and supports explicit context URLs", async () => {
    history.replaceState({}, "", `/contexts/${alpha}`);
    const test = services(); render(<ContextWorkspace services={test.value} />);
    expect(screen.getByRole("heading", { name: "Alpha" })).toBeTruthy();
    const incoming = { id: "00000000-0000-4000-8000-000000000088", title: "Screenshot", createdAt: 30, updatedAt: 30, syncState: "synced" as const, ready: false };
    act(() => test.emitContexts([incoming, ...contexts]));
    expect(screen.getByRole("heading", { name: "Alpha" })).toBeTruthy();
    act(() => test.emitContexts([{ ...incoming, ready: true }, ...contexts]));
    expect(screen.getByRole("heading", { name: "Screenshot" })).toBeTruthy();
    expect(location.pathname).toBe(`/contexts/${incoming.id}`);
  });

  it("purges deleted contexts and returns to a fresh context", async () => {
    const test = services(); let deleted: ((ids: string[]) => void) | undefined;
    test.value.cloud.subscribeDeletedContexts = emit => { deleted = emit; return () => {}; };
    test.value.outbox.removeContext = vi.fn(async () => {});
    render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    fireEvent.change(screen.getByLabelText("Message to yourself"), { target: { value: "Remove this draft too" } });
    act(() => deleted?.([alpha]));
    expect(screen.getByRole("heading", { name: "New chat" })).toBeTruthy();
    await waitFor(async () => expect(JSON.stringify(await new DraftStore(test.value.outbox.namespace).list())).not.toContain("Remove this draft too"));
    expect(test.value.outbox.removeContext).toHaveBeenCalledWith(alpha);
  });

  it("does not apply an interrupted rename to an incoming context", async () => {
    const test = services(); render(<ContextWorkspace services={test.value} />);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Chat options" }));
    await userEvent.click(screen.getByRole("button", { name: "Rename chat" }));
    fireEvent.change(screen.getByLabelText("Chat name"), { target: { value: "My draft rename" } });
    const incoming = { id: "00000000-0000-4000-8000-000000000088", title: "Remote", createdAt: 30, updatedAt: 30, syncState: "synced" as const };
    act(() => test.emitContexts([incoming, ...contexts]));
    expect(screen.getByRole("heading", { name: "Remote" })).toBeTruthy();
    expect(test.value.cloud.renameContext).not.toHaveBeenCalledWith(incoming.id, expect.anything());
  });

});


it("R4: Retry repeats the failed deletion instead of only draining shares", async () => {
  const test = services(); vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.mocked(test.value.cloud.deleteContext).mockRejectedValueOnce(new TypeError("offline"));
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: "Options for Alpha" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete chat…" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete chat" }));
  expect((await screen.findByRole("alert")).textContent).toContain("not confirmed");
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(test.value.cloud.deleteContext).toHaveBeenCalledTimes(2));
  vi.restoreAllMocks();
});
it("R5: removing an optimistic queued message removes the displayed content", async () => {
  const test = services([]); test.value.outbox.removeItem = vi.fn(async () => {});
  render(<ContextWorkspace services={test.value} />);
  fireEvent.paste(screen.getByLabelText("Message to yourself"), { clipboardData: { files: [], getData: () => "Queued synthetic text" } });
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(test.value.outbox.enqueue).toHaveBeenCalledTimes(1));
  const record = vi.mocked(test.value.outbox.enqueue).mock.calls[0]![0];
  await userEvent.click(screen.getByRole("button", { name: "Message options" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete message…" }));
  await userEvent.click(within(screen.getByRole("dialog", { name: "Delete message?" })).getByRole("button", { name: "Delete message" }));
  await waitFor(() => expect(screen.queryByText("Queued synthetic text")).toBeNull());
  expect(test.value.outbox.removeItem).toHaveBeenCalledWith(record.contextId, record.itemId);
});

it("updates account details in the footer and settings when the session profile arrives", async () => {
  const test = services();
  let viewer: WorkspaceServices["viewer"] = { uid: "technical-id", name: "Signed in" };
  let notify = () => {};
  test.value.profile = { getSnapshot: () => viewer, subscribe: listener => { notify = listener; return () => {}; } };
  render(<ContextWorkspace services={test.value} />);
  expect(screen.getByText("Account details unavailable")).toBeTruthy();
  expect(screen.queryByText("technical-id")).toBeNull();
  act(() => { viewer = { uid: "technical-id", name: "Full Name", email: "full@example.test", avatarUrl: "data:image/png;base64,iVBORw0KGgo=" }; notify(); });
  const footer = screen.getByRole("button", { name: /^Open settings / });
  expect(within(footer).getByText("Full Name")).toBeTruthy();
  expect(within(footer).getByText("full@example.test")).toBeTruthy();
  expect(footer.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  await userEvent.click(footer);
  expect(within(screen.getByRole("dialog")).getByText("Full Name")).toBeTruthy();
  expect(within(screen.getByRole("dialog")).getByText("full@example.test")).toBeTruthy();
  expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
});

it("offers direct deletion beside copy for every message", async () => {
  const test = services();
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
  act(() => test.items.get(alpha)!({ records: [{ id: beta, contextId: alpha, content: { kind: "text", text: "Delete directly" }, createdAt: 1, device: test.value.device, ready: true, syncState: "synced" }], fromCache: false, hasPendingWrites: false }));

  const copy = screen.getByRole("button", { name: "Copy message" });
  const remove = screen.getByRole("button", { name: "Delete message" });
  expect(copy.nextElementSibling).toBe(remove);
  await userEvent.click(remove);
  expect(screen.getByRole("dialog", { name: "Delete message?" })).toBeTruthy();
});

it("requests empty-context cleanup only when deleting the final visible message", async () => {
  const test = services(); test.value.remove = vi.fn(async () => true);
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
  const first = { id: beta, contextId: alpha, content: { kind: "text" as const, text: "First" }, createdAt: 1, device: test.value.device, ready: true, syncState: "synced" as const };
  act(() => test.items.get(alpha)!({ records: [first], fromCache: false, hasPendingWrites: false }));
  await userEvent.click(screen.getByRole("button", { name: "Delete message" }));
  await userEvent.click(within(screen.getByRole("dialog", { name: "Delete message?" })).getByRole("button", { name: "Delete message" }));
  await waitFor(() => expect(test.value.remove).toHaveBeenCalledWith(alpha, beta, true));

  cleanup();
  const next = services(); next.value.remove = vi.fn(async () => true);
  render(<ContextWorkspace services={next.value} />);
  await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
  const sibling = { ...first, id: "00000000-0000-4000-8000-000000000003", content: { kind: "text" as const, text: "Sibling" }, createdAt: 2 };
  act(() => next.items.get(alpha)!({ records: [first, sibling], fromCache: false, hasPendingWrites: false }));
  await userEvent.click(screen.getAllByRole("button", { name: "Delete message" })[0]!);
  await userEvent.click(within(screen.getByRole("dialog", { name: "Delete message?" })).getByRole("button", { name: "Delete message" }));
  await waitFor(() => expect(next.value.remove).toHaveBeenLastCalledWith(alpha, beta, false));
});

it("routes desktop New chat and Delete chat menu commands through existing draft and confirmation flows", async () => {
  const test = services();
  let command!: Parameters<NonNullable<WorkspaceServices["subscribeCommands"]>>[0];
  test.value.isDesktop = true; test.value.shortcutPlatform = "darwin";
  test.value.subscribeCommands = callback => { command = callback; return () => {}; };
  test.value.completeCommand = vi.fn(async () => {});
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: /^Alpha$/ }));
  await userEvent.type(screen.getByLabelText("Message to yourself"), "preserve my draft");
  act(() => command({ id: "new", command: "new-chat" }));
  expect(screen.getByRole("heading", { name: "New chat" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: /^Alpha$/ }));
  expect((screen.getByLabelText("Message to yourself") as HTMLTextAreaElement).value).toBe("preserve my draft");
  await userEvent.click(screen.getByRole("button", { name: /^Beta$/ }));
  act(() => command({ id: "delete", command: "delete-chat" }));
  expect(screen.getByRole("dialog", { name: "Delete chat?" }).textContent).toContain("Beta");
  expect(test.value.cloud.deleteContext).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: /^Delete chat$/ }));
  await waitFor(() => expect(test.value.cloud.deleteContext).toHaveBeenCalledWith(beta));
});

it("acknowledges native reload only after the current draft reaches local storage", async () => {
  const test = services();let command!: Parameters<NonNullable<WorkspaceServices["subscribeCommands"]>>[0];
  test.value.isDesktop = true;
  test.value.subscribeCommands = callback => { command = callback; return () => {}; };
  test.value.completeCommand = vi.fn(async () => {});
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: /^Alpha$/ }));
  let release!: () => void;const pending = new Promise<void>(resolve => { release = resolve; });
  const save = vi.spyOn(DraftStore.prototype, "save").mockImplementation(async () => { await pending; return false; });
  try {
    await userEvent.type(screen.getByLabelText("Message to yourself"), "x");
    act(() => command({ id: "reload", command: "reload" }));
    expect(test.value.completeCommand).not.toHaveBeenCalled();
    release();await waitFor(() => expect(test.value.completeCommand).toHaveBeenCalledWith("reload", true));
  } finally { release();save.mockRestore(); }
});

it("freezes edits and chat actions until native lifecycle completion", async () => {
  const test = services(); let command!: Parameters<NonNullable<WorkspaceServices["subscribeCommands"]>>[0];
  test.value.isDesktop = true; test.value.subscribeCommands = listener => { command = listener; return () => {}; };
  test.value.completeCommand = vi.fn(async () => {});
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: /^Alpha$/ }));
  let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
  const save = vi.spyOn(DraftStore.prototype, "save").mockImplementation(async () => { await pending; return false; });
  try {
    await userEvent.type(screen.getByLabelText("Message to yourself"), "before");
    act(() => command({ id: "reload", command: "reload" }));
    const input = screen.getByLabelText("Message to yourself") as HTMLTextAreaElement;
    expect(input.disabled).toBe(true); expect(screen.getByText("Saving local work…")).toBeTruthy();
    fireEvent.change(input, { target: { value: "after" } });
    fireEvent.click(screen.getByRole("button", { name: /^Beta$/, hidden: true }));
    expect(input.value).toBe("before"); expect(screen.getByRole("heading", { name: "Alpha", hidden: true })).toBeTruthy();
    expect(test.value.completeCommand).not.toHaveBeenCalled();
    release(); await waitFor(() => expect(test.value.completeCommand).toHaveBeenCalledWith("reload", true));
    expect(input.disabled).toBe(true); // Remain frozen while the native window begins navigation.
  } finally { release(); save.mockRestore(); }
});
it.each([false, true])("shows neutral deletion progress until confirmation (item=%s)", async item => {
  const test = services(); const { changed } = await import("./local-db.js");
  let intents: { contextId: string; itemId?: string; attempts: number; paused: boolean; nextAttemptAt: number }[] = [];
  test.value.outbox.deletions = async () => intents;
  test.value.remove = async (contextId, itemId) => { intents = [{ contextId, ...(itemId ? { itemId } : {}), attempts: 0, paused: false, nextAttemptAt: 0 }]; changed(); return false; };
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
  if (item) {
    act(() => test.items.get(alpha)!({ records: [{ id: beta, contextId: alpha, content: { kind: "text", text: "Delete me" }, createdAt: 1, device: test.value.device, ready: true, syncState: "synced" }], fromCache: false, hasPendingWrites: false }));
    await userEvent.click(screen.getByRole("button", { name: "Message options" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete message…" }));
    await userEvent.click(within(screen.getByRole("dialog", { name: "Delete message?" })).getByRole("button", { name: "Delete message" }));
  } else {
    await userEvent.click(screen.getByRole("button", { name: "Options for Alpha" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete chat…" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete chat" }));
  }
  await waitFor(() => expect(screen.getByText("Deleting…")).toBeTruthy());
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => { intents = []; changed(); });
  await waitFor(() => expect(screen.queryByText("Deleting…")).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
});
it("shows Retry only for a failed deletion and clears it after recovery", async () => {
  const test = services(); const { changed } = await import("./local-db.js");
  let intents = [{ contextId: alpha, attempts: 1, paused: false, nextAttemptAt: Date.now() + 1000 }];
  test.value.outbox.deletions = async () => intents;
  render(<ContextWorkspace services={test.value} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Deletion is not confirmed");
  await act(async () => { intents = []; changed(); });
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});
it("does not show an error while an ordinary delete request awaits confirmation", async () => {
  const test = services(); let confirm!: (value: boolean) => void;
  test.value.remove = () => new Promise<boolean>(resolve => { confirm = resolve; });
  render(<ContextWorkspace services={test.value} />);
  await userEvent.click(screen.getByRole("button", { name: "Options for Alpha" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete chat…" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete chat" }));
  expect(screen.getByText("Deleting…")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => confirm(true));
  expect(screen.queryByText("Deleting…")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Alpha$/ })).toBeNull();
  expect(screen.queryByText("Context permanently deleted")).toBeNull();
});
it.each([1280,360])("saves the current name in Settings at %spx and preserves the composer draft",async width=>{
 Object.defineProperty(window,"innerWidth",{configurable:true,value:width});window.matchMedia=vi.fn().mockReturnValue({matches:width<840,addEventListener:vi.fn(),removeEventListener:vi.fn()});
 const t=services();t.value.renameDevice=vi.fn(async name=>({id:t.value.device.id,name:`${name} saved`}));
 render(<ContextWorkspace services={t.value} />);
 const draft=screen.getByRole("textbox",{name:"Message to yourself"});await userEvent.type(draft,"Keep this unsent draft");
 await userEvent.click(screen.getByRole("button",{name: /^Open settings /}));await userEvent.click(screen.getByRole("button",{name:"Rename device"}));
 const input=screen.getByRole("textbox",{name:"Device name"});await userEvent.clear(input);await userEvent.type(input," Work laptop ");await userEvent.click(screen.getByRole("button",{name:"Save device name"}));
 expect(t.value.renameDevice).toHaveBeenCalledWith("Work laptop");expect(await screen.findByText("Work laptop saved")).toBeTruthy();
 await userEvent.click(screen.getByRole("button",{name:"Close dialog"}));expect((screen.getByRole("textbox",{name:"Message to yourself"}) as HTMLTextAreaElement).value).toBe("Keep this unsent draft");expect(t.value.outbox.clear).not.toHaveBeenCalled();
});

it.each([["network","Reconnect"],["auth","Sign in again"],["access","Access was denied"],["server","server"]] as const)("explains %s deletion failure without promising reconnect fixes denied access",async(errorCategory,copy)=>{
 const test=services();test.value.outbox.deletions=async()=>[{contextId:alpha,paused:true,attempts:1,errorCategory}];
 render(<ContextWorkspace services={test.value}/>);const alert=await screen.findByRole("alert");
 expect(alert.textContent).toContain(copy);
 if(errorCategory!=="network") expect(alert.textContent).not.toMatch(/reconnect/i);
});
it("keeps immediate deletion denial actionable without promising reconnect",async()=>{
 const test=services();test.value.remove=async()=>{throw new Error("Device access changed");};
 render(<ContextWorkspace services={test.value}/>);
 await userEvent.click(screen.getByRole("button",{name:"Options for Alpha"}));await userEvent.click(screen.getByRole("menuitem",{name:"Delete chat…"}));await userEvent.click(screen.getByRole("button",{name:"Delete chat"}));
 const alert=await screen.findByRole("alert");expect(alert.textContent).not.toMatch(/reconnect/i);expect(alert.textContent).toContain("Retry");
});
