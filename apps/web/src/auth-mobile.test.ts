// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { NativeSignOutReviewRequired, type PlatformAdapter } from "./platform.js";
const sdk = vi.hoisted(() => ({
  createAuth0Client: vi.fn(), initializeApp: vi.fn(() => ({ name: "test" })), deleteApp: vi.fn(async () => {}),
  initializeAuth: vi.fn(() => ({ persistence: "memory" })), getAuth: vi.fn(() => ({ persistence: "browser" })),
  getIdToken: vi.fn(async () => "firebase-access"),
  signInWithCustomToken: vi.fn(),
  signOut: vi.fn(async () => {}), terminate: vi.fn(async () => {}), clear: vi.fn(async () => {}),
}));
vi.mock("@auth0/auth0-spa-js", () => ({ createAuth0Client: sdk.createAuth0Client }));
vi.mock("firebase/app", () => ({ initializeApp: sdk.initializeApp, deleteApp: sdk.deleteApp }));
vi.mock("firebase/auth", () => ({ initializeAuth: sdk.initializeAuth, getAuth: sdk.getAuth, signInWithCustomToken: sdk.signInWithCustomToken, signOut: sdk.signOut, inMemoryPersistence: "in-memory" }));
vi.mock("firebase/firestore", () => ({ getFirestore: () => ({}), terminate: sdk.terminate, clearIndexedDbPersistence: sdk.clear }));
import { SessionManager } from "./auth.js";

