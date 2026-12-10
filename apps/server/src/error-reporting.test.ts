import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getGlobalScope, NodeClient } from "@sentry/node";
import { createErrorReporter, readErrorReportingConfig } from "./error-reporting.js";

const key = "a".repeat(32);
const release = "b".repeat(40);
const env = (origin = "https://errors.example.test") => ({
  MDC_SENTRYBOX_DSN: origin.replace("https://", `https://${key}@`) + "/21",
  MDC_SENTRYBOX_ORIGIN: origin,
  MDC_SENTRYBOX_PROJECT_ID: "21",
  MDC_SENTRYBOX_ENVIRONMENT: "staging",
  MDC_SENTRYBOX_RELEASE: release,
});

describe("SentryBox sender configuration", () => {
  it("uses only the explicitly approved HTTPS origin, project and deploy labels", () => {
    expect(readErrorReportingConfig({})).toBeUndefined();
    expect(readErrorReportingConfig(env())).toEqual({
      dsn: env().MDC_SENTRYBOX_DSN, environment: "staging", release,
    });
    for (const overrides of [
      { MDC_SENTRYBOX_DSN: "" },
      { MDC_SENTRYBOX_DSN: "https://fake@example.test/21" },
      { MDC_SENTRYBOX_DSN: `https://${key}@errors.example.test/22` },
      { MDC_SENTRYBOX_DSN: `https://${key}@errors.example.test/21?route=user` },
      { MDC_SENTRYBOX_DSN: `https://${key}:private@errors.example.test/21` },
      { MDC_SENTRYBOX_ORIGIN: "https://other.example.test" },
      { MDC_SENTRYBOX_ORIGIN: "https://errors.example.test/" },
      { MDC_SENTRYBOX_PROJECT_ID: "022" },
      { MDC_SENTRYBOX_ENVIRONMENT: undefined },
      { MDC_SENTRYBOX_ENVIRONMENT: "fictional/user@example.test" },
      { MDC_SENTRYBOX_RELEASE: "local-user-identifier" },
    ]) {
      expect(readErrorReportingConfig({ ...env(), ...overrides })).toBeUndefined();
    }
  });

  it("imposes one shutdown deadline even if SDK processing and sending outlive it", async () => {
    vi.useFakeTimers();
    const sdkFlush = vi.spyOn(NodeClient.prototype, "flush").mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(true), 2_000)),
    );
    try {
      const reporter = createErrorReporter(env());
      let settled = false;
      const flush = reporter!.drain().finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(1_001);
      expect(settled).toBe(true);
      await expect(flush).resolves.toBe(false);
    } finally {
      sdkFlush.mockRestore();
      vi.useRealTimers();
    }
  });

  it("never passes a URL host unsupported by the SDK to its raw-DSN error logger", () => {
    const malformed = env("https://example!test");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(createErrorReporter(malformed)).toBeUndefined();
      expect(readErrorReportingConfig(malformed)).toBeUndefined();
      expect(error).not.toHaveBeenCalled();
    } finally { error.mockRestore(); }
  });
});

