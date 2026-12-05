import { describe, expect, it, vi } from "vitest";
import { WebVoiceCapture, type VoiceTarget } from "./voice-capture.js";

const target: VoiceTarget = { contextId: "00000000-0000-4000-8000-000000000001", createsContext: true, device: { id: "00000000-0000-4000-8000-000000000002", name: "Web" } };
function fixture() {
  const stopTrack = vi.fn();
  class Recorder extends EventTarget {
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
  return { capture, save, open, stopTrack };
}

describe("web voice capture", () => {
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
    expect(capture.state()).toMatchObject({ phase: "idle", notice: "Voice note saved on this device." });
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
});