sdk.signInWithCustomToken.mockImplementation(async () => ({ user: { uid: "uid", email: "user@example.test", getIdToken: sdk.getIdToken } }));
const device = { id: "11111111-1111-4111-8111-111111111111", name: "Phone", platform: "android", mode: "own", version: 1, createdAt: 1, updatedAt: 1 };
const config = { appOrigin: "https://app.example.test", auth0: { domain: "login.example.test", audience: "api", webClientId: "web", nativeClientId: "native", connection: "google-oauth2" }, firebase: { apiKey: "public", authDomain: "demo.firebaseapp.com", projectId: "demo", storageBucket: "demo" }, limits: { maxTextBytes: 262144, maxAttachmentBytes: 104857600 }, bridgeVersion: 1 };
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
function fixture(kind: "android" | "desktop" = "android") {
  const native = { getAccessToken: vi.fn(async () => "access"), signOut: vi.fn(async () => {}) };
  const platform = { kind, native, exchangeSession: vi.fn(async () => ({ uid: "uid", customToken: "custom", device })), dispose: vi.fn() } as unknown as PlatformAdapter;
  const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    return new Response(JSON.stringify(url.endsWith("/api/session") ? { uid: "uid", customToken: "custom", device }
      : url.endsWith("/api/profile") ? { name: "User", email: "user@example.test" } : config));
  });
  const manager = new SessionManager(fetcher, { platformFactory: async () => platform, mobile: kind === "android", appOrigin: config.appOrigin });
  return { manager, native, platform, fetcher };
}
it("restores Android through native auth and uses Firebase memory persistence", async () => {
  const f = fixture();
  const session = await f.manager.restore();
  expect(session?.platform).toBe(f.platform);
  expect(session?.bridge).toBeUndefined();
  expect(f.native.getAccessToken).toHaveBeenCalledWith(false);
  expect(sdk.createAuth0Client).not.toHaveBeenCalled();
  expect(sdk.initializeAuth).toHaveBeenCalledWith(expect.anything(), { persistence: "in-memory" });
  await session!.accessToken();
  await session!.signOut();
  expect(f.native.signOut).toHaveBeenCalledTimes(1);
  expect(sdk.signOut).toHaveBeenCalledTimes(1);
  await expect(session!.accessToken()).rejects.toThrow("expired");
});
it("waits for Android local network access before fetching configuration and can retry a denial", async () => {
  const { platform, fetcher } = fixture();
  const platformFactory = vi.fn(async () => platform).mockRejectedValueOnce(new Error("Local network access denied"));
  const manager = new SessionManager(fetcher, { platformFactory, mobile: true, appOrigin: config.appOrigin });
  try {
    await expect(manager.prepare()).rejects.toThrow("Local network access denied");
    expect(fetcher).not.toHaveBeenCalled();
    await expect(manager.prepare()).resolves.toEqual(config);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/mobile-config.json", `${config.appOrigin}/api/config`]);
  } finally {
    manager.dispose();
  }
});
it.each(["restore", "login"] as const)("loads the Android profile through %s without rebinding the default browser fetch", async method => {
  const f = fixture();
  vi.stubGlobal("fetch", async function(this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    return f.fetcher(input, init);
  });
  const manager = new SessionManager(undefined, { platformFactory: async () => f.platform, mobile: true, appOrigin: config.appOrigin });
  try {
    const session = (await manager[method]())!;
    await vi.waitFor(() => expect(session.profile!.getState!().status).toBe("ready"));
    expect(session.profile!.getSnapshot().email).toBe("user@example.test");
    expect(f.fetcher).toHaveBeenCalledWith(`${config.appOrigin}/api/profile`, expect.objectContaining({
      headers: { authorization: "Bearer access", accept: "application/json" }, cache: "no-store", signal: expect.any(AbortSignal),
    }));
  } finally {
    manager.dispose();
    vi.unstubAllGlobals();
  }
});
it("retains desktop bridge with installation-bound Firebase memory authentication", async () => {
  const f = fixture("desktop");
  const session = await f.manager.login();
  expect(session?.bridge).toBe(f.native);
  expect(sdk.initializeAuth).toHaveBeenCalledWith(expect.anything(), { persistence: "in-memory" });
  expect(f.native.getAccessToken).toHaveBeenCalledWith(true);
});
it("coalesces concurrent restoration and disposes a mismatched Firebase identity", async () => {
  const f = fixture();
  const [one, two] = await Promise.all([f.manager.restore(), f.manager.restore()]);
  expect(one).toBe(two);
  expect(sdk.initializeApp).toHaveBeenCalledTimes(1);
  await one!.signOut();
  sdk.signInWithCustomToken.mockResolvedValueOnce({ user: { uid: "wrong", email: "other@example.test" } });
  await expect(f.manager.login()).rejects.toThrow("mismatch");
  expect(sdk.deleteApp).toHaveBeenCalledTimes(2);
});

it("rejects a late token after logout and uses one logout operation", async () => {
  const f = fixture();
  const session = (await f.manager.login())!;
  let resolve!: (token: string) => void;
  sdk.getIdToken.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const token = session.accessToken();
  const rejected = expect(token).rejects.toThrow("expired");
  await Promise.all([session.signOut(), session.signOut()]);
  resolve("old"); await rejected;
  expect(f.native.signOut).toHaveBeenCalledTimes(1);
});

it("disposes Firebase when custom-token sign-in fails", async () => {
  const f = fixture();
  sdk.signInWithCustomToken.mockRejectedValueOnce(new Error("network"));
  await expect(f.manager.login()).rejects.toThrow("network");
  expect(sdk.deleteApp).toHaveBeenCalledTimes(1);
});

it("keeps the browser session usable if profile lookup fails", async () => {
  const f = fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  f.fetcher.mockImplementation(async input => String(input).endsWith("/api/profile")
    ? Promise.reject(new TypeError("private network failure"))
    : new Response(JSON.stringify(String(input).endsWith("/api/session") ? { uid: "uid", customToken: "custom", device } : config)));
  sdk.createAuth0Client.mockResolvedValueOnce({ isAuthenticated: async () => true, getTokenSilently: async () => "access", getUser: async () => { throw new Error("profile unavailable"); } });
  const manager = new SessionManager(f.fetcher, { platformFactory: async () => ({ kind: "browser", dispose() {} }) });
  const session = (await manager.login())!;
  await vi.waitFor(() => expect(session.profile!.getState!().status).toBe("unavailable"));
  expect(session.viewer.name).toBe("Signed in");expect(session.device.mode).toBe("own");
  expect(await session.accessToken()).toBe("firebase-access");
  expect(warn).toHaveBeenCalledWith("Account profile lookup failed", expect.objectContaining({ category: "network", endpoint: "GET /api/profile" }));
  expect(sdk.deleteApp).not.toHaveBeenCalled();
});

