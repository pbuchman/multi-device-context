import { AccountProfileSchema, ContentSchema, DeviceSchema, IdSchema, VoiceDictionarySchema, VoiceTranscriptionSchema, MAX_TEXT_BYTES, type VoiceDictionary } from "@mdc/contracts";
import { postIosRequest } from "./ios.js";
import type { ContextRecord, ItemRecord, SyncState } from "./model.js";
import type { CaptureState } from "./voice-capture.js";

type ObjectFields = Record<string, unknown>;
export type IpadDraft = { text: string; code: boolean };
export type IpadTarget = { contextId: string; itemId: string; title: string; createsContext: boolean };
export type IpadImport = { handle: string; name: string; contentType: string; size: number };
export type IpadImportSource = "files" | "photos" | "drop" | "clipboard";
export type IpadDevice = { id: string; name: string; access: "own" | "all"; version?: number };
export type IpadAccount = { name: string; email?: string };
export type IpadPageInfo = { limited?: true; next?: string };
export type IpadSnapshot = IpadPageInfo & { contexts: ContextRecord[]; account: IpadAccount; device: IpadDevice; online: boolean; writesEnabled: boolean; pendingCount: number };
export type IpadCapture = CaptureState & { level?: number };
export type IpadDiagnostics = {
  build: string; pendingCount: number; draftCount: number; inboxCount?: number;
  synced?: boolean; writesEnabled?: boolean; version?: string; expires?: string;
};
export type IpadItem = ItemRecord & { shareable: boolean };
export type IpadTimeline = IpadPageInfo & { items: IpadItem[] };
type IpadWrite =
  | ({ kind: "send"; text: string; code: boolean; preserveDraft?: true } & IpadTarget)
  | { kind: "rename"; contextId: string; expectedTitle: string; title: string }
  | { kind: "pin"; contextId: string; pinned: boolean }
  | { kind: "deleteChat"; contextId: string }
  | { kind: "deleteItem"; contextId: string; itemId: string }
  | { kind: "retry"; contextId?: string; itemId?: string };
type IpadVoice =
  | ({ kind: "start" } & IpadTarget)
  | { kind: "stop" | "cancel" | "retry" | "status" }
  | { kind: "retryTranscription"; contextId: string; itemId: string };
type ItemAction = "preview" | "copy" | "save" | "share";
type Settings = { aiTitlesEnabled: boolean };

const incompatible = () => new Error("The iPad workspace bridge is incompatible.");
const unavailable = () => new Error("The iPad workspace request could not be completed.");
export class IpadWorkspaceSessionChanged extends Error {}
export class IpadWorkspaceAccountUnavailable extends IpadWorkspaceSessionChanged {}
function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): ObjectFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw incompatible();
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) throw incompatible();
  return value as ObjectFields;
}
function id(value: unknown): string {
  const validated = IdSchema.safeParse(value);
  if (!validated.success) throw incompatible();
  return validated.data;
}
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw incompatible();
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw incompatible();
  return value;
}
function readAccount(value: unknown): IpadAccount {
  const parsed = AccountProfileSchema.safeParse(value);
  if (!parsed.success || !parsed.data.name) throw new IpadWorkspaceAccountUnavailable("The iPad account could not be verified.");
  const { name, email } = parsed.data;
  return { name, ...(email === undefined ? {} : { email }) };
}
function readDevice(value: unknown): IpadDevice {
  const device = fields(value, ["id", "name", "access"], ["version"]);
  if (device.access !== "own" && device.access !== "all") throw incompatible();
  const version = device.version === undefined ? undefined : count(device.version);
  if (version === 0) throw incompatible();
  return { id: id(device.id), name: label(device.name, 80), access: device.access, ...(version === undefined ? {} : { version }) };
}
function label(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.length || value.length > maximum) throw incompatible();
  return value;
}
function localText(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_TEXT_BYTES || new TextEncoder().encode(value).length > MAX_TEXT_BYTES) throw incompatible();
  return value;
}
function rows(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 200) throw incompatible();
  return value;
}
function pageInfo(value: ObjectFields, before?: string): IpadPageInfo {
  if (value.limited === undefined && value.next === undefined) return {};
  if (value.limited !== true) throw incompatible();
  if (value.next === undefined) return { limited: true };
  const next = id(value.next);
  if (next === before) throw incompatible();
  return { limited: true, next };
}
const isSync = (value: unknown): value is SyncState => value === "cached" || value === "synced" || value === "pending" || value === "paused" || value === "failed";

async function request(action: string, input: ObjectFields = {}, required: string[] = [], optional: string[] = []) {
  let response: unknown;
  try { response = await postIosRequest({ ...input, operation: "workspace", action }); }
  catch { throw unavailable(); }
  const payload = fields(response, ["protocolVersion", ...required], optional);
  if (payload.protocolVersion !== 1) throw incompatible();
  return payload;
}

