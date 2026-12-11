// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { IosNativeContextReader, type IosReadItem } from "./IosNativeContextReader.js";

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const contexts = [
  { id: first, title: "First context", createdAt: 1, updatedAt: 2 },
  { id: second, title: "Second context", createdAt: 1, updatedAt: 3 },
];
const item = (contextId: string, text: string): IosReadItem =>
  ({ id: "00000000-0000-4000-8000-000000000003", contextId, createdAt: 2, content: { kind: "text", text } });

afterEach(cleanup);

it("uses the chosen native context and renders text as text, not markup", async () => {
  const marker = "<script>synthetic</script>";
  const port = { contexts: vi.fn(async () => contexts), items: vi.fn(async (id: string) => [item(id, marker)]) };
  render(<IosNativeContextReader port={port} />);
  expect(port.items).not.toHaveBeenCalled();
  await userEvent.click(await screen.findByRole("button", { name: "First context" }));
  expect(await screen.findByText(marker)).toBeTruthy();
  expect(port.items).toHaveBeenCalledWith(first);
});

it("does not start an overlapping native request while an item read is pending", async () => {
  let resolve!: (items: IosReadItem[]) => void;
  const port = { contexts: vi.fn(async () => contexts), items: vi.fn(() => (
    new Promise<IosReadItem[]>(r => { resolve = r; })
  )) };
  render(<IosNativeContextReader port={port} />);
  await userEvent.click(await screen.findByRole("button", { name: "First context" }));
  const secondButton = screen.getByRole<HTMLButtonElement>("button", { name: "Second context" });
  const refresh = screen.getByRole<HTMLButtonElement>("button", { name: "Refresh contexts" });
  expect(secondButton.disabled).toBe(true);
  expect(refresh.disabled).toBe(true);
  await userEvent.click(secondButton);
  await userEvent.click(refresh);
  expect(port.items).toHaveBeenCalledTimes(1);
  expect(port.contexts).toHaveBeenCalledTimes(1);
  await act(async () => { resolve([item(first, "First result")]); });
  expect(await screen.findByText("First result")).toBeTruthy();
  expect(secondButton.disabled).toBe(false);
  expect(refresh.disabled).toBe(false);
});