it.each(["android", "desktop"] as const)("keeps %s web data untouched and blocks the session on an uncertain native auth failure", async kind => {
  const f = fixture(kind); const session = (await f.manager.login())!;
  const cleanup = vi.fn(async () => {});
  f.native.signOut.mockRejectedValueOnce(new Error("partial native failure"));
  await expect(session.signOut(cleanup)).rejects.toThrow("partial native failure");
  expect(cleanup).not.toHaveBeenCalled();
  await expect(session.accessToken()).rejects.toThrow("expired");
  await session.signOut(cleanup);
  expect(cleanup).toHaveBeenCalledOnce();
});

it("retries failed cleanup without repeating successful native sign-out", async () => {
  const f = fixture(); const session = (await f.manager.login())!;
  const cleanup = vi.fn().mockRejectedValueOnce(new Error("disk unavailable")).mockResolvedValue(undefined);
  await expect(session.signOut(cleanup)).rejects.toThrow("disk unavailable");
  await session.signOut(cleanup);
  expect(f.native.signOut).toHaveBeenCalledOnce(); expect(sdk.deleteApp).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledTimes(2);
});

it.each(["desktop", "android"] as const)("keeps the %s session when native sign-out requires a new review", async kind => {
  const f = fixture(kind), session = (await f.manager.login())!, cleanup = vi.fn(async () => {});
  f.native.signOut.mockRejectedValueOnce(new NativeSignOutReviewRequired());
  await expect(session.signOut(cleanup, ["reviewed"])).rejects.toBeInstanceOf(NativeSignOutReviewRequired);
  expect(cleanup).not.toHaveBeenCalled();
  expect(sdk.signOut).not.toHaveBeenCalled();
  expect(sdk.deleteApp).not.toHaveBeenCalled();
  expect(await session.accessToken()).toBe("firebase-access");
  expect(await f.manager.restore()).toBe(session);
  await session.signOut(cleanup, ["reviewed", "new"]);
  expect(f.native.signOut.mock.calls).toEqual([[["reviewed"]], [["reviewed", "new"]]]);
  expect(cleanup).toHaveBeenCalledOnce();
});

it("leaves a legacy desktop session usable when reviewed sign-out is unsupported", async () => {
  const f = fixture("desktop"), session = (await f.manager.login())!;
  f.platform.assertCanSignOut = () => { throw new Error("Update this desktop app"); };
  const cleanup = vi.fn();
  await expect(session.signOut(cleanup, [])).rejects.toThrow("Update this desktop app");
  expect(f.native.signOut).not.toHaveBeenCalled(); expect(cleanup).not.toHaveBeenCalled();
  expect(await session.accessToken()).toBe("firebase-access"); expect(await f.manager.restore()).toBe(session);
});

it("captures browser logout navigation and purges only after local auth logout succeeds", async () => {
  const events: string[] = [];
  const logout = vi.fn(async (options: { openUrl: (url: string) => Promise<void> }) => { events.push("auth0"); await options.openUrl("https://login.example.test/logout"); });
  sdk.createAuth0Client.mockResolvedValueOnce({ isAuthenticated: async () => true, getTokenSilently: async () => "access", getUser: async () => ({ name: "User" }), logout });
  const f = fixture(); const navigate = vi.fn((url: string) => { events.push("navigate"); expect(url).toBe("https://login.example.test/logout"); });
  const manager = new SessionManager(f.fetcher, { platformFactory: async () => ({ kind: "browser", dispose() {} }), navigateAfterSignOut: navigate });
  const session = (await manager.login())!;
  await session.signOut(async () => { events.push("cleanup"); });
  expect(events).toEqual(["auth0", "cleanup", "navigate"]);
  expect(logout).toHaveBeenCalledWith(expect.objectContaining({ openUrl: expect.any(Function) }));
});

