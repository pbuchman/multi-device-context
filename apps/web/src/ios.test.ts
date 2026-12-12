import { Capacitor } from "@capacitor/core";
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

it("uses the dedicated WebKit reply channel with no renderer-provided URLs or tokens", async () => {
  const postMessage = vi.fn(async () => ({ protocolVersion: 1, authentication: "unavailable" }));
  const native = vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    await expect(createIosPlatform()).rejects.toThrow("The iPad app is not ready to sign in.");
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ operation: "bootstrap" });
  } finally { vi.unstubAllGlobals(); native.mockRestore(); platform.mockRestore(); }
});

it("validates the credential-free native phase and sends only predefined operations", async () => {
  const postMessage = vi.fn(async () => ({ protocolVersion: 1, phase: "unavailable" }));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { readIosNativeSession, signInIosNative, signOutIosNative } = await import("./ios.js");
    expect(await readIosNativeSession()).toEqual({ phase: "unavailable" });
    expect(await signInIosNative({ selectAccount: true })).toEqual({ phase: "unavailable" });
    expect(await signOutIosNative()).toEqual({ phase: "unavailable" });
    expect(postMessage.mock.calls).toEqual([
      [{ operation: "status" }], [{ operation: "signIn", selectAccount: true }], [{ operation: "signOut" }],
    ]);
    postMessage.mockResolvedValue(Object.assign({ protocolVersion: 1, phase: "ready" }, { token: "never accepted" }));
    await expect(readIosNativeSession()).rejects.toThrow("The iPad app bridge is incompatible.");
  } finally { vi.unstubAllGlobals(); }
});

it("decodes only typed read projections and rejects credential-bearing or cross-context replies", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const postMessage = vi.fn(async () => ({
    protocolVersion: 1, contexts: [{ id, title: "Context", createdAt: 1, updatedAt: 2 }],
  }));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { readIosNativeContexts, readIosNativeItems } = await import("./ios.js");
    expect(await readIosNativeContexts()).toEqual([{ id, title: "Context", createdAt: 1, updatedAt: 2 }]);
    expect(postMessage).toHaveBeenLastCalledWith({ operation: "contexts" });
    postMessage.mockImplementation(async () => ({
      protocolVersion: 1, items: [{ id, contextId: id, createdAt: 2, content: { kind: "text", text: "hello" } }],
    }) as never);
    expect(await readIosNativeItems(id)).toEqual([{ id, contextId: id, createdAt: 2, content: { kind: "text", text: "hello" } }]);
    expect(postMessage).toHaveBeenLastCalledWith({ operation: "items", contextId: id });
    postMessage.mockImplementation(async () => ({
      protocolVersion: 1, items: [{ id, contextId: id, createdAt: 2, content: { kind: "text", text: "hello", token: "hidden" } }],
    }) as never);
    await expect(readIosNativeItems(id)).rejects.toThrow("The iPad app bridge is incompatible.");
    await expect(readIosNativeItems("https://elsewhere.test")).rejects.toThrow("The iPad app bridge is incompatible.");
  } finally { vi.unstubAllGlobals(); }
});

it("writes only fixed text commands and never retries ambiguous writes", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const itemId = "22222222-2222-4222-8222-222222222222";
  const postMessage = vi.fn(async () => ({ protocolVersion: 1, contextId: id, itemId }));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { writeIosNative } = await import("./ios.js");
    const command = { kind: "replyText", contextId: id, itemId, text: "hello" } as const;
    expect(await writeIosNative(command)).toEqual({ contextId: id, itemId });
    expect(postMessage).toHaveBeenLastCalledWith({ operation: "write", command });
    postMessage.mockRejectedValueOnce(new Error("network ambiguous"));
    await expect(writeIosNative(command)).rejects.toThrow("The iPad app could not confirm the write.");
    expect(postMessage).toHaveBeenCalledTimes(2);
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, contextId: id, itemId: id });
    await expect(writeIosNative(command)).rejects.toThrow("The iPad app bridge is incompatible.");
  } finally { vi.unstubAllGlobals(); }
});

