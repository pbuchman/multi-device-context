import { MAX_ATTACHMENT_BYTES, type Device, type Id } from "@mdc/contracts";
import type { ItemIdentity, ShareDraft } from "./model.js";

export const VOICE_LIMIT_SECONDS = 2 * 60 * 60;
const formats = [
  ["audio/webm;codecs=opus", "audio/webm", "webm"],
  ["audio/mp4", "audio/mp4", "m4a"],
  ["audio/ogg;codecs=opus", "audio/ogg", "ogg"],
] as const;

export type VoiceTarget = { contextId: Id; createsContext: boolean; device: Device; title?: string; originDeviceId?: Id };
export type CaptureState = {
  phase: "idle" | "starting" | "recording" | "saving" | "failed";
  itemId?: Id;
  contextId?: Id;
  createsContext?: boolean;
  createdAt?: number;
  error?: string;
  notice?: string;
};
export type SubscribeVoiceLevel = (itemId: Id, receive: (level: number) => void) => (() => void) | undefined;
type Media = { open(): Promise<MediaStream>; Recorder: typeof MediaRecorder };
type Recording = {
  target: VoiceTarget;
  itemId: Id;
  createdAt: number;
  stream?: MediaStream;
  recorder?: MediaRecorder;
  timer?: ReturnType<typeof setTimeout>;
  stopMeter?: () => void;
  draft?: ShareDraft;
  atLimit?: boolean;
  startedAt?: number;
  stoppedAt?: number;
};

function defaultMedia(): Media | undefined {
  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return undefined;
  return { Recorder: MediaRecorder, open: () => navigator.mediaDevices.getUserMedia({ audio: true, video: false }) };
}
function startError(cause: unknown) {
  const name = cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "Allow microphone access in this app or site’s permissions, then try again.";
  if (name === "NotFoundError" || name === "NotReadableError") return "The microphone is unavailable. Check your audio input and try again.";
  return "Could not start recording. Check your microphone and try again.";
}
function release(recording: Recording) {
  clearTimeout(recording.timer);
  recording.stopMeter?.();
  delete recording.stopMeter;
  for (const track of recording.stream?.getTracks() ?? []) track.stop();
  delete recording.stream;
}

/** Read the recorder's existing stream without routing microphone audio to the speakers. */
function observeStreamLevel(stream: MediaStream, receive: (level: number) => void) {
  if (typeof AudioContext === "undefined") return;
  let context: AudioContext;
  try { context = new AudioContext(); } catch { return; }
  let source: MediaStreamAudioSourceNode | undefined;
  let analyser: AnalyserNode | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(interval);
    source?.disconnect();
    analyser?.disconnect();
    if (context.state !== "closed") void context.close().catch(() => {});
  };
  try {
    source = context.createMediaStreamSource(stream);
    const meter = context.createAnalyser();
    analyser = meter;
    meter.fftSize = 1024;
    source.connect(meter);
    const samples = new Float32Array(meter.fftSize);
    const sample = () => {
      if (context.state !== "running") return;
      meter.getFloatTimeDomainData(samples);
      let sumOfSquares = 0;
      for (const value of samples) sumOfSquares += value * value;
      const rms = Math.sqrt(sumOfSquares / samples.length);
      const noiseFloor = 0.008;
      const levelRange = 0.2;
      receive(Math.max(0, Math.min(1, (rms - noiseFloor) / levelRange)));
    };
    if (context.state === "suspended") void context.resume().catch(close);
    interval = setInterval(sample, 80);
    return close;
  } catch { close(); return undefined; }
}

/** A browser recording binds permanently to the outbox and target supplied at start. */
export class WebVoiceCapture {
  readonly #listeners = new Set<() => void>();
  #state: CaptureState = { phase: "idle" };
  #take: Recording | undefined;
  #saving: Promise<void> | undefined;

  constructor(private readonly save: (draft: ShareDraft) => Promise<void>, private readonly media = defaultMedia()) {}

