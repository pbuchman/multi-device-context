import { createHash } from "node:crypto";
import { attachmentPath, type VoiceDictionary } from "@mdc/contracts";
import { FieldValue, type Firestore, type Transaction, type DocumentData } from "firebase-admin/firestore";

export const voiceFormats: Record<string, string> = { "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav" };
export type VoiceJob = {
  uid: string; contextId: string; itemId: string; deviceId: string; noteId: string;
  type: string; size: number; digest: string; createsContext: boolean; uploadId: string;
  state: "uploading" | "discarding" | "queued" | "submitting" | "polling" | "completed" | "failed" | "cancelled";
  retryable?: boolean; attempts?: number; startedAt?: number; lease?: string;
  tracking?: string; providerId?: string; dueAt?: number; pendingSince?: number;
  recoverAt?: number; noteCreated?: boolean; submittedAt?: number; cursor?: string;
};
export const voiceCollection = "internalVoiceJobs";
export const dictionaryRef = (db: Firestore, uid: string) => db.collection("internalVoiceDictionaries").doc(uid);
export const emptyDictionary = (): VoiceDictionary => ({ revision: 0, entries: [] });
export function voiceRefs(db: Firestore, uid: string, contextId: string, itemId: string) {
  const parent = db.doc(`users/${uid}/contexts/${contextId}`);
  const item = parent.collection("items").doc(itemId);
  const marker = (id: string) => db.doc(`users/${uid}/deletedItems/${contextId}_${id}`);
  const key = createHash("sha256").update(JSON.stringify([uid, contextId, itemId])).digest("hex");
  return { parent, item, marker, contextMarker: db.doc(`users/${uid}/deletedContexts/${contextId}`), job: db.collection(voiceCollection).doc(key) };
}
// The voice-specific leaf keeps an interrupted voice upload separate from an
// ordinary attachment that another client might create concurrently at this ID.
export const voiceObjectPath = (uid: string, contextId: string, itemId: string) =>
  attachmentPath(uid, contextId, itemId).replace(/\/original$/, "/recording");
export const defaultVoiceTitle = "Voice note";
export const processText = "Transcribing voice note…";
export const noteFields = (sourceItemId: string, state: "processing" | "completed" | "failed", retryable: boolean, text: string) =>
  ({ content: { kind: "text", text }, transcription: { sourceItemId, state, retryable } });

/** Called inside the same transaction that tombstones an item. Already completed
 * text has its own lifecycle, and a deleted companion must never be recreated. */
export async function cancelVoiceItem(db: Firestore, tx: Transaction, uid: string, contextId: string, itemId: string, item: DocumentData | undefined) {
  const source = item?.voiceNote === true ? itemId : item?.transcription?.sourceItemId;
  if (typeof source !== "string") return;
  const refs = voiceRefs(db, uid, contextId, source);
  const job = (await tx.get(refs.job)).data() as VoiceJob | undefined;
  if (!job) return;
  if (source !== itemId) {
    if (job.noteId === itemId) tx.update(refs.job, { state: "cancelled", dueAt: FieldValue.delete(), pendingSince: FieldValue.delete(), lease: FieldValue.delete() });
    return;
  }
  const note = refs.parent.collection("items").doc(job.noteId);
  const companion = (await tx.get(note)).data();
  if (companion?.deleting === false && companion.transcription?.sourceItemId === itemId && companion.transcription.state !== "completed")
    tx.update(note, noteFields(itemId, "failed", false, "Transcription stopped because the original recording was deleted."));
  tx.delete(refs.job);
}
