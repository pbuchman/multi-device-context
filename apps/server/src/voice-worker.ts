import { randomUUID } from "node:crypto";
import { VoiceDictionarySchema } from "@mdc/contracts";
import { FieldValue, type DocumentData, type DocumentReference, type Transaction, type UpdateData } from "firebase-admin/firestore";
import { accessDevice } from "./device-access.js";
import { pollDelay, ProviderFailure, type Failure, type ProviderPort } from "./speechmatics.js";
import { defaultVoiceTitle, dictionaryRef, emptyDictionary, noteFields, processText, voiceCollection, voiceObjectPath, voiceRefs, type VoiceJob } from "./voice-data.js";
import { IoWatchdog, type DependencyGuard } from "./io-watchdog.js";
import type { VoiceStore } from "./voice-store.js";

const leaseMs = 120_000;
const remove = () => FieldValue.delete();
const terminal = () => ({ dueAt: remove(), pendingSince: remove(), lease: remove() });
const reasons: Record<Failure, string> = {
  "recording-unavailable": "The original recording could not be read. Retry to transcribe it when it is available.",
  "dictionary": "The account dictionary could not be used. Review the dictionary, then retry the transcription.",
  "uncertain": "The transcription service may have received this recording. Retry to look up that submission.",
  "reconciliation": "The transcription service has not confirmed the original submission. Retry to check again.",
  "unavailable": "The transcription service could not be reached. Retry to continue.",
  "rate-limited": "The transcription service is busy. Retry when it becomes available.",
  "credentials": "The transcription service rejected its credentials. Retry after the service connection is restored.",
  "invalid-audio": "The transcription service could not process the recording. You can play the original or retry.",
  "expired": "The transcription service no longer has this job. Retry to transcribe the original recording again.",
  "timeout": "The transcription service has not finished yet. Retry to check the same job.",
  "no-speech": "No recognizable speech was found in the recording. The original is available to play.",
  "too-long": "The transcript exceeds the text limit for one note. The original recording is available to play.",
};
type Stage = "submit" | "poll" | "reconcile";
type Event = Stage | "completed" | "failed" | "retry" | "maintenance-error" | "worker-error";
function event(stage: Event, durationMs: number, reason?: Failure) {
  process.stderr.write(JSON.stringify({ operation: "transcription", stage, durationMs: Math.max(0, Math.round(durationMs)), ...(reason && { reason }) }) + "\n");
}

