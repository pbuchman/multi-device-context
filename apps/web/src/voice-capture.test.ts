import { afterEach, describe, expect, it, vi } from "vitest";
import { WebVoiceCapture, type VoiceTarget } from "./voice-capture.js";

const target: VoiceTarget = { contextId: "00000000-0000-4000-8000-000000000001", createsContext: true, device: { id: "00000000-0000-4000-8000-000000000002", name: "Web" } };
function fixture() {
  const stopTrack = vi.fn();
  const recorderOptions = vi.fn();
  class Recorder extends EventTarget {
    constructor(_stream: MediaStream, options: MediaRecorderOptions) { super(); recorderOptions(options); }
    static isTypeSupported = () => true;
    state = "inactive";
    mimeType = "audio/webm;codecs=opus";
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["audio"], { type: this.mimeType }) }));
      this.dispatchEvent(new Event("stop"));
    }
  }
  const save = vi.fn(async () => {});
  const open = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }) as unknown as MediaStream);
  const capture = new WebVoiceCapture(save, { open, Recorder: Recorder as unknown as typeof MediaRecorder });
  return { capture, save, open, stopTrack, recorderOptions };
}

function audioMeterFixture() {
  let amplitude = 0;
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const analyser = {
    fftSize: 0, disconnect: vi.fn(),
    getFloatTimeDomainData: (samples: Float32Array) => {
      for (let index = 0; index < samples.length; index++) samples[index] = index % 2 ? amplitude : -amplitude;
    },
  };
  const close = vi.fn(async () => {});
  const createMediaStreamSource = vi.fn(() => source);
  const createAnalyser = vi.fn(() => analyser);
  vi.stubGlobal("AudioContext", class {
    state = "running";
    createMediaStreamSource = createMediaStreamSource;
    createAnalyser = createAnalyser;
    close = close;
  });
  vi.useFakeTimers();
  return { setAmplitude: (value: number) => { amplitude = value; }, close, source, analyser, createMediaStreamSource, createAnalyser };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("web voice capture", () => {
  it("records past five minutes and saves once at two hours", async () => {
    vi.useFakeTimers();
    const { capture, save, recorderOptions } = fixture();
    await capture.start(target);
    expect(recorderOptions).toHaveBeenCalledWith(expect.objectContaining({ audioBitsPerSecond: 64_000 }));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(capture.state().phase).toBe("recording");
    await vi.advanceTimersByTimeAsync(7_199_000 - 300_000);
    expect(capture.state().phase).toBe("recording");
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await capture.settle();
    expect(capture.state()).toMatchObject({ phase: "idle", notice: expect.stringContaining("two-hour recording limit") });
    expect(save).toHaveBeenCalledOnce();
  });

  it("keeps the original chat and audio bytes through a failed durable save", async () => {
    const { capture, save, stopTrack } = fixture();
    save.mockRejectedValueOnce(new Error("quota"));
    await capture.start(target);
    const id = capture.state().itemId;
    expect(capture.state().phase).toBe("recording");
    await capture.stop();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(capture.state()).toMatchObject({ phase: "failed", itemId: id });
    await capture.retrySave();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ itemId: id, contextId: target.contextId, voiceNote: true,
      content: { kind: "attachment", name: "Voice note.webm", contentType: "audio/webm", size: 5 }, bytes: Uint8Array.from([97, 117, 100, 105, 111]) }));
    expect(capture.state()).toEqual({ phase: "idle" });
  });

  it("includes only the time spent recording in the durable draft", async () => {
    vi.useFakeTimers();
    const { capture, save } = fixture();
    await capture.start(target);
    await vi.advanceTimersByTimeAsync(9305);
    await capture.stop();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 9305 }));
  });

  it("rejects stale cancellation and lets an in-progress save finish", async () => {
    const { capture, save, stopTrack } = fixture();
    await capture.start(target);
    const identity = { contextId: target.contextId, itemId: capture.state().itemId! };
    expect(capture.cancel({ ...identity, itemId: crypto.randomUUID() })).toBe(false);
    expect(capture.cancel({ ...identity, contextId: crypto.randomUUID() })).toBe(false);
    expect(capture.state().phase).toBe("recording");
    expect(stopTrack).not.toHaveBeenCalled();

    const stopping = capture.stop();
    expect(capture.state().phase).toBe("saving");
    expect(capture.cancel(identity)).toBe(false);
    await stopping;
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(identity));
  });

  it("releases a microphone permission result arriving after the account loses access", async () => {
    const { capture, save, open, stopTrack } = fixture();
    let grant!: (stream: MediaStream) => void;
    open.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
    const starting = capture.start(target);
    expect(capture.state().phase).toBe("starting");
    capture.discard();
    grant({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);
    await starting;
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(capture.state().phase).toBe("idle");
  });

  it("samples real microphone levels without changing capture state and releases the analyser at stop", async () => {
    const meter = audioMeterFixture();
    const { capture, open, save } = fixture();
    const updateCapture = vi.fn();
    const level = vi.fn<(value: number) => void>();
    capture.subscribe(updateCapture);
    await capture.start(target);
    capture.subscribeLevel(capture.state().itemId!, level);
    expect(meter.createMediaStreamSource).toHaveBeenCalledWith(await open.mock.results[0]!.value);
    updateCapture.mockClear();
    await vi.advanceTimersByTimeAsync(100);
    expect(level).toHaveBeenLastCalledWith(0);
    meter.setAmplitude(0.06);
    await vi.advanceTimersByTimeAsync(100);
    const quiet = level.mock.lastCall![0];
    expect(quiet).toBeGreaterThan(0);
    meter.setAmplitude(0.2);
    await vi.advanceTimersByTimeAsync(100);
    expect(level.mock.lastCall![0]).toBeGreaterThan(quiet);
    expect(level.mock.lastCall![0]).toBeLessThanOrEqual(1);
    expect(updateCapture).not.toHaveBeenCalled();
    await capture.stop();
    expect(meter.source.disconnect).toHaveBeenCalledOnce();
    expect(meter.analyser.disconnect).toHaveBeenCalledOnce();
    expect(meter.close).toHaveBeenCalledOnce();
    const reads = level.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(level).toHaveBeenCalledTimes(reads);
    expect(save).toHaveBeenCalledOnce();
  });

  it("closes a partially initialized analyser without interrupting recording", async () => {
    const meter = audioMeterFixture();
    const { capture, save } = fixture();
    meter.source.connect.mockImplementationOnce(() => { throw new Error("Meter unavailable"); });
    await capture.start(target);
    const level = vi.fn();
    capture.subscribeLevel(capture.state().itemId!, level);
    await vi.advanceTimersByTimeAsync(200);
    expect(level).not.toHaveBeenCalled();
    expect(meter.source.disconnect).toHaveBeenCalledOnce();
    expect(meter.analyser.disconnect).toHaveBeenCalledOnce();
    expect(meter.close).toHaveBeenCalledOnce();
    await capture.stop();
    expect(save).toHaveBeenCalledOnce();
  });
});
