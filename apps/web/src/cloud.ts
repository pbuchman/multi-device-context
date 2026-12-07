import { apiUrl } from "./api.js";
import { liveDocumentQuery } from "./queries.js";
import { ContextOriginsRequestSchema, ContextOriginsResponseSchema, type ContextOrigin, ContentSchema, DeviceSchema, AccessDeviceSchema, type AccessDevice, type Content, type Device, type Id, type AgentKeyInfo, IdSchema, VoiceTranscriptionSchema, VoiceDictionarySchema, type VoiceDictionary } from "@mdc/contracts";
import type { FirebaseApp } from "firebase/app";
import {
  collection,
  disableNetwork,
  doc,
  enableNetwork,
  getDocsFromServer,
  initializeFirestore,
  onSnapshot,
  memoryLocalCache,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Firestore,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from "firebase/firestore";

import type { ContextRecord, ItemRecord } from "./model.js";
import { PublishFailure, type QueuedShare } from "./outbox.js";

type ExistingItem = { content: Content; device: Device; ready: boolean };
export type CloudWritePort = {
  findContext(contextId: Id): Promise<{ id: Id; originDeviceId?: Id } | undefined>;
  findItem(contextId: Id, itemId: Id): Promise<ExistingItem | undefined>;
  createInitial(record: QueuedShare): Promise<void>;
  append(record: QueuedShare): Promise<void>;
  completeAttachment(record: QueuedShare): Promise<"complete" | "missing">;
  upload(record: QueuedShare, bytes: Uint8Array): Promise<void>;
};

export type CloudSnapshot<T> = {
  records: T[];
  fromCache: boolean;
  hasPendingWrites: boolean;
};

function immutableEqual(record: QueuedShare, existing: ExistingItem): boolean {
  return JSON.stringify(existing.content) === JSON.stringify(record.content)
    && JSON.stringify(existing.device) === JSON.stringify(record.device);
}

export function cloudFailure(error: unknown): PublishFailure {
  if (error instanceof PublishFailure) return error;
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "";
  const rejected = ["unauthenticated", "permission-denied", "unauthorized", "quota-exceeded", "resource-exhausted"]
    .some((label) => code === label || code.endsWith(`/${label}`));
  if (rejected) {
    const authentication = code.includes("unauthenticated") || code.includes("unauthorized");
    return new PublishFailure(authentication ? "Sign in again to continue sharing" : "This share needs your attention before retrying", false, 0, { category: authentication ? "auth" : "access" });
  }
  const message = error instanceof Error && error.message ? error.message : "Cloud service is temporarily unavailable";
  return new PublishFailure(message, true, 0, { category: error instanceof TypeError || code.includes("network") ? "network" : "server" });
}

export async function publishQueuedShare(record: QueuedShare, port: CloudWritePort): Promise<void> {
  let context = await port.findContext(record.contextId);
  let item: ExistingItem | undefined;
  if (!context) {
    if (!record.createsContext) throw new PublishFailure("This context was deleted on another device", false);
    try {
      await port.createInitial(record);
    } catch (error) {
      // A native upload can create the same chat between the lookup and the first text batch.
      if ((error as { code?: string } | null)?.code !== "permission-denied") throw error;
      context = await port.findContext(record.contextId);
      if (context?.originDeviceId !== record.device.id) throw error;
    }
  }
  if (context) {
    item = await port.findItem(record.contextId, record.itemId);
    if (item && !immutableEqual(record, item)) {
      throw new PublishFailure("A different item already uses this identifier", false);
    }
    if (!item) await port.append(record);
  }
  if (record.content.kind !== "attachment") return;
  if (!record.bytes || record.bytes.byteLength !== record.content.size) {
    throw new PublishFailure("Attachment bytes are missing or changed", false);
  }
  if (item?.ready) return;
  if (await port.completeAttachment(record) === "complete") return;
  try {
    await port.upload(record, record.bytes);
  } catch (uploadError) {
    if (await port.completeAttachment(record) === "complete") return;
    throw uploadError;
  }
  if (await port.completeAttachment(record) !== "complete") {
    throw new PublishFailure("The uploaded file could not be finalized", true);
  }
}

export async function isDeletedContextError(error: { code?: string }, contextStillExists: () => Promise<boolean>): Promise<boolean> {
  if (error.code !== "permission-denied") return false;
  // Deleting a parent revokes item-listener access before the parent snapshot
  // necessarily arrives. Suppress only a deletion confirmed by an authorized
  // server read; genuine permission/auth/network failures still reach the UI.
  try { return !await contextStillExists(); } catch { return false; }
}

function timestampMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") {
    return value.toMillis();
  }
  return Date.now();
}

