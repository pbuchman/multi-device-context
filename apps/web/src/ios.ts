import { Capacitor } from "@capacitor/core";
import type { PlatformAdapter } from "./platform.js";

type Bootstrap = { protocolVersion: 1; authentication: "unavailable" };
export type IosBootstrapPlugin = { bootstrap(): Promise<unknown> };

type IosRequest =
  | { operation: "bootstrap" | "status" | "signOut" | "contexts" }
  | { operation: "signIn"; selectAccount: boolean }
  | { operation: "items"; contextId: string }
  | { operation: "shareAttachment"; contextId: string; itemId: string }
  | { operation: "startLiveView"; view: "contexts" }
  | { operation: "startLiveView"; view: "items"; contextId: string }
  | { operation: "nextLiveChange" | "stopLiveView"; handle: string }
  | { operation: "write"; command: IosNativeWriteCommand }
  | { operation: "enableWrites" }
  | ({ operation: "workspace"; action: string } & Record<string, unknown>);

type IpadWebKit = {
  webkit?: { messageHandlers?: { mdcIosBootstrap?: { postMessage(request: IosRequest): Promise<unknown> } } };
};

export async function postIosRequest(request: IosRequest): Promise<unknown> {
  const channel = (globalThis as IpadWebKit).webkit?.messageHandlers?.mdcIosBootstrap;
  if (!channel) throw new Error("Missing iPad bridge");
  return await channel.postMessage(request);
}

const nativeBootstrap: IosBootstrapPlugin = {
  bootstrap: () => postIosRequest({ operation: "bootstrap" }),
};

export type IosNativeSessionPhase = "unavailable" | "signedOut" | "working" | "ready";

export type IosNativeSessionView = { signInIssue?: "login" | "installation" | "sync" | "storage"; phase: IosNativeSessionPhase; attachmentSharing?: true; liveSync?: true; workspace?: true };

async function requestView(request: IosRequest): Promise<IosNativeSessionView> {
  let response: unknown;
  try { response = await postIosRequest(request); }
  catch { throw new Error("The iPad app bridge is unavailable."); }
  if (!response || typeof response !== "object" || Array.isArray(response)) throw incompatible();
  const capabilities = ["attachmentSharing", "liveSync", "workspace"].filter(key => key in response);
  const issue = "signInIssue" in response ? response.signInIssue : undefined;
  if (!exact(response, ["protocolVersion", "phase", ...capabilities, ...(issue === undefined ? [] : ["signInIssue"])]) || response.protocolVersion !== 1
    || (response.phase !== "unavailable" && response.phase !== "signedOut"
      && response.phase !== "working" && response.phase !== "ready")
    || (issue !== undefined && (request.operation !== "signIn" || response.phase !== "signedOut" || response.workspace !== true
      || (issue !== "login" && issue !== "installation" && issue !== "sync" && issue !== "storage")))
    || capabilities.some(key => response[key] !== true || (key !== "workspace" && response.phase !== "ready"))) throw incompatible();
  return {
    phase: response.phase,
    ...(issue === undefined ? {} : { signInIssue: issue }),
    ...(response.attachmentSharing === true ? { attachmentSharing: true } : {}),
    ...(response.liveSync === true ? { liveSync: true } : {}),
    ...(response.workspace === true ? { workspace: true } : {}),
  };
}

export const readIosNativeSession = () => requestView({ operation: "status" });
export const signInIosNative = ({ selectAccount = false }: { selectAccount?: boolean } = {}) =>
  requestView({ operation: "signIn", selectAccount });
export const signOutIosNative = () => requestView({ operation: "signOut" });
export const enableIosNativeWorkspaceWrites = () => requestView({ operation: "enableWrites" });

export type IosNativeContext = { id: string; title: string; createdAt: number; updatedAt: number };
export type IosNativeItem = {
  id: string; contextId: string; createdAt: number;
  content: { kind: "text" | "code"; text: string } | { kind: "attachment"; name: string; contentType: string; size: number; shareable: boolean };
};