describe("SentryBox error envelope on the wire", () => {
  let directory: string;
  let ca: Buffer;
  let privateKey: Buffer;
  const sinks: Server[] = [];
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "mdc-sentrybox-wire-"));
    const certPath = join(directory, "test-ca.pem");
    const keyPath = join(directory, "key.pem");
    execFileSync("openssl", [
      "req", "-new", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
      "-subj", "/CN=MDC temporary loopback", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", keyPath, "-out", certPath,
    ], { stdio: "ignore" });
    [ca, privateKey] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  });
  afterAll(async () => {
    await Promise.all(sinks.filter(sink => sink.listening).map(sink => new Promise<void>(resolve => sink.close(() => resolve()))));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("sends one fixed, sanitized event through the real pinned SDK and never relays ambient metadata", async () => {
    const seen: Array<{ url: string; raw: Buffer; headers: Record<string, unknown> }> = [];
    const sink = createServer({ cert: ca, key: privateKey }, (request, response) => {
      const body: Buffer[] = [];
      request.on("data", (chunk: Buffer) => body.push(chunk));
      request.on("end", () => {
        const bytes = Buffer.concat(body);
        seen.push({ url: request.url ?? "", raw: request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes, headers: request.headers });
        response.writeHead(200).end();
      });
    });
    sinks.push(sink);
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    const origin = `https://127.0.0.1:${(sink.address() as AddressInfo).port}`;
    let clock = 0;
    const reporter = createErrorReporter(env(origin), { caCerts: ca, clock: () => clock });
    expect(reporter).toBeDefined();
    const forged = {
      cause: new Error("fictional-path-token"),
      headers: { authorization: "fictional-auth" }, url: "/recordings/fictional-url",
      breadcrumbs: [{ message: "fictional-breadcrumb" }], user: "fictional-user",
      payload: "fictional-audio", attachment: "fictional-file",
    };
    const scope = getGlobalScope();
    scope.setUser({ email: "fictional-user@example.test" });
    scope.setContext("request", { body: "fictional-request" });
    scope.setTags({ host: "fictional-host", route: "fictional-route" });
    scope.setExtra("file", "fictional-file");
    try { reporter!.report("api", 500); } finally { scope.clear(); }
    reporter!.report("api", 503);
    reporter!.report("api", 503);
    reporter!.report("agent_api", 503);
    clock += 60_000;
    reporter!.report("api", 503);
    reporter!.report(forged as never, 500);
    reporter!.report("api", forged as never);
    expect(await reporter!.drain()).toBe(true);
    expect(seen).toHaveLength(4);
    const ids = new Set<string>();
    for (const request of seen) {
      expect(request.url).toMatch(/^\/api\/21\/envelope\//);
      expect(JSON.stringify(request.headers)).not.toContain("fictional-");
      expect(request.raw.toString()).not.toContain("fictional-");
      const lines = request.raw.toString().trimEnd().split("\n");
      expect(lines).toHaveLength(3);
      const [header, item, event] = lines.map(line => JSON.parse(line));
      expect(Object.keys(header).sort()).toEqual(["event_id", "sent_at"]);
      expect(new Date(header.sent_at).toISOString()).toBe(header.sent_at);
      expect(header.event_id).toMatch(/^[a-f0-9]{32}$/);
      ids.add(header.event_id);
      expect(item).toEqual({ type: "event" });
      expect(event).toEqual({
        event_id: header.event_id, platform: "node", level: "error", server_name: "mdc-api",
        environment: "staging", release,
        tags: { surface: expect.stringMatching(/^(api|agent_api)$/), status: expect.stringMatching(/^50[03]$/) },
        exception: { values: [{ type: expect.stringMatching(/^(InternalFailure|DependencyUnavailable)$/), value: expect.stringMatching(/^(Unexpected MDC API failure|MDC API dependency unavailable)$/) }] },
      });
    }
    expect(ids.size).toBe(4);
  });

  it.each([false, true])("bounds outstanding HTTPS requests until response closure (partial headers: %s)", async partialHeaders => {
    let count = 0;
    let burstArrived!: () => void;
    const firstBurst = new Promise<void>(resolve => { burstArrived = resolve; });
    const sink = createServer({ cert: ca, key: privateKey }, (request, response) => {
      count++;
      request.resume();
      if (partialHeaders) response.writeHead(200).flushHeaders();
      if (count === 16) burstArrived();
    });
    sinks.push(sink);
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    const origin = `https://127.0.0.1:${(sink.address() as AddressInfo).port}`;
    const reporter = createErrorReporter(env(origin), { caCerts: ca });
    expect(reporter).toBeDefined();
    for (let i = 0; i < 100; i++) reporter!.report("api", 500);
    expect(count).toBe(0);
    // Wait for TLS and let flushed response headers reach the SDK. The
    // sink never ends the response body, so capacity must not reopen.
    await firstBurst;
    await new Promise(resolve => setTimeout(resolve, 40));
    for (let i = 0; i < 100; i++) reporter!.report("api", 500);
    expect(await reporter!.drain()).toBe(false);
    expect(count).toBe(16);
    await new Promise<void>(resolve => sink.close(() => resolve()));
    expect(await reporter!.drain()).toBe(true);
    expect(count).toBe(16);
  });

  it("recovers every slot after an abruptly truncated HTTPS response", async () => {
    let count = 0;
    let closed = 0;
    let firstBurstClosed!: () => void;
    const interrupted = new Promise<void>(resolve => { firstBurstClosed = resolve; });
    let truncate = true;
    const sink = createServer({ cert: ca, key: privateKey }, (request, response) => {
      count++;
      request.resume();
      if (!truncate) { response.writeHead(200).end(); return; }
      response.once("close", () => { if (++closed === 16) firstBurstClosed(); });
      response.writeHead(200, { "content-length": 100 });
      response.write(".", () => setTimeout(() => response.destroy(), 25));
    });
    sinks.push(sink);
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    const origin = `https://127.0.0.1:${(sink.address() as AddressInfo).port}`;
    const reporter = createErrorReporter(env(origin), { caCerts: ca });
    for (let i = 0; i < 16; i++) reporter!.report("api", 500);
    await interrupted;
    expect(await reporter!.drain()).toBe(true);
    truncate = false;
    reporter!.report("api", 500);
    expect(await reporter!.drain()).toBe(true);
    expect(count).toBe(17);
  });

  it("does not bypass normal TLS verification for an untrusted sink", async () => {
    let count = 0;
    const sink = createServer({ cert: ca, key: privateKey }, (_request, response) => {
      count++; response.writeHead(200).end();
    });
    sinks.push(sink);
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    const origin = `https://127.0.0.1:${(sink.address() as AddressInfo).port}`;
    const reporter = createErrorReporter(env(origin));
    expect(reporter).toBeDefined();
    reporter!.report("api", 500);
    expect(await reporter!.drain()).toBe(true);
    expect(count).toBe(0);
  });
});