function pinTimestampMillis(value: unknown): number | null {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") {
    const millis = value.toMillis();
    return typeof millis === "number" && Number.isFinite(millis) ? millis : null;
  }
  return null;
}

function contextFromDocument(document: QueryDocumentSnapshot<DocumentData>): ContextRecord | undefined {
  const data = document.data();
  if (typeof data.title !== "string") return undefined;
  return {
    id: document.id as Id,
    title: data.title,
    ...(typeof data.originDeviceId === "string" ? { originDeviceId: data.originDeviceId } : {}),
    ...(typeof data.ready === "boolean" ? { ready: data.ready } : {}),
    createdAt: timestampMillis(data.createdAt),
    updatedAt: timestampMillis(data.updatedAt),
    pinnedAt: pinTimestampMillis(data.pinnedAt),
    syncState: document.metadata.hasPendingWrites ? "pending" : document.metadata.fromCache ? "cached" : "synced",
  };
}

function itemFromDocument(contextId: Id, document: QueryDocumentSnapshot<DocumentData>): ItemRecord | undefined {
  const data = document.data();
  const content = ContentSchema.safeParse(data.content);
  const device = DeviceSchema.safeParse(data.device);
  if (!content.success || !device.success || typeof data.ready !== "boolean") return undefined;
  const voiceNote = data.voiceNote === true && content.data.kind === "attachment" && content.data.contentType.startsWith("audio/");
  const transcription = voiceNote ? VoiceTranscriptionSchema.safeParse(data.transcription) : undefined;
  return {
    id: document.id as Id,
    contextId,
    ...(voiceNote ? { voiceNote: true } : {}),
    ...(voiceNote && Number.isSafeInteger(data.durationMs) && data.durationMs > 0 ? { durationMs: data.durationMs as number } : {}),
    ...(transcription?.success ? { transcription: transcription.data } : {}),
    content: content.data.kind === "attachment" ? { ...content.data, contentType: content.data.contentType.toLowerCase() } : content.data,
    device: device.data,
    createdAt: timestampMillis(data.createdAt),
    ready: data.ready,
    syncState: document.metadata.hasPendingWrites ? "pending" : document.metadata.fromCache ? "cached" : "synced",
  };
}

function sorted<T extends { id: Id; createdAt: number }>(records: T[], descending: boolean): T[] {
  return records.sort((left, right) =>
    (descending ? right.createdAt - left.createdAt : left.createdAt - right.createdAt)
      || left.id.localeCompare(right.id));
}

export class FirebaseCloud {
  readonly #firestore: Firestore;
  #active = true;
  readonly #http = new AbortController();
  readonly #listeners = new Set<Unsubscribe>();
  readonly #confirmedPins = new Map<Id, number | null>();
  #networkEnabled = true;
  #networkTransition: Promise<void> = Promise.resolve();
  confirmOwnContexts?: (ids: Id[]) => Promise<void>;

