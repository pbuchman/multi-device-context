import { createHash } from "node:crypto";
import { attachmentPath, type VoiceDictionary } from "@mdc/contracts";
import type { Firestore, Transaction, DocumentData } from "firebase-admin/firestore";

export const voiceFormats: Record<string, string> = { "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav" };
export type VoiceJob = {
  uid: string; contextId: string; itemId: string; deviceId: string;
  iosWorkspaceEpoch?: string;
  durationMs?: number;
  type: string; size: number; digest: string; createsContext: boolean; uploadId: string;
  state: "uploading" | "discarding" | "queued" | "submitting" | "polling" | "completed" | "failed" | "cancelled";
  retryable?: boolean; attempts?: number; startedAt?: number; lease?: string;
  tracking?: string; providerId?: string; dueAt?: number; pendingSince?: number;
  recoverAt?: number; submittedAt?: number; cursor?: string;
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

/** An unaccepted upload keeps its job so recovery can discard the staged object. */
export function cancelVoiceItem(db: Firestore, tx: Transaction, uid: string, contextId: string, itemId: string, item: DocumentData | undefined) {
  if (item?.voiceNote === true) tx.delete(voiceRefs(db, uid, contextId, itemId).job);
}
