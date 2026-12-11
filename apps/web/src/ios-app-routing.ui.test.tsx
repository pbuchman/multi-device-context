// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App.js";

const env = vi.hoisted(() => ({ mobile: true, native: true, platform: "ios" }));
const read = vi.hoisted(() => vi.fn(async () => "unavailable"));
const contexts = vi.hoisted(() => vi.fn(async () => [{
  id: "00000000-0000-4000-8000-000000000001", title: "Native-only context", createdAt: 1, updatedAt: 2,
}]));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return { ...actual, Capacitor: { ...actual.Capacitor, isNativePlatform: () => env.native, getPlatform: () => env.platform } };
});
vi.mock("./api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api.js")>();
  return { ...actual, get mobileBuild() { return env.mobile; } };
});
vi.mock("./ios.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ios.js")>();
  return { ...actual, readIosNativeSession: read, readIosNativeContexts: contexts };
});
vi.mock("./AccessPage.js", () => ({ AccessPage: () => <h1>Hosted access panel</h1> }));

afterEach(() => {
  cleanup(); window.history.replaceState({}, "", "/");
  env.mobile = true; env.native = true; env.platform = "ios"; read.mockReset(); read.mockResolvedValue("unavailable"); contexts.mockClear();
});

it("uses the credential-free native gate even if an iPad WebView reaches the hosted access path", async () => {
  window.history.replaceState({}, "", "/access");
  render(<App />);
  expect(await screen.findByText("The iPad app is not ready to sign in.")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Hosted access panel" })).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  expect(contexts).not.toHaveBeenCalled();
});

it("leaves a regular browser on the existing hosted access path", async () => {
  env.native = false;
  window.history.replaceState({}, "", "/access");
  render(<App />);
  expect(await screen.findByRole("heading", { name: "Hosted access panel" })).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
});

it("reads contexts from the native data port only after the native gate is ready", async () => {
  read.mockResolvedValue("ready");
  render(<App />);
  expect(await screen.findByRole("button", { name: "Native-only context" })).toBeTruthy();
  expect(contexts).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("heading", { name: "Hosted access panel" })).toBeNull();
});