it("does not purge or navigate if browser local logout fails, and blocks the old token", async () => {
  const logout = vi.fn().mockRejectedValueOnce(new Error("cache unavailable"));
  sdk.createAuth0Client.mockResolvedValueOnce({ isAuthenticated: async () => true, getTokenSilently: async () => "access", getUser: async () => ({}), logout });
  const f = fixture(), navigate = vi.fn(), cleanup = vi.fn();
  const manager = new SessionManager(f.fetcher, { platformFactory: async () => ({ kind: "browser", dispose() {} }), navigateAfterSignOut: navigate });
  const session = (await manager.login())!;
  await expect(session.signOut(cleanup)).rejects.toThrow("cache unavailable");
  expect(cleanup).not.toHaveBeenCalled(); expect(navigate).not.toHaveBeenCalled();
  await expect(session.accessToken()).rejects.toThrow("expired");
});

it("does not repeat account cleanup after browser navigation fails", async () => {
  const logout = vi.fn(async (options: { openUrl: (url: string) => Promise<void> }) => { await options.openUrl("https://login.example.test/logout"); });
  sdk.createAuth0Client.mockResolvedValueOnce({ isAuthenticated: async () => true, getTokenSilently: async () => "access", getUser: async () => ({}), logout });
  const f = fixture(), navigate = vi.fn().mockImplementationOnce(() => { throw new Error("navigation blocked"); }), cleanup = vi.fn(async () => {});
  const manager = new SessionManager(f.fetcher, { platformFactory: async () => ({ kind: "browser", dispose() {} }), navigateAfterSignOut: navigate });
  const session = (await manager.login())!;
  await expect(session.signOut(cleanup)).rejects.toThrow("navigation blocked");
  await session.signOut(cleanup);
  expect(logout).toHaveBeenCalledOnce(); expect(cleanup).toHaveBeenCalledOnce(); expect(navigate).toHaveBeenCalledTimes(2);
});

it("uses the verified installation and Firebase ID token, without exchanging native secrets in the renderer", async () => {
 const f=fixture(); const session=(await f.manager.login())!;
 expect(session.device).toEqual(device); expect(await session.accessToken()).toBe("firebase-access");
 expect(f.platform.exchangeSession).toHaveBeenCalledWith("access");
 expect(f.fetcher.mock.calls.some(([url])=>String(url).endsWith("/api/session"))).toBe(false);
});
it("cannot open a native workspace through the Auth0-only legacy exchange", async () => {
 const f=fixture(); delete f.platform.exchangeSession;
 await expect(f.manager.login()).rejects.toThrow(/update/i);
 expect(sdk.signInWithCustomToken).not.toHaveBeenCalled();
});

