/*!
 * Adapted from IntexuraOS workers/transcription/src/providers/speechmatics/adapter.ts
 * and workers/transcription/src/polling.ts at aa1351ab6a512f86d4ba13eea437fa4297a9a404.
 * MIT License
 *
 * Copyright (c) 2025 Piotr Buchman
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 */
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { MAX_TEXT_BYTES, type VoiceDictionary } from "@mdc/contracts";
import { voiceFormats } from "./voice-data.js";

const endpoint = "https://eu1.asr.api.speechmatics.com/v2/jobs";
const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
export type Failure = "uncertain" | "unavailable" | "rate-limited" | "credentials" | "invalid-audio" | "expired" | "no-speech" | "too-long" | "timeout" | "reconciliation" | "recording-unavailable" | "dictionary";
export class ProviderFailure extends Error { constructor(readonly kind: Failure) { super(kind); } }
type JsonV2Result = { type?: string; attaches_to?: string; alternatives?: { content?: string }[] };
type JobDetails = { id?: string; status?: string; created_at?: string; config?: { tracking?: { reference?: unknown } } };
type ProviderResponse = { id?: string; job?: JobDetails; jobs?: JobDetails[]; results?: JsonV2Result[] };
export type ProviderPort = Pick<SpeechmaticsTranscriptionAdapter, "submitJob" | "pollJob" | "getTranscript" | "reconcile">;
export const pollDelay = (attempt: number) => Math.min(30_000, Math.round(2000 * 1.5 ** Math.max(0, attempt - 1)));

export class SpeechmaticsTranscriptionAdapter {
  constructor(private key: string, private request: typeof fetch = fetch) {}
  private async json(url: string, options: RequestInit, maxBytes: number, stop?: AbortSignal): Promise<ProviderResponse> {
    const submit = options.method === "POST";
    const timeout = AbortSignal.timeout(submit ? 60_000 : 25_000);
    try {
      const response = await this.request(url, { ...options, redirect: "error", cache: "no-store",
        signal: stop ? AbortSignal.any([stop, timeout]) : timeout,
        headers: { authorization: `Bearer ${this.key}`, ...options.headers } });
      if (!response.ok) {
        await response.body?.cancel();
        const category = response.status === 401 || response.status === 403 ? "credentials" : response.status === 429 ? "rate-limited"
          : !submit && response.status === 404 ? "expired" : submit && [400, 413, 415, 422].includes(response.status) ? "invalid-audio"
          : submit ? "uncertain" : "unavailable";
        throw new ProviderFailure(category);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new ProviderFailure(submit ? "uncertain" : "unavailable");
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > maxBytes) { await reader.cancel(); throw new ProviderFailure(submit ? "uncertain" : maxBytes >= 32 * 1024 * 1024 ? "too-long" : "unavailable"); }
        chunks.push(Buffer.from(part.value));
      }
      const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new ProviderFailure(submit ? "uncertain" : "unavailable");
      return data as ProviderResponse;
    } catch (error) {
      if (error instanceof ProviderFailure) throw error;
      throw new ProviderFailure(submit ? "uncertain" : "unavailable");
    }
  }
  async submitJob(reference: string, vocabulary: VoiceDictionary["entries"], audio: Readable, type: string, size: number, stop?: AbortSignal) {
    const config = {
      type: "transcription", tracking: { reference },
      transcription_config: { language: "pl", operating_point: "enhanced", additional_vocab: vocabulary,
        punctuation_overrides: { sensitivity: 0.35 }, transcript_filtering_config: { remove_disfluencies: true } },
    };
    const boundary = "mdc-" + randomUUID();
    const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="config"\r\n\r\n${JSON.stringify(config)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="data_file"; filename="recording.${voiceFormats[type]}"\r\nContent-Type: ${type}\r\n\r\n`);
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Readable.from((async function* () {
      yield prefix;
      for await (const chunk of audio) yield chunk;
      yield suffix;
    })());
    try {
      const result = await this.json(endpoint, { method: "POST", duplex: "half", body, headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(size + prefix.length + suffix.length),
      } } as unknown as RequestInit, 64 * 1024, stop);
      if (!validId(result.id)) throw new ProviderFailure("uncertain");
      return result.id;
    } finally { body.destroy(); audio.destroy(); }
  }
  async pollJob(jobId: string, stop?: AbortSignal) {
    const result = await this.json(`${endpoint}/${encodeURIComponent(jobId)}`, {}, 2 * 1024 * 1024, stop);
    const status = result.job?.status;
    if (status === "done") return "done";
    if (status === "rejected") throw new ProviderFailure("invalid-audio");
    if (status === "deleted" || status === "expired") throw new ProviderFailure("expired");
    if (typeof status !== "string") throw new ProviderFailure("unavailable");
    return "running";
  }
  async getTranscript(jobId: string, stop?: AbortSignal) {
    const result = await this.json(`${endpoint}/${encodeURIComponent(jobId)}/transcript?format=json-v2`, {}, 32 * 1024 * 1024, stop);
    if (!Array.isArray(result.results)) throw new ProviderFailure("unavailable");
    let text = "", joinsNext = false;
    for (const item of result.results) {
      const word = item?.alternatives?.[0]?.content;
      if (typeof word !== "string" || !word.trim()) continue;
      const joinsPrevious = item.attaches_to === "previous" || item.attaches_to === "both" || (item.type === "punctuation" && !item.attaches_to);
      if (text && !joinsNext && !joinsPrevious) text += " ";
      text += word.trim();
      joinsNext = item.attaches_to === "next" || item.attaches_to === "both";
    }
    if (!text) throw new ProviderFailure("no-speech");
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new ProviderFailure("too-long");
    return text;
  }
  /** One bounded page per lease. A missing match never authorizes another POST. */
  async reconcile(reference: string, submittedAt: number, cursor?: string, stop?: AbortSignal): Promise<{ id?: string; cursor?: string }> {
    const query = new URLSearchParams({ limit: "20", created_before: cursor ?? new Date(submittedAt + 5 * 60_000).toISOString() });
    const data = await this.json(`${endpoint}?${query}`, {}, 24 * 1024 * 1024, stop);
    if (!Array.isArray(data.jobs)) throw new ProviderFailure("unavailable");
    const match = data.jobs.find(job => job.config?.tracking?.reference === reference && validId(job.id));
    if (match?.id) return { id: match.id };
    const last = data.jobs.at(-1)?.created_at;
    if (data.jobs.length === 20 && last && last !== cursor && Date.parse(last) >= submittedAt - 5 * 60_000) return { cursor: last };
    return {};
  }
}
