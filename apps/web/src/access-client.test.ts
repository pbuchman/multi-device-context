import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessClient } from "./access-client.js";
const id = "00000000-0000-4000-8000-000000000001";
const device = { id, name: "Phone", platform: "android", mode: "all", version: 2, createdAt: 1, updatedAt: 2 };
afterEach(() => vi.unstubAllGlobals());
describe("passkey access client", () => {
  it("calls the default browser fetch without rebinding it to the AccessClient instance", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", async function(this: unknown, input: RequestInfo | URL) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      calls.push(input);
      return new Response(JSON.stringify(input === "/api/access/status" ? { passkeyRegistered: true } : [device]));
    });
    const client = new AccessClient(async () => "google-owner");
    await expect(client.status()).resolves.toEqual({ passkeyRegistered: true });
    await expect(client.devices()).resolves.toEqual([device]);
    expect(calls).toEqual(["/api/access/status", "/api/access/v2/devices"]);
  });
  it("completes only the action already bound to a server challenge", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify([device]))).mockResolvedValueOnce(new Response(JSON.stringify({ challengeId: id, options: { challenge: "challenge" } }))).mockResolvedValueOnce(new Response(JSON.stringify({ kind: "device", device })));
    const authenticate = vi.fn(async () => ({ id: "credential" }));
    const client = new AccessClient(async () => "google-owner", fetcher, { authenticate, register: vi.fn() } as any);
    await client.perform({ action: "set-device-access", targetId: id, expectedVersion: 1, mode: "all" });
    expect(fetcher.mock.calls[1]![0]).toBe("/api/access/v2/challenges");
    expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({ action: "set-device-access", targetId: id, expectedVersion: 1, mode: "all" });
    expect(fetcher.mock.calls[2]![0]).toBe(`/api/access/v2/challenges/${id}/complete`);
    expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({ response: { id: "credential" } });
    expect(fetcher.mock.calls[2]![1].headers.authorization).toBe("Bearer google-owner");
    expect(fetcher.mock.calls[1]![1].redirect).toBe("error");
    expect(fetcher.mock.calls[2]![1].redirect).toBe("error");
  });
  it("displays and manages an iPad device through the same v2 access ceremony", async () => {
    const ipad = { ...device, name: "Synthetic tablet", platform: "ios" };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([ipad]))
      .mockResolvedValueOnce(Response.json({ challengeId: id, options: { challenge: "challenge" } }))
      .mockResolvedValueOnce(Response.json({ kind: "device", device: ipad }));
    const client = new AccessClient(async () => "google-owner", fetcher, { authenticate: vi.fn(async () => ({ id: "credential" })), register: vi.fn() } as any);
    await expect(client.devices()).resolves.toEqual([ipad]);
    await expect(client.perform({ action: "set-device-access", targetId: id, expectedVersion: 1, mode: "all" })).resolves.toEqual({ kind: "device", device: ipad });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "/api/access/v2/devices", "/api/access/v2/challenges", `/api/access/v2/challenges/${id}/complete`
    ]);
  });
  it("uses legacy device actions only when the v2 GET is not available", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json([device]))
      .mockResolvedValueOnce(Response.json({ challengeId: id, options: { challenge: "challenge" } }))
      .mockResolvedValueOnce(Response.json({ kind: "device", device }));
    const client = new AccessClient(async () => "google-owner", fetcher, { authenticate: vi.fn(async () => ({ id: "credential" })), register: vi.fn() } as any);
    await expect(client.devices()).resolves.toEqual([device]);
    await client.perform({ action: "set-device-access", targetId: id, expectedVersion: 1, mode: "all" });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "/api/access/v2/devices", "/api/access/devices", "/api/access/challenges", `/api/access/challenges/${id}/complete`
    ]);
  });
  it("releases an unused v2 not-found response before reading legacy devices", async () => {
    const events: string[] = [];
    const body = new ReadableStream<Uint8Array>({
      cancel() { events.push("released v2 body"); throw new Error("Synthetic cleanup failure"); },
    });
    const fetcher = vi.fn(async (path: RequestInfo | URL) => {
      events.push(String(path));
      return path === "/api/access/v2/devices" ? new Response(body, { status: 404 }) : Response.json([device]);
    });
    await expect(new AccessClient(async () => "google-owner", fetcher).devices()).resolves.toEqual([device]);
    expect(events).toEqual(["/api/access/v2/devices", "released v2 body", "/api/access/devices"]);
  });

  it("does not fall back after authentication or any device mutation error", async () => {
    const unauthorized = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(new AccessClient(async () => "unknown", unauthorized).devices()).rejects.toThrow("Sign in again");
    expect(unauthorized).toHaveBeenCalledTimes(1);

    const change = vi.fn()
      .mockResolvedValueOnce(Response.json([device]))
      .mockResolvedValueOnce(Response.json({ challengeId: id, options: { challenge: "challenge" } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const client = new AccessClient(async () => "google-owner", change, { authenticate: vi.fn(async () => ({ id: "credential" })), register: vi.fn() } as any);
    await expect(client.perform({ action: "set-device-access", targetId: id, expectedVersion: 1, mode: "all" })).rejects.toThrow();
    expect(change.mock.calls.map(([url]) => url)).toEqual([
      "/api/access/v2/devices", "/api/access/v2/challenges", `/api/access/v2/challenges/${id}/complete`
    ]);
  });

  it("does not complete a mutation if the user cancels the passkey prompt", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ challengeId: id, options: { challenge: "challenge" } })));
    const client = new AccessClient(async () => "google-owner", fetcher, { authenticate: vi.fn(async () => { throw new DOMException("Cancelled", "NotAllowedError"); }), register: vi.fn() } as any);
    await expect(client.perform({ action: "revoke-agent-key", targetId: id })).rejects.toThrow("Cancelled");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
