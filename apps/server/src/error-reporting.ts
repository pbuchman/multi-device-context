import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  defaultStackParser, makeNodeTransport, NodeClient, Scope,
} from "@sentry/node";

export type ErrorSurface = "api" | "agent_api";
export type ReportableStatus = 500 | 503;
export type ReportServerError = (surface: ErrorSurface, status: ReportableStatus) => void;

type ErrorReportingConfig = { dsn: string; environment: string; release: string };

export function readErrorReportingConfig(env: NodeJS.ProcessEnv): ErrorReportingConfig | undefined {
  const {
    MDC_SENTRYBOX_DSN: dsn, MDC_SENTRYBOX_ORIGIN: origin,
    MDC_SENTRYBOX_PROJECT_ID: projectId, MDC_SENTRYBOX_ENVIRONMENT: environment,
    MDC_SENTRYBOX_RELEASE: release,
  } = env;
  if (!dsn || !origin || !projectId || !environment || !release ||
      !/^[1-9][0-9]{0,15}$/u.test(projectId) || !Number.isSafeInteger(Number(projectId)) ||
      !/^(dev|staging|prod)$/u.test(environment) || !/^[a-f0-9]{40}$/u.test(release)) return;
  try {
    const url = new URL(dsn);
    // WHATWG URL accepts punctuation in hostnames that the SDK rejects. The
    // SDK logs the original DSN on parser failure, so validate its subset here.
    const host = url.hostname;
    const validHost = host.startsWith("[") && host.endsWith("]")
      ? isIP(host.slice(1, -1)) === 6
      : host.length <= 253 && host.replace(/\.$/u, "").split(".").every(
        label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
      );
    if (!validHost || url.protocol !== "https:" || url.origin !== origin || !/^[a-f0-9]{32}$/u.test(url.username) ||
        url.password || url.pathname !== `/${projectId}` ||
        dsn !== `https://${url.username}@${url.host}/${projectId}`) return;
    return { dsn, environment, release };
  } catch { return; }
}

const pendingLimit = 16;
const dependencyIntervalMs = 60_000;
const transportDeadlineMs = 2_000;
const drainTimeoutMs = 1_000;
type Transport = ReturnType<typeof makeNodeTransport>;
type Envelope = Parameters<Transport["send"]>[0];

function safeEvent(eventId: string, surface: ErrorSurface, status: ReportableStatus, config: ErrorReportingConfig) {
  return {
    event_id: eventId,
    platform: "node",
    level: "error" as const,
    server_name: "mdc-api",
    environment: config.environment,
    release: config.release,
    tags: { surface, status: String(status) },
    exception: {
      values: [{
        type: status === 503 ? "DependencyUnavailable" : "InternalFailure",
        value: status === 503 ? "MDC API dependency unavailable" : "Unexpected MDC API failure",
      }],
    },
  };
}

type Pending = { surface: ErrorSurface; status: ReportableStatus; expiresAt: number };

function privacyBoundary(envelope: Envelope, config: ErrorReportingConfig, pending: Map<string, Pending>): Envelope | undefined {
  const [header, items] = envelope;
  const item = items[0];
  const id = header.event_id;
  if (typeof id !== "string" || items.length !== 1 || item?.[0].type !== "event") return;
  const report = pending.get(id);
  pending.delete(id);
  if (!report || report.expiresAt <= Date.now()) return;
  // Rebuild entirely from our own bounded report and generated ID. Do not copy
  // any SDK-added fields (including ambient traces, user context and hostname).
  return [
    { event_id: id, sent_at: new Date().toISOString() },
    [[{ type: "event" }, safeEvent(id, report.surface, report.status, config)]],
  ];
}