it("clears previously rendered data and avoids SDK error details after an unavailable access refresh", async () => {
  const port = { contexts: vi.fn(async () => contexts), items: vi.fn(async (id: string) => [item(id, "Old data")]) };
  render(<IosNativeContextReader port={port} />);
  await userEvent.click(await screen.findByRole("button", { name: "First context" }));
  expect(await screen.findByText("Old data")).toBeTruthy();
  port.contexts.mockRejectedValueOnce(new Error("synthetic private raw error"));
  await userEvent.click(screen.getByRole("button", { name: "Refresh contexts" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("Old data")).toBeNull();
  expect(screen.queryByText("synthetic private raw error")).toBeNull();
});

it("offers native Share only when explicitly available and doesn't dispatch concurrent actions", async () => {
  const attachment: IosReadItem = {
    id: "00000000-0000-4000-8000-000000000004", contextId: first, createdAt: 2,
    content: { kind: "attachment", name: "Synthetic.pdf", contentType: "application/pdf", size: 12, shareable: true },
  };
  let resolve!: (outcome: "completed" | "cancelled") => void;
  const pending: IosReadItem = {
    ...attachment,
    id: "00000000-0000-4000-8000-000000000005",
    content: { kind: "attachment", name: "Pending.pdf", contentType: "application/pdf", size: 12, shareable: false },
  };
  const port = { contexts: vi.fn(async () => contexts), items: vi.fn(async () => [attachment, pending]) };
  const share = vi.fn(() => new Promise<"completed" | "cancelled">(r => { resolve = r; }));
  const { rerender } = render(<IosNativeContextReader port={port} />);
  await userEvent.click(await screen.findByRole("button", { name: "First context" }));
  expect(await screen.findByText("Synthetic.pdf (file)")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Share Synthetic.pdf" })).toBeNull();
  rerender(<IosNativeContextReader port={port} share={share} />);
  expect(screen.getByText("Pending.pdf (file)")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Share Pending.pdf" })).toBeNull();
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Share Synthetic.pdf" });
  await userEvent.click(button);
  await userEvent.click(button);
  expect(button.disabled).toBe(true);
  expect(share).toHaveBeenCalledExactlyOnceWith(first, attachment.id);
  await act(async () => { resolve("cancelled"); });
  expect(button.disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("reloads an invalidated live view only through its typed read and clears on authority loss", async () => {
  const port = { contexts: vi.fn(async () => contexts), items: vi.fn(async () => []) };
  let signal!: (value: { event: "changed"; freshnessMs: 12000 } | { event: "unavailable"; freshnessMs: 0 }) => void;
  const live = {
    start: vi.fn(async () => ({ handle: first, freshnessMs: 12_000 })),
    next: vi.fn(() => new Promise<{ event: "changed"; freshnessMs: 12000 } | { event: "unavailable"; freshnessMs: 0 }>(resolve => { signal = resolve; })),
    stop: vi.fn(async () => {}),
  };
  render(<IosNativeContextReader port={port} live={live} />);
  expect(await screen.findByRole("button", { name: "First context" })).toBeTruthy();
  expect(port.contexts).toHaveBeenCalledTimes(1);
  expect(live.start).toHaveBeenCalledExactlyOnceWith({ kind: "contexts" });
  port.contexts.mockResolvedValueOnce([{ ...contexts[0]!, title: "Refreshed contexts from typed read" }]);
  await act(async () => { signal({ event: "changed", freshnessMs: 12_000 }); });
  expect(await screen.findByRole("button", { name: "Refreshed contexts from typed read" })).toBeTruthy();
  expect(port.contexts).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(live.next).toHaveBeenCalledTimes(2));
  await act(async () => { signal({ event: "unavailable", freshnessMs: 0 }); });
  expect(screen.queryByRole("button", { name: "Refreshed contexts from typed read" })).toBeNull();
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(live.stop).toHaveBeenCalledExactlyOnceWith(first);
});

it("stops a hidden live view and ignores the old native signal", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const port = { contexts: vi.fn(async () => contexts), items: vi.fn(async () => []) };
    let signal!: (value: { event: "changed"; freshnessMs: 12000 }) => void;
    const live = {
      start: vi.fn(async () => ({ handle: first, freshnessMs: 12_000 })),
      next: vi.fn(() => new Promise<{ event: "changed"; freshnessMs: 12000 }>(resolve => { signal = resolve; })),
      stop: vi.fn(async () => {}),
    };
    render(<IosNativeContextReader port={port} live={live} />);
    expect(await screen.findByRole("button", { name: "First context" })).toBeTruthy();
    await waitFor(() => expect(live.next).toHaveBeenCalledTimes(1));
    hidden.mockReturnValue(true);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(screen.queryByRole("button", { name: "First context" })).toBeNull();
    await act(async () => { signal({ event: "changed", freshnessMs: 12_000 }); });
    expect(port.contexts).toHaveBeenCalledTimes(1);
    expect(live.stop).toHaveBeenCalledExactlyOnceWith(first);
  } finally { hidden.mockRestore(); }
});

it("keeps context names out of the item-only live view and hides dirty items without stopping an active Share", async () => {
  const attachment: IosReadItem = {
    id: "00000000-0000-4000-8000-000000000004", contextId: first, createdAt: 2,
    content: { kind: "attachment", name: "Synthetic.pdf", contentType: "application/pdf", size: 12, shareable: true },
  };
  const port = { contexts: vi.fn(async () => contexts), items: vi.fn(async () => [attachment]) };
  let signal!: (value: { event: "changed"; freshnessMs: 12000 }) => void;
  let dismiss!: (value: "cancelled") => void;
  const share = vi.fn(() => new Promise<"cancelled">(resolve => { dismiss = resolve; }));
  const detailHandle = "00000000-0000-4000-8000-000000000005";
  const live = {
    start: vi.fn(async (view: { kind: string }) => ({ handle: view.kind === "contexts" ? first : detailHandle, freshnessMs: 12_000 })),
    next: vi.fn((handle: string) => new Promise<{ event: "changed"; freshnessMs: 12000 }>(resolve => {
      if (handle === detailHandle) signal = resolve;
    })),
    stop: vi.fn(async () => {}),
  };
  render(<IosNativeContextReader port={port} share={share} live={live} />);
  await userEvent.click(await screen.findByRole("button", { name: "First context" }));
  expect(screen.queryByRole("button", { name: "Second context" })).toBeNull();
  expect(screen.getByRole("button", { name: "Back to contexts" })).toBeTruthy();
  await userEvent.click(await screen.findByRole("button", { name: "Share Synthetic.pdf" }));
  await act(async () => { signal({ event: "changed", freshnessMs: 12_000 }); });
  expect(screen.queryByText("Synthetic.pdf (file)")).toBeNull();
  expect(port.items).toHaveBeenCalledTimes(1);
  expect(live.stop).not.toHaveBeenCalledWith(detailHandle);
  await act(async () => { dismiss("cancelled"); });
});
