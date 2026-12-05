import { describe, it, expect } from "vitest";
import { onlyAudio, trustedMicrophoneFrame } from "./microphone.js";
const origin = "https://mdc.example.test";
describe("desktop microphone", () => {
  it("allows only the trusted top-level application page", () => {
    const frame = { isMainFrame: true, requestingUrl: origin + "/context/abc", securityOrigin: origin };
    expect(trustedMicrophoneFrame(frame, origin)).toBe(true);
    expect(trustedMicrophoneFrame({ ...frame, securityOrigin: origin + "/" }, origin)).toBe(true);
    expect(trustedMicrophoneFrame({ ...frame, securityOrigin: origin + "/other" }, origin)).toBe(false);
    for (const change of [{isMainFrame: false}, {requestingUrl: "file:///recovery.html"}, {securityOrigin: origin + ".evil"}, {requestingUrl: origin + ".evil"}]) {
      expect(trustedMicrophoneFrame({...frame, ...change}, origin)).toBe(false);
    }
  });
  it("rejects video, screen capture, and unspecified media", () => {
    expect(onlyAudio(["audio"])).toBe(true);
    for (const types of [undefined, [], ["video"], ["audio", "video"]]) expect(onlyAudio(types)).toBe(false);
  });
});
