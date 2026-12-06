import { createHash, randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_ATTACHMENT_BYTES, VoiceDictionarySchema, type VoiceDictionary } from "@mdc/contracts";
import { FieldValue, type Firestore, type Transaction } from "firebase-admin/firestore";
import type { Storage } from "firebase-admin/storage";
import { BackendConflictError, BackendNotFoundError } from "./backend-errors.js";
import { accessDevice, assertDeviceContext, assertFullDevice, DeviceUnauthorized, type DeviceIdentity } from "./device-access.js";
import { defaultVoiceTitle, dictionaryRef, emptyDictionary, voiceCollection, voiceFormats, voiceObjectPath, voiceRefs, type VoiceJob } from "./voice-data.js";
export { voiceFormats };
type Bucket = ReturnType<Storage["bucket"]>;
const unavailable = () => Object.assign(new Error(), { statusCode: 503 });
const storageCode = (error: unknown) => Number((error as { code?: unknown })?.code);
const uploadLease = 120_000;

/** The spool is anonymous on disk and closes on process termination. Comparing
 * before writing to GCS makes changed replays and concurrent requests safe. */
async function spool(stream: Readable) {
  const path = join(tmpdir(), `mdc-voice-${randomUUID()}`);
  const file = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    let size = 0;
    const hash = createHash("sha256");
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_ATTACHMENT_BYTES) throw Object.assign(new Error(), { statusCode: 413 });
      hash.update(bytes);
      await file.writeFile(bytes);
    }
    if (!size) throw Object.assign(new Error(), { statusCode: 400 });
    return { file, size, digest: hash.digest("hex") };
  } catch (error) { await file.close(); throw error; }
}

