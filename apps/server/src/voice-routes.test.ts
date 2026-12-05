import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { buildServer } from "./server.js";
import type { BuildServerOptions } from "./server.js";

it("returns authoritative acceptance and authenticates before reading voice bytes", async () => {
  const put = vi.fn(async (_identity: unknown, _context: string, _item: string, _fresh: boolean, _type: string, body: Readable) => {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe("fixture");
    return true;
  });
  const app = buildServer({
    publicConfig: { auth0: { domain: "test.invalid" }, appOrigin: "https://test.invalid" },
    verifier: async () => { throw Error(); }, backend: { close: async () => {}, checkReady: async () => {} },
    devices: { authenticate: async (token: string) => {
      if (token !== "test") throw Error();
      return { uid: "fixture", device: { id: randomUUID(), mode: "all" } };
    } }, voice: { put },
  } as unknown as BuildServerOptions);
  try {
    const url = `/api/contexts/${randomUUID()}/voice-notes/${randomUUID()}?new=1`;
    const request = { method: "PUT" as const, url, headers: { "content-type": "audio/webm" }, payload: Buffer.from("fixture") };
    expect((await app.inject(request)).statusCode).toBe(401);
    expect(put).not.toHaveBeenCalled();
    const response = await app.inject({ ...request, headers: { ...request.headers, authorization: "Bearer test" } });
    expect(response.statusCode).toBe(201);
    expect(put).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});
