import { registerVoiceRoutes, type VoicePort } from "./voice-routes.js";
import type { SettingsPort } from "./settings.js";
import { WindowLimit, Readiness } from "./limits.js";
import { DependencyUnavailable, type DependencyGuard } from "./io-watchdog.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import fastifyStatic from "@fastify/static";
import { ContextOriginsRequestSchema, DeviceCredentialSchema, DeviceEnrollmentSchema, DeviceRenameSchema, IosEnrollmentSchema, IdSchema, type RuntimeConfig } from "@mdc/contracts";
import { createHash } from "node:crypto";
import { allowsDeviceMutation, deviceIdentity, type DeviceAccessPort, type DeviceIdentity, type DevicePrincipal } from "./device-access.js";
import type { AttachmentPort } from "./attachments.js";
import type { AccessAdministrationPort } from "./access.js";
import type { ContextOriginsPort } from "./context-origins.js";
import { registerAccessRoutes } from "./access-routes.js";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";

import { registerAgentRoutes, type AgentPort } from "./agent-routes.js";

import type { IosAuthConfig } from "./config.js";
import type { AuthVerifier, VerifiedIdentity } from "./auth.js";

import { BackendNotFoundError, BackendConflictError } from "./backend-errors.js";
import { reportUnexpected, type ReportServerError } from "./error-reporting.js";
import {
  IOS_WRITE_ENROLL_NEGOTIATION, IOS_WRITE_PROTOCOL_HEADER, IOS_WRITE_STATUS_PATH,
  IosWriteAdmissionRequestSchema, IosWriteStatusRequestSchema,
} from "./ios-write-admission.js";
import { IOS_WORKSPACE_HEADER, IOS_WORKSPACE_PROTOCOL } from "./ios-workspace.js";

export { BackendNotFoundError, BackendConflictError } from "./backend-errors.js";

export interface Backend {
  createCustomToken(uid: string, deviceId: string, iosPilotEpoch?: string, iosWorkspaceEpoch?: string): Promise<string>;
  completeUpload(uid: string, contextId: string, itemId: string, device?: DeviceIdentity): Promise<void>;
  deleteContext(uid: string, contextId: string, device?: DeviceIdentity): Promise<void>;
  deleteItem(uid: string, contextId: string, itemId: string, device?: DeviceIdentity, deleteEmptyContext?: boolean): Promise<void>;
  checkReady(): Promise<void>;
  readonly dependencyGuard?: DependencyGuard;
  isFatal?(): boolean;
  isUnavailable?(): boolean;
  close(): Promise<void>;
}

export type BuildServerOptions = {
  profileFetcher?: typeof fetch;
  reportError?: ReportServerError;
  flushErrorReports?: () => Promise<boolean>;
  publicConfig: RuntimeConfig;
  verifier: AuthVerifier;
  iosAuth?: IosAuthConfig;
  iosVerifier?: AuthVerifier;
  // Deliberately injected only by isolated tests. No production config wires
  // this separate cohort or enables the native admission ceremony.
  iosWriteAdmissionTestOwners?: ReadonlySet<string>;
  backend: Backend;
  webDist?: string;
  agents?: AgentPort;
  settings?: SettingsPort;
  voice?: VoicePort;
  devices?: DeviceAccessPort;
  attachments?: AttachmentPort;
  access?: AccessAdministrationPort;
  contextOrigins?: ContextOriginsPort;
};

type BuildMetadata = { uiBuild: string };

function readBuildMetadata(webDist?: string): BuildMetadata {
  if (!webDist) return { uiBuild: "dev" };
  try {
    const value: unknown = JSON.parse(readFileSync(join(webDist, "version.json"), "utf8"));
    if (
      typeof value === "object" && value !== null &&
      Object.keys(value).length === 1 && "uiBuild" in value &&
      typeof value.uiBuild === "string" && /^(?:[a-f0-9]{40}|dev)$/.test(value.uiBuild)
    ) return { uiBuild: value.uiBuild };
  } catch { /* Older hosted bundles did not include build metadata. */ }
  return { uiBuild: "dev" };
}

function hasNoBodyFields(body: unknown): boolean {
  return (
    body === undefined ||
    (typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 0)
  );
}

