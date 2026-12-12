// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { IosWorkspace } from "./IosWorkspace.js";
import { IpadWorkspaceSessionChanged } from "./ios-workspace.js";
import type { IpadDraft, IpadItem, IpadSnapshot, IpadWorkspacePort } from "./ios-workspace.js";

const chat = "30252a0e-bbfb-4b9e-9887-0b6479c9b056";
const otherChat = "30252a0e-bbfb-4b9e-9887-0b6479c9b057";
const ios = "30252a0e-bbfb-4b9e-9887-0b6479c9b058";
const itemId = "30252a0e-bbfb-4b9e-9887-0b6479c9b059";
const handle = "30252a0e-bbfb-4b9e-9887-0b6479c9b060";
const device = { id: ios, name: "Test iPad", access: "own" } as const;

afterEach(cleanup);

function setup({ writes = true, items = [] }: { writes?: boolean; items?: IpadItem[] } = {}) {
  const snapshot: IpadSnapshot = {
    online: true, device, writesEnabled: writes, pendingCount: 0,
    contexts: [{ id: chat, title: "Work notes", createdAt: 1, updatedAt: 2, syncState: "synced" },
      { id: otherChat, title: "Ideas", createdAt: 3, updatedAt: 4, syncState: "synced" }],
  };
  const draftStore = new Map<string | undefined, IpadDraft>();
  const port = {
    snapshot: vi.fn(async () => snapshot),
    items: vi.fn<IpadWorkspacePort["items"]>(async () => ({ items })),
    draft: vi.fn(async (id?: string) => draftStore.get(id) ?? { text: "", code: false }),
    saveDraft: vi.fn(async (id, value) => { draftStore.set(id, value); }),
    write: vi.fn(async write => {
      if (write.kind === "send") draftStore.delete(write.createsContext ? undefined : write.contextId);
    }),
    prepareImport: vi.fn<IpadWorkspacePort["prepareImport"]>(async () => ({ handle, name: "Report.pdf", contentType: "application/pdf", size: 12 })),
    sendImport: vi.fn(async () => {}),
    discardImport: vi.fn(async () => {}),
    attachment: vi.fn(async () => {}),
    copyText: vi.fn(async () => true),
    readClipboard: vi.fn(async () => "Pasteboard text"),
    voice: vi.fn<IpadWorkspacePort["voice"]>(async () => ({ phase: "idle" })),
    renameDevice: vi.fn(async () => {}),
    openAccess: vi.fn(async () => {}),
    diagnostics: vi.fn<IpadWorkspacePort["diagnostics"]>(async () => ({ build: "1.0", pendingCount: snapshot.pendingCount, draftCount: draftStore.size })),
    getSettings: vi.fn(async () => ({ aiTitlesEnabled: false })),
    putSettings: vi.fn(async settings => settings),
    getVoiceDictionary: vi.fn(async () => ({ revision: 0, entries: [] })),
    setVoiceDictionary: vi.fn(async dictionary => dictionary),
  } satisfies IpadWorkspacePort;
  const controls = { signOut: vi.fn(), switchAccount: vi.fn() };
  const user = userEvent.setup();
  return { port, controls, user, snapshot, draftStore };
}