export class VoiceStore {
  constructor(readonly db: Firestore, readonly bucket: Bucket) {}
  async getDictionary(identity: DeviceIdentity) {
    return this.db.runTransaction(async tx => {
      await assertFullDevice(this.db, identity, tx);
      return VoiceDictionarySchema.parse((await tx.get(dictionaryRef(this.db, identity.uid))).data() ?? emptyDictionary());
    });
  }
  async putDictionary(identity: DeviceIdentity, input: VoiceDictionary) {
    return this.db.runTransaction(async tx => {
      await assertFullDevice(this.db, identity, tx);
      const ref = dictionaryRef(this.db, identity.uid);
      const revision = (await tx.get(ref)).data()?.revision ?? 0;
      if (revision !== input.revision || revision >= Number.MAX_SAFE_INTEGER) throw new BackendConflictError();
      const value = { revision: revision + 1, entries: input.entries };
      tx.set(ref, value);
      return value;
    });
  }
  private async target(tx: Transaction, identity: DeviceIdentity, contextId: string, itemId: string, createsContext: boolean) {
    const refs = voiceRefs(this.db, identity.uid, contextId, itemId);
    const [context, source, deletedContext, deletedItem, job] = await tx.getAll(refs.parent, refs.item, refs.contextMarker, refs.marker(itemId), refs.job);
    const record = context!.data();
    const device = (await tx.get(this.db.doc(`users/${identity.uid}/devices/${identity.deviceId}`))).data();
    let policy;
    try { policy = accessDevice(identity.deviceId, device); } catch { throw new DeviceUnauthorized(); }
    if (deletedContext!.exists || deletedItem!.exists || source!.data()?.deleting || (record && record.deleting !== false) || (!record && !createsContext)
      || (record && policy.mode === "own" && record.originDeviceId !== identity.deviceId)) throw new BackendNotFoundError();
    if (createsContext && record && record.originDeviceId !== identity.deviceId) throw new BackendConflictError();
    const existing = job!.data() as VoiceJob | undefined;
    if (source!.exists && (source!.data()?.voiceNote !== true || !existing)) throw new BackendConflictError();
    if (existing && existing.deviceId !== identity.deviceId) throw new BackendConflictError();
    return { refs, record, source: source!.exists, existing, device: { id: policy.id, name: policy.name } };
  }
  async put(identity: DeviceIdentity, contextId: string, itemId: string, createsContext: boolean, type: string, stream: Readable, durationMs?: number) {
    await this.db.runTransaction(tx => this.target(tx, identity, contextId, itemId, createsContext));
    const { file, size, digest } = await spool(stream);
    try {
      const deadline = Date.now() + 15_000;
      let reserved: VoiceJob | undefined;
      do {
        const result = await this.db.runTransaction(async tx => {
          const { refs, existing, source } = await this.target(tx, identity, contextId, itemId, createsContext);
          if (existing && (existing.digest !== digest || existing.size !== size || existing.type !== type)) throw new BackendConflictError();
          if (source && existing?.state !== "uploading") return "accepted" as const;
          if (existing?.state === "discarding") return "wait" as const;
          if (existing && existing.state !== "uploading") throw new BackendNotFoundError();
          if (existing && (existing.recoverAt ?? 0) > Date.now()) return "wait" as const;
          const storedDuration = existing?.durationMs ?? durationMs;
          const job: VoiceJob = {
            ...(storedDuration !== undefined ? { durationMs: storedDuration } : {}),
            uid: identity.uid, deviceId: identity.deviceId, contextId, itemId, createsContext, digest, size, type,
            state: "uploading", uploadId: existing?.uploadId ?? randomUUID(),
            recoverAt: Date.now() + uploadLease, lease: randomUUID(),
          };
          tx.set(refs.job, job);
          return job;
        });
        if (result === "accepted") return false;
        if (result !== "wait") { reserved = result; break; }
        await delay(200);
      } while (Date.now() < deadline);
      if (!reserved) throw unavailable();
      const job = reserved;
      const object = this.bucket.file(voiceObjectPath(job.uid, contextId, itemId));
      try {
        try {
          await pipeline(file.createReadStream({ start: 0, autoClose: false }),
            object.createWriteStream({ resumable: false, preconditionOpts: { ifGenerationMatch: 0 },
              metadata: { contentType: type, metadata: { voiceUpload: job.uploadId, sha256: digest } } }), { signal: AbortSignal.timeout(90_000) });
        } catch (error) { if (storageCode(error) !== 412) throw error; }
        await this.accept(job);
        return true;
      } catch (error) {
        const { job: ref } = voiceRefs(this.db, job.uid, contextId, itemId);
        await this.db.runTransaction(async tx => {
          const current = (await tx.get(ref)).data();
          if (current?.state === "uploading" && current.lease === job.lease) tx.update(ref, { recoverAt: 0 });
        });
        throw error;
      }
    } finally { await file.close(); }
  }
  private async accept(job: VoiceJob) {
    const file = this.bucket.file(voiceObjectPath(job.uid, job.contextId, job.itemId));
    const [meta] = await file.getMetadata();
    if (meta.metadata?.voiceUpload !== job.uploadId || meta.metadata.sha256 !== job.digest || Number(meta.size) !== job.size || meta.contentType !== job.type)
      throw new BackendConflictError();
    const [safe] = await file.setMetadata({ metadata: { ...meta.metadata, firebaseStorageDownloadTokens: null } }, { ifGenerationMatch: meta.generation! });
    if (safe.metadata?.firebaseStorageDownloadTokens) throw unavailable();
    await this.db.runTransaction(async tx => {
      const { record, refs, existing, source, device } = await this.target(tx, job, job.contextId, job.itemId, job.createsContext);
      if (source && existing?.uploadId === job.uploadId && existing.state !== "uploading") return;
      if (source || existing?.lease !== job.lease || existing?.state !== "uploading") throw new BackendConflictError();
      const now = FieldValue.serverTimestamp();
      if (record) tx.update(refs.parent, { updatedAt: now });
      else tx.create(refs.parent, { title: defaultVoiceTitle, createdAt: now, updatedAt: now, deleting: false, originDeviceId: device.id, firstItemId: job.itemId, ready: true, titleState: "fallback" });
      tx.create(refs.item, { content: { kind: "attachment", name: `Voice note.${voiceFormats[job.type]}`, contentType: job.type, size: job.size }, voiceNote: true,
        ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
        transcription: { state: "queued" }, ready: true, deleting: false, createdAt: now, device });
      tx.update(refs.job, { state: "queued", dueAt: Date.now(), pendingSince: Date.now(), recoverAt: FieldValue.delete(), lease: FieldValue.delete() });
    });
  }
  /** Finish a crashed cross-service upload, or remove only its own orphan generation. */
  async recoverUploads() {
    const jobs = await this.db.collection(voiceCollection).where("recoverAt", "<=", Date.now()).limit(8).get();
    for (const snapshot of jobs.docs) {
      const job = await this.db.runTransaction(async tx => {
        const data = (await tx.get(snapshot.ref)).data() as VoiceJob | undefined;
        if (!data || !["uploading", "discarding"].includes(data.state) || (data.recoverAt ?? Infinity) > Date.now()) return;
        const lease = randomUUID();
        tx.update(snapshot.ref, { lease, recoverAt: Date.now() + uploadLease });
        return { ...data, lease };
      });
      if (!job) continue;
      if (job.state === "uploading") {
        try { await this.accept(job); continue; } catch (error) {
          if (storageCode(error) !== 404 && !(error instanceof BackendNotFoundError) && !(error instanceof BackendConflictError) && !(error instanceof DeviceUnauthorized)) throw error;
          // Fence destructive cleanup before touching Storage. Another uploader
          // can only start a new reservation after this generation is removed.
          const owned = await this.db.runTransaction(async tx => {
            const current = (await tx.get(snapshot.ref)).data();
            if (current?.state !== "uploading" || current.lease !== job.lease) return false;
            tx.update(snapshot.ref, { state: "discarding" });
            return true;
          });
          if (!owned) continue;
        }
      }
      const object = this.bucket.file(voiceObjectPath(job.uid, job.contextId, job.itemId));
      try {
        const [meta] = await object.getMetadata();
        if (meta.metadata?.voiceUpload === job.uploadId && meta.generation) await object.delete({ ifGenerationMatch: meta.generation, ignoreNotFound: true });
      } catch (missing) { if (storageCode(missing) !== 404) throw missing; }
      await this.db.runTransaction(async tx => {
        const data = (await tx.get(snapshot.ref)).data();
        if (data?.state === "discarding" && data.lease === job.lease) tx.delete(snapshot.ref);
      });
    }
  }
  async retry(identity: DeviceIdentity, contextId: string, itemId: string) {
    const refs = voiceRefs(this.db, identity.uid, contextId, itemId);
    await this.db.runTransaction(async tx => {
      const [parent, source, doc, parentMarker, marker] = await tx.getAll(refs.parent, refs.item, refs.job, refs.contextMarker, refs.marker(itemId));
      await assertDeviceContext(this.db, identity, parent!.data(), tx);
      const job = doc!.data() as VoiceJob | undefined;
      const item = source!.data();
      if (!job || parentMarker!.exists || marker!.exists || parent!.data()?.deleting !== false || item?.deleting !== false ||
          item.voiceNote !== true || item.ready !== true || item.content?.kind !== "attachment") throw new BackendNotFoundError();
      if (job.state === "queued" || job.state === "submitting" || job.state === "polling") return;
      if (job.state !== "failed" || !job.retryable || item.transcription?.state !== "failed" || !item.transcription.retryable) throw new BackendConflictError();
      const now = Date.now();
      tx.update(refs.item, { transcription: { state: "queued" } });
      tx.update(refs.job, { state: "queued", attempts: 0, dueAt: now, pendingSince: now, startedAt: FieldValue.delete(), lease: FieldValue.delete() });
    });
  }
}
