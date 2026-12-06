import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteApp, initializeApp } from "firebase/app";

import { cloudFailure, FirebaseCloud, publishQueuedShare, type CloudWritePort } from "./cloud.js";
import type { QueuedShare } from "./outbox.js";

const textRecord: QueuedShare = {
  key: "key",
  namespace: "project:user",
  contextId: "00000000-0000-4000-8000-000000000001",
  itemId: "00000000-0000-4000-8000-000000000002",
  title: "Title",
  content: { kind: "text", text: "  exact\n" },
  device: { id: "00000000-0000-4000-8000-000000000010", name: "Device" },
  createsContext: true,
  attempts: 0,
  queuedAt: 0,
  nextAttemptAt: 0,
  status: "pending",
};

describe("attachment download metadata", () => {
  let app: ReturnType<typeof initializeApp> | undefined;
  afterEach(async () => { vi.unstubAllGlobals(); if (app) await deleteApp(app); });

  it.each([
    ["Text/Plain", 4, true],
    ["text/plain", 4, true],
    ["text/html", 4, false],
    ["text/plain", 3, false],
  ] as const)("validates stored MIME %s and size %i against downloaded bytes", async (contentType, size, accepted) => {
    app = initializeApp({ projectId: "demo-mdc-download", apiKey: "synthetic" }, "attachment-download-test");
    const cloud = new FirebaseCloud(app, "test-download", async () => "synthetic-token", {
      ...textRecord.device, platform: "browser", mode: "all", version: 1, createdAt: 1, updatedAt: 1,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("test", { headers: { "Content-Type": "Text/Plain" } })));
    const bytes = cloud.attachmentBytes(textRecord.contextId, textRecord.itemId, {
      kind: "attachment", name: "audit.txt", contentType, size,
    });
    if (accepted) expect(new TextDecoder().decode(await bytes)).toBe("test");
    else await expect(bytes).rejects.toThrow("Downloaded file metadata does not match the shared item");
  });
});