export class TranscriptionWorker {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private stop = new AbortController();
  private lastMaintenance = -Infinity;
  constructor(private store: VoiceStore, private provider?: ProviderPort, private io: DependencyGuard = new IoWatchdog()) {}
  private transaction<T>(callback: (tx: Transaction) => Promise<T>) {
    return this.io.run("voice-firestore", () => this.store.db.runTransaction(callback));
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 2000);
    this.timer.unref(); this.tick();
  }
  async close() {
    clearInterval(this.timer);
    this.stop.abort();
    await this.active;
  }
  private tick() {
    if (this.active || this.stop.signal.aborted) return;
    this.active = (async () => {
      if (Date.now() - this.lastMaintenance >= 60_000) {
        this.lastMaintenance = Date.now();
        try { await this.io.run("voice-recovery", () => this.store.recoverUploads(), 90_000); await this.reportQueue(); } catch { event("maintenance-error", 0); }
      }
      try { await this.runPass(); } catch { event("worker-error", 0); }
    })().finally(() => { delete this.active; });
  }
  private async reportQueue() {
    const pending = this.store.db.collection(voiceCollection).orderBy("pendingSince");
    const [count, oldest] = await this.io.run("voice-firestore", () => Promise.all([pending.count().get(), pending.limit(1).select("pendingSince").get()]));
    const since = oldest.docs[0]?.get("pendingSince");
    process.stderr.write(JSON.stringify({ operation: "transcription", stage: "queue", pending: count.data().count,
      oldestAgeMs: typeof since === "number" ? Math.max(0, Date.now() - since) : 0, paused: !this.provider }) + "\n");
  }
  async runPass() {
    if (!this.provider || this.stop.signal.aborted) return;
    const queue = await this.io.run("voice-firestore", () => this.store.db.collection(voiceCollection).where("dueAt", "<=", Date.now()).orderBy("dueAt").limit(8).get());
    for (const candidate of queue.docs) {
      if (this.stop.signal.aborted) return;
      await this.process(candidate.ref, this.provider);
    }
  }
  /** Every write, including a late provider result, observes the deletion markers,
   * live installation policy, note identity and current lease in one transaction. */
  private async live(tx: Transaction, job: VoiceJob) {
    const refs = voiceRefs(this.store.db, job.uid, job.contextId, job.itemId);
    const note = refs.parent.collection("items").doc(job.noteId);
    const [context, audio, companion, parentMarker, audioMarker, noteMarker, installation] = await tx.getAll(refs.parent, refs.item, note,
      refs.contextMarker, refs.marker(job.itemId), refs.marker(job.noteId), this.store.db.doc(`users/${job.uid}/devices/${job.deviceId}`));
    const data = audio!.data(), current = companion!.data();
    const matches = current?.deleting === false && current.transcription?.sourceItemId === job.itemId;
    let permitted = false;
    try {
      const device = accessDevice(job.deviceId, installation!.data());
      permitted = device.mode === "all" || context!.data()?.originDeviceId === device.id;
    } catch { /* Removed installation. */ }
    if (!permitted || parentMarker!.exists || audioMarker!.exists || noteMarker!.exists || context!.data()?.deleting !== false ||
      data?.deleting !== false || data.voiceNote !== true || data.ready !== true || data.device.id !== job.deviceId ||
      (companion!.exists ? !matches : job.noteCreated)) {
      if (matches && current.transcription.state === "processing" && !context!.data()?.deleting && !noteMarker!.exists)
        tx.update(note, noteFields(job.itemId, "failed", false, "Transcription stopped because access to the recording changed."));
      tx.update(refs.job, { state: "cancelled", ...terminal() });
      return;
    }
    return { note, current, device: data.device, context: context! };
  }
  private async claim(ref: DocumentReference) {
    return this.transaction(async tx => {
      const current = (await tx.get(ref)).data() as VoiceJob | undefined;
      if (!current || !["queued", "submitting", "polling"].includes(current.state) || (current.dueAt ?? Infinity) > Date.now()) return;
      const live = await this.live(tx, current);
      if (!live) return;
      const stage: Stage = current.providerId ? "poll" : current.tracking ? "reconcile" : "submit";
      const parsed = VoiceDictionarySchema.safeParse(stage === "submit" ? (await tx.get(dictionaryRef(this.store.db, current.uid))).data() ?? emptyDictionary() : emptyDictionary());
      if (!parsed.success) {
        const failed = noteFields(current.itemId, "failed", true, reasons.dictionary);
        if (!live.current) tx.create(live.note, { ...failed, createdAt: FieldValue.serverTimestamp(), deleting: false, ready: true, device: live.device });
        else tx.update(live.note, failed);
        tx.update(ref, { state: "failed", noteCreated: true, reason: "dictionary", retryable: true, ...terminal() });
        return;
      }
      const vocabulary = parsed.data;
      const now = Date.now(), lease = randomUUID();
      const job = { ...current, startedAt: current.startedAt ?? now, lease,
        noteCreated: true, attempts: (current.attempts ?? 0) + 1, dueAt: now + leaseMs,
        state: stage === "poll" ? "polling" as const : "submitting" as const };
      tx.set(ref, { ...job, ...(stage === "submit" && { dictionaryRevision: vocabulary.revision }) });
      const fields = noteFields(job.itemId, "processing", false, processText);
      if (!live.current) tx.create(live.note, { ...fields, createdAt: FieldValue.serverTimestamp(), deleting: false, ready: true, device: live.device });
      else if (live.current.transcription.state !== "processing") tx.update(live.note, fields);
      return { job, stage, vocabulary: vocabulary.entries };
    });
  }
  private async update(ref: DocumentReference, job: VoiceJob, changes: UpdateData<DocumentData>, fields?: ReturnType<typeof noteFields>) {
    return this.transaction(async tx => {
      const current = (await tx.get(ref)).data() as VoiceJob | undefined;
      if (!current || current.lease !== job.lease || !["submitting", "polling"].includes(current.state)) return false;
      const live = await this.live(tx, current);
      if (!live) return false;
      tx.update(ref, changes);
      if (fields) tx.update(live.note, fields);
      const context = live.context.data();
      if (fields?.transcription.state === "completed" && job.createsContext &&
          context?.firstItemId === job.itemId && context.titleState === "fallback" && context.title === defaultVoiceTitle) {
        const firstLine = fields.content.text.trim().split(/\r?\n/, 1)[0]!;
        if (firstLine) tx.update(live.context.ref, { title: Array.from(firstLine).slice(0, 80).join("") });
      }
      return true;
    });
  }
  private async process(ref: DocumentReference, provider: ProviderPort) {
    const claim = await this.claim(ref);
    if (!claim || this.stop.signal.aborted) return;
    const { job, stage, vocabulary } = claim;
    const started = Date.now();
    const soon = { lease: remove(), dueAt: Date.now() + pollDelay(job.attempts) };
    try {
      if (stage === "submit") {
        const file = this.store.bucket.file(voiceObjectPath(job.uid, job.contextId, job.itemId));
        try {
          const [metadata] = await this.io.run("voice-storage", () => file.getMetadata());
          if (metadata.metadata?.voiceUpload !== job.uploadId || metadata.metadata.sha256 !== job.digest || Number(metadata.size) !== job.size)
            throw new ProviderFailure("recording-unavailable");
        } catch { throw new ProviderFailure("recording-unavailable"); }
        // Storage reads can take time. Fence the paid side effect against a
        // deletion, revoked installation or newer worker observed in the meantime.
        const tracking = randomUUID(), submittedAt = Date.now();
        if (this.stop.signal.aborted || !await this.update(ref, job, { tracking, submittedAt, dueAt: submittedAt + leaseMs })) return;
        const id = await provider.submitJob(tracking, vocabulary, file.createReadStream(), job.type, job.size, this.stop.signal);
        await this.update(ref, job, { ...soon, state: "polling", providerId: id, attempts: 0 });
      } else if (stage === "reconcile") {
        const match = await provider.reconcile(job.tracking!, job.submittedAt!, job.cursor, this.stop.signal);
        if (match.id) await this.update(ref, job, { ...soon, state: "polling", providerId: match.id, attempts: 0, cursor: remove() });
        else if (match.cursor && job.attempts < 60) await this.update(ref, job, { ...soon, cursor: match.cursor });
        else if (job.attempts >= 6) throw new ProviderFailure("reconciliation");
        else await this.update(ref, job, { ...soon, cursor: remove() });
      } else if (await provider.pollJob(job.providerId!, this.stop.signal) === "running") {
        if (job.attempts >= 60) throw new ProviderFailure("timeout");
        await this.update(ref, job, soon);
      } else {
        const text = await provider.getTranscript(job.providerId!, this.stop.signal);
        if (await this.update(ref, job, { state: "completed", ...terminal() }, noteFields(job.itemId, "completed", false, text)))
          event("completed", Date.now() - job.startedAt);
      }
      event(stage, Date.now() - started);
    } catch (error) {
      if (this.stop.signal.aborted) return; // the durable lease/fence survives shutdown
      // An unknown write or POST outcome remains fenced. Poll/reconcile can be repeated.
      const reason = error instanceof ProviderFailure ? error.kind : stage === "submit" ? "uncertain" : "unavailable";
      const definitiveSubmissionFailure = (stage === "submit" && ["credentials", "rate-limited", "invalid-audio", "recording-unavailable"].includes(reason)) ||
        (stage === "poll" && ["invalid-audio", "expired"].includes(reason));
      const reset = definitiveSubmissionFailure ? { tracking: remove(), submittedAt: remove(), providerId: remove(), cursor: remove() } : {};
      if (job.attempts < 6 && ["uncertain", "unavailable", "rate-limited", "recording-unavailable"].includes(reason)) {
        await this.update(ref, job, { ...soon, ...reset, state: job.providerId ? "polling" : "submitting" });
        event("retry", Date.now() - started, reason);
      } else {
        const retryable = reason !== "no-speech" && reason !== "too-long";
        const applied = await this.update(ref, job, { ...reset, state: "failed", retryable, reason, ...terminal() },
          noteFields(job.itemId, "failed", retryable, reasons[reason]));
        if (applied) event("failed", Date.now() - job.startedAt, reason);
      }
    }
  }
}
