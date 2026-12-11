import { IdSchema, MAX_ATTACHMENT_BYTES, VoiceDictionarySchema } from "@mdc/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import { allowsDeviceMutation, deviceIdentity, type DevicePrincipal } from "./device-access.js";
import { voiceFormats, type VoiceStore } from "./voice-store.js";

export type VoicePort = Pick<VoiceStore, "put" | "retry" | "getDictionary" | "putDictionary">;

export function registerVoiceRoutes(app: FastifyInstance, store: VoicePort, authenticate: (request: FastifyRequest) => Promise<DevicePrincipal | undefined>) {
  void app.register(async routes => {
    routes.decorateRequest("voicePrincipal", null);
    type Request = FastifyRequest & { voicePrincipal: DevicePrincipal };
    routes.addHook("onRequest", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const principal = await authenticate(request);
      if (!principal) return reply.code(401).send({ error: "Unauthorized" });
      if (request.method !== "GET" && request.method !== "HEAD" && !allowsDeviceMutation(principal.device))
        return reply.code(403).send({ error: "Forbidden" });
      (request as Request).voicePrincipal = principal;
    });
    const identity = (request: FastifyRequest) => deviceIdentity((request as Request).voicePrincipal);
    const target = (request: FastifyRequest) => {
      const { contextId, itemId } = request.params as Record<string, string>;
      if (!IdSchema.safeParse(contextId).success || !IdSchema.safeParse(itemId).success) throw Object.assign(new Error(), { statusCode: 400 });
      return { contextId: contextId!, itemId: itemId! };
    };
    routes.addContentTypeParser(Object.keys(voiceFormats), (_request, payload, done) => done(null, payload));
    const path = "/api/contexts/:contextId/voice-notes/:itemId";
    routes.put(path, async (request, reply) => {
      const { contextId, itemId } = target(request);
      const query = request.query as Record<string, string>;
      const type = request.headers["content-type"] ?? "";
      if (!Object.hasOwn(voiceFormats, type)) return reply.code(415).send({ error: "Unsupported Media Type" });
      const length = Number(request.headers["content-length"]);
      if (length > MAX_ATTACHMENT_BYTES) return reply.code(413).send({ error: "Recording exceeds the attachment size limit" });
      if (Object.keys(query).some(key => key !== "new" && key !== "durationMs") || !["1", "0"].includes(query.new ?? "")) return reply.code(400).send({ error: "Invalid recording target" });
      const rawDuration = query.durationMs;
      const durationMs = rawDuration === undefined ? undefined : Number(rawDuration);
      if (rawDuration !== undefined && (typeof rawDuration !== "string" || !/^[1-9]\d*$/.test(rawDuration) || !Number.isSafeInteger(durationMs))) {
        return reply.code(400).send({ error: "Invalid recording duration" });
      }
      const created = await store.put(identity(request), contextId, itemId, query.new === "1", type, request.body as Readable, durationMs);
      return reply.code(created ? 201 : 200).send({ contextId, itemId });
    });
    routes.post(path + "/retry", async (request, reply) => {
      const { contextId, itemId } = target(request);
      if (request.body === null || typeof request.body !== "object" || Array.isArray(request.body) || Object.keys(request.body).length) return reply.code(400).send({ error: "Bad Request" });
      await store.retry(identity(request), contextId, itemId);
      return { contextId, itemId };
    });
    routes.get("/api/voice/dictionary", async request => store.getDictionary(identity(request)));
    routes.put("/api/voice/dictionary", { bodyLimit: 1024 * 1024 }, async (request, reply) => {
      const parsed = VoiceDictionarySchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid dictionary" });
      return store.putDictionary(identity(request), parsed.data);
    });
  });
}
