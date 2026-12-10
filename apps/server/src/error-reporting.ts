import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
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
    if (url.protocol !== "https:" || url.origin !== origin || !/^[a-f0-9]{32}$/u.test(url.username) ||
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
    const outbound = httpsRequest({ ...options, agent: false, rejectUnauthorized: true }, response =>
      onResponse?.({
        headers: response.headers,
        ...(response.statusCode === undefined ? {} : { statusCode: response.statusCode }),
        on: response.on.bind(response),
        off: response.off.bind(response),
        setEncoding: encoding => { response.setEncoding(encoding as BufferEncoding); },
      }));
    const deadline = setTimeout(() => outbound.destroy(), transportDeadlineMs);
    deadline.unref();
    outbound.once("close", () => clearTimeout(deadline));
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
      try { return await client.flush(drainTimeoutMs); } catch { return false; }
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
