// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ContextWorkspace, type WorkspaceServices } from "./App.js";
import { removeFixture } from "./workspace-fixture.js";
import { DurableOutbox } from "./outbox.js";
import type { ContextRecord, ItemRecord } from "./model.js";

const contextId = "00000000-0000-4000-8000-000000000001";
const textId = "00000000-0000-4000-8000-000000000002";
const fileId = "00000000-0000-4000-8000-000000000003";
const device = { id: "00000000-0000-4000-8000-000000000004", name: "Test browser" };
const chat: ContextRecord = { id: contextId, title: "Synthetic chat", createdAt: 1, updatedAt: 1, syncState: "synced" };
const text: ItemRecord = { id: textId, contextId, device, createdAt: 1, content: { kind: "text", text: "A text message" }, ready: true, syncState: "synced" };
const file: ItemRecord = { id: fileId, contextId, device, createdAt: 2, content: { kind: "attachment", name: "notes.txt", contentType: "text/plain", size: 2 }, ready: true, syncState: "synced" };
const snapshot = <T,>(records: T[]) => ({ records, fromCache: false, hasPendingWrites: false });
let outbox: DurableOutbox | undefined;

afterEach(() => { cleanup(); outbox?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); history.replaceState({}, "", "/"); });

function fixture(records: ItemRecord[] = []) {
  const queue = outbox = new DurableOutbox({ projectId: "message-feedback", uid: crypto.randomUUID() });
  let emitItems: (records: ItemRecord[]) => void;
  const services = {
    remove: removeFixture,
    viewer: { uid: queue.namespace, name: "QA" }, device, outbox: queue, initialContextId: contextId,
    cloud: {
      subscribeContexts: emit => { emit(snapshot([chat])); return () => {}; },
      subscribeItems: (_id, emit) => { emitItems = rows => emit(snapshot(rows)); emitItems(records); return () => {}; },
      renameContext: async () => {}, deleteContext: async () => {}, deleteItem: async () => {}, attachmentBytes: async () => new Uint8Array([0, 1]),
    },
    copyText: vi.fn(async (_text: string) => {}), copyFile: async () => {}, saveFile: async () => true, signOut: async () => {},
    drain: vi.fn(async () => {}),
  } satisfies WorkspaceServices;
  return { services, queue, emitItems: (rows: ItemRecord[]) => emitItems(rows) };
}

it("reports clipboard failure and success by the initiating control and leaves it usable", async () => {
  const { services } = fixture([text]);
  services.copyText.mockRejectedValueOnce(new Error("Clipboard denied"));
  const view = render(<ContextWorkspace services={services} />);
  const user = userEvent.setup();
  const button = await screen.findByRole("button", { name: "Copy message" });
  const message = within(button.closest("article")!);
  await user.click(button);
  expect((await message.findByRole("alert")).textContent).toContain("Try Copy again");
  expect(document.activeElement).toBe(button);
  await user.click(button);
  expect(await message.findByText("Copied")).toBeTruthy();
  expect(message.queryByRole("alert")).toBeNull();
  expect(view.container.querySelector(".toast")).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(services.copyText).toHaveBeenLastCalledWith("A text message");
});

it("keeps independent text and file failures across reload and retries only the chosen message", async () => {
  const { services, queue, emitItems } = fixture([{ ...file, ready: false, syncState: "pending" }]);
  await queue.enqueueBatch([text, file].map(item => ({ contextId, itemId: item.id, device, content: item.content, title: chat.title, createsContext: false })));
  const records = await queue.list();
  for (const record of records) await queue.markFailed(record, new Error("Synthetic upload denied"), 0, true);
  const mounted = render(<ContextWorkspace services={services} />);
  const row = (label: string) => within(screen.getByText(label, { exact: true }).closest("article")!);
  await screen.findByText("A text message");
  expect(await row("A text message").findByText("Message could not sync")).toBeTruthy();
  expect(await row("notes.txt").findByText("File could not sync")).toBeTruthy();
  act(() => emitItems([{ ...file, ready: false, syncState: "pending" }]));
  act(() => emitItems([]));
  expect(row("notes.txt").getByText("File could not sync")).toBeTruthy();
  mounted.unmount();
  render(<ContextWorkspace services={services} />);
  await screen.findByText("A text message");
  const retryText = await row("A text message").findByRole("button", { name: "Retry sync" });
  const textRecord = records.find(record => record.itemId === text.id)!;
  const retry = vi.spyOn(queue, "retry");
  await userEvent.click(retryText);
  expect(retry).toHaveBeenCalledExactlyOnceWith(textRecord.key);
  expect((await queue.list()).find(record => record.itemId === file.id)?.status).toBe("paused");
  expect(row("notes.txt").queryByRole("button", { name: "Retry sync" })).toBeTruthy();
  act(() => emitItems([text, { ...file, ready: false, syncState: "pending" }]));
  expect(row("A text message").queryByText("Message could not sync")).toBeNull();
});

it("suppresses brief pending feedback and shows offline pending immediately", async () => {
  const { services, emitItems } = fixture();
  const view = render(<ContextWorkspace services={services} />);
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: "Message to yourself" }), "Send me");
  await user.click(screen.getByRole("button", { name: "Send" }));
  const timeline = within(screen.getByRole("region", { name: "Messages to yourself" }));
  const message = within((await timeline.findByText("Send me")).closest("article")!);
  expect(message.queryByText("Waiting to sync")).toBeNull();
  expect(message.queryByText(/Pending ·/)).toBeNull();
  expect(view.container.querySelector(".toast")).toBeNull();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  act(() => window.dispatchEvent(new Event("offline")));
  expect(await message.findByText("Saved on this device · waiting for a connection")).toBeTruthy();
  const record = (await services.outbox.list())[0]!;
  act(() => emitItems([{ ...text, id: record.itemId, content: record.content }]));
  expect(message.queryByText("Saved on this device · waiting for a connection")).toBeNull();
});
