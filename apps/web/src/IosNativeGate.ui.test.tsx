// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { IosNativeGate, type IosNativeSessionPort } from "./IosNativeGate.js";

import type { IosNativeSessionPhase, IosNativeSessionView } from "./ios.js";

afterEach(cleanup);
function fixture(initial: IosNativeSessionPhase = "signedOut") {
  return {
    read: vi.fn(async (): Promise<IosNativeSessionView> => ({ phase: initial })),
    signIn: vi.fn(async (_options: { selectAccount?: boolean }): Promise<IosNativeSessionView> => ({ phase: "ready" })),
    signOut: vi.fn(async (): Promise<IosNativeSessionView> => ({ phase: "signedOut" })),
  } satisfies IosNativeSessionPort;
}

it("keeps an unconfigured build closed and does not offer a browser sign-in fallback", async () => {
  const port = fixture("unavailable");
  render(<IosNativeGate port={port} />);
  expect(await screen.findByText("The iPad app is not ready to sign in.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
  expect(port.signIn).not.toHaveBeenCalled();
});

it("uses the native port only after an explicit sign-in and clears the ready view before switching accounts", async () => {
  const port = fixture();
  render(<IosNativeGate port={port} />);
  await userEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
  expect(port.signIn).toHaveBeenLastCalledWith({});
  expect(await screen.findByRole("heading", { name: "Signed in on this iPad" })).toBeTruthy();
  let resolve!: (view: IosNativeSessionView) => void;
  port.signIn.mockImplementationOnce(() => new Promise(value => { resolve = value; }));
  await userEvent.click(screen.getByRole("button", { name: "Switch account" }));
  expect(port.signIn).toHaveBeenLastCalledWith({ selectAccount: true });
  expect(screen.queryByRole("heading", { name: "Signed in on this iPad" })).toBeNull();
  await act(async () => { resolve({ phase: "signedOut" }); });
  expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
});

it("revalidates on return and hides a now-unavailable native session", async () => {
  const port = fixture("ready");
  render(<IosNativeGate port={port} />);
  expect(await screen.findByRole("heading", { name: "Signed in on this iPad" })).toBeTruthy();
  port.read.mockResolvedValue({ phase: "unavailable" });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(port.read).toHaveBeenCalledTimes(2));
  expect(await screen.findByText("The iPad app is not ready to sign in.")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Signed in on this iPad" })).toBeNull();
});

it("uses the native sign-out path and does not show internal rejection details", async () => {
  const port = fixture("ready");
  port.signOut.mockRejectedValueOnce(new Error("synthetic-internal-error"));
  render(<IosNativeGate port={port} />);
  await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("synthetic-internal-error")).toBeNull();
  expect(screen.queryByRole("heading", { name: "Signed in on this iPad" })).toBeNull();
  expect(port.signOut).toHaveBeenCalledTimes(1);
});

it("rechecks a working native session after a view reload without starting another sign-in", async () => {
  const port = fixture("ready");
  port.read.mockResolvedValueOnce({ phase: "working" });
  render(<IosNativeGate port={port} />);
  expect(screen.queryByRole("heading", { name: "Signed in on this iPad" })).toBeNull();
  expect(await screen.findByRole("heading", { name: "Signed in on this iPad" }, { timeout: 2_500 })).toBeTruthy();
  expect(port.read).toHaveBeenCalledTimes(2);
  expect(port.signIn).not.toHaveBeenCalled();
});

it("offers Retry after bounded read-only checks when native sign-in remains in flight", async () => {
  vi.useFakeTimers();
  try {
    const port = fixture("working");
    render(<IosNativeGate port={port} />);
    await act(async () => { await Promise.resolve(); });
    for (let i = 0; i < 9; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    }
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(port.read).toHaveBeenCalledTimes(9);
    expect(port.signIn).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(port.read).toHaveBeenCalledTimes(9);
  } finally {
    vi.useRealTimers();
  }
});

it("offers a direct retry when Google finished but MDC could not verify the installation", async () => {
  const port = fixture();
  port.signIn.mockResolvedValueOnce({ phase: "signedOut", workspace: true, signInIssue: "installation" });
  render(<IosNativeGate port={port} />);
  await userEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
  expect((await screen.findByRole("alert")).textContent).toContain("verify this iPad");
  expect(screen.queryByText("Contexts is unavailable")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
  expect(await screen.findByText("Signed in on this iPad")).toBeTruthy();
});
