// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ContextWorkspace, type WorkspaceServices } from "./App.js";
import { removeFixture } from "./workspace-fixture.js";
import type { CloudSnapshot } from "./cloud.js";
import type { ItemRecord } from "./model.js";

const contextId = "00000000-0000-4000-8000-000000000001";
const file = { name: "Voice note.m4a", contentType: "audio/mp4", bytes: new Uint8Array([0, 1, 2]) };
const text = "  Send the revised agenda.  ";
const snapshot = <T,>(records: T[]): CloudSnapshot<T> => ({ records, fromCache: false, hasPendingWrites: false });
const completed: ItemRecord["transcription"] = { state: "completed", text };

function renderNote(platformKind: WorkspaceServices["platformKind"], initial: { transcription?: ItemRecord["transcription"]; ready?: boolean } = {}) {
  const { transcription, ready = true } = initial;
  const item: ItemRecord = {
    id: "00000000-0000-4000-8000-000000000002", contextId, ready, voiceNote: true,
    content: { kind: "attachment", name: file.name, size: file.bytes.length, contentType: file.contentType },
    device: { id: "00000000-0000-4000-8000-000000000003", name: platformKind === "browser" ? "Desktop" : "Browser" },
    createdAt: 1, syncState: "synced", ...(transcription ? { transcription } : {}),
  };
  let emitItems: (records: ItemRecord[]) => void;
  const viewer = { uid: crypto.randomUUID(), name: "Synthetic account" };
  const services = {
    remove: removeFixture,
    ...(platformKind ? { platformKind } : {}), viewer, device: { id: crypto.randomUUID(), name: "This device" }, initialContextId: contextId,
    cloud: {
      subscribeContexts: emit => { emit(snapshot([{ id: contextId, title: "Voice notes", createdAt: 1, updatedAt: 1, syncState: "synced" }])); return () => {}; },
      subscribeItems: (_id, emit) => { emitItems = records => emit(snapshot(records)); emitItems([item]); return () => {}; },
      renameContext: async () => {}, deleteContext: async () => {}, deleteItem: async () => {}, attachmentBytes: vi.fn(async () => file.bytes),
    },
    outbox: { namespace: `voice-copy:${viewer.uid}`, enqueue: async () => {}, enqueueBatch: async () => {}, count: async () => 0, list: async () => [], clear: async () => {}, retry: async () => {} },
    drain: async () => {}, copyText: vi.fn(async () => {}), copyFile: vi.fn(async () => {}), saveFile: vi.fn(async () => true), signOut: async () => {},
  } satisfies WorkspaceServices;
  render(<ContextWorkspace services={services} />);
  return { ...services, setTranscription: (value: ItemRecord["transcription"]) => act(() => emitItems([{ ...item, ...(value ? { transcription: value } : {}) }])) };
}

afterEach(() => { cleanup(); localStorage.clear(); history.replaceState({}, "", "/"); vi.restoreAllMocks(); });

it.each(["desktop", "android"] as const)("copies audio directly on %s before the transcript and from the menu afterward", async platform => {
  const services = renderNote(platform, { transcription: { state: "processing" } });
  await userEvent.click(await screen.findByRole("button", { name: "Copy audio" }));
  expect(await screen.findByRole("button", { name: "Copy audio" })).toHaveProperty("textContent", "Copied");
  expect(services.copyFile).toHaveBeenCalledWith(file);
  expect(services.saveFile).not.toHaveBeenCalled();
  services.setTranscription(completed);
  const trigger = screen.getByRole("button", { name: "Copy" });
  expect(screen.queryByRole("button", { name: "Copy transcript" })).toBeNull();
  await userEvent.click(trigger);
  const menu = within(screen.getByRole("menu", { name: "Copy options" }));
  expect(menu.getAllByRole("menuitem").map(option => option.textContent)).toEqual(["Copy transcript", "Copy voice note"]);
  await userEvent.click(menu.getByRole("menuitem", { name: "Copy voice note" }));
  expect(services.copyFile).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(trigger);
});