it.each(["android", "desktop"] as const)("loads %s profile in the background using the Auth0 token", async kind => {
  const f = fixture(kind);
  let finish!: (response: Response) => void;
  f.fetcher.mockImplementation(async input => String(input).endsWith("/api/profile") ? new Promise(resolve => { finish = resolve; }) : new Response(JSON.stringify(config)));
  const session = (await f.manager.restore())!;
  expect(session.viewer).toEqual({ uid: "uid", name: "Signed in" });
  const listener = vi.fn(); session.profile!.subscribe(listener);
  finish(new Response(JSON.stringify({ name: "Alice", email: "alice@example.test" })));
  await vi.waitFor(() => expect(session.profile!.getSnapshot()).toEqual({ uid: "uid", name: "Alice", email: "alice@example.test" }));
  expect(listener).toHaveBeenCalledTimes(1);
  expect(f.fetcher).toHaveBeenCalledWith(expect.stringContaining("/api/profile"), expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer access" }) }));
  await session.signOut();
});
it.each(["restore", "login"] as const)("loads the Android profile through %s when the WebView lacks static AbortSignal helpers", async method => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, "any");
  const timeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
  Object.defineProperty(AbortSignal, "timeout", { configurable: true, value: undefined });
  const f = fixture();
  f.fetcher.mockImplementation(async input => new Response(JSON.stringify(String(input).endsWith("/api/profile") ? { name: "Compatible", email: "compatible@example.test" } : config)));
  try {
    const session = (await f.manager[method]())!;
    await vi.waitFor(() => expect(session.profile!.getSnapshot().email).toBe("compatible@example.test"));
    expect(f.fetcher.mock.calls.some(([url]) => String(url).endsWith("/api/profile"))).toBe(true);
    await session.signOut();
  } finally {
    if (any) Object.defineProperty(AbortSignal, "any", any);
    if (timeout) Object.defineProperty(AbortSignal, "timeout", timeout);
  }
});
it("classifies a timeout while reading the profile body and retains the received HTTP status", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = fixture();
  f.fetcher.mockImplementation(async (input, init) => {
    if (!String(input).endsWith("/api/profile")) return new Response(JSON.stringify(config));
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, "json", { value: () => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("private timeout", "AbortError")), { once: true });
    }) });
    return response;
  });
  const session = (await f.manager.restore())!;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(session.profile!.getState!().diagnostic).toEqual({ category: "timeout", endpoint: "GET /api/profile", reference: expect.any(String), status: 200 });
  expect(warn).toHaveBeenCalledWith("Account profile lookup failed", session.profile!.getState!().diagnostic);
  await session.signOut();
});
it("does not diagnose or publish a profile body that arrives after session disposal", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = fixture();let finish!: (value: unknown) => void;
  f.fetcher.mockImplementation(async input => {
    if (!String(input).endsWith("/api/profile")) return new Response(JSON.stringify(config));
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, "json", { value: () => new Promise(resolve => { finish = resolve; }) });
    return response;
  });
  const session = (await f.manager.restore())!;
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  await session.signOut();
  finish({ private: "late profile" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(session.viewer).toEqual({ uid: "uid", name: "Signed in" });
  expect(warn).not.toHaveBeenCalled();
});
it("does not mark a partial native profile ready when the endpoint rejects the session", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = fixture("desktop");
  f.platform.native!.getAccountProfile = vi.fn(async () => ({ uid: "uid", name: "Partial name" }));
  f.fetcher.mockImplementation(async input => String(input).endsWith("/api/profile")
    ? new Response(JSON.stringify({ error: "private" }), { status: 401 }) : new Response(JSON.stringify(config)));
  const session = (await f.manager.restore())!;
  await vi.waitFor(() => expect(session.profile!.getState!().status).toBe("unavailable"));
  expect(session.profile!.getState!().diagnostic?.category).toBe("session");
  expect(session.viewer).toEqual({ uid: "uid", name: "Signed in" });
  await session.signOut();
});
it("does not mark a partial native profile ready when the endpoint times out", async () => {
  vi.useFakeTimers();vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = fixture("desktop");
  f.platform.native!.getAccountProfile = vi.fn(async () => ({ uid: "uid", name: "Partial name" }));
  f.fetcher.mockImplementation(async (input, init) => {
    if (!String(input).endsWith("/api/profile")) return new Response(JSON.stringify(config));
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("private timeout", "AbortError")), { once: true }));
  });
  const session = (await f.manager.restore())!;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(session.profile!.getState!().status).toBe("unavailable");
  expect(session.profile!.getState!().diagnostic?.category).toBe("timeout");
  expect(session.viewer).toEqual({ uid: "uid", name: "Signed in" });
  await session.signOut();
});
it.each([
  ["network", () => Promise.reject(new TypeError("private network detail")), undefined],
  ["session", () => Promise.resolve(new Response(JSON.stringify({ error: "private" }), { status: 401 })), 401],
  ["authorization", () => Promise.resolve(new Response(JSON.stringify({ code: "profile_provider_rejected", private: "upstream" }), { status: 502 })), 502],
  ["service", () => Promise.resolve(new Response(JSON.stringify({ code: "profile_provider_unavailable", private: "upstream" }), { status: 502 })), 502],
  ["invalid_response", () => Promise.resolve(new Response(JSON.stringify({ private: "profile body" }))), 200],
  ["invalid_response", () => Promise.resolve(new Response("null", { status: 502 })), 502],
  ["invalid_response", () => Promise.resolve(new Response("not-json", { status: 502 })), 502],
  ["invalid_response", () => Promise.resolve(new Response("{}")), 200],
] as const)("records a sanitized %s profile diagnostic", async (category, profileResponse, status) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = fixture();
  f.fetcher.mockImplementation(async input => String(input).endsWith("/api/profile") ? profileResponse() : new Response(JSON.stringify(config)));
  const session = (await f.manager.restore())!;
  await vi.waitFor(() => expect(session.profile!.getState!().status).toBe("unavailable"));
  const diagnostic = session.profile!.getState!().diagnostic;
  expect(diagnostic).toEqual({ category, endpoint: "GET /api/profile", reference: expect.stringMatching(/^profile-[a-f0-9]{16}$/), ...(status ? { status } : {}) });
  expect(warn).toHaveBeenCalledWith("Account profile lookup failed", diagnostic);
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private network detail|upstream|profile body/);
  expect(session.device.mode).toBe("own");expect(await session.accessToken()).toBe("firebase-access");
  await session.signOut();
});
it("ignores a profile arriving after signout and never exposes a UID as the name", async () => {
  const f = fixture(); let finish!: (response: Response) => void;
  f.fetcher.mockImplementation(async input => String(input).endsWith("/api/profile") ? new Promise(resolve => { finish = resolve; }) : new Response(JSON.stringify(config)));
  const session = (await f.manager.restore())!; const listener = vi.fn(); session.profile!.subscribe(listener);
  await session.signOut(); finish(new Response(JSON.stringify({ name: "Old account" })));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(session.profile!.getSnapshot().name).toBe("Signed in"); expect(listener).not.toHaveBeenCalled();
});

