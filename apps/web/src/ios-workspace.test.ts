import { afterEach, expect, it, vi } from "vitest";
import { iosWorkspacePort, notifyIosWorkspaceUiReady, IpadWorkspaceSessionChanged } from "./ios-workspace.js";

const contextId = "c6d9126c-c044-4589-b725-fd5f76860422";
const itemId = "c6d9126c-c044-4589-b725-fd5f76860423";
const device = { id: "c6d9126c-c044-4589-b725-fd5f76860424", name: "Synthetic iPad", access: "own" } as const;

afterEach(() => vi.unstubAllGlobals());

function bridge(payload: object) {
  const postMessage = vi.fn<(request: unknown) => Promise<unknown>>(async () => ({ ...payload, protocolVersion: 1 }));
  vi.stubGlobal("webkit", { messageHandlers: { mdcIosBootstrap: { postMessage } } });
  return postMessage;
}

it("validates the native snapshot phase and only accepts the projected device fields", async () => {
  const payload = {
    phase: "ready", online: false, writesEnabled: true, pendingCount: 2, device,
    contexts: [{ id: contextId, title: "Test", createdAt: 1, updatedAt: 2, pinnedAt: 3 }],
  };
  const send = bridge(payload);
  expect(await iosWorkspacePort.snapshot()).toMatchObject({
    contexts: [{ id: contextId, pinnedAt: 3 }], device, online: false, pendingCount: 2,
  });
  expect(send).toHaveBeenCalledWith({ operation: "workspace", action: "snapshot" });
  send.mockResolvedValueOnce({ ...payload, protocolVersion: 1, device: { ...device, credential: "unexpected" } });
  await expect(iosWorkspacePort.snapshot()).rejects.toThrow("incompatible");
  send.mockResolvedValueOnce({ protocolVersion: 1, phase: "signedOut", online: false, writesEnabled: false, pendingCount: 0, contexts: [] });
  await expect(iosWorkspacePort.snapshot()).rejects.toBeInstanceOf(IpadWorkspaceSessionChanged);
});

it("projects native voice state and rejects a send whose receipt names a different item", async () => {
  const send = bridge({ capture: { phase: "requestingPermission", elapsedMs: 0, level: 0.3, contextId, itemId, createdAt: 123 } });
  expect(await iosWorkspacePort.voice({ kind: "status" })).toEqual({ phase: "starting", level: 0.3, contextId, itemId, createdAt: 123 });
  const command = { kind: "send", text: "Synthetic", code: false, contextId, itemId, title: "Synthetic", createsContext: true, preserveDraft: true } as const;
  send.mockResolvedValueOnce({ protocolVersion: 1, contextId, itemId: contextId, queued: true });
  await expect(iosWorkspacePort.write(command)).rejects.toThrow("incompatible");
  send.mockResolvedValueOnce({ protocolVersion: 1, contextId, itemId, queued: true });
  await expect(iosWorkspacePort.write(command)).resolves.toBeUndefined();
  expect(send).toHaveBeenLastCalledWith({ ...command, operation: "workspace", action: "write" });
});

it("reports renderer readiness without transmitting identity or local data", async () => {
  const send = bridge({});
  await notifyIosWorkspaceUiReady();
  expect(send).toHaveBeenCalledExactlyOnceWith({ operation: "workspace", action: "uiReady" });
});