function parseId(value: string): string | undefined {
  const parsed = IdSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

async function authenticate(
  request: FastifyRequest,
  verifier: AuthVerifier,
): Promise<VerifiedIdentity | undefined> {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string") return undefined;
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  if (!match?.[1]) return undefined;
  try {
    return await verifier(match[1]);
  } catch {
    return undefined;
  }
}

export function buildServer(options: BuildServerOptions): FastifyInstance {
  const app = Fastify({
    logger: false,
    trustProxy: ["127.0.0.1", "::1"],
  });
  const { publicConfig, verifier, backend } = options;
  // CORS metadata must survive early rate-limit/authentication responses.
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    reply.header("vary", "Origin");
    if (["/api/profile", "/api/context-origins", IOS_WRITE_STATUS_PATH].includes(request.url.split("?", 1)[0]!)) {
      reply.header("cache-control", "no-store");
    }
    const origin = request.headers.origin;
    if (request.method !== "OPTIONS" && (origin === "https://localhost" || origin === publicConfig.appOrigin)) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-expose-headers", "Retry-After");
    }
  });
  const sessionAttempts = new WindowLimit(30);
  const preAuth = new WindowLimit(60), global = new WindowLimit(600, 60_000, 1);
  const owners = new WindowLimit(120);
  const allowOwner = (request: FastifyRequest, uid: string) => {
    const retry = owners.take(uid);
    if (retry) { const error = new Error("Too Many Requests") as Error & { statusCode: number }; error.statusCode = 429; throw error; }
  };
  const authenticated = async (request: FastifyRequest, verifier: AuthVerifier) => {
    const identity = await authenticate(request, verifier);
    if (identity) allowOwner(request, identity.uid);
    return identity;
  };
  const iosAuth = options.iosAuth && options.iosVerifier ? options.iosAuth : undefined;
  const pilotCohort = (uid: string) => iosAuth?.readonlyPilotOwner === uid && iosAuth.allowedOwners.has(uid);
  const iosWriteAdmissionOwners = new Set(
    [...(options.iosWriteAdmissionTestOwners ?? [])].filter(uid => iosAuth?.allowedOwners.has(uid) && !pilotCohort(uid)),
  );
  const nativeTransport = (request: FastifyRequest) => request.headers.origin === undefined && request.headers.cookie === undefined;
  const iosIdentity = async (request: FastifyRequest) => {
    if (!iosAuth) return undefined;
    const identity = await authenticated(request, options.iosVerifier!);
    return identity?.azp === iosAuth.publicConfig.auth0.clientId ? identity : undefined;
  };
  const writeAdmissionCohort = (uid: string) => iosWriteAdmissionOwners.has(uid) && iosAuth?.allowedOwners.has(uid);
  const iosWriteIdentity = async (request: FastifyRequest) => {
    if (!nativeTransport(request)) return undefined;
    const ios = await iosIdentity(request);
    return ios && writeAdmissionCohort(ios.uid) ? ios : undefined;
  };
  const authenticatedDevice = async (request: FastifyRequest): Promise<DevicePrincipal | undefined> => {
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (!token || !options.devices) return undefined;
    let principal: DevicePrincipal;
    try { principal = await options.devices.authenticate(token); }
    catch (error) { if (error instanceof DependencyUnavailable) throw error; return undefined; }
    if (principal.device.platform === "ios" && (!iosAuth?.allowedOwners.has(principal.uid) || !nativeTransport(request) ||
        (principal.iosPilotEpoch !== undefined) !== pilotCohort(principal.uid) ||
        (principal.iosPilotEpoch !== undefined && (principal.device.mode !== "own" || principal.iosWorkspaceEpoch !== undefined)))) return undefined;
    allowOwner(request, principal.uid);
    return principal;
  };
  const readiness = new Readiness(() => backend.checkReady(), undefined, () => backend.isFatal?.() ?? false, () => backend.isUnavailable?.() ?? false);
  app.addHook("onReady", () => readiness.start());
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0]!;
    if (/\.map$/i.test(path)) return reply.code(404).send({ error: "Not Found" });
    if (!path.startsWith("/api/") || path === "/api/config" || path === "/api/version") return;
    const retry = preAuth.take(request.ip) || global.take("all");
    if (retry) return reply.header("retry-after", retry).code(429).send({ error: "Too Many Requests" });
  });
  // Keep preflights behind the deployed global/IP limits and source-map guard.
  app.addHook("onRequest", async (request, reply) => {
    if (request.method !== "OPTIONS" || !request.url.startsWith("/api/")) return;
    const origin = request.headers.origin;
    const permitted = origin === "https://localhost" || origin === publicConfig.appOrigin;
    const method = request.headers["access-control-request-method"];
    const requested = String(request.headers["access-control-request-headers"] ?? "")
      .toLowerCase().split(",").map(header => header.trim()).filter(Boolean);
    if (!permitted || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(method))
      || requested.some(header => !["authorization", "content-type"].includes(header))) {
      return reply.code(403).send({ error: "Forbidden" });
    }
    reply.header("access-control-allow-origin", origin!);
    reply.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    reply.header("access-control-allow-headers", "Authorization, Content-Type");
    reply.header("access-control-max-age", "600");
    return reply.code(204).send();
  });
  const csp = [
    "default-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    `frame-src https://${publicConfig.auth0.domain}`,
    "worker-src 'self' blob:",
    `connect-src 'self' https://${publicConfig.auth0.domain} https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com`,
  ].join("; ");

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("content-security-policy", csp);
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    if (reply.statusCode === 429 && !reply.hasHeader("retry-after")) reply.header("retry-after", 60);
    return payload;
  });

  app.setErrorHandler((error, _request, reply) => {
    const candidate =
      typeof error === "object" && error !== null && "statusCode" in error
        ? (error as { statusCode?: unknown }).statusCode
        : undefined;
    const status = error instanceof DependencyUnavailable ? 503 : error instanceof BackendNotFoundError ? 404 : error instanceof BackendConflictError ? 409
      : typeof candidate === "number" && candidate >= 400 && candidate < 500 ? candidate : 500;
    reportUnexpected(options.reportError, "api", status);
    const labels: Record<number, string> = {
      503: "Service Unavailable",
      400: "Bad Request",
      401: "Unauthorized",
      403: "Forbidden",
      404: "Not Found",
      409: "Conflict",
      413: "Payload Too Large",
      415: "Unsupported Media Type",
      429: "Too Many Requests",
    };
    return reply.code(status).send({ error: labels[status] ?? "Request Failed" });
  });

  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return readiness.ok() ? { status: "ok" } : reply.code(503).send({ status: "unavailable" });
  });
  app.get("/api/config", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return publicConfig;
  });
  app.get("/api/config/ios", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return iosAuth?.publicConfig ?? reply.code(404).send({error:"Not Found"});
  });
  app.get("/api/ios/workspace-version", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return iosAuth && options.devices?.exchangeIosWorkspace ? { version: 1 } : reply.code(404).send({ error: "Not Found" });
  });
  const buildMetadata = readBuildMetadata(options.webDist);
  app.get("/api/version", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return buildMetadata;
  });

  app.get("/api/profile", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const identity = await authenticated(request, verifier);
    if (!identity) return reply.code(401).send({ error: "Unauthorized" });
    let failureCode = "profile_provider_unavailable";
    try {
      const response = await (options.profileFetcher ?? fetch)(`https://${publicConfig.auth0.domain}/userinfo`, {
        headers: { authorization: request.headers.authorization!, accept: "application/json" },
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        failureCode = response.status === 401 || response.status === 403 ? "profile_provider_rejected"
          : response.status === 429 ? "profile_provider_rate_limited" : "profile_provider_unavailable";
        if (response.status === 429) {
          const seconds = Number(response.headers.get("retry-after"));
          reply.header("retry-after", String(Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60));
        }
        throw new Error("Profile unavailable");
      }
      failureCode = "profile_invalid_response";
      const profile: unknown = await response.json();
      if (!profile || typeof profile !== "object" || !("sub" in profile)) throw new Error("Invalid profile");
      if (profile.sub !== identity.subject) { failureCode = "profile_identity_mismatch"; throw new Error("Profile mismatch"); }
      const name = "name" in profile && typeof profile.name === "string" ? profile.name.trim() : "";
      const email = "email" in profile && typeof profile.email === "string" ? profile.email.trim() : "";
      if (!name && !email) { failureCode = "profile_empty"; throw new Error("Empty profile"); }
      return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
    } catch (cause) {
      if (cause instanceof Error && cause.name === "TimeoutError") failureCode = "profile_provider_timeout";
      // Diagnostic category only: never log tokens, profile fields or upstream bodies.
      console.warn("Account profile lookup failed:", failureCode);
      return reply.code(502).send({ error: "Account details unavailable", code: failureCode });
    }
  });

  const enrollmentAttempts = new WindowLimit(5);
  const cookieName = (uid: string) => `__Host-mdc-installation-${createHash("sha256").update(uid).digest("hex").slice(0, 16)}`;
  app.post("/api/devices/enroll", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const identity = await authenticated(request, verifier);
    if (request.body && typeof request.body === "object" && "platform" in request.body && request.body.platform === "ios") {
      const ios = identity ? undefined : await iosIdentity(request);
      if (!ios || !nativeTransport(request) || !iosAuth?.allowedOwners.has(ios.uid)) return reply.code(403).send({error:"Forbidden"});
      const parsed = IosEnrollmentSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({error:"Bad Request"});
      const retry = enrollmentAttempts.take(ios.uid);
      if (retry) return reply.header("retry-after", retry).code(429).send({error:"Too Many Requests"});
      if (pilotCohort(ios.uid)) {
        if (!options.devices?.enrollIosPilot) return reply.code(503).send({ error: "Unavailable" });
        const { device, credential } = await options.devices.enrollIosPilot(ios.uid, parsed.data);
        if (device.platform !== "ios" || device.mode !== "own") return reply.code(403).send({ error: "Forbidden" });
        return reply.code(201).send({ device, credential });
      }
      if (!options.devices?.enrollIos) return reply.code(503).send({error:"Unavailable"});
      // Any absent, unknown or duplicate protocol version is ordinary
      // read-only enrollment, never fresh admission eligibility.
      const negotiated = request.headers[IOS_WRITE_PROTOCOL_HEADER] === IOS_WRITE_ENROLL_NEGOTIATION &&
        writeAdmissionCohort(ios.uid);
      const result = await (negotiated
        ? options.devices.enrollIos(ios.uid, parsed.data, true)
        : options.devices.enrollIos(ios.uid, parsed.data));
      const enrollment = { device: result.device, credential: result.credential };
      return reply.code(201).send(negotiated && writeAdmissionCohort(ios.uid)
        ? { protocolVersion: 3, ...enrollment, freshEnrollment: result.freshWriteAdmission === true }
        : enrollment);
    }
    if (!identity) {
      if (await iosIdentity(request)) return reply.code(403).send({error:"Forbidden"});
      return reply.code(401).send({error:"Unauthorized"});
    }
    const parsed = DeviceEnrollmentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Bad Request" });
    const browser = parsed.data.platform === "browser";
    if (browser && request.headers.origin !== publicConfig.appOrigin) return reply.code(403).send({ error: "Forbidden" });
    const retry = enrollmentAttempts.take(identity.uid);
    if (retry) return reply.header("retry-after", retry).code(429).send({ error: "Too Many Requests" });
    if (!options.devices) return reply.code(503).send({ error: "Unavailable" });
    const enrolled = await options.devices.enroll(identity.uid, parsed.data);
    if (browser) {
      reply.header("set-cookie", `${cookieName(identity.uid)}=${enrolled.device.id}.${enrolled.credential}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000`);
      return reply.code(201).send({ device: enrolled.device });
    }
    return reply.code(201).send(enrolled);
  });
  app.post("/api/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (sessionAttempts.take(request.ip)) {
      return reply.code(429).send({ error: "Too Many Requests" });
    }
    const legacy = await authenticated(request, verifier);
    const ios = legacy ? undefined : await iosIdentity(request);
    const identity = legacy ?? ios;
    if (!identity) return reply.code(401).send({ error: "Unauthorized" });
    if (ios && (!iosAuth?.allowedOwners.has(ios.uid) || !nativeTransport(request))) return reply.code(403).send({error:"Forbidden"});
    let proof: { deviceId: string; credential: string } | undefined;
    if (!hasNoBodyFields(request.body)) {
      const parsed = DeviceCredentialSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Bad Request" });
      proof = parsed.data;
    } else if (!ios && request.headers.origin === publicConfig.appOrigin) {
      const cookie = request.headers.cookie?.split(";").map(value => value.trim()).find(value => value.startsWith(`${cookieName(identity.uid)}=`));
      if (cookie) {
        const [deviceId, credential] = cookie.slice(cookie.indexOf("=") + 1).split(".");
        const parsed = DeviceCredentialSchema.safeParse({ deviceId, credential });
        if (!parsed.success) return reply.code(403).send({ error: "Forbidden" });
        proof = parsed.data;
      }
    }
    if (!proof) return reply.code(428).send({ error: "device_enrollment_required" });
    if (!options.devices) return reply.code(503).send({ error: "Unavailable" });
    let device, pilotEpoch: string | undefined, workspaceEpoch: string | undefined;
    try {
      if (ios && pilotCohort(identity.uid)) {
        if (!options.devices.exchangeIosPilot) return reply.code(503).send({ error: "Unavailable" });
        const pilot = await options.devices.exchangeIosPilot(identity.uid, proof.deviceId, proof.credential);
        device = pilot.device;
        pilotEpoch = pilot.epoch;
        if (!IdSchema.safeParse(pilotEpoch).success || device.mode !== "own") return reply.code(403).send({ error: "Forbidden" });
      } else if (ios && request.headers[IOS_WORKSPACE_HEADER] === IOS_WORKSPACE_PROTOCOL && options.devices.exchangeIosWorkspace) {
        const workspace = await options.devices.exchangeIosWorkspace(identity.uid, proof.deviceId, proof.credential);
        device = workspace.device;
        workspaceEpoch = workspace.epoch;
        if (workspaceEpoch !== undefined && !IdSchema.safeParse(workspaceEpoch).success) return reply.code(403).send({ error: "Forbidden" });
      } else device = ios ? await options.devices.exchange(identity.uid, proof.deviceId, proof.credential, true)
        : await options.devices.exchange(identity.uid, proof.deviceId, proof.credential);
    }
    catch (error) {
      if (ios && error instanceof DependencyUnavailable) throw error;
      return reply.code(403).send({ error: "Forbidden" });
    }
    if ((device.platform === "ios") !== Boolean(ios)) return reply.code(403).send({error:"Forbidden"});
    try {
      const customToken = workspaceEpoch !== undefined ? await backend.createCustomToken(identity.uid, device.id, undefined, workspaceEpoch)
        : pilotEpoch !== undefined ? await backend.createCustomToken(identity.uid, device.id, pilotEpoch)
        : await backend.createCustomToken(identity.uid, device.id);
      return { uid: identity.uid, customToken, device, ...(workspaceEpoch ? { workspace: true } : {}) };
    } catch {
      return reply.code(500).send({ error: "Internal Server Error" });
    }
  });
  if (iosWriteAdmissionOwners.size > 0) {
    app.post("/api/device/ios-write-admission", { bodyLimit: 1024 }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const ios = await iosWriteIdentity(request);
      if (!ios) return reply.code(403).send({error:"Forbidden"});
      const parsed = IosWriteAdmissionRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({error:"Bad Request"});
      if (!options.devices?.admitIosWrite) return reply.code(503).send({error:"Service Unavailable"});
      const result = await options.devices.admitIosWrite(ios.uid, parsed.data);
      // An acknowledgment of the once-marker, never an auth token or grant.
      return { protocolVersion: result.protocolVersion, admissionId: result.admissionId };
    });
    app.post(IOS_WRITE_STATUS_PATH, { bodyLimit: 1024 }, async (request, reply) => {
      const ios = await iosWriteIdentity(request);
      if (!ios) return reply.code(403).send({error:"Forbidden"});
      const parsed = IosWriteStatusRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({error:"Bad Request"});
      if (!options.devices?.statusIosWrite) return reply.code(503).send({error:"Service Unavailable"});
      const result = await options.devices.statusIosWrite(ios.uid, parsed.data);
      if (!writeAdmissionCohort(ios.uid)) return reply.code(403).send({error:"Forbidden"});
      return { protocolVersion: result.protocolVersion, grantVersion: result.grantVersion };
    });
  }
  app.get("/api/device", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const identity = await authenticatedDevice(request);
    if (!identity) return reply.code(401).send({ error: "Unauthorized" });
    return identity.device;
  });
  app.patch("/api/device", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const identity = await authenticatedDevice(request);
    if (!identity) return reply.code(401).send({ error: "Unauthorized" });
    if (!allowsDeviceMutation(identity)) return reply.code(403).send({ error: "Forbidden" });
    const parsed = DeviceRenameSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Bad Request" });
    return options.devices!.rename(deviceIdentity(identity), parsed.data);
  });
  app.post("/api/context-origins", { bodyLimit: 8_192 }, async (request, reply) => {
    const identity = await authenticatedDevice(request);
    if (!identity) return reply.code(401).send({ error: "Unauthorized" });
    // Despite its lookup shape, the legacy palette endpoint lazily allocates
    // Admin-owned metadata. The native iPad UI does not use this route.
    if (!allowsDeviceMutation(identity)) return reply.code(403).send({ error: "Forbidden" });
    const parsed = ContextOriginsRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Bad Request" });
    if (!options.contextOrigins) return reply.code(503).send({ error: "Unavailable" });
    return options.contextOrigins.get(deviceIdentity(identity), parsed.data.contextIds);
  });

  if (options.settings) {
    app.get("/api/settings", async (request, reply) => {
      const identity = await authenticatedDevice(request);
      if (!identity) return reply.code(401).send({ error: "Unauthorized" });
      if (identity.iosPilotEpoch !== undefined) return reply.code(403).send({ error: "Forbidden" });
      reply.header("cache-control", "no-store");
      return options.settings!.get(identity.uid);
    });
    app.patch("/api/settings", async (request, reply) => {
      const identity = await authenticatedDevice(request);
      if (!identity) return reply.code(401).send({ error: "Unauthorized" });
      if (!allowsDeviceMutation(identity)) return reply.code(403).send({ error: "Forbidden" });
      if (identity.device.mode !== "all") return reply.code(403).send({ error: "Forbidden" });
      const body = request.body as { aiTitlesEnabled?: unknown } | undefined;
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || typeof body.aiTitlesEnabled !== "boolean") return reply.code(400).send({ error: "Bad Request" });
      reply.header("cache-control", "no-store");
      return options.settings!.set(identity.uid, { aiTitlesEnabled: body.aiTitlesEnabled }, deviceIdentity(identity));
    });
  }

  app.post<{ Params: { contextId: string; itemId: string } }>(
    "/api/contexts/:contextId/items/:itemId/complete",
    async (request, reply) => {
      const identity = await authenticatedDevice(request);
      if (!identity) return reply.code(401).send({ error: "Unauthorized" });
      if (!allowsDeviceMutation(identity)) return reply.code(403).send({ error: "Forbidden" });
      if (!hasNoBodyFields(request.body)) return reply.code(400).send({ error: "Bad Request" });
      const contextId = parseId(request.params.contextId);
      const itemId = parseId(request.params.itemId);
      if (!contextId || !itemId) return reply.code(400).send({ error: "Bad Request" });
      try {
        await backend.completeUpload(identity.uid, contextId, itemId, deviceIdentity(identity));
        return reply.code(204).send();
      } catch (error) {
        if (error && typeof error === "object" && "statusCode" in error) throw error;
        if (error instanceof BackendNotFoundError) return reply.code(404).send({ error: "Not Found" });
        if (error instanceof BackendConflictError) return reply.code(409).send({ error: "Conflict" });
        return reply.code(500).send({ error: "Internal Server Error" });
      }
    },
  );

  app.delete<{ Params: { contextId: string } }>(
    "/api/contexts/:contextId",
    async (request, reply) => {
      const identity = await authenticatedDevice(request);
      if (!identity) return reply.code(401).send({ error: "Unauthorized" });
      if (!allowsDeviceMutation(identity)) return reply.code(403).send({ error: "Forbidden" });
      const contextId = parseId(request.params.contextId);
      if (!contextId) return reply.code(400).send({ error: "Bad Request" });
      try {
        await backend.deleteContext(identity.uid, contextId, deviceIdentity(identity));
        return reply.code(204).send();
      } catch (error) {
        if (error && typeof error === "object" && "statusCode" in error) throw error;
        return reply.code(500).send({ error: "Internal Server Error" });
      }
    },
  );

  app.delete<{ Params: { contextId: string; itemId: string } }>(
    "/api/contexts/:contextId/items/:itemId",
    async (request, reply) => {
      const identity = await authenticatedDevice(request);
      if (!identity) return reply.code(401).send({ error: "Unauthorized" });
      if (!allowsDeviceMutation(identity)) return reply.code(403).send({ error: "Forbidden" });
      const contextId = parseId(request.params.contextId);
      const itemId = parseId(request.params.itemId);
      if (!contextId || !itemId) return reply.code(400).send({ error: "Bad Request" });
      const body = request.body;
      const deleteEmptyContext = typeof body === "object" && body !== null && !Array.isArray(body)
        && Object.keys(body).length === 1 && "deleteEmptyContext" in body && body.deleteEmptyContext === true;
      if (!hasNoBodyFields(body) && !deleteEmptyContext) return reply.code(400).send({ error: "Bad Request" });
      try {
        await backend.deleteItem(identity.uid, contextId, itemId, deviceIdentity(identity), deleteEmptyContext);
        return reply.code(204).send();
      } catch (error) {
        if (error && typeof error === "object" && "statusCode" in error) throw error;
        return reply.code(500).send({ error: "Internal Server Error" });
      }
    },
  );

  if (options.attachments) void app.register(async files => {
    files.addHook("onRequest", async (request, reply) => {
      const principal = await authenticatedDevice(request);
      if (!principal) return reply.code(401).send({ error: "Unauthorized" });
      if (request.method !== "GET" && request.method !== "HEAD" && !allowsDeviceMutation(principal))
        return reply.code(403).send({ error: "Forbidden" });
      (request as FastifyRequest & { device: DevicePrincipal }).device = principal;
      reply.header("cache-control", "no-store");
    });
    files.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
    const params = (request: FastifyRequest<{ Params: { contextId: string; itemId: string } }>) => {
      const context = parseId(request.params.contextId), item = parseId(request.params.itemId);
      if (!context || !item) throw Object.assign(new Error("Bad Request"), { statusCode: 400 });
      const principal = (request as FastifyRequest & { device: DevicePrincipal }).device;
      return { context, item, principal };
    };
    const path = "/api/contexts/:contextId/items/:itemId/content";
    files.get<{ Params: { contextId: string; itemId: string } }>(path, async (request, reply) => {
      const { context, item, principal } = params(request);
      const file = await options.attachments!.download(principal.uid, context, item, deviceIdentity(principal));
      return reply.type(file.contentType).header("content-length", file.size)
        .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`).send(file.stream);
    });
    files.put<{ Params: { contextId: string; itemId: string } }>(path, async (request, reply) => {
      if (request.headers["content-type"] !== "application/octet-stream") return reply.code(415).send({ error: "Unsupported Media Type" });
      const { context, item, principal } = params(request);
      await options.attachments!.upload(principal.uid, context, item, request.body as import("node:stream").Readable, deviceIdentity(principal));
      return reply.code(204).send();
    });
  });
  if (options.voice) registerVoiceRoutes(app, options.voice, authenticatedDevice);
  if (options.access) registerAccessRoutes(app, { verifier, access: options.access, origin: publicConfig.appOrigin, allowOwner });
  if (options.agents) registerAgentRoutes(app, options.agents, verifier, backend, allowOwner, options.reportError);

  const webDist = options.webDist;
  const hasStaticUi = typeof webDist === "string" && existsSync(join(webDist, "index.html"));
  if (hasStaticUi && webDist) {
    void app.register(fastifyStatic, { root: webDist, wildcard: false });
  }

  app.setNotFoundHandler(async (request, reply) => {
    if (
      request.url === "/api" ||
      request.url.startsWith("/api?") ||
      request.url.startsWith("/api/") ||
      request.url === "/health" ||
      request.url.startsWith("/health?") ||
      request.url.startsWith("/health/")
    ) {
      return reply.code(404).send({ error: "Not Found" });
    }
    if (hasStaticUi && (request.method === "GET" || request.method === "HEAD")) {
      return reply.type("text/html").sendFile("index.html");
    }
    return reply.code(404).send({ error: "Not Found" });
  });

  app.addHook("onClose", async () => {
    readiness.close();
    // Fastify runs onClose after in-flight handlers finish. Keep the existing
    // backend cleanup independent of the reporter's bounded best-effort drain.
    await Promise.all([backend.close(), options.flushErrorReports?.().catch(() => false)]);
  });
  return app;
}
