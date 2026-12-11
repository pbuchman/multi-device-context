import { expect, it, vi } from "vitest";
import { createIosPlatform, readIosBootstrap } from "./ios.js";

it("validates genuine iPad bootstrap response and accepts no auth capability in the scaffold", async () => {
  const plugin = { bootstrap: vi.fn(async () => ({ protocolVersion: 1, authentication: "unavailable" })) };
  expect(await readIosBootstrap(plugin)).toEqual({ protocolVersion: 1, authentication: "unavailable" });
  expect(plugin.bootstrap).toHaveBeenCalledOnce();
  await expect(createIosPlatform({ isNative: true, platform: "ios", plugin })).rejects.toThrow("The iPad app is not ready to sign in.");
});

it("never performs a native bootstrap from the web or Android", async () => {
  const plugin = { bootstrap: vi.fn() };
  for (const [platform, isNative] of [["ios", false], ["web", false], ["android", true]] as const) {
    await expect(createIosPlatform({ isNative, platform, plugin })).rejects.toThrow("Open this build in the iPad app");
  }
  expect(plugin.bootstrap).not.toHaveBeenCalled();
});

it("rejects unsupported, auth-claiming, credential-bearing and missing bridge responses", async () => {
  for (const result of [{ protocolVersion: 2, authentication: "unavailable" }, { protocolVersion: 1, authentication: "ready" }, { protocolVersion: 1, authentication: "unavailable", credential: "should-not-cross" }]) {
    await expect(readIosBootstrap({ bootstrap: async () => result })).rejects.toThrow("The iPad app bridge is incompatible.");
  }
  await expect(createIosPlatform({ isNative: true, platform: "ios", plugin: { bootstrap: async () => { throw new Error("native detail not for renderer"); } } })).rejects.toThrow("The iPad app bridge is unavailable.");
});

it("stops the real session manager before configuration fetch or browser fallback when iPad bridge is missing", async () => {
  const { SessionManager } = await import("./auth.js");
  const fetcher = vi.fn();
  const bootstrap = vi.fn(async () => { throw new Error("native bridge missing"); });
  const manager = new SessionManager(fetcher, {
    mobile: true,
    platformFactory: () => createIosPlatform({ isNative: true, platform: "ios", plugin: { bootstrap } }),
  });
  try {
    await expect(manager.restore()).rejects.toThrow("The iPad app bridge is unavailable.");
    await expect(manager.login()).rejects.toThrow("The iPad app bridge is unavailable.");
    expect(fetcher).not.toHaveBeenCalled();
    expect(bootstrap).toHaveBeenCalledTimes(2);
  } finally { manager.dispose(); }
});