it.each([{ email: "only@example.test" }, {}])("uses human-readable profile fallbacks", async data => {
  const f = fixture();
  f.fetcher.mockImplementation(async input => new Response(JSON.stringify(String(input).endsWith("/api/profile") ? data : config)));
  const session = (await f.manager.restore())!;
  await vi.waitFor(() => expect(session.profile!.getSnapshot().name).toBe("email" in data ? data.email : "Signed in"));
  expect(session.profile!.getSnapshot().name).not.toBe(session.uid);
  await session.signOut();
});
it("does not carry a pending profile into the next account", async () => {
  const f = fixture(); let oldResponse!: (response: Response) => void;
  f.fetcher.mockImplementation(async input => String(input).endsWith("/api/profile") ? new Promise(resolve => { oldResponse = resolve; }) : new Response(JSON.stringify(config)));
  const old = (await f.manager.restore())!;
  await old.signOut();
  const resolveOld = oldResponse;
  f.fetcher.mockImplementation(async input => new Response(JSON.stringify(String(input).endsWith("/api/profile") ? { name: "New account" } : config)));
  const next = (await f.manager.login())!;
  await vi.waitFor(() => expect(next.profile!.getSnapshot().name).toBe("New account"));
  resolveOld(new Response(JSON.stringify({ name: "Old account" })));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(next.profile!.getSnapshot().name).toBe("New account");
  expect(old.profile!.getSnapshot().name).toBe("Signed in");
});