type HttpModule = NonNullable<Parameters<typeof makeNodeTransport>[0]["httpModule"]>;
const directHttps: HttpModule = {
  request(options, onResponse) {
    // Use the SDK's default Node serialization and request semantics, but require
    // normal TLS verification and do not route the ingest key via ambient proxies.
    if (typeof options !== "object" || options instanceof URL) throw new Error("Invalid telemetry request options");
    let settled = false;
    const rejectIncomplete = () => {
      if (settled) return;
      settled = true;
      const failure = new Error("Telemetry HTTPS response did not complete");
      // The SDK listens on ClientRequest, not IncomingMessage. After an
      // interrupted response Node may have destroyed the request already.
      // In that case destroy(error) is a no-op; notify the SDK exactly once.
      if (outbound.destroyed) outbound.emit("error", failure);
      else outbound.destroy(failure);
    };
    const outbound = httpsRequest({
      ...options, agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(transportDeadlineMs),
    }, response => {
      // The SDK frees a transport slot when called back. Hold that slot until
      // the entire response closes; headers alone must not release a socket.
      response.once("error", rejectIncomplete);
      response.once("aborted", rejectIncomplete);
      response.once("close", rejectIncomplete);
      response.once("end", () => {
        if (settled) return;
        settled = true;
        onResponse?.({
          headers: response.headers,
          ...(response.statusCode === undefined ? {} : { statusCode: response.statusCode }),
          on: response.on.bind(response),
          off: response.off.bind(response),
          setEncoding: encoding => { response.setEncoding(encoding as BufferEncoding); },
        });
      });
      response.resume();
    });
    outbound.once("error", () => { settled = true; });
    outbound.once("close", rejectIncomplete);
    return outbound;
  },
};

export function createErrorReporter(env: NodeJS.ProcessEnv, testOptions?: { caCerts: Buffer; clock?: () => number }) {
  const config = readErrorReportingConfig(env);
  if (!config) return;
  const clock = testOptions?.clock ?? Date.now;
  const lastDependencyReport = new Map<ErrorSurface, number>();
  const pending = new Map<string, Pending>();
  let client: NodeClient;
  try {
    client = new NodeClient({
      ...config,
      integrations: [],
      stackParser: defaultStackParser,
      sendDefaultPii: false,
      sendClientReports: false,
      enableLogs: false,
      transport: options => {
        const sdk = makeNodeTransport({
          ...options, bufferSize: pendingLimit, httpModule: directHttps,
          ...(testOptions ? { caCerts: testOptions.caCerts } : {}),
        });
        return {
          send: async envelope => {
            const safe = privacyBoundary(envelope, config, pending);
            return safe ? sdk.send(safe) : {};
          },
          flush: timeout => sdk.flush(timeout),
        };
      },
    });
    client.init();
  } catch { return; }

  const report: ReportServerError = (surface, status) => {
    if ((surface !== "api" && surface !== "agent_api") || (status !== 500 && status !== 503)) return;
    if (status === 503) {
      const now = clock();
      const last = lastDependencyReport.get(surface);
      if (last !== undefined && now - last < dependencyIntervalMs) return;
      lastDependencyReport.set(surface, now);
    }
    const now = Date.now();
    for (const [id, record] of pending) if (record.expiresAt <= now) pending.delete(id);
    if (pending.size >= pendingLimit) return;
    // The event ID is independent of request and user data.
    const id = randomUUID().replaceAll("-", "");
    pending.set(id, { surface, status, expiresAt: now + transportDeadlineMs });
    try { client.captureEvent(safeEvent(id, surface, status, config), { event_id: id }, new Scope()); }
    catch { pending.delete(id); }
  };
  return {
    report,
    drain: async (): Promise<boolean> => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          new Promise<false>(resolve => { deadline = setTimeout(() => resolve(false), drainTimeoutMs); }),
          client.flush(drainTimeoutMs),
        ]);
      } catch { return false; }
      finally { clearTimeout(deadline); }
    },
  };
}

// A faulty injected reporter must not change the existing API response.
export function reportUnexpected(
  report: ReportServerError | undefined, surface: ErrorSurface, status: number,
): void {
  if (status === 500 || status === 503) {
    try { report?.(surface, status); } catch { /* Independent failure sink. */ }
  }
}