  constructor(
    app: FirebaseApp,
    readonly uid: string,
    private readonly accessToken: () => Promise<string>,
    readonly device: AccessDevice,
  ) {
    this.#firestore = initializeFirestore(app, {
      localCache: memoryLocalCache(),
    });

  }

  invalidate(): void { this.#active = false; this.#http.abort(); for (const stop of this.#listeners) stop(); this.#listeners.clear(); }
  #current(): void { if (!this.#active) throw new Error("Device access changed. Refresh to continue."); }
  #scope() { return this.device.mode === "own" ? [where("originDeviceId", "==", this.device.id)] : []; }
  #contexts(id?: Id) {
    this.#current();
    const contexts = collection(this.#firestore, `users/${this.uid}/contexts`);
    return id ? query(liveDocumentQuery(contexts, id), ...this.#scope()) : query(contexts, where("deleting", "==", false), ...this.#scope());
  }
  #markers(name: "deletedContexts" | "deletedItems") { this.#current(); return query(collection(this.#firestore, `users/${this.uid}/${name}`), ...this.#scope()); }
  async getContextOrigins(contextIds: Id[]): Promise<ContextOrigin[]> {
    const body = ContextOriginsRequestSchema.parse({ contextIds });
    const response = await this.#api("/api/context-origins", "POST", body);
    return ContextOriginsResponseSchema.parse(await response.json()).records;
  }
  async refreshDevice(): Promise<AccessDevice> { return AccessDeviceSchema.parse(await (await this.#api("/api/device", "GET")).json()); }
  async renameDevice(name: string): Promise<AccessDevice> { return AccessDeviceSchema.parse(await (await this.#api("/api/device", "PATCH", { name })).json()); }
  subscribeDevice(emit: (device: AccessDevice) => void, fail: (error: Error) => void): Unsubscribe {
    this.#current();
    const stop = onSnapshot(doc(this.#firestore, `users/${this.uid}/devices/${this.device.id}`), snapshot => {
      if (!this.#active || snapshot.metadata.fromCache) return;
      if (!snapshot.exists()) { fail(new Error("This installation is no longer registered")); return; }
      const value = snapshot.data();
      const device = AccessDeviceSchema.safeParse({ id: snapshot.id, name: value.name, platform: value.platform, mode: value.mode, version: value.version, createdAt: timestampMillis(value.createdAt), updatedAt: timestampMillis(value.updatedAt) });
      if (device.success) emit(device.data); else fail(new Error("Device access settings are invalid"));
    }, fail);
    this.#listeners.add(stop); return () => { this.#listeners.delete(stop); stop(); };
  }

  #preserveConfirmedPins(records: ContextRecord[]): ContextRecord[] {
    for (const record of records) {
      if (record.syncState === "pending" && this.#confirmedPins.has(record.id)) {
        record.pinnedAt = this.#confirmedPins.get(record.id)!;
      } else {
        // An initial pending append/rename still contains the existing pin's
        // resolved Timestamp. A new local serverTimestamp pin reads as null.
        // Keep this knowledge across listener restarts and foreground refreshes.
        this.#confirmedPins.set(record.id, record.pinnedAt ?? null);
      }
    }
    return records;
  }

  subscribeContexts(
    emit: (snapshot: CloudSnapshot<ContextRecord>) => void,
    fail: (error: Error) => void,
  ): Unsubscribe {
    const live = this.#contexts();
    let active = true;
    let delivery = Promise.resolve();
    const stop = onSnapshot(live, { includeMetadataChanges: true }, (snapshot) => {
      const records = this.#preserveConfirmedPins(snapshot.docs.map(contextFromDocument).filter((value): value is ContextRecord => Boolean(value)));
      records.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
      const value = { records, fromCache: snapshot.metadata.fromCache, hasPendingWrites: snapshot.metadata.hasPendingWrites };
      if (!this.confirmOwnContexts) { emit(value); return; }
      // Keep successive Firestore snapshots in order while the local policy is written.
      delivery = delivery.then(async () => {
        if (!active || !this.#active) return;
        await this.#confirmSnapshot(value);
        if (active && this.#active) emit(value);
      }).catch(error => { if (active && this.#active) fail(error); });
    }, (error) => fail(error));
    return () => { active = false; stop(); };
  }

  #confirmSnapshot(snapshot: CloudSnapshot<ContextRecord>) {
    if (snapshot.fromCache) return;
    const ids = snapshot.records.filter(record => record.syncState === "synced" && record.originDeviceId === this.device.id).map(record => record.id);
    if (ids.length) return this.confirmOwnContexts?.(ids);
  }

  async refreshContexts(): Promise<CloudSnapshot<ContextRecord>> {
    const live = this.#contexts();
    this.#current();
    const snapshot = await getDocsFromServer(live);
    this.#current();
    const records = this.#preserveConfirmedPins(snapshot.docs.map(contextFromDocument).filter((value): value is ContextRecord => Boolean(value)));
    records.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const value = { records, fromCache: false, hasPendingWrites: snapshot.metadata.hasPendingWrites };
    await this.#confirmSnapshot(value);
    this.#current();
    return value;
  }

  subscribeItems(
    contextId: Id,
    emit: (snapshot: CloudSnapshot<ItemRecord>) => void,
    fail: (error: Error) => void,
  ): Unsubscribe {
    const live = query(
      collection(this.#firestore, `users/${this.uid}/contexts/${contextId}/items`),
      where("deleting", "==", false),
    );
    let active = true;
    const unsubscribe = onSnapshot(live, { includeMetadataChanges: true }, (snapshot) => {
      const records = snapshot.docs.map((entry) => itemFromDocument(contextId, entry))
        .filter((value): value is ItemRecord => Boolean(value));
      emit({ records: sorted(records, false), fromCache: snapshot.metadata.fromCache, hasPendingWrites: snapshot.metadata.hasPendingWrites });
    }, (error) => {
      void isDeletedContextError(error, async () => {
        const contexts = await getDocsFromServer(this.#contexts(contextId));
        this.#current();
        return contexts.docs.some(context => context.id === contextId);
      }).then(deleted => {
        if (!active) return;
        if (deleted) emit({ records: [], fromCache: false, hasPendingWrites: false });
        else fail(error);
      });
    });
    return () => { active = false; unsubscribe(); };
  }

  async refreshItems(contextId: Id): Promise<CloudSnapshot<ItemRecord>> {
    const live = query(collection(this.#firestore, `users/${this.uid}/contexts/${contextId}/items`), where("deleting", "==", false));
    this.#current();
    const snapshot = await getDocsFromServer(live);
    this.#current();
    const records = snapshot.docs.map(entry => itemFromDocument(contextId, entry))
      .filter((value): value is ItemRecord => Boolean(value));
    return { records: sorted(records, false), fromCache: false, hasPendingWrites: snapshot.metadata.hasPendingWrites };
  }

  async publish(record: QueuedShare): Promise<void> {
    try {
      this.#current();
      if (record.voiceNote) await this.#uploadVoice(record);
      else {
        await publishQueuedShare(record, this.#writePort());
        if (record.createsContext && record.manualTitle) await this.renameContext(record.contextId, record.title, "voice-draft");
      }
    } catch (error) {
      throw cloudFailure(error);
    }
  }

  async setContextPinned(contextId: Id, pinned: boolean): Promise<void> {
    this.#current();
    if (!this.#networkEnabled || (typeof navigator !== "undefined" && navigator.onLine === false)) throw new Error("Go online to pin or unpin chats");
    const reference = doc(this.#firestore, `users/${this.uid}/contexts/${contextId}`);
    await runTransaction(this.#firestore, async transaction => {
      this.#current();
      const snapshot = await transaction.get(reference);
      this.#current();
      if (!snapshot.exists() || snapshot.data().deleting !== false) throw new Error("This chat is unavailable or has been deleted");
      if (this.device.mode === "own" && snapshot.data().originDeviceId !== this.device.id) throw new Error("This chat is unavailable on this device");
      if ((pinTimestampMillis(snapshot.data().pinnedAt) !== null) === pinned) return;
      transaction.update(reference, { pinnedAt: pinned ? serverTimestamp() : null });
    });
    this.#current();
  }

  async renameContext(contextId: Id, title: string, from?: "voice-draft"): Promise<void> {
    this.#current();
    const parent = doc(this.#firestore, `users/${this.uid}/contexts/${contextId}`);
    const changes = { title, titleState: "manual", updatedAt: serverTimestamp() };
    if (from !== "voice-draft") return updateDoc(parent, changes);
    // A name chosen while the recording was still local takes precedence over an automatic title.
    await runTransaction(this.#firestore, async tx => {
      this.#current();
      const context = (await tx.get(parent)).data();
      if (context?.deleting !== false || context.originDeviceId !== this.device.id ||
          !["fallback", "pending", "generated"].includes(context.titleState) ||
          !IdSchema.safeParse(context.firstItemId).success) return;
      const first = (await tx.get(doc(parent, "items", context.firstItemId))).data();
      this.#current();
      if (first?.voiceNote === true && !first.deleting) tx.update(parent, changes);
    });
  }

  subscribeDeletedContexts(emit: (ids: Id[]) => void, fail: (error: Error) => void): Unsubscribe {
    return onSnapshot(this.#markers("deletedContexts"), snapshot => emit(snapshot.docs.map(d => d.id)), fail);
  }

  async refreshDeletedContexts(): Promise<Id[]> {
    const snapshot = await getDocsFromServer(this.#markers("deletedContexts"));
    return snapshot.docs.map(document => document.id as Id);
  }

  setNetworkEnabled(enabled: boolean): Promise<void> {
    const transition = this.#networkTransition.catch(() => undefined).then(async () => {
      // Firestore starts enabled. Re-enabling an active stream can register its
      // listen targets twice; only real foreground/background transitions touch it.
      if (this.#networkEnabled === enabled) return;
      await (enabled ? enableNetwork(this.#firestore) : disableNetwork(this.#firestore));
      this.#networkEnabled = enabled;
    });
    this.#networkTransition = transition;
    return transition;
  }

  subscribeDeletedItems(emit: (items: { contextId: Id; itemId: Id }[]) => void, fail: (error: Error) => void): Unsubscribe {
    return onSnapshot(this.#markers("deletedItems"), snapshot => emit(snapshot.docs.map(d => {
      const [contextId, itemId] = d.id.split("_"); return { contextId: contextId!, itemId: itemId! };
    })), fail);
  }
  async refreshDeletedItems(): Promise<{ contextId: Id; itemId: Id }[]> {
    const snapshot = await getDocsFromServer(this.#markers("deletedItems"));
    return snapshot.docs.map(document => {
      const [contextId, itemId] = document.id.split("_");
      return { contextId: contextId!, itemId: itemId! };
    });
  }
  async deletionMarkers() {
    const [contexts, items] = await Promise.all((["deletedContexts", "deletedItems"] as const).map(name => getDocsFromServer(this.#markers(name))));
    return { contexts: contexts!.docs.map(d => d.id), items: items!.docs.map(d => { const [contextId, itemId] = d.id.split("_"); return { contextId: contextId!, itemId: itemId! }; }) };
  }

  async #uploadVoice(record: QueuedShare) {
    if (record.content.kind !== "attachment" || !record.bytes || record.bytes.byteLength !== record.content.size) {
      throw new PublishFailure("Recording bytes are missing or changed", false);
    }
    const { contextId, itemId } = record;
    const response = await this.#api(`/api/contexts/${contextId}/voice-notes/${itemId}`, "PUT", undefined, {
      ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
      bytes: record.bytes, mime: record.content.contentType, createsContext: record.createsContext,
    });
    const receipt = await response.json().catch(() => undefined);
    this.#current();
    if ((response.status !== 200 && response.status !== 201) || receipt?.contextId !== contextId || receipt?.itemId !== itemId) {
      throw new PublishFailure("Voice upload was not confirmed", true);
    }
  }

  async retryTranscription(contextId: Id, sourceItemId: Id): Promise<void> {
    await this.#api(`/api/contexts/${contextId}/voice-notes/${sourceItemId}/retry`, "POST", {});
  }
  async getVoiceDictionary(): Promise<VoiceDictionary> {
    const response = await this.#api("/api/voice/dictionary", "GET");
    return VoiceDictionarySchema.parse(await response.json());
  }
  async setVoiceDictionary(value: VoiceDictionary): Promise<VoiceDictionary> {
    const response = await this.#api("/api/voice/dictionary", "PUT", VoiceDictionarySchema.parse(value));
    return VoiceDictionarySchema.parse(await response.json());
  }

  async getSettings(): Promise<{ aiTitlesEnabled: boolean }> { return (await this.#api("/api/settings", "GET")).json(); }
  async setSettings(aiTitlesEnabled: boolean): Promise<{ aiTitlesEnabled: boolean }> { return (await this.#api("/api/settings", "PATCH", { aiTitlesEnabled })).json(); }
  async listKeys(): Promise<AgentKeyInfo[]> { return (await this.#api("/api/agent-keys", "GET")).json(); }
  async createKey(name: string): Promise<AgentKeyInfo & { key: string }> { return (await this.#api("/api/agent-keys", "POST", { name })).json(); }
  async revokeKey(id: string): Promise<void> { await this.#api(`/api/agent-keys/${id}`, "DELETE"); }

  async deleteContext(contextId: Id): Promise<void> {
    const response = await this.#api(`/api/contexts/${contextId}`, "DELETE");
    if (response.status !== 204) throw new PublishFailure("Deletion was not confirmed", false, 0, { category: "request", httpStatus: response.status });
  }

  async deleteItem(contextId: Id, itemId: Id, deleteEmptyContext = false): Promise<void> {
    const response = await this.#api(`/api/contexts/${contextId}/items/${itemId}`, "DELETE", deleteEmptyContext ? { deleteEmptyContext: true } : undefined);
    if (response.status !== 204) throw new PublishFailure("Deletion was not confirmed", false, 0, { category: "request", httpStatus: response.status });
  }

  async attachmentBytes(contextId: Id, itemId: Id, content: Extract<Content, { kind: "attachment" }>): Promise<Uint8Array> {
    const response = await this.#api(`/api/contexts/${contextId}/items/${itemId}/content`, "GET");
    const blob = await response.blob();
    this.#current();
    if (blob.size !== content.size || (blob.type && blob.type.toLowerCase() !== content.contentType.toLowerCase())) {
      throw new Error("Downloaded file metadata does not match the shared item");
    }
    return new Uint8Array(await blob.arrayBuffer());
  }

  async #api(path: string, method: "GET" | "POST" | "DELETE" | "PATCH" | "PUT", body?: unknown,
    binary?: { bytes: Uint8Array; mime: string; createsContext: boolean; durationMs?: number }): Promise<Response> {
    this.#current();
    const token = await this.accessToken().catch(error => {
      const failure = cloudFailure(error);
      if (failure.category === "network") throw failure;
      throw new PublishFailure("Sign in again to continue", false, 0, { category: "auth" });
    });
    this.#current();
    const params = new URLSearchParams();
    if (binary) {
      params.set("new", binary.createsContext ? "1" : "0");
      if (binary.durationMs !== undefined) params.set("durationMs", String(binary.durationMs));
    }
    const url = apiUrl(path) + (binary ? `?${params}` : "");
    const response = await fetch(url, {
      method, ...(path.startsWith("/api/voice/") || path.includes("/voice-notes/") ? { signal: this.#http.signal } : {}),
      headers: { authorization: `Bearer ${token}`, ...(binary ? { "content-type": binary.mime } : body ? { "content-type": "application/json" } : {}) },
      ...(binary ? { body: binary.bytes.slice().buffer as ArrayBuffer } : body ? { body: JSON.stringify(body) } : {}),
    }).catch(error => { throw cloudFailure(error); });
    this.#current();
    if (!response.ok) throw new PublishFailure(response.status === 401 ? "Sign in again to continue" : "Cloud request failed", response.status >= 500 || response.status === 429,
      Math.min(3600, Math.max(0, Number(response.headers.get("retry-after")) || 0)) * 1000,
      { category: response.status === 401 ? "auth" : response.status === 403 || response.status === 404 ? "access" : response.status >= 500 || response.status === 429 ? "server" : "request", httpStatus: response.status });
    return response;
  }

  #writePort(): CloudWritePort {
    const contextsPath = `users/${this.uid}/contexts`;
    const itemsPath = (contextId: Id) => `${contextsPath}/${contextId}/items`;
    const findContext = async (contextId: Id) => {
      const snapshot = await getDocsFromServer(this.#contexts(contextId));
      this.#current();
      const found = snapshot.docs.find(entry => entry.id === contextId);
      return found ? { id: contextId, originDeviceId: found.get("originDeviceId") } : undefined;
    };
    const findItem = async (contextId: Id, itemId: Id): Promise<ExistingItem | undefined> => {
      this.#current();
      const snapshot = await getDocsFromServer(liveDocumentQuery(collection(this.#firestore, itemsPath(contextId)), itemId));
      this.#current();
      const found = snapshot.docs.find((entry) => entry.id === itemId);
      if (!found) return undefined;
      const data = found.data();
      const content = ContentSchema.safeParse(data.content);
      const device = DeviceSchema.safeParse(data.device);
      if (!content.success || !device.success || typeof data.ready !== "boolean") {
        throw new PublishFailure("Cloud item data is invalid", false);
      }
      return { content: content.data, device: device.data, ready: data.ready };
    };
    const itemData = (record: QueuedShare) => ({
      content: record.content,
      device: record.device,
      createdAt: serverTimestamp(),
      ready: record.content.kind !== "attachment",
      deleting: false,
    });
    return {
      findContext,
      findItem,
      createInitial: async (record) => {
        this.#current();
        const batch = writeBatch(this.#firestore);
        const timestamp = serverTimestamp();
        batch.set(doc(this.#firestore, contextsPath, record.contextId), {
          title: record.title, createdAt: timestamp, updatedAt: timestamp, deleting: false,
          originDeviceId: record.device.id, firstItemId: record.itemId, ready: record.content.kind !== "attachment", titleState: record.manualTitle ? "manual" : "pending",
        });
        batch.set(doc(this.#firestore, itemsPath(record.contextId), record.itemId), itemData(record));
        await batch.commit();
      },
      append: async (record) => {
        this.#current();
        const batch = writeBatch(this.#firestore);
        batch.set(doc(this.#firestore, itemsPath(record.contextId), record.itemId), itemData(record));
        batch.update(doc(this.#firestore, contextsPath, record.contextId), { updatedAt: serverTimestamp() });
        await batch.commit();
      },
      completeAttachment: async (record) => {
        this.#current();
        const token = await this.accessToken(); this.#current();
        const response = await fetch(apiUrl(`/api/contexts/${record.contextId}/items/${record.itemId}/complete`), { method: "POST", headers: { authorization: `Bearer ${token}` } });
        this.#current();
        if (response.ok) return "complete";
        if (response.status === 404) return "missing";
        throw new PublishFailure(response.status === 401 ? "Sign in again to continue" : "File completion failed", response.status >= 500 || response.status === 429, Math.min(3600, Math.max(0, Number(response.headers.get("retry-after")) || 0)) * 1000);
      },
      upload: async (record, bytes) => {
        this.#current();
        const token = await this.accessToken(); this.#current();
        const response = await fetch(apiUrl(`/api/contexts/${record.contextId}/items/${record.itemId}/content`), {
          method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body: bytes.slice().buffer,
        });
        this.#current();
        if (!response.ok) throw new PublishFailure("File upload failed", response.status >= 500 || response.status === 429);
      },
    };
  }
}