it.each([undefined, { state: "failed", error: "Service unavailable", retryable: true }, { state: "completed", text: " \n " }] satisfies ItemRecord["transcription"][])(
  "offers direct saving on the web without a usable transcript (%j)", async transcription => {
    const services = renderNote("browser", { transcription });
    await userEvent.click(await screen.findByRole("button", { name: "Save audio file" }));
    await screen.findByText("Audio file saved");
    expect(services.saveFile).toHaveBeenCalledWith(file);
    expect(services.copyFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  },
);

it("keeps the web copy reason in keyboard navigation and lets users save the original audio", async () => {
  const services = renderNote("browser", { transcription: completed });
  const user = userEvent.setup();
  const trigger = await screen.findByRole("button", { name: "Copy" });
  trigger.focus();
  await user.keyboard("{ArrowDown}");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const menu = within(screen.getByRole("menu", { name: "Copy options" }));
  expect(document.activeElement).toBe(menu.getByRole("menuitem", { name: "Copy transcript" }));
  await user.keyboard("{ArrowDown}");
  const unavailable = menu.getByRole("menuitem", { name: "Copy voice note", description: "Available in the app" });
  expect(document.activeElement).toBe(unavailable);
  expect(unavailable.getAttribute("aria-disabled")).toBe("true");
  await user.keyboard("{Enter}");
  expect(screen.getByRole("menu")).toBeTruthy();
  expect(services.copyFile).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await user.keyboard("{ArrowUp}");
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Save audio file" }));
  await user.keyboard("{Enter}");
  await screen.findByText("Audio file saved");
  expect(services.saveFile).toHaveBeenCalledWith(file);
  expect(document.activeElement).toBe(trigger);
});

it.each(["desktop", "browser"] as const)("copies the original transcript on %s when audio is unavailable", async platform => {
  const services = renderNote(platform, { transcription: completed, ready: false });
  await userEvent.click(await screen.findByRole("button", { name: "Copy" }));
  await userEvent.click(screen.getByRole("menuitem", { name: platform === "browser" ? "Save audio file" : "Copy voice note" }));
  expect(services.cloud.attachmentBytes).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("menuitem", { name: "Copy transcript" }));
  expect(screen.getByRole("button", { name: "Copy" }).textContent).toBe("Copied");
  expect(services.copyText).toHaveBeenCalledWith(text);
  expect(services.cloud.attachmentBytes).not.toHaveBeenCalled();
});

it("uses timeline order when tabbing from the menu and dismisses on outside pointer input", async () => {
  renderNote("browser", { transcription: completed });
  const user = userEvent.setup();
  const trigger = await screen.findByRole("button", { name: "Copy" });
  await user.click(trigger);
  await user.tab();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: `Delete ${file.name}` }));
  await user.click(trigger);
  fireEvent.pointerDown(screen.getByRole("heading", { name: "Voice notes" }));
  expect(screen.queryByRole("menu")).toBeNull();
});

it("anchors the menu to the trigger and flips and clamps it on viewport changes", async () => {
  renderNote("browser", { transcription: completed });
  let triggerRect = DOMRect.fromRect({ x: window.innerWidth - 80, y: 80, width: 78, height: 44 });
  const trigger = await screen.findByRole("button", { name: "Copy" });
  const measure = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === trigger) return triggerRect;
    if (this.getAttribute("role") === "menu") return DOMRect.fromRect({ width: 200, height: 150 });
    return measure.call(this);
  });
  await userEvent.click(trigger);
  const menu = screen.getByRole("menu");
  expect(parseInt(menu.style.left)).toBe(window.innerWidth - 208);
  expect(parseInt(menu.style.top)).toBe(128);
  triggerRect = DOMRect.fromRect({ x: 8, y: window.innerHeight - 60, width: 78, height: 44 });
  fireEvent(window, new Event("resize"));
  expect(parseInt(menu.style.left)).toBe(8);
  expect(parseInt(menu.style.top)).toBe(window.innerHeight - 214);
});