function readContext(value: unknown): ContextRecord {
  const context = fields(value, ["id", "title", "createdAt", "updatedAt"], ["pinnedAt", "syncState", "originDeviceId"]);
  if (context.syncState !== undefined && !isSync(context.syncState)) throw incompatible();
  return {
    id: id(context.id), title: label(context.title, 160), createdAt: count(context.createdAt), updatedAt: count(context.updatedAt),
    syncState: context.syncState ?? "synced",
    ...(context.pinnedAt === undefined ? {} : { pinnedAt: context.pinnedAt === null ? null : count(context.pinnedAt) }),
    ...(context.originDeviceId === undefined ? {} : { originDeviceId: id(context.originDeviceId) }),
  };
}

function readItem(value: unknown, contextId: string, fallbackDevice: IpadDevice): IpadItem {
  const item = fields(value, ["id", "contextId", "createdAt", "content"], ["device", "voiceNote", "durationMs", "transcription", "syncState", "ready"]);
  if (item.contextId !== contextId || (item.syncState !== undefined && !isSync(item.syncState))) throw incompatible();
  const raw = item.content as ObjectFields | null;
  let shareable = false;
  let content = raw;
  if (raw?.kind === "attachment") {
    const { shareable: available, ...rest } = fields(raw, ["kind", "name", "contentType", "size"], ["shareable"]);
    shareable = available === undefined ? item.ready === true : flag(available);
    content = rest;
  }
  const parsedContent = ContentSchema.safeParse(content);
  const device = DeviceSchema.safeParse(item.device ?? { id: fallbackDevice.id, name: "Device" });
  if (!parsedContent.success || !device.success || (item.voiceNote !== undefined && item.voiceNote !== true)
    || (item.voiceNote === true && parsedContent.data.kind !== "attachment")) throw incompatible();
  const transcription = item.transcription === undefined ? undefined : VoiceTranscriptionSchema.safeParse(item.transcription);
  if (transcription && !transcription.success) throw incompatible();
  return {
    id: id(item.id), contextId, createdAt: count(item.createdAt), content: parsedContent.data, device: device.data, shareable,
    ready: item.ready === undefined ? parsedContent.data.kind !== "attachment" || shareable : flag(item.ready),
    syncState: item.syncState ?? "synced",
    ...(item.voiceNote === true ? { voiceNote: true } : {}),
    ...(item.durationMs === undefined ? {} : { durationMs: count(item.durationMs) }),
    ...(transcription?.success ? { transcription: transcription.data } : {}),
  };
}

function readCapture(value: unknown): IpadCapture {
  const capture = fields(value, ["phase"], ["itemId", "contextId", "createsContext", "createdAt", "level", "elapsedMs", "error", "notice"]);
  const phase = capture.phase === "requestingPermission" ? "starting" : capture.phase;
  if (phase !== "idle" && phase !== "starting" && phase !== "recording" && phase !== "saving" && phase !== "failed") throw incompatible();
  if (capture.elapsedMs !== undefined) count(capture.elapsedMs);
  const level = capture.level;
  if (level !== undefined && (typeof level !== "number" || !Number.isFinite(level) || level < 0 || level > 1)) throw incompatible();
  return {
    phase,
    ...(capture.itemId === undefined ? {} : { itemId: id(capture.itemId) }),
    ...(capture.contextId === undefined ? {} : { contextId: id(capture.contextId) }),
    ...(capture.createsContext === undefined ? {} : { createsContext: flag(capture.createsContext) }),
    ...(capture.createdAt === undefined ? {} : { createdAt: count(capture.createdAt) }),
    ...(level === undefined ? {} : { level }),
    ...(capture.error === undefined ? {} : { error: "The iPad could not save this recording." }),
    ...(capture.notice === undefined ? {} : { notice: label(capture.notice, 160) }),
  };
}

function readQueueReceipt(payload: ObjectFields, target: { contextId?: string; itemId?: string }) {
  if ((payload.contextId !== undefined && id(payload.contextId) !== target.contextId)
    || (payload.itemId !== undefined && id(payload.itemId) !== target.itemId)
    || (payload.queued !== undefined && payload.queued !== true)) throw incompatible();
}
function readSettings(value: unknown): Settings {
  return { aiTitlesEnabled: flag(fields(value, ["aiTitlesEnabled"]).aiTitlesEnabled) };
}
function readDictionary(value: unknown): VoiceDictionary {
  const result = VoiceDictionarySchema.safeParse(value);
  if (!result.success) throw incompatible();
  return result.data;
}

export async function notifyIosWorkspaceUiReady(): Promise<void> { await request("uiReady"); }