  state = () => this.#state;
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  subscribeLevel: SubscribeVoiceLevel = (itemId, receive) => {
    const take = this.#take;
    if (!take?.stream || take.itemId !== itemId || this.#state.phase !== "recording") return;
    take.stopMeter?.();
    const stop = observeStreamLevel(take.stream, receive);
    if (!stop) return;
    take.stopMeter = stop;
    return () => { stop(); if (take.stopMeter === stop) delete take.stopMeter; };
  };
  settle = () => this.#state.phase === "saving" ? this.#saving ?? Promise.resolve() : Promise.resolve();
  #set(state: CaptureState) { this.#state = state; for (const listener of this.#listeners) listener(); }

  async start(target: VoiceTarget) {
    if (this.#take) return;
    const media = this.media;
    const format = media && formats.find(([mime]) => media.Recorder.isTypeSupported(mime));
    if (!media || !format) { this.#set({ phase: "idle", error: "Recording is unavailable in this app or browser." }); return; }
    const take: Recording = { target: { ...target, device: { ...target.device } }, itemId: crypto.randomUUID(), createdAt: Date.now() };
    this.#take = take;
    this.#set({ phase: "starting", itemId: take.itemId, contextId: take.target.contextId, createsContext: take.target.createsContext, createdAt: take.createdAt });
    try {
      take.stream = await media.open();
      if (this.#take !== take) { release(take); return; }
      const [mime, contentType, extension] = format;
      const recorder = new media.Recorder(take.stream, { mimeType: mime, audioBitsPerSecond: 64_000 });
      take.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.addEventListener("dataavailable", event => { if (this.#take === take && event.data.size) chunks.push(event.data); });
      let finish!: () => void;
      const finished = new Promise<void>(resolve => { finish = resolve; });
      recorder.addEventListener("stop", () => {
        take.stoppedAt ??= performance.now();
        release(take);
        if (this.#take === take && this.#state.phase === "recording") {
          this.#set({ ...this.#state, phase: "saving" });
          this.#saving = finished;
        }
        void this.#finalize(take, chunks, contentType, extension).finally(finish);
      }, { once: true });
      recorder.addEventListener("error", () => {
        if (this.#take !== take) return;
        this.discard(); this.#set({ phase: "idle", error: "The microphone stopped. Try recording again." });
        finish();
      }, { once: true });
      recorder.start();
      take.startedAt = performance.now();
      take.createdAt = Date.now();
      take.timer = setTimeout(() => { take.atLimit = true; void this.stop(); }, VOICE_LIMIT_SECONDS * 1000);
      this.#set({ phase: "recording", itemId: take.itemId, contextId: take.target.contextId, createsContext: take.target.createsContext, createdAt: take.createdAt });
      this.#saving = finished;
    } catch (cause) {
      if (this.#take !== take) return;
      this.discard(); this.#set({ phase: "idle", error: startError(cause) });
    }
  }

  async stop() {
    const take = this.#take;
    if (!take?.recorder || this.#state.phase !== "recording") return;
    this.#set({ ...this.#state, phase: "saving" });
    take.stoppedAt = performance.now();
    if (take.recorder.state !== "inactive") {
      try { take.recorder.stop(); }
      catch {
        this.discard(); this.#set({ phase: "idle", error: "Could not finish the recording. Try again." }); return;
      }
    }
    release(take);
    await this.settle();
  }

  async #finalize(take: Recording, chunks: Blob[], contentType: string, extension: string) {
    if (this.#take !== take) return;
    try {
      const blob = new Blob(chunks, { type: contentType });
      if (!blob.size || blob.size > MAX_ATTACHMENT_BYTES) throw new Error("Invalid recording size");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (this.#take !== take) return;
      take.draft = { contextId: take.target.contextId, device: take.target.device, createsContext: take.target.createsContext, itemId: take.itemId, title: take.target.title ?? "Voice note", voiceNote: true,
        ...(take.stoppedAt !== undefined && take.startedAt !== undefined ? { durationMs: Math.max(1, Math.round(take.stoppedAt - take.startedAt)) } : {}),
        capturedAt: take.createdAt, content: { kind: "attachment", name: `Voice note.${extension}`, contentType, size: bytes.byteLength }, bytes };
      await this.#persist(take);
    } catch {
      if (this.#take !== take) return;
      this.discard(); this.#set({ phase: "idle", error: "No audio could be saved. Try recording again." });
    }
  }

  async #persist(take: Recording) {
    try {
      await this.save(take.draft!);
      if (this.#take !== take) return;
      this.#take = undefined;
      this.#set(take.atLimit ? { phase: "idle", notice: "The two-hour recording limit was reached." } : { phase: "idle" });
    } catch {
      if (this.#take === take) this.#set({ phase: "failed", itemId: take.itemId, contextId: take.target.contextId, createsContext: take.target.createsContext, error: "Could not save this recording on this device. Keep this app open and retry." });
    }
  }

  retrySave() {
    const take = this.#take;
    if (!take?.draft || this.#state.phase !== "failed") return Promise.resolve();
    this.#set({ phase: "saving", itemId: take.itemId, contextId: take.target.contextId, createsContext: take.target.createsContext });
    this.#saving = this.#persist(take);
    return this.#saving;
  }

  cancel({ contextId, itemId }: ItemIdentity): boolean {
    const take = this.#take;
    if (this.#state.phase !== "recording" || take?.recorder?.state !== "recording"
      || take.itemId !== itemId || take.target.contextId !== contextId) return false;
    this.discard();
    return true;
  }

  /** Release capture authority. A previously committed outbox entry stays durable. */
  discard() {
    const take = this.#take;
    this.#take = undefined;
    this.#saving = undefined;
    if (take) {
      if (take.recorder?.state === "recording") { try { take.recorder.stop(); } catch { /* release all tracks below */ } }
      release(take);
    }
    this.#set({ phase: "idle" });
  }
}
