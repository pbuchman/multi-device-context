import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { SpeechmaticsTranscriptionAdapter } from "./speechmatics.js";

// Submit/status/first-alternative cases adapted from the IntexuraOS tests at
// aa1351ab6a512f86d4ba13eea437fa4297a9a404; see the MIT notice in speechmatics.ts.
it("submits private multipart bytes with the owner's vocabulary and Polish enhanced settings", async () => {
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    const form = await new Request(url, init).formData();
    expect(Object.keys(Object.fromEntries(form)).sort()).toEqual(["config", "data_file"]);
    expect(await (form.get("data_file") as File).text()).toBe("synthetic bytes");
    expect(JSON.parse(String(form.get("config")))).toEqual({
      type: "transcription", tracking: { reference: "opaque-reference" },
      transcription_config: { language: "pl", operating_point: "enhanced", additional_vocab: [{ content: "Fikcja" }],
        punctuation_overrides: { sensitivity: 0.35 }, transcript_filtering_config: { remove_disfluencies: true } },
    });
    return Response.json({ id: "job-123" }, { status: 201 });
  });
  const provider = new SpeechmaticsTranscriptionAdapter("test-token", request as typeof fetch);
  expect(await provider.submitJob("opaque-reference", [{ content: "Fikcja" }], Readable.from(["synthetic bytes"]), "audio/webm", 15)).toBe("job-123");
});
it("reads the first alternative and attaches punctuation without including summaries", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ job: { status: "done" } }))
    .mockResolvedValueOnce(Response.json({ results: [{ alternatives: [{ content: "Cześć" }, { content: "wrong" }] },
      { alternatives: [{ content: "świecie" }] }, { type: "punctuation", attaches_to: "previous", alternatives: [{ content: "!" }] }], summary: { content: "private" } }));
  const provider = new SpeechmaticsTranscriptionAdapter("test-token", request);
  expect(await provider.pollJob("job-123")).toBe("done");
  expect(await provider.getTranscript("job-123")).toBe("Cześć świecie!");
});
it("reconciles by the persisted tracking reference and sanitizes ambiguous responses", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ jobs: [{ id: "job-456", config: { tracking: { reference: "expected" } } }] }))
    .mockResolvedValueOnce(new Response("private provider details", { status: 503 }));
  const provider = new SpeechmaticsTranscriptionAdapter("test-token", request);
  expect(await provider.reconcile("expected", Date.now())).toEqual({ id: "job-456" });
  await expect(provider.submitJob("ref", [], Readable.from(["x"]), "audio/ogg", 1)).rejects.toMatchObject({ message: "uncertain" });
});
it.each([[401, "credentials"], [429, "rate-limited"], [422, "invalid-audio"], [500, "uncertain"]])("classifies submit HTTP %s without propagating private upstream data", async (status, category) => {
  const request = vi.fn(async () => new Response("sensitive audio URL and provider details", { status: Number(status) }));
  const provider = new SpeechmaticsTranscriptionAdapter("test-token", request);
  await expect(provider.submitJob("opaque", [], Readable.from(["fixture"]), "audio/mp4", 7)).rejects.toMatchObject({ kind: category, message: category });
});
it("keeps oversized UTF-8 output and silent recordings out of text notes", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ results: [{ alternatives: [{ content: "ż".repeat(131073) }] }] }))
    .mockResolvedValueOnce(Response.json({ results: [] }));
  const provider = new SpeechmaticsTranscriptionAdapter("test-token", request);
  await expect(provider.getTranscript("job-123")).rejects.toMatchObject({ kind: "too-long" });
  await expect(provider.getTranscript("job-123")).rejects.toMatchObject({ kind: "no-speech" });
});