export const iosWorkspacePort = {
  async snapshot(before?: string): Promise<IpadSnapshot> {
    const value = await request("snapshot", before === undefined ? {} : { before: id(before) },
      ["phase", "contexts", "online", "writesEnabled", "pendingCount"], ["account", "device", "limited", "next"]);
    if (value.phase !== "ready") throw new IpadWorkspaceSessionChanged("The iPad workspace session changed.");
    return {
      account: readAccount(value.account),
      contexts: rows(value.contexts).map(readContext),
      device: readDevice(value.device),
      online: flag(value.online), writesEnabled: flag(value.writesEnabled), pendingCount: count(value.pendingCount),
      ...pageInfo(value, before),
    };
  },
  async items(contextId: string, device: IpadDevice, before?: string): Promise<IpadTimeline> {
    const value = await request("items", { contextId, ...(before === undefined ? {} : { before: id(before) }) }, ["items"], ["limited", "next", "sessionChanged"]);
    if (value.sessionChanged === true) throw new IpadWorkspaceSessionChanged("The iPad workspace session changed.");
    if (value.sessionChanged !== undefined) throw incompatible();
    return { items: rows(value.items).map(row => readItem(row, contextId, device)), ...pageInfo(value, before) };
  },
  async draft(contextId?: string): Promise<IpadDraft> {
    const { draft } = await request("draft", contextId ? { contextId } : {}, [], ["draft"]);
    if (draft === undefined || draft === null) return { text: "", code: false };
    const value = fields(draft, ["text", "code"]);
    return { text: localText(value.text), code: flag(value.code) };
  },
  async saveDraft(contextId: string | undefined, draft: IpadDraft): Promise<void> {
    await request("saveDraft", { ...draft, ...(contextId ? { contextId } : {}) });
  },
  async write(write: IpadWrite): Promise<void> {
    const receipt = await request("write", write, [], ["contextId", "itemId", "queued"]);
    readQueueReceipt(receipt, write);
    if (write.kind === "send" && (receipt.contextId !== write.contextId || receipt.itemId !== write.itemId || receipt.queued !== true)) throw incompatible();
  },
  async prepareImport(source?: IpadImportSource): Promise<IpadImport | null> {
    const { file } = await request("prepareImport", source === undefined ? {} : { source }, ["file"]);
    if (file === null) return null;
    const { handle, ...metadata } = fields(file, ["handle", "name", "contentType", "size"]);
    const content = ContentSchema.safeParse({ ...metadata, kind: "attachment" });
    if (!content.success || content.data.kind !== "attachment") throw incompatible();
    return { handle: id(handle), name: content.data.name, contentType: content.data.contentType, size: content.data.size };
  },
  async sendImport(handle: string, target: IpadTarget): Promise<void> {
    const receipt = await request("sendImport", { handle, ...target }, ["contextId", "itemId", "queued"]);
    readQueueReceipt(receipt, target);
  },
  async discardImport(handle: string): Promise<void> {
    await request("discardImport", { handle });
  },
  async attachment(kind: ItemAction, item: { contextId: string; id: string }): Promise<void> {
    const { outcome } = await request("attachment", { kind, contextId: item.contextId, itemId: item.id }, [], ["outcome"]);
    if (outcome !== undefined && outcome !== "completed" && outcome !== "cancelled") throw incompatible();
  },
  async copyText(text: string): Promise<boolean> {
    await request("copyText", { text });
    return true;
  },
  async readClipboard(): Promise<string> {
    const { text } = await request("readClipboard", {}, [], ["text"]);
    return text === undefined || text === null ? "" : localText(text);
  },
  async voice(action: IpadVoice): Promise<IpadCapture> {
    const { capture } = await request("voice", action, ["capture"]);
    return readCapture(capture);
  },
  async renameDevice(name: string): Promise<void> {
    const { device } = await request("renameDevice", { name }, ["device"]);
    if (readDevice(device).name !== name) throw incompatible();
  },
  async openAccess(): Promise<void> { await request("openAccess"); },
  async diagnostics(): Promise<IpadDiagnostics> {
    const response = await request("diagnostics", {}, ["build", "pendingCount", "draftCount"], ["inboxCount", "synced", "writesEnabled", "version", "expires"]);
    return {
      build: label(response.build, 100), pendingCount: count(response.pendingCount), draftCount: count(response.draftCount),
      ...(response.inboxCount === undefined ? {} : { inboxCount: count(response.inboxCount) }),
      ...(response.synced === undefined ? {} : { synced: flag(response.synced) }),
      ...(response.writesEnabled === undefined ? {} : { writesEnabled: flag(response.writesEnabled) }),
      ...(response.version === undefined ? {} : { version: label(response.version, 100) }),
      ...(response.expires === undefined ? {} : { expires: label(response.expires, 100) }),
    };
  },
  async getSettings(): Promise<Settings> { return readSettings((await request("getSettings", {}, ["settings"])).settings); },
  async putSettings(settings: Settings): Promise<Settings> { return readSettings((await request("putSettings", settings, ["settings"])).settings); },
  async getVoiceDictionary(): Promise<VoiceDictionary> {
    return readDictionary((await request("getDictionary", {}, ["dictionary"])).dictionary);
  },
  async setVoiceDictionary(dictionary: VoiceDictionary): Promise<VoiceDictionary> {
    return readDictionary((await request("putDictionary", { dictionary }, ["dictionary"])).dictionary);
  },
};
export type IpadWorkspacePort = typeof iosWorkspacePort;