it("keeps a native-restored code draft bound to its chat and reuses a send identity after an uncertain acknowledgment", async () => {
  const { port, controls, user, draftStore } = setup();
  draftStore.set(chat, { text: "const x = 1", code: true });
  port.write.mockRejectedValueOnce(new Error("reply lost"));
  render(<IosWorkspace port={port} controls={controls} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  await screen.findByDisplayValue("const x = 1");
  await user.click(screen.getByRole("button", { name: "Ideas" }));
  expect(screen.queryByDisplayValue("const x = 1")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Work notes" }));
  expect(await screen.findByDisplayValue("const x = 1")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Could not confirm the send. Your draft is available to retry.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Send" }));
  await screen.findByText("Message saved to the outbox.");
  expect(port.write).toHaveBeenCalledTimes(2);
  expect(port.write.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ kind: "send", text: "const x = 1", code: true, contextId: chat }));
  expect(port.write.mock.calls[0]?.[0]).toEqual(port.write.mock.calls[1]?.[0]);
});

it("persists rapid typing by context and never sends an ordinary return on iPad", async () => {
  const { port, controls, user, draftStore } = setup();
  render(<IosWorkspace port={port} controls={controls} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  const editor = await screen.findByRole("textbox", { name: "Message to yourself" });
  await user.type(editor, "first{Enter}second");
  expect(port.write).not.toHaveBeenCalled();
  await waitFor(() => expect(draftStore.get(chat)?.text).toBe("first\nsecond"));
  await user.keyboard("{Meta>}{Enter}{/Meta}");
  await waitFor(() => expect(port.write).toHaveBeenCalledWith(expect.objectContaining({ kind: "send", text: "first\nsecond", contextId: chat })));
});

it("requires a destination-bound confirmation for Files and opens native attachment preview", async () => {
  const attachment: IpadItem = {
    id: itemId, contextId: chat, createdAt: 5, device, ready: true, shareable: true, syncState: "synced",
    content: { kind: "attachment", name: "Earlier.pdf", contentType: "application/pdf", size: 12 },
  };
  const { port, controls, user } = setup({ items: [attachment] });
  render(<IosWorkspace port={port} controls={controls} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  await user.click(await screen.findByRole("button", { name: "Preview file" }));
  expect(port.attachment).toHaveBeenCalledWith("preview", attachment);
  await user.click(await screen.findByRole("button", { name: "Add files or code" }));
  await user.click(screen.getByRole("button", { name: "Choose a file" }));
  const confirmation = await screen.findByRole("dialog", { name: "Send file?" });
  expect(within(confirmation).getByText("Send to “Work notes”.")).toBeTruthy();
  expect(port.sendImport).not.toHaveBeenCalled();
  await user.click(within(confirmation).getByRole("button", { name: "Send file" }));
  expect(port.sendImport).toHaveBeenCalledWith(handle, expect.objectContaining({ contextId: chat, createsContext: false, title: "Work notes" }));
});

it.each([
  ["Choose a photo", "photos"], ["Drop a file", "drop"], ["Paste image", "clipboard"],
] as const)("stages %s explicitly and discards it if confirmation is cancelled", async (label, source) => {
  const { port, controls, user } = setup();
  render(<IosWorkspace port={port} controls={controls} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  await user.click(screen.getByRole("button", { name: "Add files or code" }));
  await user.click(screen.getByRole("button", { name: label }));
  const confirmation = await screen.findByRole("dialog", { name: "Send file?" });
  expect(port.prepareImport).toHaveBeenCalledExactlyOnceWith(source);
  expect(within(confirmation).getByText("Send to “Work notes”.")).toBeTruthy();
  await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));
  expect(port.discardImport).toHaveBeenCalledExactlyOnceWith(handle);
  expect(port.sendImport).not.toHaveBeenCalled();
});

it("keeps Paste and send bound to a new chat for an image and leaves the current draft intact", async () => {
  const { port, controls, draftStore, user } = setup();
  draftStore.set(chat, { text: "Unsent text", code: false });
  port.readClipboard.mockResolvedValue("");
  render(<IosWorkspace port={port} controls={controls} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  await screen.findByDisplayValue("Unsent text");
  await user.click(screen.getByRole("button", { name: "Paste and send" }));
  const confirmation = await screen.findByRole("dialog", { name: "Send file?" });
  expect(within(confirmation).getByText("Start a new chat with this file.")).toBeTruthy();
  await user.click(within(confirmation).getByRole("button", { name: "Send file" }));
  expect(port.prepareImport).toHaveBeenCalledExactlyOnceWith("clipboard");
  expect(port.sendImport).toHaveBeenCalledWith(handle, expect.objectContaining({ createsContext: true }));
  expect(draftStore.get(chat)?.text).toBe("Unsent text");
});

it("scopes search to titles and requires explicit confirmation before deleting or leaving the account", async () => {
  const { controls, port, user } = setup();
  render(<IosWorkspace port={port} controls={controls} />);
  await user.type(await screen.findByRole("searchbox", { name: "Search chat titles" }), "ideas");
  expect(screen.queryByRole("button", { name: "Work notes" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Options for Ideas" }));
  await user.click(screen.getByRole("menuitem", { name: "Delete chat…" }));
  const deletion = await screen.findByRole("dialog", { name: "Delete chat?" });
  expect(port.write).not.toHaveBeenCalled();
  await user.click(within(deletion).getByRole("button", { name: "Delete chat" }));
  expect(port.write).toHaveBeenCalledWith({ kind: "deleteChat", contextId: otherChat });
  await user.click(screen.getByRole("button", { name: "Open settings" }));
  await user.click(screen.getByRole("button", { name: "Sign out…" }));
  const signOut = await screen.findByRole("dialog", { name: "Sign out?" });
  expect(controls.signOut).not.toHaveBeenCalled();
  await user.click(within(signOut).getByRole("button", { name: "Sign out" }));
  expect(controls.signOut).toHaveBeenCalledOnce();
});

it("keeps editing controls gated until the refreshed native snapshot admits writes", async () => {
  const { controls, snapshot, port, user } = setup({ writes: false });
  const enableWrites = vi.fn(async () => {
    snapshot.writesEnabled = true;
    port.snapshot.mockResolvedValue({ ...snapshot });
    return { phase: "ready" as const, workspace: true as const };
  });
  render(<IosWorkspace port={port} controls={controls} enableWrites={enableWrites} />);
  expect(await screen.findByText("Read-only on this iPad")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Message to yourself" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open settings" }));
  await user.click(screen.getByRole("button", { name: "Check editing access" }));
  expect(enableWrites).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Close dialog" }));
  expect(await screen.findByRole("textbox", { name: "Message to yourself" })).toBeTruthy();
});

it("clears the previous timeline and draft on an access change", async () => {
  const { controls, port, snapshot, user, draftStore } = setup();
  draftStore.set(chat, { text: "Restricted draft", code: false });
  render(<IosWorkspace port={port} controls={controls} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  expect(await screen.findByDisplayValue("Restricted draft")).toBeTruthy();
  port.snapshot.mockResolvedValue({ ...snapshot, device: { ...device, access: "all" }, contexts: [] });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Work notes" })).toBeNull());
  expect(screen.queryByDisplayValue("Restricted draft")).toBeNull();
});

it("discards the visible workspace when the native timeline observes a policy change", async () => {
  const item: IpadItem = { id: itemId, contextId: chat, createdAt: 5, device, ready: true, shareable: false, syncState: "synced",
    content: { kind: "text", text: "Previous scope message" } };
  const { controls, port, snapshot, user } = setup({ items: [item] });
  const refreshSession = vi.fn();
  render(<IosWorkspace port={port} controls={{ ...controls, refreshSession }} />);
  await user.click(await screen.findByRole("button", { name: "Work notes" }));
  expect(await screen.findByText("Previous scope message")).toBeTruthy();
  port.items.mockRejectedValueOnce(new IpadWorkspaceSessionChanged());
  port.snapshot.mockResolvedValueOnce({ ...snapshot });
  port.snapshot.mockResolvedValue({ ...snapshot, device: { ...device, access: "all" }, contexts: [] });
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(refreshSession).toHaveBeenCalledOnce());
  expect(screen.queryByText("Previous scope message")).toBeNull();
});

it("reports bounded history and shows the release and installation details in diagnostics", async () => {
  const { controls, port, snapshot, user } = setup();
  port.snapshot.mockResolvedValue({ ...snapshot, limited: true });
  port.items.mockResolvedValue({ items: [], limited: true });
  port.diagnostics.mockResolvedValue({ build: "42", version: "1.2.3", expires: "2027-01-02", synced: true, writesEnabled: true, draftCount: 0, pendingCount: 0 });
  render(<IosWorkspace port={port} controls={controls} />);
  expect(await screen.findByText("Showing pinned and recent chats.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Work notes" }));
  expect(await screen.findByText(/Older messages are outside this view/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open settings" }));
  expect(screen.queryByRole("checkbox", { name: "AI chat titles" })).toBeNull();
  expect(port.getSettings).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "iPad diagnostics" }));
  const diagnostics = await screen.findByRole("dialog", { name: "iPad diagnostics" });
  for (const value of ["42", "1.2.3", "2027-01-02", "Recently synchronized", device.id]) expect(within(diagnostics).getByText(value)).toBeTruthy();
});