it("uses verified native profile claims without depending on the userinfo endpoint", async () => {
  const f=fixture("desktop");
  f.platform.native!.getAccountProfile=vi.fn(async()=>({uid:"uid",name:"Alice",email:"alice@example.test"}));
  f.platform.native!.getAccountAvatar=vi.fn(async()=>({name:"account-avatar",contentType:"image/png",bytes:new Uint8Array([0,1,255])}));
  const session=(await f.manager.login())!;
  await vi.waitFor(()=>expect(session.viewer.email).toBe("alice@example.test"));
  await vi.waitFor(()=>expect(session.viewer.avatarUrl).toBe("data:image/png;base64,AAH/"));
  expect(f.fetcher.mock.calls.some(([url])=>String(url).endsWith("/api/profile"))).toBe(false);
  await session.signOut();
});
it("rejects native claims belonging to a different account", async () => {
  const f=fixture("desktop");
  f.platform.native!.getAccountProfile=vi.fn(async()=>({uid:"other",name:"Wrong",email:"wrong@example.test"}));
  const session=(await f.manager.login())!;
  await vi.waitFor(()=>expect(session.profile!.getState!().status).toBe("unavailable"));
  expect(session.viewer.name).toBe("Signed in");
  expect(session.profile!.getState!().message).toContain("do not match");
  await session.signOut();
});
it("recovers profile lookup without signing out and obtains a fresh Auth0 token on retry", async () => {
  const f=fixture("desktop");let calls=0;
  f.fetcher.mockImplementation(async input=>String(input).endsWith("/api/profile")
    ? ++calls===1 ? new Response(JSON.stringify({code:"profile_provider_rejected"}),{status:502}) : new Response(JSON.stringify({email:"recovered@example.test"}))
    : new Response(JSON.stringify(config)));
  const session=(await f.manager.login())!;
  await vi.waitFor(()=>expect(session.profile!.getState!().status).toBe("unavailable"));
  f.native.getAccessToken.mockResolvedValue("fresh-access");
  await session.profile!.refresh!();
  expect(session.viewer.email).toBe("recovered@example.test");
  expect(f.fetcher).toHaveBeenLastCalledWith(expect.stringContaining("/api/profile"),expect.objectContaining({headers:expect.objectContaining({authorization:"Bearer fresh-access"})}));
  await session.signOut();
});

it("uses the browser SDK profile only for the same issuer-derived account", async () => {
  const { webcrypto, createHash } = await import("node:crypto");
  vi.stubGlobal("crypto",webcrypto);
  const subject="google-oauth2|browser-person", uid=createHash("sha256").update(`https://${config.auth0.domain}/\0${subject}`).digest("base64url");
  const f=fixture();
  sdk.createAuth0Client.mockResolvedValueOnce({isAuthenticated:async()=>true,getTokenSilently:async()=>"access",getUser:async()=>({sub:subject,name:"Browser User",email:"browser@example.test"}),logout:async()=>{}});
  sdk.signInWithCustomToken.mockResolvedValueOnce({user:{uid,getIdToken:sdk.getIdToken}});
  f.fetcher.mockImplementation(async input=>new Response(JSON.stringify(String(input).endsWith("/api/session")?{uid,customToken:"custom",device}:config)));
  const manager=new SessionManager(f.fetcher,{platformFactory:async()=>({kind:"browser",dispose(){}})});
  try {
    const session=(await manager.login())!;
    await vi.waitFor(()=>expect(session.viewer.email).toBe("browser@example.test"));
    expect(f.fetcher.mock.calls.some(([url])=>String(url).endsWith("/api/profile"))).toBe(false);
    await session.signOut();
  } finally {manager.dispose();vi.unstubAllGlobals();}
});