function port(overrides: Partial<CloudWritePort> = {}): CloudWritePort {
  return {
    findContext: vi.fn(async () => undefined),
    findItem: vi.fn(async () => undefined),
    createInitial: vi.fn(async () => undefined),
    append: vi.fn(async () => undefined),
    completeAttachment: vi.fn(async () => "complete" as const),
    upload: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("cloud publishing", () => {
  it("pauses authentication and quota failures while retrying transient service faults", () => {
    expect(cloudFailure({ code: "unauthenticated" })).toMatchObject({ retryable: false });
    expect(cloudFailure({ code: "storage/quota-exceeded" })).toMatchObject({ retryable: false });
    expect(cloudFailure({ code: "unavailable" })).toMatchObject({ retryable: true });
  });
  it("reuses an equal immutable item after an uncertain commit without rewriting timestamps", async () => {
    const adapter = port({
      findContext: vi.fn(async () => ({ id: textRecord.contextId })),
      findItem: vi.fn(async () => ({ content: textRecord.content, device: textRecord.device, ready: true })),
    });
    await publishQueuedShare(textRecord, adapter);
    expect(adapter.createInitial).not.toHaveBeenCalled();
    expect(adapter.append).not.toHaveBeenCalled();
  });

  it("recovers an upload completed before a crash by calling completion before uploading", async () => {
    const adapter = port({
      findContext: vi.fn(async () => ({ id: textRecord.contextId })),
      findItem: vi.fn(async () => ({
        content: { kind: "attachment" as const, name: "x.bin", contentType: "application/octet-stream", size: 3 },
        device: textRecord.device,
        ready: false,
      })),
      completeAttachment: vi.fn(async () => "complete" as const),
    });
    const record = {
      ...textRecord,
      content: { kind: "attachment", name: "x.bin", contentType: "application/octet-stream", size: 3 } as const,
      bytes: new Uint8Array([1, 2, 3]),
    };
    await publishQueuedShare(record, adapter);
    expect(adapter.completeAttachment).toHaveBeenCalledTimes(1);
    expect(adapter.upload).not.toHaveBeenCalled();
  });

  it("uploads exact bytes only after a missing completion, then finalizes", async () => {
    const adapter = port({
      completeAttachment: vi.fn()
        .mockResolvedValueOnce("missing")
        .mockResolvedValueOnce("complete"),
    });
    const bytes = new Uint8Array([0, 255, 3]);
    const record = {
      ...textRecord,
      content: { kind: "attachment", name: "x.bin", contentType: "application/octet-stream", size: 3 } as const,
      bytes,
    };
    await publishQueuedShare(record, adapter);
    expect(adapter.createInitial).toHaveBeenCalledWith(record);
    expect(adapter.findItem).not.toHaveBeenCalled();
    expect(adapter.upload).toHaveBeenCalledWith(record, bytes);
    expect(adapter.completeAttachment).toHaveBeenCalledTimes(2);
  });

  it("never recreates a missing context for an append", async () => {
    const adapter = port();
    await expect(publishQueuedShare({ ...textRecord, createsContext: false }, adapter))
      .rejects.toMatchObject({ retryable: false });
    expect(adapter.createInitial).not.toHaveBeenCalled();
    expect(adapter.append).not.toHaveBeenCalled();
  });

});

describe("context deletion listener race", () => {
  it("suppresses only permission errors confirmed as a deleted parent", async () => {
    const { isDeletedContextError } = await import("./cloud.js");
    expect(await isDeletedContextError({ code: "permission-denied" }, async () => false)).toBe(true);
    expect(await isDeletedContextError({ code: "permission-denied" }, async () => true)).toBe(false);
    expect(await isDeletedContextError({ code: "permission-denied" }, async () => { throw new Error("offline"); })).toBe(false);
    expect(await isDeletedContextError({ code: "unauthenticated" }, async () => false)).toBe(false);
  });
});

describe("voice upload", () => {
  it("sends raw bytes and clears only an explicitly accepted recording identity", async () => {
    const app = initializeApp({ projectId: "demo-mdc-voice", apiKey: "synthetic" }, "voice-upload-test");
    const cloud = new FirebaseCloud(app, "test-upload", async () => "synthetic-token", {
      ...textRecord.device, platform: "browser", mode: "all", version: 1, createdAt: 1, updatedAt: 1,
    });
    const { contextId, itemId } = textRecord;
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ contextId, itemId }), { status: 201 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const row = { ...textRecord, voiceNote: true as const, bytes: Uint8Array.of(42), content: { kind: "attachment" as const, name: "Voice note.ogg", contentType: "audio/ogg", size: 1 } };
      await cloud.publish(row);
      expect(fetcher).toHaveBeenCalledWith(`/api/contexts/${contextId}/voice-notes/${itemId}?new=1`, expect.objectContaining({ method: "PUT", headers: { authorization: "Bearer synthetic-token", "content-type": "audio/ogg" }, body: row.bytes.buffer }));
      await cloud.publish({ ...row, durationMs: 9023 });
      expect(fetcher).toHaveBeenLastCalledWith(`/api/contexts/${contextId}/voice-notes/${itemId}?new=1&durationMs=9023`, expect.objectContaining({ method: "PUT" }));
      fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ contextId, itemId: contextId }), { status: 201 }));
      await expect(cloud.publish(row)).rejects.toThrow("Voice upload was not confirmed");
    } finally { vi.unstubAllGlobals(); await deleteApp(app); }
  });
});

it("reads and updates the private dictionary with the current revision", async () => {
  const app = initializeApp({ projectId: "demo-mdc-voice", apiKey: "synthetic" }, "voice-dictionary-test");
  const cloud = new FirebaseCloud(app, "test-dictionary", async () => "synthetic-token", {
    ...textRecord.device, platform: "browser", mode: "all", version: 1, createdAt: 1, updatedAt: 1,
  });
  const entries = [{ content: "Example Lab", sounds_like: ["Egzample Lab"] }];
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ revision: 1, entries }))
    .mockResolvedValueOnce(Response.json({ revision: 2, entries }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", fetcher);
  try {
    const current = await cloud.getVoiceDictionary();
    expect(fetcher).toHaveBeenNthCalledWith(1, "/api/voice/dictionary", expect.objectContaining({ method: "GET", headers: { authorization: "Bearer synthetic-token" } }));
    expect(await cloud.setVoiceDictionary(current)).toEqual({ revision: 2, entries });
    expect(fetcher).toHaveBeenNthCalledWith(2, "/api/voice/dictionary", expect.objectContaining({ method: "PUT", body: JSON.stringify(current) }));
    await expect(cloud.setVoiceDictionary(current)).rejects.toMatchObject({ httpStatus: 409 });
  } finally { vi.unstubAllGlobals(); await deleteApp(app); }
});