it("offers attachment sharing only in a ready native session and never accepts file bytes or paths", async () => {
  const contextId = "11111111-1111-4111-8111-111111111111";
  const itemId = "22222222-2222-4222-8222-222222222222";
  const postMessage = vi.fn<(_: unknown) => Promise<unknown>>(async () => ({ protocolVersion: 1, phase: "ready", attachmentSharing: true }));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { readIosNativeSession, shareIosNativeAttachment } = await import("./ios.js");
    expect(await readIosNativeSession()).toEqual({ phase: "ready", attachmentSharing: true });
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, phase: "signedOut", attachmentSharing: true });
    await expect(readIosNativeSession()).rejects.toThrow("The iPad app bridge is incompatible.");
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, outcome: "cancelled" });
    expect(await shareIosNativeAttachment(contextId, itemId)).toBe("cancelled");
    expect(postMessage).toHaveBeenLastCalledWith({ operation: "shareAttachment", contextId, itemId });
    const realCalls = postMessage.mock.calls.length;
    await expect(shareIosNativeAttachment(contextId, "file:///synthetic")).rejects.toThrow("The iPad app bridge is incompatible.");
    expect(postMessage).toHaveBeenCalledTimes(realCalls);
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, outcome: "completed", path: "file:///synthetic" });
    await expect(shareIosNativeAttachment(contextId, itemId)).rejects.toThrow("The iPad app bridge is incompatible.");
  } finally { vi.unstubAllGlobals(); }
});

it("treats missing attachment sharing readiness as false and rejects malformed readiness", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const itemId = "22222222-2222-4222-8222-222222222222";
  const file = { kind: "attachment", name: "Synthetic.pdf", contentType: "application/pdf", size: 12 };
  const makeReply = (content: object) => ({ protocolVersion: 1, items: [{ id: itemId, contextId: id, createdAt: 2, content }] });
  const postMessage = vi.fn<(_: unknown) => Promise<unknown>>(async () => makeReply(file));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { readIosNativeItems } = await import("./ios.js");
    expect((await readIosNativeItems(id))[0]?.content).toEqual({ ...file, shareable: false });
    postMessage.mockResolvedValueOnce(makeReply({ ...file, shareable: true }));
    expect((await readIosNativeItems(id))[0]?.content).toEqual({ ...file, shareable: true });
    postMessage.mockResolvedValueOnce(makeReply({ ...file, shareable: "true" }));
    await expect(readIosNativeItems(id)).rejects.toThrow("The iPad app bridge is incompatible.");
  } finally { vi.unstubAllGlobals(); }
});

it("starts exactly one named view protocol and validates live invalidation replies without content", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const handle = "22222222-2222-4222-8222-222222222222";
  const postMessage = vi.fn<(_: unknown) => Promise<unknown>>(async () => ({ protocolVersion: 1, phase: "ready", liveSync: true, attachmentSharing: true }));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { readIosNativeSession, startIosNativeLiveView, nextIosNativeLiveChange, stopIosNativeLiveView } = await import("./ios.js");
    expect(await readIosNativeSession()).toEqual({ phase: "ready", liveSync: true, attachmentSharing: true });
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, handle, freshnessMs: 12000 });
    expect(await startIosNativeLiveView({ kind: "items", contextId: id })).toEqual({ handle, freshnessMs: 12000 });
    expect(postMessage).toHaveBeenLastCalledWith({ operation: "startLiveView", view: "items", contextId: id });
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, event: "idle", freshnessMs: 12_000 });
    expect(await nextIosNativeLiveChange(handle)).toEqual({ event: "idle", freshnessMs: 12_000 });
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, event: "unavailable", freshnessMs: 0 });
    expect(await nextIosNativeLiveChange(handle)).toEqual({ event: "unavailable", freshnessMs: 0 });
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, event: "changed", freshnessMs: 12_000, data: [{ secret: 5 }] });
    await expect(nextIosNativeLiveChange(handle)).rejects.toThrow("The iPad app bridge is incompatible.");
    postMessage.mockResolvedValueOnce({ protocolVersion: 1, stopped: true });
    await expect(stopIosNativeLiveView(handle)).resolves.toBeUndefined();
    expect(postMessage).toHaveBeenLastCalledWith({ operation: "stopLiveView", handle });
    const calls = postMessage.mock.calls.length;
    await expect(startIosNativeLiveView({ kind: "items", contextId: "file:///synthetic" })).rejects.toThrow("The iPad app bridge is incompatible.");
    expect(postMessage).toHaveBeenCalledTimes(calls);
  } finally { vi.unstubAllGlobals(); }
});

it("accepts only fixed sign-in issues on a signed-out workspace login", async () => {
  const view = { protocolVersion: 1, phase: "signedOut", workspace: true, signInIssue: "sync" };
  const postMessage = vi.fn(async () => view);
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  try {
    const { signInIosNative, readIosNativeSession } = await import("./ios.js");
    await expect(signInIosNative()).resolves.toEqual({ phase: "signedOut", workspace: true, signInIssue: "sync" });
    await expect(readIosNativeSession()).rejects.toThrow("incompatible");
    postMessage.mockResolvedValueOnce({ ...view, phase: "ready" });
    await expect(signInIosNative()).rejects.toThrow("incompatible");
    postMessage.mockResolvedValueOnce({ ...view, signInIssue: "raw-error" });
    await expect(signInIosNative()).rejects.toThrow("incompatible");
  } finally { vi.unstubAllGlobals(); }
});
