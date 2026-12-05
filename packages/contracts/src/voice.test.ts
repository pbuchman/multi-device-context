import { describe, expect, it } from "vitest";
import { MAX_TEXT_BYTES, VoiceTranscriptionSchema } from "./index.js";

describe("VoiceTranscriptionSchema", () => {
  it("accepts the four inline states and preserves the transcript verbatim", () => {
    const values = [
      { state: "queued" },
      { state: "processing" },
      { state: "completed", text: "First line\nSecond line." },
      { state: "failed", error: "Service unavailable.", retryable: true },
    ];
    expect(values.map(value => VoiceTranscriptionSchema.parse(value))).toEqual(values);
  });

  it("rejects extra fields, incomplete states and transcripts over the UTF-8 limit", () => {
    for (const value of [
      { state: "queued", retryable: false },
      { state: "processing", text: "old text" },
      { state: "completed", sourceItemId: "old item", text: "Speech" },
      { state: "completed", text: "" },
      { state: "completed", text: "ż".repeat(MAX_TEXT_BYTES / 2 + 1) },
      { state: "failed", error: "Try again" },
    ]) expect(VoiceTranscriptionSchema.safeParse(value).success).toBe(false);
    expect(VoiceTranscriptionSchema.safeParse({ state: "completed", text: "ż".repeat(MAX_TEXT_BYTES / 2) }).success).toBe(true);
  });
});
