import { z } from "zod";

export const MAX_VOCABULARY_BYTES = 700 * 1024;
const phrase = z.string().trim().min(1).refine(value =>
  !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
  value.split(/\s+/u).length <= 6 &&
  value.split(/\s+/u).every(word => [...word].length <= 4000), "Use a phrase of up to six words");
export const VoiceWordSchema = z.object({
  content: phrase,
  sounds_like: z.array(phrase).optional(),
}).strict();

export function voiceWordKey(word: string) {
  return word.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export const VoiceDictionarySchema = z.object({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  entries: z.array(VoiceWordSchema).max(20000),
}).strict().refine(value => {
  const keys = value.entries.map(entry => voiceWordKey(entry.content));
  return new Set(keys).size === keys.length &&
    new TextEncoder().encode(JSON.stringify(value)).length <= MAX_VOCABULARY_BYTES;
}, "The dictionary contains equivalent entries or exceeds its storage limit");

export type VoiceDictionary = z.infer<typeof VoiceDictionarySchema>;