const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const nonnegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const bounded = (value: unknown, maximum: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= maximum;
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const incompatible = () => new Error("The iPad app bridge is incompatible.");

async function readCollection(request: IosRequest, key: "contexts" | "items"): Promise<unknown[]> {
  let response: unknown;
  try { response = await postIosRequest(request); }
  catch { throw new Error("The iPad app data is unavailable."); }
  if (!exact(response, ["protocolVersion", key]) || response.protocolVersion !== 1) throw incompatible();
  const values = response[key];
  if (!Array.isArray(values) || values.length > 200) throw incompatible();
  return values;
}

export async function readIosNativeContexts(): Promise<IosNativeContext[]> {
  return (await readCollection({ operation: "contexts" }, "contexts")).map(value => {
    if (!exact(value, ["id", "title", "createdAt", "updatedAt"]) || !uuid(value.id) || !bounded(value.title, 160)
      || !nonnegativeInt(value.createdAt) || !nonnegativeInt(value.updatedAt)) throw incompatible();
    return { id: value.id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt };
  });
}

export async function readIosNativeItems(contextID: string): Promise<IosNativeItem[]> {
  if (!uuid(contextID)) throw incompatible();
  return (await readCollection({ operation: "items", contextId: contextID }, "items")).map(value => {
    if (!exact(value, ["id", "contextId", "createdAt", "content"]) || !uuid(value.id)
      || value.contextId !== contextID || !nonnegativeInt(value.createdAt)) throw incompatible();
    const content = value.content;
    const base = { id: value.id, contextId: contextID, createdAt: value.createdAt };
    if (exact(content, ["kind", "text"]) && (content.kind === "text" || content.kind === "code")
      && bounded(content.text, 262_144)) return { ...base, content: { kind: content.kind, text: content.text } };
    const readyMetadata = exact(content, ["kind", "name", "contentType", "size", "shareable"]) && typeof content.shareable === "boolean";
    if ((readyMetadata || exact(content, ["kind", "name", "contentType", "size"])) && content.kind === "attachment"
      && bounded(content.name, 255) && bounded(content.contentType, 255)
      && nonnegativeInt(content.size) && content.size > 0 && content.size <= 104_857_600) {
      return { ...base, content: { kind: "attachment", name: content.name, contentType: content.contentType, size: content.size, shareable: readyMetadata && content.shareable === true } };
    }
    throw incompatible();
  });
}

export async function shareIosNativeAttachment(contextId: string, itemId: string): Promise<"completed" | "cancelled"> {
  if (!uuid(contextId) || !uuid(itemId)) throw incompatible();
  let response: unknown;
  try { response = await postIosRequest({ operation: "shareAttachment", contextId, itemId }); }
  catch { throw new Error("The iPad could not share this attachment."); }
  if (!exact(response, ["protocolVersion", "outcome"]) || response.protocolVersion !== 1
    || (response.outcome !== "completed" && response.outcome !== "cancelled")) throw incompatible();
  return response.outcome;
}

export type IosNativeLiveView = { kind: "contexts" } | { kind: "items"; contextId: string };
export const IOS_NATIVE_LIVE_FRESHNESS_MS = 12_000;
export type IosNativeLiveChange =
  | { event: "changed" | "idle"; freshnessMs: typeof IOS_NATIVE_LIVE_FRESHNESS_MS }
  | { event: "unavailable"; freshnessMs: 0 };

export async function startIosNativeLiveView(view: IosNativeLiveView): Promise<{ handle: string; freshnessMs: number }> {
  let request: IosRequest;
  if (view.kind === "contexts") request = { operation: "startLiveView", view: view.kind };
  else if (view.kind === "items" && uuid(view.contextId)) request = { operation: "startLiveView", view: view.kind, contextId: view.contextId };
  else throw incompatible();
  const response = await postIosRequest(request);
  if (!exact(response, ["protocolVersion", "handle", "freshnessMs"]) || response.protocolVersion !== 1 ||
    !uuid(response.handle) || response.freshnessMs !== IOS_NATIVE_LIVE_FRESHNESS_MS) throw incompatible();
  return { handle: response.handle, freshnessMs: response.freshnessMs };
}

export async function nextIosNativeLiveChange(handle: string): Promise<IosNativeLiveChange> {
  if (!uuid(handle)) throw incompatible();
  const response = await postIosRequest({ operation: "nextLiveChange", handle });
  if (!exact(response, ["protocolVersion", "event", "freshnessMs"]) || response.protocolVersion !== 1) throw incompatible();
  if (response.event === "unavailable" && response.freshnessMs === 0) return { event: response.event, freshnessMs: 0 };
  if ((response.event !== "changed" && response.event !== "idle") || response.freshnessMs !== IOS_NATIVE_LIVE_FRESHNESS_MS) throw incompatible();
  return { event: response.event, freshnessMs: response.freshnessMs };
}

export async function stopIosNativeLiveView(handle: string): Promise<void> {
  if (!uuid(handle)) throw incompatible();
  const response = await postIosRequest({ operation: "stopLiveView", handle });
  if (!exact(response, ["protocolVersion", "stopped"]) || response.protocolVersion !== 1 || response.stopped !== true) throw incompatible();
}

export type IosNativeWriteCommand =
  | { kind: "createText"; contextId: string; itemId: string; title: string; text: string; manualTitle: boolean }
  | { kind: "replyText"; contextId: string; itemId: string; text: string }
  | { kind: "rename"; contextId: string; expectedTitle: string; title: string };

export async function writeIosNative(command: IosNativeWriteCommand): Promise<{ contextId: string; itemId?: string }> {
  if (!uuid(command.contextId)) throw incompatible();
  const contextId = command.contextId;
  const title = (value: string) => bounded(value.trim(), 160) && value.length <= 160;
  const text = (value: string) => bounded(value, 262_144) && new TextEncoder().encode(value).length <= 262_144;
  let request: IosNativeWriteCommand;
  switch (command.kind) {
    case "createText":
      if (!uuid(command.itemId) || !title(command.title) || !text(command.text) || typeof command.manualTitle !== "boolean") throw incompatible();
      request = { kind: command.kind, contextId, itemId: command.itemId, title: command.title, text: command.text, manualTitle: command.manualTitle };
      break;
    case "replyText":
      if (!uuid(command.itemId) || !text(command.text)) throw incompatible();
      request = { kind: command.kind, contextId, itemId: command.itemId, text: command.text };
      break;
    case "rename":
      if (!title(command.expectedTitle) || !title(command.title)) throw incompatible();
      request = { kind: command.kind, contextId, expectedTitle: command.expectedTitle, title: command.title };
      break;
    default: throw incompatible();
  }
  let response: unknown;
  try { response = await postIosRequest({ operation: "write", command: request }); }
  catch { throw new Error("The iPad app could not confirm the write."); }
  if (request.kind === "rename") {
    if (!exact(response, ["protocolVersion", "contextId"]) || response.protocolVersion !== 1 || response.contextId !== contextId) throw incompatible();
    return { contextId };
  }
  if (!exact(response, ["protocolVersion", "contextId", "itemId"]) || response.protocolVersion !== 1
    || response.contextId !== contextId || response.itemId !== request.itemId) throw incompatible();
  return { contextId, itemId: request.itemId };
}

export async function readIosBootstrap(plugin: IosBootstrapPlugin): Promise<Bootstrap> {
  let response: unknown;
  try { response = await plugin.bootstrap(); }
  catch { throw new Error("The iPad app bridge is unavailable."); }
  if (!response || typeof response !== "object" || Object.keys(response).length !== 2
    || !("protocolVersion" in response) || response.protocolVersion !== 1
    || !("authentication" in response) || response.authentication !== "unavailable") {
    throw new Error("The iPad app bridge is incompatible.");
  }
  return { protocolVersion: 1, authentication: "unavailable" };
}

export async function createIosPlatform(options: { isNative: boolean; platform: string; plugin: IosBootstrapPlugin } = {
  isNative: Capacitor.isNativePlatform(),
  platform: Capacitor.getPlatform(),
  plugin: nativeBootstrap,
}): Promise<PlatformAdapter> {
  if (!options.isNative || options.platform !== "ios") throw new Error("Open this build in the iPad app");
  await readIosBootstrap(options.plugin);
  // No identity provider is provisioned. Do not use browser enrollment or a
  // synthetic success response even in a simulator.
  throw new Error("The iPad app is not ready to sign in.");
}
