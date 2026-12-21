import { DeviceNameEditor } from "./device-name-editor.js";
import { AccountDetails, defaultProfileState } from "./account-details.js";
import { useWorkspaceCommands, type WorkspaceCommandRequest } from "./workspace-commands.js";
import { SidebarResize } from "./sidebar-resize.js";
import { AccessPage } from "./AccessPage.js";
import { Capacitor } from "@capacitor/core";
import { mobileBuild } from "./api.js";
import { IosNativeGate, type IosNativeSessionPort } from "./IosNativeGate.js";
import { IosNativeContextReader, type IosNativeReadPort } from "./IosNativeContextReader.js";
import { IosWorkspace } from "./IosWorkspace.js";
import { notifyIosWorkspaceUiReady } from "./ios-workspace.js";
import { readIosNativeContexts, readIosNativeItems, readIosNativeSession, startIosNativeLiveView, nextIosNativeLiveChange, stopIosNativeLiveView, shareIosNativeAttachment, signInIosNative, signOutIosNative } from "./ios.js";
import { isAccessPageRequest } from "./browser-identity.js";
import { applyLocalAccess, confirmOwnContexts, readLocalAccess } from "./local-access.js";
import { createAccountSignOut, type AccountSignOut, type SignOutSummary } from "./account-signout.js";
import { NativeSignOutReviewRequired, type PlatformKind } from "./platform.js";
import { prepareHistory } from "./history.js";
import { ContextOperations, type LocalDeletion } from "./operations.js";
import { subscribeLocal } from "./local-db.js";
import { AttachmentPreview, fileParts, dayLabel } from "./media.js";
import { browserCopyFile, clipboardImageFile } from "./clipboard-image.js";
import type { AccessDevice, ContextOrigin, ClipboardSnapshot, Content, Device, Id, NativeFile, PendingClipboardShare } from "@mdc/contracts";
import { ContentSchema, IdSchema, MAX_ATTACHMENT_BYTES, comparePinnedContexts } from "@mdc/contracts";
import { useSyncExternalStore, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, Fragment, type ReactNode, type ClipboardEvent, type DragEvent, type SyntheticEvent } from "react";

import { useNavigation } from "./navigation.js";

import { SessionManager, type ActiveSession, type SessionProfile } from "./auth.js";
import { FirebaseCloud, type CloudSnapshot } from "./cloud.js";
import { drainNativeClipboardQueue, type NativeQueueStore } from "./desktop.js";
import { itemKey, type ContextRecord, type ItemIdentity, type ItemRecord, type ShareDraft, type Viewer } from "./model.js";
import { DurableOutbox, PublishFailure, type CancelledShares, type FailureCategory, type QueuedShare } from "./outbox.js";
import { DeletionCleanup, ForegroundCatchup, ForegroundRefresh } from "./sync.js";
import { ChatSidebar, ChatTopbar, ChatMessage, ChatComposer, DialogCopyAction, WorkspaceIcon, displayTitle, formatFileSize } from "./workspace-view.js";
import { contextSourceLabel, useContextOrigins } from "./context-origins.js";
import { ChatContextMenu, type ChatMenuAnchor } from "./chat-context-menu.js";
import { WorkspaceDialog, trapFocus } from "./workspace-overlay.js";
import { useTimelineScroll } from "./use-timeline-scroll.js";
import { HostedUpdateNotice, UpdateSettings, useUpdateController } from "./update-ui.js";
import { createNativeUpdateClient, type NativeUpdateClient } from "./updates.js";
import { frozenClipboardParts, insertClipboardText, keyboardSends, type SharePart } from "./workspace-input.js";
import { WebVoiceCapture, type CaptureState, type VoiceTarget } from "./voice-capture.js";
import { nativeVoiceBytes, nativeVoiceInventory, nativeVoiceVisible, type NativeVoiceBridge, type NativeVoiceItem } from "./voice-native.js";
import { useNativeVoice } from "./use-native-voice.js";
import { VoiceDictionaryPanel, type VoiceDictionaryService } from "./voice-dictionary.js";
import { RevokedLocalSignOut, SignOutCounts } from "./signout-view.js";
import { formatMessageTime, useHour12 } from "./message-time.js";
import "./theme.css";

type Unsubscribe = () => void;
type QueuedMessage = Pick<QueuedShare, "key" | "status" | "queuedAt"> & { item: ItemRecord };
const emptySubscribe = () => () => {};
const idleCapture: CaptureState = { phase: "idle" };
const noCapture = () => idleCapture;
const SYNC_STATUS_DELAY_MS = 1500;

function queuedMessageItem(record: QueuedShare): ItemRecord {
  return { id: record.itemId, contextId: record.contextId, content: record.content, device: record.device,
    createdAt: record.queuedAt, ready: record.content.kind !== "attachment", syncState: record.status };
}

export type WorkspaceCloud = {
  subscribeDeletedItems?(emit: (items: ItemIdentity[]) => void, fail: (error: Error) => void): Unsubscribe;
  subscribeDeletedContexts?(emit: (ids: Id[]) => void, fail: (error: Error) => void): Unsubscribe;
  subscribeContexts(emit: (snapshot: CloudSnapshot<ContextRecord>) => void, fail: (error: Error) => void): Unsubscribe;
  subscribeItems(contextId: Id, emit: (snapshot: CloudSnapshot<ItemRecord>) => void, fail: (error: Error) => void): Unsubscribe;
  getContextOrigins?(contextIds: Id[]): Promise<ContextOrigin[]>;
  refreshContexts?(): Promise<CloudSnapshot<ContextRecord>>;
  refreshDeletedContexts?(): Promise<Id[]>;
  refreshDeletedItems?(): Promise<ItemIdentity[]>;
  refreshItems?(contextId: Id): Promise<CloudSnapshot<ItemRecord>>;
  setNetworkEnabled?(enabled: boolean): Promise<void>;
  setContextPinned?(contextId: Id, pinned: boolean): Promise<void>;
  renameContext(contextId: Id, title: string, from?: "voice-draft"): Promise<void>;
  deleteContext(contextId: Id): Promise<void>;
  deleteItem(contextId: Id, itemId: Id, deleteEmptyContext?: boolean): Promise<void>;
  attachmentBytes(contextId: Id, itemId: Id, content: Extract<Content, { kind: "attachment" }>): Promise<Uint8Array>;
};

export type WorkspaceOutbox = {
  readonly namespace: string;
  removeContext?(id: Id): Promise<void>;
  removeItem?(contextId: Id, itemId: Id): Promise<void>;
  cancelled?(): Promise<CancelledShares>;
  deletions?(): Promise<{ contextId: Id; itemId?: Id; attempts?: number; paused?: boolean; nextAttemptAt?: number; errorCategory?: FailureCategory; httpStatus?: number }[]>;
  enqueueBatch?(drafts: ShareDraft[]): Promise<void>;
  enqueue(draft: ShareDraft): Promise<void>;
  count(): Promise<number>;
  clear(): Promise<void>;
  retry(key?: string): Promise<void>;
  list(): Promise<QueuedShare[]>;
};

export type WorkspaceServices = {
  webVoice?: WebVoiceCapture;
  nativeVoice?: NativeVoiceBridge;
  getHour12?(): Promise<boolean>;
  voiceDictionary?: VoiceDictionaryService;
  retryTranscription?(contextId: Id, sourceItemId: Id): Promise<void>;
  remove?(contextId: Id, itemId?: Id, deleteEmptyContext?: boolean, local?: LocalDeletion): Promise<boolean>;
  initialContextId?: Id;
  settings?: { getSettings(): Promise<{ aiTitlesEnabled: boolean }>; setSettings(enabled: boolean): Promise<{ aiTitlesEnabled: boolean }> };
  isDesktop?: boolean;
  platformKind?: PlatformKind;
  appOrigin?: string;
  accessMode?: "own" | "all";
  accessActive?(): boolean;
  checkAccess?(): Promise<void>;
  openAccessPanel?(): Promise<void>;
  activity?: { initialActive: boolean; subscribe(listener: (active: boolean) => void): Unsubscribe };
  subscribeNavigation?: (listener: (id?: Id) => void) => Unsubscribe;
  shortcutPlatform?: "darwin" | "win32" | "linux";
  subscribeCommands?: (listener: (request: WorkspaceCommandRequest) => void) => Unsubscribe;
  completeCommand?: (id: string, allow: boolean) => Promise<void>;
  viewer: Viewer;
  profile?: SessionProfile;
  device: Device;
  renameDevice?(name: string): Promise<Device>;
  subscribeDevice?(listener: (device: Device) => void): Unsubscribe;
  cloud: WorkspaceCloud;
  outbox: WorkspaceOutbox;
  drain(): Promise<void>;
  pause?(): void;
  resume?(): void;
  copyText(text: string): Promise<void>;
  copyFile(file: NativeFile): Promise<void>;
  saveFile(file: NativeFile): Promise<boolean>;
  shareFile?: (file: NativeFile) => Promise<boolean>;
  accountSignOut?: AccountSignOut;
  signOut(): Promise<void>;
  getLaunchAtLogin?: () => Promise<boolean>;
  setLaunchAtLogin?: (enabled: boolean) => Promise<void>;
  pendingNativeCount?: () => Promise<number>;
  initialNativeError?: string;
  readClipboard?: () => Promise<ClipboardSnapshot>;
  subscribeNativeShares?: (listener: () => void) => Unsubscribe;
  drainNativeShares?: () => Promise<Id | undefined>;
  nativeUpdates?: NativeUpdateClient;
  reloadPage?: () => void;
};

type Theme = "system" | "light" | "dark";

function newId(): Id { return IdSchema.parse(crypto.randomUUID()); }

function readConfirmedContexts(key: string): ReadonlySet<Id> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(stored)) return new Set(stored.filter((id): id is Id => IdSchema.safeParse(id).success));
  } catch { /* A missing or unavailable cache must not prevent sharing. */ }
  return new Set();
}

function bytesBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

export function deriveTitle(content: Content): string {
  const candidate = content.kind === "attachment" ? content.name : content.text.split(/\r?\n/, 1)[0]!.trim();
  return (candidate || (content.kind === "code" ? "Code snippet" : "Shared note")).slice(0, 160);
}

export function sharePartsFromSnapshot(snapshot: ClipboardSnapshot): SharePart[] {
  return [
    ...(snapshot.text?.length ? [{ content: { kind: "text" as const, text: snapshot.text } }] : []),
    ...snapshot.files.map(file => ({ content: { kind: "attachment" as const, name: file.name, contentType: file.contentType, size: file.bytes.byteLength }, bytes: file.bytes })),
  ];
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / 1024 / 1024).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function Icon({ children }: { children: ReactNode }) {
  return <span className="icon" aria-hidden="true">{children}</span>;
}

type ClipboardConfirmation = { source?: "drop"; id: string; target: Id; title: string; parts: SharePart[]; owner: WorkspaceServices };
type WorkspacePanel =
  | { kind: "context"; context: ContextRecord }
  | { kind: "rename"; context: ContextRecord }
  | { kind: "delete-context"; context: ContextRecord }
  | { kind: "item"; item: ItemRecord }
  | { kind: "delete-item"; item: ItemRecord }
  | { kind: "clipboard"; snapshot: ClipboardConfirmation }
  | { kind: "add"; contextId: Id; title: string }
  | { kind: "voice-intro"; target: VoiceTarget }
  | { kind: "voice-cancel"; identity: ItemIdentity; owner: WorkspaceServices }
  | { kind: "settings" | "signout" | "dictionary" };

export function ContextWorkspace({ services }: { services: WorkspaceServices }) {
  return <AccountWorkspace key={`${services.outbox.namespace}:${services.viewer.uid}:${services.device.id}`} services={services} />;
}

function AccountWorkspace({ services }: { services: WorkspaceServices }) {
  const viewer = useSyncExternalStore(services.profile?.subscribe ?? emptySubscribe, services.profile?.getSnapshot ?? (() => services.viewer));
  const profileState = useSyncExternalStore(services.profile?.getState ? services.profile.subscribe : emptySubscribe, services.profile?.getState ?? defaultProfileState);
  const [contexts, setContexts] = useState<ContextRecord[]>([]);
  const confirmedKey = `mdc-confirmed:${services.outbox.namespace}`;
  const [confirmedContextIds, setConfirmedContextIds] = useState(() => readConfirmedContexts(confirmedKey));
  const confirmedContextIdsRef = useRef(confirmedContextIds);
  confirmedContextIdsRef.current = confirmedContextIds;
  const voiceNavigationLock = useRef<Id | undefined>(undefined);
  const navigation = useNavigation(services.outbox.namespace, services.initialContextId, voiceNavigationLock);
  const { selectedId, select, draftContext, text, codeMode } = navigation;
  const setSelectedId = useCallback((id?: Id, replace?: boolean) => {
    if (!voiceNavigationLock.current || voiceNavigationLock.current === id) select(id, replace);
  }, [select]);
  const setText = (text: string) => navigation.patch({ text });
  const setCodeMode = (change: (value: boolean) => boolean) => navigation.patch({ code: change(codeMode) });
  const setDraftContext = (context?: ContextRecord) => navigation.patch(context ? { title: context.title } : { local: false });
  const [items, setItems] = useState<ItemRecord[]>([]);
  const [optimisticItems, setOptimisticItems] = useState<ItemRecord[]>([]);
  const [queuedVoice, setQueuedVoice] = useState<QueuedShare[]>([]);
  const [retainedNativeVoice, setRetainedNativeVoice] = useState<NativeVoiceItem[]>([]);
  const [transcriptionRetries, setTranscriptionRetries] = useState<Record<string, string>>({});
  const [queuedMessages, setQueuedMessages] = useState<Map<string, QueuedMessage>>(new Map());
  const [syncRetries, setSyncRetries] = useState<Record<string, "retrying" | "failed">>({});
  const syncRetrying = useRef(new Set<string>());
  const confirmedVoiceItems = useRef(new Set<string>());
  const acknowledgedNativeVoice = useRef(new Set<string>());
  const localCapture = useSyncExternalStore(services.webVoice?.subscribe ?? emptySubscribe, services.webVoice?.state ?? noCapture);
  const [search, setSearch] = useState("");

  const [aiEnabled, setAiEnabled] = useState<boolean>();
  const [panel, setPanel] = useState<WorkspacePanel>();
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [chatMenu, setChatMenu] = useState<{ context: ContextRecord; anchor: ChatMenuAnchor; opener: HTMLElement; owner: WorkspaceServices }>();
  const pendingPins = useRef(new Set<Id>());
  const [, setPinRevision] = useState(0);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", update); window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  const settingsOpen = panel?.kind === "settings";
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [compact, setCompact] = useState(() => window.matchMedia?.("(max-width: 839px)").matches ?? false);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string>();
  const [accountBlocked, setAccountBlocked] = useState(false);
  const [signOutSummary, setSignOutSummary] = useState<SignOutSummary>();
  const signOutFlow = useMemo(() => services.accountSignOut ?? createAccountSignOut({
    namespace: services.outbox.namespace,
    pause: () => { services.pause?.(); return () => services.resume?.(); },
    settle: async () => { await services.webVoice?.settle(); },
    ...(services.webVoice ? { readWebVoice: () => services.webVoice!.state().itemId, discardWebVoice: () => services.webVoice!.discard() } : {}),
    ...(services.nativeVoice ? { readNativeVoice: async () => nativeVoiceInventory(await services.nativeVoice!.state()) } : {}),
    signOut: async cleanup => { await services.signOut(); await cleanup(); },
  }), [services]);
  const backgroundRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const keepRecordingRef = useRef<HTMLButtonElement>(null);
  const panelOpener = useRef<HTMLElement | null>(null);
  const panelRef = useRef(panel); panelRef.current = panel;
  const pendingPublishes = useRef(new Set<Promise<unknown>>());
  const pendingLocalInput = useRef(new Set<Promise<unknown>>());
  const lifecycleLocked = useRef(false);
  const [lifecycleSaving, setLifecycleSaving] = useState(false);
  const trackLocalInput = (operation: Promise<unknown>) => {
    pendingLocalInput.current.add(operation);
    void operation.finally(() => pendingLocalInput.current.delete(operation));
  };
  const clipboardBusy = useRef(false);
  const sendsInFlight = useRef(new Set<string>());
  const [, setSendTick] = useState(0);
  const binarySent = useRef(new Set<string>());
  const fileTarget = useRef<{ id: Id; owner: WorkspaceServices } | undefined>(undefined);
  const pickerWakeups = useRef(new Set<(cancelled?: boolean) => void>());
  const [renameText, setRenameText] = useState("");
  const [queueCount, setQueueCount] = useState(0);
  const [deletionCount, setDeletionCount] = useState(0);
  const [deletionFailed, setDeletionFailed] = useState(false);
  const [activeDeletions, setActiveDeletions] = useState(0);
  const unsafeLifecycle = useRef(false);
  unsafeLifecycle.current = dialogBusy || accountBlocked || activeDeletions > 0;
  const [syncStreams, setSyncStreams] = useState({
    contexts: { fromCache: false, pending: false, failed: false },
    items: { fromCache: false, pending: false, failed: false },
    deleted: { confirmed: !services.cloud.refreshDeletedContexts, failed: false },
    deletedItems: { confirmed: !services.cloud.refreshDeletedItems, failed: false },
  });
  const [error, setError] = useState(services.initialNativeError);
  const [toast, setToast] = useState<string>();
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("mdc-theme") as Theme | null) ?? "system");
  const [deviceName, setDeviceName] = useState(services.device.name);
  useEffect(() => {
    setDeviceName(services.device.name);
    return services.subscribeDevice?.(current => setDeviceName(current.name));
  }, [services]);
  const [launchAtLogin, setLaunchAtLoginState] = useState<boolean>();
  const [refreshing, setRefreshing] = useState(false);
  const refreshError = useRef<string | undefined>(undefined);
  const [active, setActive] = useState(() => services.activity?.initialActive ?? true);
  const hour12 = useHour12(services.getHour12, active);
  const fileInput = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const localQueuedContexts = useRef(new Set<Id>());
  const nativeVoiceContexts = useRef(new Set<Id>());
  const readKey = `mdc-read:${services.viewer.uid}:${services.device.id}`;
  const lastRead = useRef<Record<string, number>>((() => {
    try { return JSON.parse(localStorage.getItem(readKey) ?? "{}"); } catch { return {}; }
  })());

  const showToast = useCallback((message: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = window.setTimeout(() => setToast(undefined), 2600);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  useEffect(() => {
    try { localStorage.setItem(confirmedKey, JSON.stringify([...confirmedContextIds])); }
    catch { /* Firestore still verifies ownership when the listener connects. */ }
  }, [confirmedContextIds, confirmedKey]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("mdc-theme", theme);
  }, [theme]);
  useEffect(() => {
    if (!services.getLaunchAtLogin) return;
    void services.getLaunchAtLogin().then(setLaunchAtLoginState).catch(() => setError("Could not read the startup setting"));
  }, [services]);
  useEffect(() => services.activity?.subscribe(setActive), [services.activity]);

  useEffect(() => {
    if (!services.settings) return;
    let active = true;
    const refresh = () => { void services.settings!.getSettings().then(value => { if (active) setAiEnabled(value.aiTitlesEnabled); }).catch(() => { if (active) setError("Could not load AI title settings"); }); };
    refresh(); window.addEventListener("focus", refresh);
    return () => { active = false; window.removeEventListener("focus", refresh); };
  }, [services.settings, settingsOpen]);

  const seenContexts = useRef<Set<Id> | undefined>(undefined);
  const acknowledged = useRef(new Set<Id>());
  const deleted = useRef(new Set<Id>());
  const deletedItems = useRef(new Set<string>());
  const knownDeletedItems = useRef(new Map<string, ItemIdentity>());
  const isItemDeleted = useCallback((item: ItemRecord) => deletedItems.current.has(itemKey(item.contextId, item.id)), []);
  const suppressCatchupAutoSelect = useRef(false);
  const backgroundInactive = useRef(false);
  const streamVersions = useRef({ contexts: 0, deleted: 0, deletedItems: 0, items: 0 });
  const deletionCleanup = useMemo(() => new DeletionCleanup(), [services.outbox]);
  const catchup = useRef(new ForegroundCatchup());
  const signingOut = useRef(false);
  const nativeReconcile = useRef<(() => void) | undefined>(undefined);
  const itemStatusScope = useRef<Id | undefined>(undefined);
  const live = useRef({ services, active, mounted: true });
  live.current.services = services;
  live.current.active = active;
  const isLive = useCallback(() => (services.accessActive?.() ?? true) && !signingOut.current && live.current.mounted && live.current.services === services
    && (services.platformKind !== "android" || live.current.active), [services]);
  const loadOrigins = useCallback((ids: Id[]) => services.cloud.getContextOrigins?.(ids) ?? Promise.resolve([]), [services]);
  const { origins, refresh: refreshOrigins } = useContextOrigins({ owner: services, contexts, confirmedIds: confirmedContextIds,
    enabled: !accountBlocked, active, deviceName, accessMode: services.accessMode, accessActive: services.accessActive,
    load: services.cloud.getContextOrigins ? loadOrigins : undefined });
  const restorePanelFocus = useCallback((preferred?: HTMLElement | null) => {
    const opener = preferred ?? panelOpener.current;
    window.setTimeout(() => {
      if (panelRef.current || !live.current.mounted) return;
      if (opener?.isConnected && !opener.matches(":disabled") && !opener.closest("[inert]")) opener.focus({ preventScroll: true });
      else {
        const row = sidebarRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
        (row && !row.closest("[inert]") ? row : menuRef.current)?.focus({ preventScroll: true });
      }
    }, 0);
  }, []);
  const closePanel = useCallback((force = false, focus?: HTMLElement | null) => {
    if (!force && (dialogBusy || accountBlocked)) return;
    setPanel(undefined); setDialogError(undefined); restorePanelFocus(focus);
  }, [accountBlocked, dialogBusy, restorePanelFocus]);
  const openPanel = (next: WorkspacePanel, opener = document.activeElement as HTMLElement | null) => {
    if (accountBlocked) return;
    if (!panelRef.current) panelOpener.current = opener;
    setDialogError(undefined); setPanel(next);
  };
  const closeDrawer = useCallback((restore = true) => {
    setDrawerOpen(false);
    if (restore) window.setTimeout(() => menuRef.current?.focus({ preventScroll: true }), 0);
  }, []);
  useEffect(() => {
    const query = window.matchMedia?.("(max-width: 839px)");
    if (!query) return;
    let lastFocus: HTMLElement | null = null;
    const focused = (event: FocusEvent) => { if (event.target instanceof HTMLElement) lastFocus = event.target; };
    const changed = () => {
      setCompact(query.matches);
      if (!query.matches) {
        setDrawerOpen(false);
        if (lastFocus?.classList.contains("drawer-close")) window.setTimeout(() => (sidebarRef.current?.querySelector<HTMLElement>('[aria-current="page"]') ?? sidebarRef.current?.querySelector<HTMLElement>(".new-context"))?.focus({ preventScroll: true }), 0);
        else if (lastFocus?.classList.contains("menu-button")) window.setTimeout(() => mainRef.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true }), 0);
      } else if (lastFocus && sidebarRef.current?.contains(lastFocus)) window.setTimeout(() => menuRef.current?.focus({ preventScroll: true }), 0);
    };
    query.addEventListener("change", changed); window.addEventListener("focusin", focused);
    return () => { query.removeEventListener("change", changed); window.removeEventListener("focusin", focused); };
  }, []);
  useLayoutEffect(() => {
    if (sidebarRef.current) sidebarRef.current.inert = compact && !drawerOpen;
    if (mainRef.current) mainRef.current.inert = compact && drawerOpen;
    if (compact && drawerOpen && !panel) sidebarRef.current?.querySelector<HTMLElement>(".drawer-close")?.focus({ preventScroll: true });
  }, [compact, drawerOpen, panel]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (panel) { event.preventDefault(); closePanel(); }
        else if (drawerOpen) { event.preventDefault(); closeDrawer(); }
      } else if (!panel && compact && drawerOpen && sidebarRef.current) trapFocus(event, sidebarRef.current);
    };
    const back = (event: Event) => {
      if (panel) { event.preventDefault(); closePanel(); }
      else if (drawerOpen) { event.preventDefault(); closeDrawer(); }
    };
    window.addEventListener("keydown", key); window.addEventListener("mdc:back", back);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("mdc:back", back); };
  }, [panel, compact, drawerOpen, closePanel, closeDrawer]);
  useEffect(() => { setChatMenu(undefined); setPanel(undefined); setDrawerOpen(false); clipboardBusy.current = false; signingOut.current = false; setAccountBlocked(false); setDeletionCount(0); setDeletionFailed(false); setActiveDeletions(0); setSignOutSummary(undefined); sendsInFlight.current.clear(); }, [services]);

  const refreshers = useRef({ contexts: new ForegroundRefresh(), deleted: new ForegroundRefresh(), deletedItems: new ForegroundRefresh(), items: new ForegroundRefresh() });
  const applyDeleted = useCallback(async (ids: Id[]) => {
    if (!isLive()) return;
    for (const id of ids) deleted.current.add(id);
    const capture = services.webVoice?.state();
    if (capture?.contextId && deleted.current.has(capture.contextId)) services.webVoice?.discard();
    if (voiceNavigationLock.current && deleted.current.has(voiceNavigationLock.current)) voiceNavigationLock.current = undefined;
    if (panelRef.current?.kind === "clipboard" && deleted.current.has(panelRef.current.snapshot.target)) {
      closePanel(true); setError("The target chat was deleted. Pasted files were not sent. Choose another chat and paste again.");
    }
    navigation.remove(ids);
    setContexts(current => current.filter(context => !deleted.current.has(context.id)));
    setOptimisticItems(current => current.filter(item => !deleted.current.has(item.contextId)));
    setQueuedVoice(current => current.filter(item => !deleted.current.has(item.contextId)));
    setConfirmedContextIds(current => {
      const retained = [...current].filter(id => !deleted.current.has(id));
      return retained.length === current.size ? current : new Set(retained);
    });
    for (const id of ids) localQueuedContexts.current.delete(id);
    if (deleted.current.has(navigation.selectedRef.current.id)) setSelectedId(undefined);
    // Retry known failed tombstones too, even if a subsequent snapshot omits them.
    const currentCleanup = deletionCleanup.reconcile(deleted.current,
      id => services.outbox.removeContext?.(id) ?? Promise.resolve());
    try {
      await currentCleanup;
      if (!isLive()) return;
      setSyncStreams(current => ({ ...current, deleted: { confirmed: true, failed: false } }));
    } catch (cause) {
      if (!isLive()) throw cause;
      setSyncStreams(current => ({ ...current, deleted: { confirmed: false, failed: true } }));
      setError("Could not remove local pending shares");
      throw cause;
    }
  }, [deletionCleanup, isLive, navigation.remove, services.outbox, services.webVoice, setSelectedId]);
  const applyDeletedItems = useCallback(async (records: ItemIdentity[]) => {
    if (!isLive()) return;
    for (const item of records) {
      const key = itemKey(item.contextId, item.itemId);
      deletedItems.current.add(key);
      knownDeletedItems.current.set(key, item);
    }
    setItems(current => current.filter(item => !isItemDeleted(item)));
    setOptimisticItems(current => current.filter(item => !isItemDeleted(item)));
    setQueuedVoice(current => current.filter(item => !deletedItems.current.has(itemKey(item.contextId, item.itemId))));
    try {
      await deletionCleanup.reconcile(knownDeletedItems.current.keys(), key => {
        const item = knownDeletedItems.current.get(key)!;
        return services.outbox.removeItem?.(item.contextId, item.itemId) ?? Promise.resolve();
      });
      if (isLive()) setSyncStreams(current => ({ ...current, deletedItems: { confirmed: true, failed: false } }));
    } catch (cause) {
      if (isLive()) {
        setSyncStreams(current => ({ ...current, deletedItems: { confirmed: false, failed: true } }));
        setError("Could not remove local pending items");
      }
      throw cause;
    }
  }, [deletionCleanup, isItemDeleted, isLive, services.outbox]);
  const mergeContextSnapshot = useCallback((records: ContextRecord[], currentId: Id) => {
    const remote = records.filter(context => !deleted.current.has(context.id));
    const confirmed = remote.filter(context => context.syncState === "synced" || context.syncState === "cached");
    for (const context of confirmed) localQueuedContexts.current.delete(context.id);
    setConfirmedContextIds(current => {
      const incoming = confirmed.filter(context => !current.has(context.id));
      return incoming.length ? new Set([...current, ...incoming.map(context => context.id)]) : current;
    });
    const remoteIds = new Set(remote.map(context => context.id));
    setContexts(current => [
      ...current.filter(context => localQueuedContexts.current.has(context.id) && !remoteIds.has(context.id) && !deleted.current.has(context.id)),
      ...remote.map(context => ({
        ...context,
        unread: context.id !== currentId && context.updatedAt > (lastRead.current[context.id] ?? context.createdAt),
      })),
    ]);
  }, []);
  useEffect(() => {
    live.current.mounted = true;
    setRefreshing(false);
    return () => {
      live.current.mounted = false;
      catchup.current.invalidate();
      for (const refresher of Object.values(refreshers.current)) refresher.invalidate();
    };
  }, [services]);
  useEffect(() => {
    if (services.platformKind === "android" && !active) return;
    return services.cloud.subscribeContexts((snapshot) => {
    if (!isLive()) return;
    streamVersions.current.contexts += 1;
    const currentId = navigation.selectedRef.current.id;
    setSyncStreams(current => ({ ...current, contexts: { fromCache: snapshot.fromCache, pending: snapshot.hasPendingWrites, failed: snapshot.fromCache && current.contexts.failed } }));
    if (!snapshot.fromCache) {
      const ready = snapshot.records.filter(c => c.syncState === "synced" && c.ready !== false);
      if (seenContexts.current && !suppressCatchupAutoSelect.current) {
        const incoming = ready.filter(c => !seenContexts.current!.has(c.id) && c.originDeviceId !== services.device.id && !localQueuedContexts.current.has(c.id))
          .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
        if (incoming[0]) setSelectedId(incoming[0].id);
      } else seenContexts.current = new Set();
      for (const context of ready) seenContexts.current.add(context.id);
      for (const context of snapshot.records) if (context.syncState === "synced") acknowledged.current.add(context.id);
      if (acknowledged.current.has(currentId) && !snapshot.records.some(c => c.id === currentId) && !localQueuedContexts.current.has(currentId) && !nativeVoiceContexts.current.has(currentId)) setSelectedId(undefined);
      else if (!navigation.selectedRef.current.drafts[currentId]?.local && !snapshot.records.some(c => c.id === currentId) && !localQueuedContexts.current.has(currentId) && !nativeVoiceContexts.current.has(currentId)) setError("This context is unavailable or has been deleted");
    }
    mergeContextSnapshot(snapshot.records, currentId);
    }, cause => {
      if (!isLive()) return;
      streamVersions.current.contexts += 1;
      setSyncStreams(current => ({ ...current, contexts: { ...current.contexts, failed: true } }));
      setError(cause.message || "Could not load contexts");
    });
  }, [active, isLive, mergeContextSnapshot, navigation.selectedRef, services.cloud, services.device.id, services.platformKind, setSelectedId]);

  useEffect(() => {
    if (services.platformKind === "android" && !active) return;
    return services.cloud.subscribeDeletedContexts?.(ids => {
    if (!isLive()) return;
    streamVersions.current.deleted += 1;
    void applyDeleted(ids).catch(() => undefined);
    }, () => {
      if (!isLive()) return;
      setSyncStreams(current => ({ ...current, deleted: { confirmed: false, failed: true } }));
      setError("Could not synchronize deletions");
    });
  }, [active, applyDeleted, isLive, services.cloud, services.platformKind]);

  useEffect(() => {
    if (services.platformKind === "android" && !active) return;
    return services.cloud.subscribeDeletedItems?.(records => {
      if (!isLive()) return;
      streamVersions.current.deletedItems += 1;
      void applyDeletedItems(records).catch(() => undefined);
    }, () => {
      if (!isLive()) return;
      setSyncStreams(current => ({ ...current, deletedItems: { confirmed: false, failed: true } }));
      setError("Could not synchronize item deletions");
    });
  }, [active, applyDeletedItems, isLive, services.cloud, services.platformKind]);

  const feedbackOnLockedNavigation = useCallback(() => showToast("Stop recording or wait for the local save before changing chats."), [showToast]);
  useEffect(() => services.subscribeNavigation?.(id => {
    if (!isLive()) return;
    if (voiceNavigationLock.current && id !== voiceNavigationLock.current) { feedbackOnLockedNavigation(); return; }
    setSelectedId(id); setError(undefined);
  }), [feedbackOnLockedNavigation, isLive, services, setSelectedId]);

  useEffect(() => {
    if (!selectedId) return;
    const selected = contexts.find((context) => context.id === selectedId);
    if (!selected) return;
    lastRead.current[selectedId] = selected.updatedAt;
    localStorage.setItem(readKey, JSON.stringify(lastRead.current));
    if (selected.unread) setContexts((current) => current.map((context) => context.id === selectedId ? { ...context, unread: false } : context));
  }, [contexts, readKey, selectedId]);

  const draftTitlesInFlight = useRef(new Set<Id>());
  const drafts = navigation.selectedRef.current.drafts;
  useEffect(() => {
    if (!isLive()) return;
    for (const context of contexts) {
      const draft = drafts[context.id];
      if (context.syncState !== "synced" || deleted.current.has(context.id)) continue;
      if (context.id === navigation.selectedRef.current.id && location.pathname === "/") history.replaceState({}, "", `/contexts/${context.id}`);
      if (!draft?.local) continue;
      const finish = () => {
        const current = navigation.selectedRef.current;
        if (!isLive() || deleted.current.has(context.id) || !current.drafts[context.id]?.local || current.drafts[context.id]?.title !== draft.title) return;
        navigation.commit(context.id);
      };
      if (draft.title === "New context") { finish(); continue; }
      if (!online || draftTitlesInFlight.current.has(context.id)) continue;
      draftTitlesInFlight.current.add(context.id);
      void services.cloud.renameContext(context.id, draft.title, "voice-draft").then(finish).catch(() => {
        if (isLive()) setError("Could not sync the name chosen for this chat. Retry when online.");
      }).finally(() => draftTitlesInFlight.current.delete(context.id));
    }
  }, [contexts, drafts, isLive, navigation.commit, navigation.selectedRef, online, services.cloud]);
  const selectedContextConfirmed = selectedId !== undefined && confirmedContextIds.has(selectedId);
  const selectedOrigin = contexts.find(context => context.id === selectedId)?.originDeviceId;
  const createsVoiceContext = !selectedContextConfirmed && Boolean(navigation.selectedRef.current.drafts[selectedId]?.local ||
    localQueuedContexts.current.has(selectedId) || retainedNativeVoice.some(record => record.contextId === selectedId && record.createsContext));
  const nativeBinding = { chatOpen: !(compact && drawerOpen) && !panel, uid: services.viewer.uid, deviceId: services.device.id, contextId: selectedId, createsContext: createsVoiceContext,
    ...(createsVoiceContext ? { originDeviceId: services.device.id } : selectedOrigin ? { originDeviceId: selectedOrigin } : {}) };
  const allowedVoiceTarget = services.accessMode !== "own" || nativeBinding.originDeviceId === services.device.id;
  const nativeRecorder = useNativeVoice(services.nativeVoice, nativeBinding, active && !accountBlocked && (services.accessActive?.() ?? true));
  const nativeState = nativeRecorder.state;
  const busyRecording = nativeRecorder.busy || nativeState.recording || nativeState.starting || nativeState.saving || localCapture.phase === "starting" || localCapture.phase === "recording" || localCapture.phase === "saving";
  const recordingTarget = services.nativeVoice ? nativeState.contextId : localCapture.contextId;
  voiceNavigationLock.current = busyRecording ? recordingTarget ?? selectedId : undefined;
  const pausePlayback = useCallback(() => {
    for (const media of mainRef.current?.querySelectorAll<HTMLMediaElement>("audio,video") ?? []) if (!media.paused) media.pause();
  }, []);
  useLayoutEffect(() => { if (busyRecording) pausePlayback(); }, [busyRecording, pausePlayback]);
  const voiceStatus: CaptureState = services.nativeVoice ? {
    phase: nativeState.saving ? "saving" : nativeState.starting ? "starting" : nativeState.recording ? "recording" : nativeRecorder.busy ? "starting" : "idle",
    ...(nativeState.itemId ? { itemId: nativeState.itemId } : {}),
    ...(nativeState.createdAt ? { createdAt: nativeState.createdAt } : {}),
    ...(nativeState.error || nativeRecorder.error ? { error: (nativeState.error || nativeRecorder.error)! } : {}),
    ...(nativeState.needsLogin ? { notice: "Sign in again to sync recordings saved on this device." } : nativeState.notice ? { notice: nativeState.notice } : {}),
  } : localCapture;
  const settingsBridge = services.nativeVoice;
  const notificationSettings = services.platformKind === "android" && voiceStatus.phase === "recording"
    && (nativeState.recordingVisibility === "app-blocked" || nativeState.recordingVisibility === "channel-blocked")
    && settingsBridge?.openRecordingNotificationSettings
    ? { label: nativeState.recordingVisibility === "channel-blocked" ? "Open recording notification settings" : "Open app notification settings",
        open: () => void settingsBridge.openRecordingNotificationSettings!().catch(() => {
          if (isLive()) setError("Open Android Settings to manage Multi Device Context notifications.");
        }) } : undefined;
  const cancellableRecording = voiceStatus.phase === "recording" && recordingTarget && voiceStatus.itemId
    && !accountBlocked && !lifecycleSaving && isLive()
    && !deleted.current.has(recordingTarget) && !deletedItems.current.has(itemKey(recordingTarget, voiceStatus.itemId))
    ? { contextId: recordingTarget, itemId: voiceStatus.itemId } : undefined;
  const cancellation = panel?.kind === "voice-cancel" ? panel : undefined;
  const cancellationIsCurrent = !!(cancellableRecording && cancellation?.owner === services
    && cancellation.identity.contextId === cancellableRecording.contextId && cancellation.identity.itemId === cancellableRecording.itemId);
  useLayoutEffect(() => {
    if (cancellation && !cancellationIsCurrent && !dialogBusy) closePanel(true);
  }, [cancellation, cancellationIsCurrent, dialogBusy, closePanel]);
  const nativePending = useMemo(() => nativeState.pending.filter(item => nativeVoiceVisible(item, services.accessMode ?? "all", services.device.id)),
    [nativeState, services.accessMode, services.device.id]);
  nativeVoiceContexts.current = new Set([...nativePending, ...retainedNativeVoice].map(record => record.contextId));
  useEffect(() => {
    if (!services.nativeVoice || !isLive()) return;
    const removed = nativePending.filter(item => deleted.current.has(item.contextId) || deletedItems.current.has(itemKey(item.contextId, item.itemId)));
    if (nativeState.contextId && nativeState.itemId && (deleted.current.has(nativeState.contextId) || deletedItems.current.has(itemKey(nativeState.contextId, nativeState.itemId)))) {
      void services.nativeVoice.delete({ contextId: nativeState.contextId, itemId: nativeState.itemId }).catch(() => {});
    }
    for (const item of removed) void services.nativeVoice.delete({ contextId: item.contextId, itemId: item.itemId }).catch(() => {});
  }, [items, contexts, nativePending, nativeState.contextId, nativeState.itemId, services.nativeVoice, isLive]);
  useEffect(() => {
    for (const receipt of nativeState.accepted ?? []) acknowledgedNativeVoice.current.add(itemKey(receipt.contextId, receipt.itemId));
    setRetainedNativeVoice(current => {
      const available = new Map(nativePending.map(record => [itemKey(record.contextId, record.itemId), record]));
      for (const record of current) {
        const key = itemKey(record.contextId, record.itemId);
        if (!available.has(key) && acknowledgedNativeVoice.current.has(key)) available.set(key, record);
      }
      return [...available.values()].filter(record => !deleted.current.has(record.contextId) && !deletedItems.current.has(itemKey(record.contextId, record.itemId))
        && !confirmedVoiceItems.current.has(itemKey(record.contextId, record.itemId))
        && nativeVoiceVisible(record, services.accessMode ?? "all", services.device.id));
    });
  }, [nativeState, nativePending, services.accessMode, services.device.id]);
  useEffect(() => {
    if (itemStatusScope.current !== selectedId) {
      itemStatusScope.current = selectedId;
      setSyncStreams(current => ({ ...current, items: { fromCache: false, pending: false, failed: false } }));
    }
    if (!selectedId || !selectedContextConfirmed) { setItems([]); return; }
    if (services.platformKind === "android" && !active) return;
    streamVersions.current.items += 1;
    return services.cloud.subscribeItems(selectedId, (snapshot) => {
      if (!isLive() || navigation.selectedRef.current.id !== selectedId) return;
      streamVersions.current.items += 1;
      setItems(snapshot.records.filter(item => !isItemDeleted(item)));
      setSyncStreams(current => ({ ...current, items: { fromCache: snapshot.fromCache, pending: snapshot.hasPendingWrites, failed: snapshot.fromCache && current.items.failed } }));
      const cloudIds = new Set(snapshot.records.map((item) => item.id));
      if (!snapshot.fromCache) {
        for (const item of snapshot.records) if (item.voiceNote && item.ready) confirmedVoiceItems.current.add(itemKey(item.contextId, item.id));
        setQueuedVoice(current => current.filter(item => !confirmedVoiceItems.current.has(itemKey(item.contextId, item.itemId))));
        setRetainedNativeVoice(current => current.filter(item => !confirmedVoiceItems.current.has(itemKey(item.contextId, item.itemId))));
        setTranscriptionRetries(current => {
          const next = { ...current };
          for (const item of snapshot.records) if (item.transcription?.state !== "failed") delete next[itemKey(item.contextId, item.id)];
          return next;
        });
      }
      setOptimisticItems((current) => current.filter((item) => item.contextId !== selectedId || !cloudIds.has(item.id)));
    }, (cause) => {
      if (!isLive() || navigation.selectedRef.current.id !== selectedId) return;
      streamVersions.current.items += 1;
      setSyncStreams(current => ({ ...current, items: { ...current.items, failed: true } }));
      setError(cause.message || "Could not load shared items");
    });
  }, [active, isItemDeleted, isLive, navigation.selectedRef, selectedContextConfirmed, selectedId, services.cloud, services.platformKind]);

  const voiceContexts = new Map<Id, ContextRecord>();
  for (const record of [...queuedVoice, ...retainedNativeVoice]) if (!deleted.current.has(record.contextId) && !deletedItems.current.has(itemKey(record.contextId, record.itemId))) {
    const time = "queuedAt" in record ? record.capturedAt ?? record.queuedAt : record.createdAt;
    const context = voiceContexts.get(record.contextId);
    if (context) context.updatedAt = Math.max(context.updatedAt, time);
    else voiceContexts.set(record.contextId, { id: record.contextId, title: "title" in record ? record.title : "Voice note", createdAt: time, updatedAt: time, syncState: "pending" });
  }
  const byContextId = new Map<Id, ContextRecord>();
  for (const context of [...navigation.localContexts, ...contexts, ...voiceContexts.values()]) {
    if (!byContextId.has(context.id)) byContextId.set(context.id, context);
  }
  const allContexts = [...byContextId.values()].sort((left, right) => {
    const pinnedOrder = comparePinnedContexts(left, right);
    if (pinnedOrder) return pinnedOrder;
    // Keep saved local recordings discoverable while their chats are waiting to sync.
    const leftLocal = !confirmedContextIds.has(left.id) && voiceContexts.get(left.id);
    const rightLocal = !confirmedContextIds.has(right.id) && voiceContexts.get(right.id);
    if (leftLocal && rightLocal) return rightLocal.updatedAt - leftLocal.updatedAt;
    return Number(Boolean(rightLocal)) - Number(Boolean(leftLocal));
  });
  useEffect(() => {
    if (chatMenu && (chatMenu.owner !== services || accountBlocked || panel || !allContexts.some(context => context.id === chatMenu.context.id))) setChatMenu(undefined);
  }, [chatMenu, services, accountBlocked, panel, allContexts]);
  const selected = allContexts.find((context) => context.id === selectedId);
  const visibleContexts = allContexts.filter((context) => context.title.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const voiceItems: ItemRecord[] = [
    ...queuedVoice.map((record): ItemRecord => ({ id: record.itemId, contextId: record.contextId, content: record.content, device: record.device,
      createdAt: record.capturedAt ?? record.queuedAt, ready: true, syncState: record.status, voiceNote: true,
      ...(record.durationMs ? { durationMs: record.durationMs } : {}) })),
    ...retainedNativeVoice.map((record): ItemRecord => ({ id: record.itemId, contextId: record.contextId,
      content: { kind: "attachment", name: record.name, contentType: record.contentType, size: record.size }, device: services.device,
      createdAt: record.createdAt, ready: true, syncState: record.status === "uploading" ? "pending" : record.status, voiceNote: true,
      ...(record.durationMs && Number.isSafeInteger(record.durationMs) && record.durationMs > 0 ? { durationMs: record.durationMs } : {}) })),
  ];
  const visibleItems = [...new Map([...queuedMessages.values()].map(queued => queued.item).concat(optimisticItems, voiceItems, items)
    .filter(item => item.contextId === selectedId && !isItemDeleted(item) && !deleted.current.has(item.contextId)).map(item => [item.id, item])).values()]
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));

  const scroll = useTimelineScroll(selectedId, visibleItems.map(item => item.id));
  const savedChat = nativeState.savedChat;
  const handledShortcut = useRef<string | undefined>(undefined);
  const acknowledgedShortcut = useRef<string | undefined>(undefined);
  const [focusSavedItem, setFocusSavedItem] = useState<ItemIdentity>();
  const [highlightedSavedItem, setHighlightedSavedItem] = useState<ItemIdentity>();
  useEffect(() => {
    const bridge = services.nativeVoice;
    if (!savedChat || !bridge?.acknowledgeSavedChat || !active || !isLive() || accountBlocked ||
      lifecycleSaving || dialogBusy || busyRecording || nativeState.needsLogin) return;
    if (!IdSchema.safeParse(savedChat.contextId).success || !IdSchema.safeParse(savedChat.itemId).success) return;
    const key = itemKey(savedChat.contextId, savedChat.itemId);
    if (handledShortcut.current !== key && !deleted.current.has(savedChat.contextId) && !deletedItems.current.has(key)) {
      handledShortcut.current = key;
      setChatMenu(undefined);
      setPanel(undefined);
      setDialogError(undefined);
      closeDrawer(false);
      setError(undefined);
      setSelectedId(savedChat.contextId);
      setFocusSavedItem(savedChat);
    }
    if (acknowledgedShortcut.current !== key) {
      acknowledgedShortcut.current = key;
      void bridge.acknowledgeSavedChat(savedChat).catch(() => {
        if (acknowledgedShortcut.current === key) acknowledgedShortcut.current = undefined;
      });
    }
  }, [savedChat, services.nativeVoice, active, isLive, accountBlocked, lifecycleSaving, dialogBusy,
    busyRecording, nativeState.needsLogin, closeDrawer, setSelectedId]);
  const savedCardVisible = focusSavedItem?.contextId === selectedId && visibleItems.some(item => item.id === focusSavedItem.itemId && item.voiceNote);
  useEffect(() => {
    if (!focusSavedItem) return;
    if (focusSavedItem.contextId !== selectedId) { setFocusSavedItem(undefined); return; }
    if (!active || !savedCardVisible) return;
    const card = mainRef.current?.querySelector<HTMLElement>(`.voice-item[data-item-id="${focusSavedItem.itemId}"]`);
    if (!card) return;
    card.setAttribute("data-shortcut-focus", "");
    card.focus({ preventScroll: true });
    const clearShortcutFocus = () => card.removeAttribute("data-shortcut-focus");
    if (card.ownerDocument.activeElement === card) card.addEventListener("blur", clearShortcutFocus, { once: true });
    else clearShortcutFocus();
    card.scrollIntoView?.({ block: "nearest" });
    setHighlightedSavedItem(focusSavedItem);
    setFocusSavedItem(undefined);
  }, [active, selectedId, focusSavedItem, savedCardVisible]);
  useEffect(() => {
    if (!highlightedSavedItem) return;
    if (highlightedSavedItem.contextId !== selectedId) { setHighlightedSavedItem(undefined); return; }
    const timer = window.setTimeout(() => setHighlightedSavedItem(undefined), 1_600);
    return () => window.clearTimeout(timer);
  }, [highlightedSavedItem, selectedId]);

  const refresh = useCallback((manual = false): Promise<void> => {
    if (manual && isLive()) refreshOrigins();
    if (!isLive() || !services.cloud.refreshContexts || !services.cloud.refreshDeletedContexts) return Promise.resolve();
    const selectedAtStart = navigation.selectedRef.current.id;
    const scope = services.viewer.uid;
    let complete = false;
    const reportRefreshError = (message: string) => { refreshError.current = message; setError(message); };
    return catchup.current.run(scope, async owns => {
      const current = () => owns() && isLive();
      if (!current()) return;
      setRefreshing(true);
      if (services.checkAccess) {
        services.pause?.();
        await services.checkAccess();
        if (!current()) return;
      }
      for (const refresher of Object.values(refreshers.current)) refresher.invalidate();
      const versionsAtStart = { ...streamVersions.current };
      suppressCatchupAutoSelect.current = true;
      const tasks: Promise<void>[] = [
        refreshers.current.contexts.run(`${services.viewer.uid}:contexts`, () => services.cloud.refreshContexts!(), snapshot => {
          if (!current() || streamVersions.current.contexts !== versionsAtStart.contexts) return;
          for (const context of snapshot.records) seenContexts.current?.add(context.id);
          mergeContextSnapshot(snapshot.records, navigation.selectedRef.current.id);
          setSyncStreams(current => ({ ...current, contexts: { fromCache: snapshot.fromCache, pending: snapshot.hasPendingWrites, failed: false } }));
        }),
        refreshers.current.deleted.run(`${services.viewer.uid}:deleted`, () => services.cloud.refreshDeletedContexts!(), async ids => {
          if (!current()) return;
          if (streamVersions.current.deleted === versionsAtStart.deleted) return applyDeleted(ids);
        }),
        refreshers.current.deletedItems.run(`${services.viewer.uid}:deleted-items`, () => services.cloud.refreshDeletedItems?.() ?? Promise.resolve([]), async records => {
          if (!current()) return;
          if (streamVersions.current.deletedItems === versionsAtStart.deletedItems) return applyDeletedItems(records);
        }),
      ];
      if (selectedAtStart && confirmedContextIdsRef.current.has(selectedAtStart) && services.cloud.refreshItems) {
        tasks.push(refreshers.current.items.run(`${services.viewer.uid}:${selectedAtStart}`, () => services.cloud.refreshItems!(selectedAtStart), snapshot => {
          if (!current() || navigation.selectedRef.current.id !== selectedAtStart || streamVersions.current.items !== versionsAtStart.items) return;
          setItems(snapshot.records.filter(item => !isItemDeleted(item)));
          const ids = new Set(snapshot.records.map(item => item.id));
          setOptimisticItems(current => current.filter(item => item.contextId !== selectedAtStart || !ids.has(item.id)));
          setSyncStreams(current => ({ ...current, items: { fromCache: snapshot.fromCache, pending: snapshot.hasPendingWrites, failed: snapshot.fromCache && current.items.failed } }));
        }));
      }
      const results = await Promise.allSettled(tasks);
      if (!current()) return;
      if (results[0]?.status === "rejected" && streamVersions.current.contexts === versionsAtStart.contexts) {
        setSyncStreams(state => ({ ...state, contexts: { ...state.contexts, failed: true } }));
      }
      if (results[3]?.status === "rejected" && navigation.selectedRef.current.id === selectedAtStart && streamVersions.current.items === versionsAtStart.items) {
        setSyncStreams(state => ({ ...state, items: { ...state.items, failed: true } }));
      }
      const deletionReady = results[1]?.status === "fulfilled" && results[2]?.status === "fulfilled";
      if (!deletionReady) setSyncStreams(state => ({ ...state, deleted: { confirmed: false, failed: true } }));
      if (results[2]?.status !== "fulfilled") setSyncStreams(state => ({ ...state, deletedItems: { confirmed: false, failed: true } }));
      if (results.some(result => result.status === "rejected")) {
        reportRefreshError(results.every(result => result.status === "rejected") ? "Could not refresh from the server" : "Some data could not be refreshed");
      } else {
        const previousError = refreshError.current;
        setError(message => message === previousError ? undefined : message);
      }
      if (deletionReady) {
        await deletionCleanup.finish(current, () => {
          setSyncStreams(state => ({ ...state, deleted: { confirmed: true, failed: false }, deletedItems: { confirmed: true, failed: false } }));
          if (services.platformKind === "android" || services.checkAccess) services.resume?.();
        });
      }
      complete = deletionReady && results.every(result => result.status === "fulfilled");
    }, cause => {
      if (!isLive()) return;
      if (cause) {
        setSyncStreams(state => ({ ...state, deleted: { confirmed: false, failed: true } }));
        reportRefreshError(cause instanceof Error ? cause.message : "Could not refresh from the server");
      }
      setRefreshing(false);
      if (manual && !cause && complete) showToast("Refresh complete");
      suppressCatchupAutoSelect.current = backgroundInactive.current;
    });
  }, [applyDeleted, applyDeletedItems, deletionCleanup, isItemDeleted, isLive, mergeContextSnapshot, navigation.selectedRef, services, showToast, refreshOrigins]);

  useEffect(() => {
    if ((!services.checkAccess && services.platformKind !== "android") || signingOut.current) return;
    let current = true;
    if (!active) {
      backgroundInactive.current = true;
      suppressCatchupAutoSelect.current = true;
      catchup.current.invalidate();
      for (const refresher of Object.values(refreshers.current)) refresher.invalidate();
      setRefreshing(false);
      services.pause?.();
      void services.cloud.setNetworkEnabled?.(false)?.catch(() => { if (isLive()) setError("Could not pause network access"); });
      return () => { current = false; };
    }
    backgroundInactive.current = false;
    void Promise.resolve(services.cloud.setNetworkEnabled?.(true)).then(async () => {
      if (!current || !isLive()) return;
      await refresh();
    }).catch(() => {
      if (current && isLive()) setError("Could not restore network access");
    });
    return () => { current = false; };
  }, [active, refresh, services]);
  useEffect(() => {
    if (!active) return;
    const online = () => void refresh();
    window.addEventListener("online", online);
    window.addEventListener("focus", online);
    return () => { window.removeEventListener("online", online); window.removeEventListener("focus", online); };
  }, [active, refresh]);

  const restoreQueued = useCallback(async (selectContext?: Id, selectLatestNative = false, current: () => boolean = () => true) => {
    const queued = (await services.outbox.list()).filter(record =>
      !deleted.current.has(record.contextId) && !deletedItems.current.has(itemKey(record.contextId, record.itemId)));
    if (!current()) return;
    if (selectLatestNative) {
      selectContext = queued.filter((record) => record.nativeRequestId)
        .sort((left, right) => right.queuedAt - left.queuedAt)[0]?.contextId;
    }
    if (selectContext) setSelectedId(selectContext);
    if (queued.length === 0) { setOptimisticItems([]); return; }
    const queuedContexts = new Map<Id, ContextRecord>();
    for (const record of queued) {
      if (!confirmedContextIdsRef.current.has(record.contextId)) localQueuedContexts.current.add(record.contextId);
      queuedContexts.set(record.contextId, {
      id: record.contextId,
      title: record.title,
      createdAt: record.queuedAt,
      updatedAt: record.queuedAt,
      syncState: record.status === "paused" ? "paused" : record.status === "failed" ? "failed" : "pending",
      });
    }
    setContexts((current) => {
      const existing = new Set(current.map((context) => context.id));
      return [...queuedContexts.values()].filter((context) => !existing.has(context.id)).concat(current);
    });
    setOptimisticItems(queued.filter(record => !record.voiceNote).map(queuedMessageItem));
  }, [services.outbox]);

  const pendingDeletionCount = useRef(0);
  const queueRefreshRevision = useRef(0);
  const refreshQueue = useCallback(async () => {
    if (!isLive()) return;
    const revision = ++queueRefreshRevision.current;
    const queued = await services.outbox.list();
    const deletions = await services.outbox.deletions?.() ?? [];
    if (!isLive() || revision !== queueRefreshRevision.current) return;
    const failedDeletion = deletions.some(record => record.paused || ((record.attempts ?? 0) > 0 && record.nextAttemptAt !== 0));
    setDeletionCount(deletions.length);
    setDeletionFailed(failedDeletion);
    if (failedDeletion) {
      const failure = deletions.find(record => record.paused || ((record.attempts ?? 0) > 0 && record.nextAttemptAt !== 0));
      const detail = failure?.errorCategory === "network" ? "Reconnect to continue, or Retry."
        : failure?.errorCategory === "auth" ? "Sign in again, then Retry."
        : failure?.errorCategory === "access" ? "Access was denied. Check this device's access before Retry."
        : failure?.errorCategory === "server" ? "The server could not finish. Retry shortly."
        : "Retry to request confirmation.";
      setError(`Deletion is not confirmed yet. ${detail}`);
    }
    else if (pendingDeletionCount.current) setError(current => current?.startsWith("Deletion is not confirmed") ? undefined : current);
    pendingDeletionCount.current = deletions.length;
    const cancelled = await services.outbox.cancelled?.();
    if (!isLive() || revision !== queueRefreshRevision.current) return;
    if (cancelled) {
      for (const id of cancelled.contexts) {
        deleted.current.add(id);
        localQueuedContexts.current.delete(id);
      }
      for (const item of cancelled.items) deletedItems.current.add(itemKey(item.contextId, item.itemId));
      const cancelledLocalChats = new Set(cancelled.localCreations.filter(id =>
        localQueuedContexts.current.delete(id) && !confirmedContextIdsRef.current.has(id)));
      setContexts(current => current.filter(c => !deleted.current.has(c.id) && !cancelledLocalChats.has(c.id)));
      setItems(current => current.filter(item => !isItemDeleted(item) && !deleted.current.has(item.contextId)));
      setOptimisticItems(current => current.filter(item => !isItemDeleted(item) && !deleted.current.has(item.contextId)));
      if (cancelledLocalChats.has(navigation.selectedRef.current.id)) setSelectedId(undefined);
    }
    setQueuedVoice(previous => {
      const rows = new Map(queued.filter(record => record.voiceNote).map(record => [itemKey(record.contextId, record.itemId), record]));
      // A receipt can clear the outbox before the selected chat listener sees the audio.
      for (const record of previous) {
        const key = itemKey(record.contextId, record.itemId);
        if (!rows.has(key)) rows.set(key, { ...record, status: "pending" });
      }
      return [...rows.values()].filter(record => !confirmedVoiceItems.current.has(itemKey(record.contextId, record.itemId))
        && !deleted.current.has(record.contextId) && !deletedItems.current.has(itemKey(record.contextId, record.itemId)));
    });
    setQueueCount(queued.length);
    setQueuedMessages(new Map(queued.filter(record => !record.voiceNote).map(record => [itemKey(record.contextId, record.itemId), {
      key: record.key, status: record.status, queuedAt: record.queuedAt, item: queuedMessageItem(record),
    }])));
  }, [isItemDeleted, isLive, navigation.selectedRef, services.outbox, setSelectedId]);
  useEffect(() => { void refreshQueue(); return subscribeLocal(() => { void refreshQueue(); }); }, [refreshQueue]);
  useEffect(() => {
    if ((queueCount === 0 && deletionCount === 0) || (services.platformKind === "android" && !active)) return;
    const timer = window.setInterval(() => void refreshQueue(), 2_000);
    return () => window.clearInterval(timer);
  }, [active, queueCount, deletionCount, refreshQueue, services.platformKind]);
  useEffect(() => {
    let active = true;
    void restoreQueued().catch(() => { if (active) setError("Pending shares could not be restored"); });
    return () => { active = false; };
  }, [restoreQueued]);
  useEffect(() => {
    if (!services.subscribeNativeShares || !services.drainNativeShares || (services.platformKind === "android" && !active)) return;
    let subscribed = true;
    let running = false;
    let requested = false;
    const current = () => subscribed && isLive();
    const reconcile = () => {
      requested = true;
      if (running || !current()) return;
      running = true;
      void (async () => {
        try {
          while (requested && current()) {
            requested = false;
            try {
              const contextId = await services.drainNativeShares!();
              if (!current()) return;
              await restoreQueued(contextId, false, current);
              if (current()) await refreshQueue();
            } catch (cause) {
              if (!current()) return;
              // A durable write may have succeeded before native acknowledgement
              // failed. Show that queue without losing the original intake error.
              await restoreQueued(undefined, true, current).catch(() => undefined);
              if (!current()) return;
              await refreshQueue().catch(() => undefined);
              if (!current()) return;
              setError(cause instanceof Error ? cause.message : "Clipboard sharing failed");
              void services.drain().catch(() => undefined);
            }
          }
        } finally { running = false; }
      })();
    };
    // Subscribe first: an event after the native snapshot schedules another read.
    const unsubscribe = services.subscribeNativeShares(reconcile);
    nativeReconcile.current = reconcile;
    if (services.platformKind === "android") reconcile();
    return () => {
      subscribed = false;
      if (nativeReconcile.current === reconcile) nativeReconcile.current = undefined;
      unsubscribe();
    };
  }, [active, isLive, refreshQueue, restoreQueued, services]);

  const share = useCallback((parts: SharePart[], forcedContextId?: Id, sentText?: string, onEnqueueStart?: () => void): Promise<boolean> => {
    const contextId = forcedContextId ?? navigation.selectedRef.current.id;
    if (!parts.length || !isLive() || accountBlocked || deleted.current.has(contextId)) return Promise.resolve(false);
    const operation = (async () => {
      let enqueued = false;
      const createsContext = !contexts.some(context => context.id === contextId) && !localQueuedContexts.current.has(contextId);
      const localTitle = navigation.selectedRef.current.drafts[contextId]?.title;
      const manualTitle = Boolean(createsContext && localTitle && localTitle !== "New context");
      const title = manualTitle ? localTitle! : deriveTitle(parts[0]!.content);
      const now = Date.now();
      try {
        const drafts = parts.map((part, index): ShareDraft => ({
          contextId, itemId: newId(), title, content: ContentSchema.parse(part.content), device: services.device,
          createsContext: createsContext && index === 0,
          ...(manualTitle ? { manualTitle: true } : {}), ...(part.bytes ? { bytes: part.bytes } : {}),
        }));
        if (!isLive() || deleted.current.has(contextId)) return false;
        onEnqueueStart?.();
        if (services.outbox.enqueueBatch) await services.outbox.enqueueBatch(drafts);
        else for (const draft of drafts) await services.outbox.enqueue(draft);
        enqueued = true;
        if (!live.current.mounted || live.current.services !== services || deleted.current.has(contextId)) return true;
        navigation.commit(contextId, sentText);
        if (createsContext) {
          localQueuedContexts.current.add(contextId);
          setContexts(current => [{ id: contextId, title, createdAt: now, updatedAt: now, syncState: "pending" }, ...current.filter(context => context.id !== contextId)]);
        }
        // A late enqueue must never select the captured target again.
        setOptimisticItems(current => [...current, ...drafts.map((draft, index) => ({ id: draft.itemId, contextId, content: draft.content, device: draft.device, createdAt: now + index, ready: draft.content.kind !== "attachment", syncState: "pending" as const }))]);
        scroll.scrollToBottom(contextId);
        await refreshQueue();
        if (isLive()) void services.drain().then(refreshQueue).catch((cause: unknown) => { if (isLive() && navigator.onLine !== false) setError(cause instanceof Error ? cause.message : "Could not sync queued messages"); });
        return true;
      } catch (cause) {
        if (live.current.mounted && live.current.services === services) setError(cause instanceof Error ? cause.message : "This item could not be shared");
        return enqueued;
      }
    })();
    pendingPublishes.current.add(operation);
    void operation.finally(() => pendingPublishes.current.delete(operation));
    return operation;
  }, [accountBlocked, contexts, isLive, navigation.commit, navigation.selectedRef, refreshQueue, scroll.scrollToBottom, services]);

  const captureInput = () => ({
    target: navigation.selectedRef.current.id, owner: services, revision: navigation.revisionRef.current,
    text: navigation.selectedRef.current.drafts[navigation.selectedRef.current.id]?.text ?? "",
    code: navigation.selectedRef.current.drafts[navigation.selectedRef.current.id]?.code ?? false,
    start: textareaRef.current?.selectionStart ?? text.length, end: textareaRef.current?.selectionEnd ?? text.length,
  });
  type InputCapture = ReturnType<typeof captureInput>;
  const ownsInput = (capture: InputCapture) => isLive() && !accountBlocked && capture.owner === live.current.services
    && capture.target === navigation.selectedRef.current.id && capture.revision === navigation.revisionRef.current
    && !deleted.current.has(capture.target)
    && capture.start === (textareaRef.current?.selectionStart ?? capture.start) && capture.end === (textareaRef.current?.selectionEnd ?? capture.end);
  const staleClipboard = () => { if (isLive()) setError("Your chat or draft changed while reading the clipboard. Nothing was sent or replaced. Paste again."); };
  const applyTextPaste = (capture: InputCapture, pasted: string) => {
    if (!ownsInput(capture)) { staleClipboard(); return; }
    const inserted = insertClipboardText(capture, pasted);
    ContentSchema.parse({ kind: capture.code ? "code" : "text", text: inserted.text });
    setText(inserted.text);
    window.setTimeout(() => {
      if (navigation.selectedRef.current.id === capture.target && textareaRef.current?.value === inserted.text) textareaRef.current.setSelectionRange(inserted.caret, inserted.caret);
    }, 0);
  };
  const receivePaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    event.preventDefault(); if (accountBlocked || !isLive() || clipboardBusy.current || panelRef.current) return;
    const capture = captureInput();
    const pastedText = event.clipboardData.getData("text/plain");
    const browserFiles = [...event.clipboardData.files];
    clipboardBusy.current = true;
    try {
      if (!services.readClipboard && !browserFiles.length) { if (pastedText.length) applyTextPaste(capture, pastedText); return; }
      const snapshot: ClipboardSnapshot = services.readClipboard ? await services.readClipboard() : {
        ...(pastedText.length ? { text: pastedText } : {}),
        files: (await fileParts(browserFiles)).flatMap(part => part.content.kind === "attachment" ? [{ name: part.content.name, contentType: part.content.contentType, bytes: part.bytes }] : []),
      };
      if (!ownsInput(capture) || panelRef.current) { staleClipboard(); return; }
      if (!snapshot.files.length) { if (snapshot.text?.length) applyTextPaste(capture, snapshot.text); else setError("The clipboard is empty or its format is not supported."); return; }
      const parts = await frozenClipboardParts(snapshot, capture.code);
      if (!ownsInput(capture) || panelRef.current) { staleClipboard(); return; }
      openPanel({ kind: "clipboard", snapshot: { id: crypto.randomUUID(), owner: services, target: capture.target, title: displayTitle(allContexts.find(context => context.id === capture.target)?.title), parts } });
    } catch (cause) { if (isLive()) setError(cause instanceof Error ? cause.message : "Could not read the clipboard"); }
    finally { if (live.current.services === services) clipboardBusy.current = false; }
  };
  const receiveDrop = async (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault(); setDraggingFiles(false);
    if (!isLive() || accountBlocked || lifecycleLocked.current || panelRef.current || clipboardBusy.current) return;
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    const capture = captureInput(); clipboardBusy.current = true;
    try {
      const parts = await fileParts(files);
      if (!ownsInput(capture) || panelRef.current) {
        if (isLive()) setError("Your chat or draft changed while reading the files. Nothing was sent. Drop the files again.");
        return;
      }
      openPanel({ kind: "clipboard", snapshot: { source: "drop", id: crypto.randomUUID(), owner: services, target: capture.target, title: displayTitle(allContexts.find(context => context.id === capture.target)?.title), parts } });
    } catch (cause) { if (isLive()) setError(cause instanceof Error ? cause.message : "Could not read the files"); }
    finally { if (live.current.services === services) clipboardBusy.current = false; }
  };
  // Never let a file dropped outside the chat navigate away from the application.
  useEffect(() => {
    const preventFileNavigation = (event: globalThis.DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);
    return () => { window.removeEventListener("dragover", preventFileNavigation); window.removeEventListener("drop", preventFileNavigation); };
  }, []);
  const fastPaste = async () => {
    if (!services.readClipboard || clipboardBusy.current || !isLive() || accountBlocked) return;
    clipboardBusy.current = true; const capture = captureInput();
    try {
      const snapshot = await services.readClipboard();
      const parts = await frozenClipboardParts(snapshot, capture.code);
      if (!ownsInput(capture)) { staleClipboard(); return; }
      if (!parts.length) { setError("The clipboard is empty or its format is not supported."); return; }
      await share(parts, capture.target);
    } catch (cause) { if (isLive()) setError(cause instanceof Error ? cause.message : "Clipboard sharing failed"); }
    finally { clipboardBusy.current = false; }
  };
  const confirmClipboard = async (snapshot: ClipboardConfirmation) => {
    if (binarySent.current.has(snapshot.id) || dialogBusy) return;
    if (!isLive() || snapshot.owner !== services || deleted.current.has(snapshot.target)) { setDialogError("This clipboard request is no longer available. Nothing was sent."); return; }
    binarySent.current.add(snapshot.id); setDialogBusy(true);
    try { if (await share(snapshot.parts, snapshot.target)) closePanel(true); else binarySent.current.delete(snapshot.id); }
    finally { setDialogBusy(false); }
  };
  const sendText = () => {
    const capture = captureInput(), key = `${capture.target}:${capture.revision}`;
    if (!capture.text.length || sendsInFlight.current.has(key)) return;
    sendsInFlight.current.add(key); setSendTick(value => value + 1);
    void share([{ content: { kind: capture.code ? "code" : "text", text: capture.text } }], capture.target, capture.text).finally(() => {
      sendsInFlight.current.delete(key); if (live.current.mounted && live.current.services === services) setSendTick(value => value + 1);
    });
  };
  useEffect(() => { for (const wake of [...pickerWakeups.current]) wake(); }, [active, accountBlocked, services]);
  useEffect(() => () => { for (const wake of [...pickerWakeups.current]) wake(true); }, [services]);
  const ownsPicker = (target: { id: Id; owner: WorkspaceServices }) => live.current.mounted
    && target.owner === services && live.current.services === target.owner && !signingOut.current && !deleted.current.has(target.id);
  const waitForPickerForeground = (target: { id: Id; owner: WorkspaceServices }): Promise<boolean> => new Promise(resolve => {
    const wake = (cancelled = false) => {
      if (cancelled || !ownsPicker(target)) { pickerWakeups.current.delete(wake); resolve(false); }
      else if (isLive()) { pickerWakeups.current.delete(wake); resolve(true); }
    };
    pickerWakeups.current.add(wake); wake();
  });
  const sharePickedFiles = async (files: File[]) => {
    const target = fileTarget.current; fileTarget.current = undefined;
    if (!files.length || !target || !ownsPicker(target)) return;
    try {
      // Android can deliver ActivityResult before its foreground event. Retain
      // the accepted files across that boundary, but never publish in background.
      const parts = await fileParts(files);
      while (await waitForPickerForeground(target)) {
        let enqueueStarted = false;
        if (await share(parts, target.id, undefined, () => { enqueueStarted = true; })) return;
        // A second pause can arrive between waking and enqueue. Keep the
        // same captured bytes until a later resume. An attempted durable
        // write is never repeated here, even if it failed during a pause.
        if (enqueueStarted || isLive() || !ownsPicker(target)) return;
      }
    } catch (cause) {
      if (await waitForPickerForeground(target) && ownsPicker(target)) setError(cause instanceof Error ? cause.message : "Files could not be shared");
    }
  };

  const voiceBytes = async (item: ItemRecord) => {
    if (item.content.kind !== "attachment") throw new Error("This recording is unavailable.");
    const current = () => isLive() && !deleted.current.has(item.contextId) && !isItemDeleted(item);
    if (!current()) throw new Error("This recording is unavailable.");
    const local = queuedVoice.find(row => row.contextId === item.contextId && row.itemId === item.id);
    if (local?.bytes && local.bytes.byteLength === item.content.size) return local.bytes;
    if (services.nativeVoice && retainedNativeVoice.some(row => row.contextId === item.contextId && row.itemId === item.id)) {
      try { return await nativeVoiceBytes(services.nativeVoice, { contextId: item.contextId, itemId: item.id }, item.content.size, current); }
      catch (error) {
        if (!current() || !acknowledgedNativeVoice.current.has(itemKey(item.contextId, item.id))) throw error;
      }
    }
    const bytes = await services.cloud.attachmentBytes(item.contextId, item.id, item.content);
    if (!current()) throw new Error("This recording is unavailable.");
    return bytes;
  };
  const attachmentBytes = (item: ItemRecord, content: Extract<Content, { kind: "attachment" }>) => item.voiceNote
    ? voiceBytes(item) : services.cloud.attachmentBytes(item.contextId, item.id, content);
  const focusMessage = (id: Id) => {
    const target = mainRef.current?.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
    target?.focus({ preventScroll: true });
  };
  const retryTranscription = async (item: ItemRecord) => {
    if (!services.retryTranscription || item.transcription?.state !== "failed" || !item.transcription.retryable || !isLive() || accountBlocked) return;
    const key = itemKey(item.contextId, item.id);
    focusMessage(item.id);
    setTranscriptionRetries(current => ({ ...current, [key]: "Requesting retry…" }));
    try {
      await services.retryTranscription(item.contextId, item.id);
      if (isLive()) setTranscriptionRetries(current => ({ ...current, [key]: "Retry requested." }));
    } catch { if (isLive()) setTranscriptionRetries(current => ({ ...current, [key]: "Could not request a retry. Check your connection and try again." })); }
  };
  const retryMessageSync = async (item: ItemRecord, queuedKey: string | undefined, native: NativeVoiceItem | undefined) => {
    if (!isLive() || accountBlocked || (!queuedKey && !native)) return;
    const key = itemKey(item.contextId, item.id);
    if (syncRetrying.current.has(key)) return;
    focusMessage(item.id);
    syncRetrying.current.add(key);
    setSyncRetries(current => ({ ...current, [key]: "retrying" }));
    let failed = false;
    try {
      if (native && services.nativeVoice) {
        await services.nativeVoice.retry({ contextId: item.contextId, itemId: item.id });
        await nativeRecorder.refresh();
      } else if (queuedKey) {
        await services.outbox.retry(queuedKey);
        await refreshQueue();
        await services.drain();
        await refreshQueue();
      }
    } catch { failed = true; }
    finally {
      syncRetrying.current.delete(key);
      if (isLive()) setSyncRetries(current => {
        const next = { ...current };
        if (failed) next[key] = "failed";
        else delete next[key];
        return next;
      });
    }
  };
  const messageSync = (item: ItemRecord) => {
    if ((item.syncState === "synced" || item.syncState === "cached") && item.ready) return undefined;
    const key = itemKey(item.contextId, item.id);
    const native = item.voiceNote ? nativePending.find(record => itemKey(record.contextId, record.itemId) === key) : undefined;
    const queued = item.voiceNote ? queuedVoice.find(record => itemKey(record.contextId, record.itemId) === key) : queuedMessages.get(key);
    if (native && nativeState.needsLogin) return { label: "Sign in again to sync this recording" };
    const status = native?.status ?? queued?.status ?? item.syncState;
    const retrying = syncRetries[key] === "retrying";
    const failed = status === "failed" || status === "paused" || syncRetries[key] === "failed";
    const retry = (queued || native) && (failed || retrying || (online && native?.status === "pending"))
      ? { action: () => void retryMessageSync(item, queued?.key, native), label: item.voiceNote ? "Retry upload" : "Retry sync", busy: retrying || !online }
      : undefined;
    const withRetry = retry ? { retry } : {};
    if (retrying) return { label: item.voiceNote ? "Retrying upload…" : "Retrying sync…", ...withRetry };
    if (failed) {
      const target = item.voiceNote ? "Recording" : item.content.kind === "attachment" ? "File" : "Message";
      return { label: online ? `${target} could not sync` : `${target} could not sync · reconnect to retry`, failed, ...withRetry };
    }
    const savedLocally = Boolean(queued || native);
    if (!online) return { label: savedLocally ? "Saved on this device · waiting for a connection" : "Waiting for a connection" };
    if (status === "uploading") return { label: "Uploading recording…" };
    return { label: "Waiting to sync", showAfter: (queued?.queuedAt ?? item.createdAt) + SYNC_STATUS_DELAY_MS, ...withRetry };
  };
  const canCopyVoiceAudio = services.platformKind === "desktop" || services.platformKind === "android"
    || (services.platformKind == null && services.isDesktop === true);
  const itemAvailable = (item: ItemRecord) => isLive() && !deleted.current.has(item.contextId) && !isItemDeleted(item);
  const itemTransferAvailable = (item: ItemRecord) => !accountBlocked && !lifecycleSaving && itemAvailable(item);
  const messageVoice = (item: ItemRecord) => {
    if (!item.voiceNote) return undefined;
    const key = itemKey(item.contextId, item.id);
    const time = formatMessageTime(item.createdAt, hour12);
    const sameMinute = visibleItems.filter(other => other.voiceNote && other.device.name === item.device.name
      && Math.floor(other.createdAt / 60_000) === Math.floor(item.createdAt / 60_000));
    const ordinal = sameMinute.length > 1 ? ` · Recording ${sameMinute.findIndex(other => other.id === item.id) + 1}` : "";
    const canRetryTranscription = item.transcription?.state === "failed" && item.transcription.retryable && services.retryTranscription;
    const retryStatus = item.transcription?.state === "failed" ? transcriptionRetries[key] : undefined;
    const hasTranscript = item.transcription?.state === "completed" && !!item.transcription.text.trim();
    return { label: `${item.device.name} · ${time}${ordinal}`, load: () => voiceBytes(item), playbackBlocked: !!busyRecording,
      ...(hasTranscript ? { copyTranscription: () => copyItem(item, "transcription") } : {}),
      ...(canCopyVoiceAudio ? { copyAudio: () => copyItem(item) } : {}), saveAudio: () => void saveItem(item),
      ...(canRetryTranscription ? { retryTranscription: () => void retryTranscription(item) } : {}),
      ...(retryStatus ? { retryStatus } : {}) };
  };
  const copyItem = async (item: ItemRecord, part: "content" | "transcription" = "content"): Promise<boolean> => {
    if (!itemTransferAvailable(item) || (item.voiceNote && part === "content" && !canCopyVoiceAudio)) return false;
    if (part === "transcription") {
      if (item.transcription?.state !== "completed" || !item.transcription.text.trim()) return false;
      await services.copyText(item.transcription.text);
    } else if (item.content.kind === "attachment") {
      if (!item.ready) return false;
      const bytes = await attachmentBytes(item, item.content);
      if (!itemAvailable(item)) return false;
      const file = await clipboardImageFile({ name: item.content.name, contentType: item.content.contentType, bytes });
      if (!itemAvailable(item)) return false;
      await services.copyFile(file);
    } else await services.copyText(item.content.text);
    return itemAvailable(item);
  };
  const saveItem = async (item: ItemRecord) => {
    if (item.content.kind !== "attachment" || (item.voiceNote && (!item.ready || !itemTransferAvailable(item)))) return;
    try {
      const bytes = await attachmentBytes(item, item.content);
      if (!itemAvailable(item)) return;
      const saved = await services.saveFile({ name: item.content.name, contentType: item.content.contentType, bytes });
      if (saved && (!item.voiceNote || itemAvailable(item))) showToast(item.voiceNote ? "Audio file saved" : "File saved");
    } catch (cause) { if (!item.voiceNote || itemAvailable(item)) setError(cause instanceof Error ? cause.message : "Save failed"); }
  };
  const shareItem = async (item: ItemRecord) => {
    if (item.content.kind !== "attachment" || !services.shareFile) return;
    try {
      const bytes = await attachmentBytes(item, item.content);
      if (!isLive() || deleted.current.has(item.contextId) || isItemDeleted(item)) return;
      await services.shareFile({ name: item.content.name, contentType: item.content.contentType, bytes });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Share failed"); }
  };

  const submitRename = async () => {
    if (panel?.kind !== "rename" || accountBlocked) return;
    const target = panel.context;
    const title = renameText.trim().slice(0, 160);
    if (!title) { setDialogError("Enter a chat name."); return; }
    if (deleted.current.has(target.id)) { setDialogError("This chat has been deleted."); return; }
    setDialogBusy(true); setDialogError(undefined);
    try {
      if (!confirmedContextIds.has(target.id) && navigation.selectedRef.current.drafts[target.id]?.local) navigation.patchFor(target.id, { title });
      else await services.cloud.renameContext(target.id, title);
      if (!isLive()) return;
      setContexts(current => current.map(context => context.id === target.id ? { ...context, title } : context));
      closePanel(true);
    } catch (cause) { if (isLive()) setDialogError(cause instanceof Error ? cause.message : "Rename failed"); }
    finally { setDialogBusy(false); }
  };

  const fallbackDeletes = useRef(new Map<string, () => Promise<void>>());
  const remove = async (contextId: Id, itemId?: Id, deleteEmptyContext = false, forgetNativeContext = false): Promise<boolean> => {
    const pending = retainedNativeVoice.filter(row => row.contextId === contextId && (!itemId || row.itemId === itemId));
    const activeRecord = services.webVoice?.state();
    const discardsWebVoice = activeRecord?.contextId === contextId && (!itemId || activeRecord.itemId === itemId);
    const nativeIds = new Set(pending.map(row => row.itemId));
    if (nativeState.itemId && nativeState.contextId === contextId && (!itemId || itemId === nativeState.itemId)) nativeIds.add(nativeState.itemId);
    const afterStage = async () => {
      if (discardsWebVoice && services.webVoice?.state().itemId === activeRecord.itemId) services.webVoice?.discard();
      if (services.nativeVoice && nativeIds.size) {
        await Promise.all([...nativeIds].map(id => services.nativeVoice!.delete({ contextId, itemId: id, ...(forgetNativeContext ? { forgetContext: true } : {}) })));
        void nativeRecorder.refresh();
      }
    };
    if (services.remove) {
      return discardsWebVoice || nativeIds.size
        ? services.remove(contextId, itemId, deleteEmptyContext, {
          locallyCreated: !confirmedContextIds.has(contextId) && (pending.some(row => row.createsContext)
            || (discardsWebVoice && activeRecord.createsContext === true)
            || navigation.selectedRef.current.drafts[contextId]?.local === true),
          afterStage,
        })
        : services.remove(contextId, itemId, deleteEmptyContext);
    }
    const key = `${contextId}:${itemId ?? "context"}`;
    const action = async () => {
      if (itemId) { await services.outbox.removeItem?.(contextId, itemId); await services.cloud.deleteItem(contextId, itemId, deleteEmptyContext); }
      else { await services.outbox.removeContext?.(contextId); await services.cloud.deleteContext(contextId); }
      fallbackDeletes.current.delete(key);
    };
    fallbackDeletes.current.set(key, action); await action(); await afterStage(); return true;
  };
  const deleteContext = async (context: ContextRecord) => {
    if (accountBlocked || !isLive()) return;
    setActiveDeletions(count => count + 1);
    try {
      await remove(context.id);
      if (!isLive()) return;
      deleted.current.add(context.id); navigation.remove([context.id]);
      setContexts(current => current.filter(c => c.id !== context.id));
      setOptimisticItems(current => current.filter(item => item.contextId !== context.id));
      if (navigation.selectedRef.current.id === context.id) setSelectedId(undefined);
      await refreshQueue();
    } catch { if (isLive()) setError("Deletion is not confirmed yet. Retry to request confirmation."); }
    finally { if (live.current.services === services && live.current.mounted) setActiveDeletions(count => Math.max(0, count - 1)); }
  };
  const deleteItem = async (item: ItemRecord) => {
    if (accountBlocked || !isLive()) return;
    setActiveDeletions(count => count + 1);
    try {
      const key = itemKey(item.contextId, item.id);
      const firstVisible = visibleItems[0];
      const finalVisibleItem = visibleItems.length === 1 && firstVisible !== undefined && itemKey(firstVisible.contextId, firstVisible.id) === key;
      const freshNativeChat = !confirmedContextIds.has(item.contextId) && retainedNativeVoice.some(record => record.contextId === item.contextId && record.itemId === item.id && record.createsContext);
      const draft = navigation.selectedRef.current.drafts[item.contextId];
      const anotherRecording = nativeState.contextId === item.contextId && !!nativeState.itemId && nativeState.itemId !== item.id;
      const preserveChat = freshNativeChat && (anotherRecording || Boolean(draft?.text || draft?.code || draft && draft.title !== "New context"));
      const rotateNativeChat = freshNativeChat && finalVisibleItem && !preserveChat && !(await services.outbox.list()).some(record => record.contextId === item.contextId);
      await remove(item.contextId, item.id, finalVisibleItem && !preserveChat, rotateNativeChat);
      if (!isLive()) return;
      deletedItems.current.add(key);
      setItems(current => current.filter(i => itemKey(i.contextId, i.id) !== key));
      setOptimisticItems(current => current.filter(i => itemKey(i.contextId, i.id) !== key));
      setQueuedVoice(current => current.filter(i => itemKey(i.contextId, i.itemId) !== key));
      setRetainedNativeVoice(current => current.filter(i => itemKey(i.contextId, i.itemId) !== key));
      if (rotateNativeChat) {
        localQueuedContexts.current.delete(item.contextId);
        navigation.remove([item.contextId]);
        setContexts(current => current.filter(context => context.id !== item.contextId));
        if (navigation.selectedRef.current.id === item.contextId) setSelectedId(undefined, true);
      }
      if (!services.outbox.cancelled && !confirmedContextIds.has(item.contextId) && !(await services.outbox.list()).some(record => record.contextId === item.contextId)) {
        localQueuedContexts.current.delete(item.contextId);
        setContexts(current => current.filter(context => context.id !== item.contextId));
        if (navigation.selectedRef.current.id === item.contextId) setSelectedId(undefined);
      }
      await refreshQueue();
    } catch { if (isLive()) setError("Deletion is not confirmed yet. Retry to request confirmation."); }
    finally { if (live.current.services === services && live.current.mounted) setActiveDeletions(count => Math.max(0, count - 1)); }
  };
  const voiceIntroKey = `mdc-voice-intro:${services.outbox.namespace}:${services.device.id}`;
  const startVoiceNote = (target: VoiceTarget) => {
    if (!isLive() || deleted.current.has(target.contextId)
      || (services.accessMode === "own" && !target.createsContext && target.originDeviceId !== services.device.id)) return;
    pausePlayback();
    if (services.nativeVoice) {
      void nativeRecorder.toggle({ uid: services.viewer.uid, deviceId: target.device.id, contextId: target.contextId,
        createsContext: target.createsContext, ...(target.originDeviceId ? { originDeviceId: target.originDeviceId } : {}) });
    } else if (services.webVoice) {
      void services.webVoice.start(target);
    }
  };
  const toggleVoiceNote = () => {
    if (!isLive() || lifecycleLocked.current || accountBlocked) return;
    if (voiceStatus.phase === "recording") {
      if (services.nativeVoice) void nativeRecorder.toggle(nativeBinding, false); else void services.webVoice?.stop();
      return;
    }
    if (voiceStatus.phase !== "idle" || !selectedId || !allowedVoiceTarget) return;
    const title = navigation.selectedRef.current.drafts[selectedId]?.title;
    const target: VoiceTarget = { contextId: selectedId, createsContext: nativeBinding.createsContext, device: services.device,
      ...(nativeBinding.originDeviceId ? { originDeviceId: nativeBinding.originDeviceId } : {}),
      ...(title && title !== "New context" ? { title } : {}) };
    let introSeen = false;
    try { introSeen = localStorage.getItem(voiceIntroKey) === "1"; } catch { /* Continue with a disclosure. */ }
    if (!introSeen) openPanel({ kind: "voice-intro", target });
    else startVoiceNote(target);
  };
  const requestVoiceCancellation = (opener: HTMLButtonElement) => {
    if (!cancellableRecording || nativeRecorder.busy || !isLive() || lifecycleLocked.current || panelRef.current) return;
    openPanel({ kind: "voice-cancel", identity: cancellableRecording, owner: services }, opener);
  };
  const confirmVoiceCancellation = async () => {
    if (!cancellation || !cancellationIsCurrent || dialogBusy || nativeRecorder.busy || !isLive() || lifecycleLocked.current) return;
    setDialogBusy(true);
    try {
      const discarded = services.nativeVoice ? await nativeRecorder.cancel(cancellation.identity) : services.webVoice?.cancel(cancellation.identity);
      if (!isLive() || panelRef.current !== cancellation) return;
      closePanel(true, discarded ? textareaRef.current : undefined);
      if (discarded) showToast("Recording discarded");
    } finally { if (live.current.mounted) setDialogBusy(false); }
  };
  const retry = async () => {
    setError(undefined); navigation.retry();
    nativeReconcile.current?.();
    try { await refresh(); for (const action of fallbackDeletes.current.values()) await action(); await services.outbox.retry(); await refreshQueue(); await services.drain(); await refreshQueue(); }
    catch { setError("Operation is not confirmed yet. Retry to request confirmation."); }
  };

  const settleLocalInput = async () => {
    // Reads already accepted before the lifecycle lock can still enqueue work.
    while (pendingLocalInput.current.size || pendingPublishes.current.size) {
      await Promise.all([...pendingLocalInput.current, ...pendingPublishes.current]);
    }
    await services.webVoice?.settle();
    await navigation.flush();
  };
  const settleBeforeReload = async () => {
    await services.webVoice?.stop();
    if (services.webVoice?.state().phase === "failed") throw new Error("Save or discard this recording before reloading.");
    await settleLocalInput();
  };
  const updateController = useUpdateController({
    platformKind: services.platformKind ?? "browser",
    ...(services.nativeUpdates ? { nativeUpdates: services.nativeUpdates } : {}),
    settle: settleBeforeReload,
    freeze: saving => { lifecycleLocked.current = saving; setLifecycleSaving(saving); },
    reload: services.reloadPage ?? (() => window.location.reload()),
    current: isLive,
    canInstall: () => isLive() && !unsafeLifecycle.current && !signingOut.current
      && (!panelRef.current || panelRef.current.kind === "settings"),
    scope: services,
  });
  const newChat = () => {
    if (accountBlocked) return;
    if (voiceNavigationLock.current) { feedbackOnLockedNavigation(); return; }
    setSelectedId(undefined); setError(undefined); closeDrawer(false);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };
  useWorkspaceCommands({
    enabled: services.platformKind === "desktop" || services.isDesktop === true,
    platform: services.shortcutPlatform ?? "win32",
    subscribe: services.subscribeCommands,
    complete: services.completeCommand,
    newChat,
    deleteChat: () => openPanel({ kind: "delete-context", context: selected ?? { id: selectedId, title: "New context", createdAt: Date.now(), updatedAt: Date.now(), syncState: "pending" } }),
    flush: settleBeforeReload,
    reload: () => window.location.reload(),
    error: setError,
    freeze: saving => { lifecycleLocked.current = saving; setLifecycleSaving(saving); },
    blocked: () => accountBlocked,
    // Await active rename/delete/sign-out mutations, but let an idle failed
    // sign-out or access recovery screen be closed/reloaded safely.
    lifecycleBlocked: () => dialogBusy,
    modal: () => !!panelRef.current || !!chatMenu,
  });
  const prepareSignOut = async () => {
    if (dialogBusy) return;
    openPanel({ kind: "signout" }); setDialogBusy(true); setSignOutSummary(undefined);
    const owner = services;
    try {
      const summary = await signOutFlow.prepare(settleLocalInput);
      if (live.current.services === owner && live.current.mounted) setSignOutSummary(summary);
    } catch (cause) {
      if (live.current.services === owner && live.current.mounted) setDialogError(cause instanceof Error ? cause.message : "Could not read local data. Nothing was cleared.");
    } finally { if (live.current.services === owner && live.current.mounted) setDialogBusy(false); }
  };
  const completeSignOut = async (retry = false) => {
    if (dialogBusy || (!retry && !signOutSummary)) return;
    const owner = services;
    signingOut.current = true; setAccountBlocked(true); setDialogBusy(true); setDialogError(undefined);
    try {
      const result = retry ? await signOutFlow.retry() : await signOutFlow.confirm(signOutSummary!, settleLocalInput);
      if (live.current.services !== owner || !live.current.mounted) return;
      if (result.status === "changed") { setSignOutSummary(result.summary); setDialogError("Local data changed. Review the updated counts before confirming again."); }
      else if (services.platformKind !== "browser") { window.location.reload(); }
    } catch (cause) {
      if (live.current.services === owner && live.current.mounted) setDialogError(cause instanceof Error ? cause.message : "Sign-out is incomplete. Retry to finish.");
    } finally {
      if (live.current.services === owner && live.current.mounted) { signingOut.current = signOutFlow.locked; setAccountBlocked(signOutFlow.locked); setDialogBusy(false); if (!signOutFlow.locked) { void refresh(); nativeReconcile.current?.(); } }
    }
  };

  const pendingWrites = syncStreams.contexts.pending || syncStreams.items.pending;
  const fromCache = syncStreams.contexts.fromCache || syncStreams.items.fromCache;
  const deliveryUnconfirmed = queueCount > 0 || nativePending.length > 0 || pendingWrites || visibleItems.some(item => item.syncState === "pending" || !item.ready);
  const syncLabel = !online ? "Offline" : refreshing ? "Refreshing…" : deletionFailed ? "Deletion needs retry" : deletionCount > 0 || activeDeletions > 0 ? "Deleting…"
    : fromCache ? "Offline history" : syncStreams.contexts.failed || syncStreams.items.failed || syncStreams.deleted.failed || !syncStreams.deleted.confirmed || syncStreams.deletedItems.failed || !syncStreams.deletedItems.confirmed ? "Sync incomplete"
    : profileState.status === "loading" ? "Loading account details…" : profileState.status === "unavailable" ? "Account details unavailable"
    : deliveryUnconfirmed ? "Online" : "Synced";

  const openChatMenu = (context: ContextRecord, anchor: ChatMenuAnchor, opener: HTMLElement) => {
    if (!accountBlocked) setChatMenu({ context, anchor, opener, owner: services });
  };
  const renameChat = (context: ContextRecord) => {
    setRenameText(context.title === "New context" ? "" : context.title);
    openPanel({ kind: "rename", context });
  };
  const copyChatLink = async (context: ContextRecord) => {
    if (!isLive() || deleted.current.has(context.id)) return false;
    await services.copyText(`${services.appOrigin ?? location.origin}/contexts/${context.id}`);
    return isLive() && !deleted.current.has(context.id);
  };
  // Resolve the target on every render: an open menu must reflect remote pin changes.
  const menuContext = chatMenu ? allContexts.find(context => context.id === chatMenu.context.id) : undefined;
  const panelContext = panel?.kind === "context" ? allContexts.find(context => context.id === panel.context.id) : undefined;
  const canPin = (context: ContextRecord) => !!services.cloud.setContextPinned && confirmedContextIds.has(context.id) && !navigation.selectedRef.current.drafts[context.id]?.local;
  const pinDescription = (context: ContextRecord) => !online || fromCache ? "Go online to pin or unpin chats." : pendingPins.current.has(context.id) ? "Saving pin change…" : undefined;
  const changePin = async (context: ContextRecord) => {
    if (!isLive() || accountBlocked || !canPin(context) || !online || fromCache || pendingPins.current.has(context.id)) return;
    const pinned = context.pinnedAt == null;
    pendingPins.current.add(context.id); setPinRevision(value => value + 1);
    setError(undefined);
    if (panelRef.current?.kind === "context") closePanel();
    try {
      await services.cloud.setContextPinned!(context.id, pinned);
    } catch (cause) {
      if (isLive()) setError(`${cause instanceof Error ? cause.message : "Could not save pin change"}. Open chat options to retry.`);
    } finally {
      pendingPins.current.delete(context.id);
      if (isLive()) setPinRevision(value => value + 1);
    }
  };
  const panelTitle = panel?.kind === "context" ? "Chat options" : panel?.kind === "rename" ? "Rename chat" : panel?.kind === "delete-context" ? "Delete chat?" : panel?.kind === "item" ? "Message options" : panel?.kind === "delete-item" ? "Delete message?" : panel?.kind === "clipboard" ? (panel.snapshot.source === "drop" ? "Send dropped files?" : "Send pasted files?") : panel?.kind === "add" ? "Add to this chat" : panel?.kind === "signout" ? "Sign out?" : panel?.kind === "dictionary" ? "My voice dictionary" : panel?.kind === "voice-intro" ? "Record a voice note" : panel?.kind === "voice-cancel" ? "Discard this recording?" : "Settings";
  const option = (icon: Parameters<typeof WorkspaceIcon>[0]["name"], label: string, action: () => void, disabled = false, description?: string) => <button type="button" className={`dialog-action ${icon === "trash" ? "danger" : ""}`} onClick={action} disabled={disabled || dialogBusy}><WorkspaceIcon name={icon} /><span>{label}{description ? <small>{description}</small> : null}</span></button>;
  const confirmDelete = async () => {
    if (!panel || dialogBusy) return;
    setDialogBusy(true);
    try {
      if (panel.kind === "delete-context") await deleteContext(panel.context);
      if (panel.kind === "delete-item") await deleteItem(panel.item);
      closePanel(true);
    } finally { setDialogBusy(false); }
  };

  const blockLifecycleInput = (event: SyntheticEvent) => {
    if (lifecycleLocked.current) { event.preventDefault(); event.stopPropagation(); }
  };
  const visibleToast = lifecycleSaving ? undefined : toast;
  return <>
    {lifecycleSaving ? <div className="toast" role="status" aria-live="polite">Saving local work…</div> : null}
    <div style={{ display: "contents" }} inert={lifecycleSaving} onClickCapture={blockLifecycleInput} onPointerDownCapture={blockLifecycleInput} onKeyDownCapture={blockLifecycleInput} onChangeCapture={blockLifecycleInput} onInputCapture={blockLifecycleInput} onPasteCapture={blockLifecycleInput} onContextMenuCapture={blockLifecycleInput}>
    <div className={visibleToast ? "toast" : "voice-sr-only"} role={visibleToast ? "status" : undefined} aria-live="polite">{visibleToast}</div>
    <div ref={backgroundRef} className={`app-shell ${compact && drawerOpen ? "drawer-open" : ""}`}>
      {compact && drawerOpen ? <button className="drawer-backdrop" type="button" tabIndex={-1} aria-label="Close chats menu backdrop" onClick={() => closeDrawer()} /> : null}
      <ChatSidebar elementRef={sidebarRef} compact={compact} open={drawerOpen} contexts={visibleContexts} origins={origins} selectedId={selectedId} search={search} onSearch={setSearch}
        onSelect={id => {
          if (accountBlocked) return;
          if (voiceNavigationLock.current && id !== voiceNavigationLock.current) { feedbackOnLockedNavigation(); if (compact) closeDrawer(); return; }
          setSelectedId(id); closeDrawer(false);
        }} navigationBlocked={!!voiceNavigationLock.current}
        onNew={newChat}
        onClose={() => closeDrawer()} onOptions={(context, opener) => {
          if (services.platformKind === "android" || window.matchMedia?.("(pointer: coarse)").matches) openPanel({ kind: "context", context });
          else { const rect = opener.getBoundingClientRect(); openChatMenu(context, { x: rect.left, y: rect.bottom }, opener); }
        }} onContextMenu={openChatMenu} onSettings={() => openPanel({ kind: "settings" })}
        onRefresh={() => void refresh(true)} refreshing={refreshing} blocked={accountBlocked || lifecycleSaving} name={viewer.name} email={viewer.email ?? (profileState.status === "loading" ? "Loading account…" : undefined)} avatarUrl={viewer.avatarUrl} />
      <SidebarResize accountId={services.viewer.uid} compact={compact} sidebarRef={sidebarRef} />
      <main ref={mainRef} className={`main-panel${draggingFiles ? " dragging-files" : ""}`}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          const allowed = isLive() && !accountBlocked && !lifecycleLocked.current && !panelRef.current && !clipboardBusy.current;
          event.dataTransfer.dropEffect = allowed ? "copy" : "none"; setDraggingFiles(allowed);
        }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDraggingFiles(false); }}
        onDrop={event => trackLocalInput(receiveDrop(event))}>
        {draggingFiles ? <div className="file-drop-hint" role="status">Drop files to review and send</div> : null}
        <ChatTopbar title={selected?.title} status={syncLabel} offline={!online || fromCache} drawerOpen={drawerOpen} menuRef={menuRef} onMenu={() => setDrawerOpen(true)} onRefresh={() => void refresh(true)}
          onOptions={() => openPanel({ kind: "context", context: selected ?? { id: selectedId, title: "New context", createdAt: Date.now(), updatedAt: Date.now(), syncState: "pending" } })} refreshing={refreshing} blocked={accountBlocked || lifecycleSaving} />
        {error || navigation.issue ? <div className="error-banner" role="alert"><span>{error ?? navigation.issue}</span><button type="button" disabled={accountBlocked} onClick={() => void retry()}>Retry</button>{error ? <button type="button" className="icon-button" aria-label="Dismiss error" onClick={() => setError(undefined)}><WorkspaceIcon name="close" /></button> : null}</div> : null}
        <div className="timeline-region">
          <section ref={scroll.viewport} className="timeline" aria-label="Messages to yourself"><div ref={scroll.content} className="timeline-content">
            {visibleItems.length ? visibleItems.map((item, index) => <Fragment key={itemKey(item.contextId, item.id)}>{index === 0 || dayLabel(visibleItems[index - 1]!.createdAt) !== dayLabel(item.createdAt) ? <div className="day-label">{dayLabel(item.createdAt)}</div> : null}<ChatMessage item={item} cloud={services.cloud} blocked={accountBlocked || lifecycleSaving} playbackBlocked={!!busyRecording} voice={messageVoice(item)} sync={messageSync(item)} hour12={hour12}
              savedHighlight={highlightedSavedItem?.contextId === item.contextId && highlightedSavedItem.itemId === item.id}
              onCopy={copyItem} onDelete={item => openPanel({ kind: "delete-item", item })} onMore={item => openPanel({ kind: "item", item })} /></Fragment>)
              : <div className="empty"><WorkspaceIcon name="stack" /><strong>A place for your thoughts.</strong><span>Message yourself. Send it to pick it up on another device.</span></div>}
          </div></section>
          {scroll.newMessages ? <button type="button" className="new-messages" onClick={() => scroll.scrollToBottom(selectedId)}>New messages <WorkspaceIcon name="save" /></button> : null}
        </div>
        <HostedUpdateNotice updates={updateController} />
        <ChatComposer text={text} code={codeMode} android={services.platformKind === "android"} nativeClipboard={!!services.readClipboard} blocked={accountBlocked || lifecycleSaving} sending={sendsInFlight.current.has(`${selectedId}:${navigation.revisionRef.current}`)} textareaRef={textareaRef} voice={services.webVoice || services.nativeVoice ? { state: voiceStatus,
            disabled: nativeRecorder.busy || voiceStatus.phase === "starting" || voiceStatus.phase === "saving" || voiceStatus.phase === "failed" || (!allowedVoiceTarget && voiceStatus.phase !== "recording"),
            subscribeLevel: services.nativeVoice ? nativeRecorder.subscribeLevel : services.webVoice?.subscribeLevel,
            toggle: toggleVoiceNote, retry: () => void services.webVoice?.retrySave(),
            ...(cancellableRecording ? { cancel: requestVoiceCancellation } : {}),
            ...(notificationSettings ? { notificationSettings } : {}),
            ...(busyRecording && recordingTarget && recordingTarget !== selectedId ? { target: { title: displayTitle(allContexts.find(context => context.id === recordingTarget)?.title), open: () => setSelectedId(recordingTarget) } } : {}),
            ...(services.webVoice ? { discard: () => services.webVoice!.discard() } : {}) } : undefined}
          onText={value => { if (!accountBlocked && !lifecycleLocked.current) setText(value); }} onPaste={event => { trackLocalInput(receivePaste(event)); }} onKey={event => {
            if (keyboardSends({ key: event.key, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, isComposing: event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 }, services.platformKind === "android", codeMode)) { event.preventDefault(); sendText(); }
          }} onAdd={() => openPanel({ kind: "add", contextId: selectedId, title: displayTitle(selected?.title) })} onCodeOff={() => setCodeMode(() => false)} onFastPaste={() => trackLocalInput(fastPaste())} onSend={sendText} />
        <input ref={fileInput} type="file" multiple hidden onChange={event => { const files = [...(event.target.files ?? [])]; event.target.value = ""; trackLocalInput(sharePickedFiles(files)); }} />
      </main>
    </div>
    {chatMenu && menuContext && chatMenu.owner === services && !panel && !accountBlocked && !lifecycleSaving ? <ChatContextMenu key={menuContext.id} sourceLabel={contextSourceLabel(menuContext, origins)} context={menuContext} anchor={chatMenu.anchor} opener={chatMenu.opener} onClose={() => setChatMenu(undefined)} onRename={renameChat} onPin={canPin(menuContext) ? context => void changePin(context) : undefined} pinned={menuContext.pinnedAt != null} pinDisabled={!!pinDescription(menuContext)} pinDescription={pinDescription(menuContext)} onDelete={context => openPanel({ kind: "delete-context", context })} onCopy={navigation.selectedRef.current.drafts[chatMenu.context.id]?.local ? undefined : copyChatLink} /> : null}
    {panel ? <WorkspaceDialog title={panelTitle} viewKey={panel.kind} backgroundRef={backgroundRef} busy={dialogBusy || accountBlocked}
      {...(cancellation ? { description: "Recording continues while you decide. If you discard it, the audio will be lost.", initialFocusRef: keepRecordingRef } : {})}
      onClose={() => closePanel()} onConfirm={panel.kind === "clipboard" ? () => { void confirmClipboard(panel.snapshot); } : undefined}>
      {panel.kind === "context" ? <>
        <p className="dialog-description">{displayTitle(panel.context.title)}</p>
        <p className="context-source-metadata">{contextSourceLabel(panel.context, origins)}</p>
        {option("edit", "Rename chat", () => renameChat(panel.context))}
        {panelContext && canPin(panelContext) ? option("pin", panelContext.pinnedAt != null ? "Unpin chat" : "Pin chat", () => void changePin(panelContext), !!pinDescription(panelContext), pinDescription(panelContext)) : null}
        {!navigation.selectedRef.current.drafts[panel.context.id]?.local ? <DialogCopyAction key={panel.context.id} label="Copy link" onCopy={() => copyChatLink(panel.context)} disabled={dialogBusy || accountBlocked} description="The link does not give other accounts access." /> : null}
        {!services.isDesktop && services.platformKind !== "android" && !navigation.selectedRef.current.drafts[panel.context.id]?.local ? <a className="dialog-action" href={`multi-device-context://context/${panel.context.id}`}><WorkspaceIcon name="share" /><span>Open in app</span></a> : null}
        <div className="dialog-divider" />{option("trash", "Delete chat…", () => setPanel({ kind: "delete-context", context: panel.context }))}
      </> : null}
      {panel.kind === "rename" ? <form className="rename-form" onSubmit={event => { event.preventDefault(); void submitRename(); }}><label htmlFor="chat-name">Chat name</label><input id="chat-name" className="rename-input" aria-label="Chat name" maxLength={160} value={renameText} onChange={event => setRenameText(event.target.value)} disabled={dialogBusy} /><div className="dialog-buttons"><button type="button" disabled={dialogBusy} onClick={() => closePanel()}>Cancel</button><button type="submit" className="primary" disabled={dialogBusy || !renameText.trim()}>Save</button></div></form> : null}
      {panel.kind === "item" ? <>
        <p className="dialog-description">{panel.item.content.kind === "attachment" ? <>{panel.item.content.name}{panel.item.voiceNote ? <><br /><span>{formatFileSize(panel.item.content.size)}</span></> : null}</> : `${panel.item.device.name} · ${formatMessageTime(panel.item.createdAt, hour12)}`}</p>
        {!panel.item.voiceNote ? <DialogCopyAction key={panel.item.id} label={panel.item.content.kind === "attachment" ? "Copy file" : "Copy message"} onCopy={() => copyItem(panel.item)} disabled={dialogBusy || accountBlocked || (panel.item.content.kind === "attachment" && !panel.item.ready)} /> : null}
        {panel.item.content.kind === "attachment" ? <>{option("save", "Save to this device…", () => { void saveItem(panel.item); closePanel(); }, !panel.item.ready)}{services.shareFile ? option("share", "Share through Android…", () => { void shareItem(panel.item); closePanel(); }, !panel.item.ready) : null}</> : null}
        <div className="dialog-divider" />{option("trash", "Delete message…", () => setPanel({ kind: "delete-item", item: panel.item }))}
      </> : null}
      {panel.kind === "delete-context" || panel.kind === "delete-item" ? <><p className="dialog-description">{panel.kind === "delete-context" ? `“${displayTitle(panel.context.title)}” and all its messages will be permanently deleted from your devices.` : `${panel.item.content.kind === "attachment" ? `“${panel.item.content.name}”` : "This message"} will be permanently deleted from this chat on your devices.`} There is no undo.</p><div className="dialog-buttons"><button type="button" disabled={dialogBusy} onClick={() => closePanel()}>Cancel</button><button type="button" className="destructive" disabled={dialogBusy} onClick={() => void confirmDelete()}>{panel.kind === "delete-context" ? "Delete chat" : "Delete message"}</button></div></> : null}
      {cancellation ? <div className="dialog-buttons">
        <button ref={keepRecordingRef} type="button" disabled={dialogBusy || accountBlocked} onClick={() => closePanel()}>Keep recording</button>
        <button type="button" className="destructive" disabled={dialogBusy || nativeRecorder.busy || !cancellationIsCurrent} onClick={() => void confirmVoiceCancellation()}>Discard</button>
      </div> : null}
      {panel.kind === "clipboard" ? <>
        <p className="dialog-description">Send {panel.snapshot.source === "drop" ? "these dropped files" : "this captured clipboard content"} to <strong>{panel.snapshot.title}</strong>? Your typed draft stays unchanged.</p>
        <p className="dialog-description">Press Enter to send, or Escape to cancel.</p>
        <ul className="clipboard-files">{panel.snapshot.parts.map((part, index) => <li key={index}>{part.content.kind === "attachment" ? <><WorkspaceIcon name="file" /><span>{part.content.name}<small>{formatFileSize(part.content.size)}</small></span></> : <p className="clipboard-text">{part.content.text}</p>}</li>)}</ul>
        <div className="dialog-buttons"><button type="button" disabled={dialogBusy} onClick={() => closePanel()}>Cancel</button><button type="button" className="primary" disabled={dialogBusy || deleted.current.has(panel.snapshot.target)} onClick={() => void confirmClipboard(panel.snapshot)}>Send files</button></div>
      </> : null}
      {panel.kind === "add" ? <>
        <p className="dialog-description">{panel.title}</p>
        {option("file", "Choose and send files…", () => { fileTarget.current = { id: panel.contextId, owner: services }; closePanel(); fileInput.current?.click(); }, false, "Selected files are sent immediately to this chat.")}
        <button type="button" className="dialog-action" aria-label="Code mode" aria-pressed={navigation.selectedRef.current.drafts[panel.contextId]?.code ?? false} onClick={() => { if (!deleted.current.has(panel.contextId)) navigation.patchFor(panel.contextId, { code: !navigation.selectedRef.current.drafts[panel.contextId]?.code }); closePanel(); }}><WorkspaceIcon name="code" /><span>Code mode<small>{navigation.selectedRef.current.drafts[panel.contextId]?.code ? "On" : "Off"} · Applies to typed and pasted text</small></span></button>
      </> : null}
      {panel.kind === "voice-intro" ? <>
        <p className="dialog-description">Record up to two hours. MDC saves the audio on this device first. After it syncs, the audio and your account’s dictionary hints are sent to Speechmatics for transcription.</p>
        <div className="dialog-buttons"><button type="button" onClick={() => closePanel()}>Cancel</button><button type="button" className="primary" onClick={() => {
          try { localStorage.setItem(voiceIntroKey, "1"); } catch { /* The browser may block preferences. */ }
          closePanel(); startVoiceNote(panel.target);
        }}>Continue to microphone</button></div>
      </> : null}
      {panel.kind === "dictionary" && services.voiceDictionary ? <VoiceDictionaryPanel service={services.voiceDictionary} online={online} allowed={services.accessMode !== "own"} /> : null}
      {panel.kind === "settings" ? <>
        <AccountDetails viewer={viewer} profile={services.profile} />
        {services.renameDevice ? <DeviceNameEditor name={deviceName} onSave={async name => { const current = await services.renameDevice!(name); setDeviceName(current.name); return current.name; }} /> : null}
        <UpdateSettings updates={updateController} platformKind={services.platformKind ?? "browser"} hasNativeHost={services.platformKind === "desktop" || services.platformKind === "android"} />
        <label className="setting-row"><span>Theme<small>Choose how your chats look.</small></span><select value={theme} onChange={event => setTheme(event.target.value as Theme)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        {services.platformKind !== "android" ? <label className="setting-row"><span>Launch at login<small>{services.setLaunchAtLogin ? "Start with this computer." : "Available in the desktop app."}</small></span><input type="checkbox" disabled={!services.setLaunchAtLogin || launchAtLogin === undefined} checked={launchAtLogin ?? false} onChange={event => { const enabled = event.target.checked; setLaunchAtLoginState(enabled); void services.setLaunchAtLogin?.(enabled).catch(() => { if (isLive()) setError("Could not change the startup setting"); }); }} /></label> : null}
        {services.settings ? <label className="setting-row"><span>AI context titles<small>For a new chat, OpenRouter receives up to 8,000 characters of its first text, code or voice note transcript, or a supported first image up to 5 MiB. Other files share only their name and type. Turning this off prevents future title requests.</small></span><input aria-label="AI context titles" type="checkbox" disabled={aiEnabled === undefined || services.accessMode === "own"} checked={aiEnabled ?? false} onChange={event => { const enabled = event.target.checked; setAiEnabled(undefined); void services.settings!.setSettings(enabled).then(value => { if (isLive()) setAiEnabled(value.aiTitlesEnabled); }).catch(() => { if (isLive()) setError("Could not save AI setting. Reopen Settings to retry."); }); }} /></label> : null}
        {services.voiceDictionary ? option("mic", "My voice dictionary", () => openPanel({ kind: "dictionary" }), false, "Spelling and pronunciation hints for voice notes.") : null}
        {services.nativeVoice?.openShortcutSettings ? option("settings", "Hands-free recording…", () => {
          void services.nativeVoice!.openShortcutSettings!().catch(() => setDialogError("Hands-free setup is unavailable on this device."));
        }, false, "Set up and test your steering wheel button while parked.") : null}
        <div className="privacy-note">Incoming items stay here until you explicitly choose Copy. Other accounts cannot access your contexts. Service operators process data; this is not end-to-end encryption.</div>
        {services.openAccessPanel ? <><div className="setting-row"><span>Device access<small>{services.accessMode === "all" ? "All contexts" : "Only contexts created on this device"}</small></span></div><button type="button" className="dialog-action" onClick={() => void services.openAccessPanel!().catch(cause => setError(cause instanceof Error ? cause.message : "Could not open device access"))}>Manage device access…</button></> : null}
        <button type="button" className="signout" onClick={() => void prepareSignOut()}>Sign out</button>
      </> : null}
      {panel.kind === "signout" ? <>
        <p className="dialog-description">Signing out removes this account’s local drafts and pending work from this device. Messages already synchronized remain on your other devices.</p>
        {signOutSummary?.activeRecordings ? <p className="dialog-description">Confirming stops the microphone and discards unsaved voice recordings.</p> : null}
        {signOutSummary ? <SignOutCounts summary={signOutSummary} /> : <p>{dialogBusy ? "Checking local data…" : "Local data could not be checked. No cleanup was performed."}</p>}
        <div className="dialog-buttons"><button type="button" disabled={dialogBusy || accountBlocked} onClick={() => closePanel()}>Cancel</button>
          {signOutSummary ? <button type="button" className="destructive" disabled={dialogBusy} onClick={() => void completeSignOut()}>Confirm sign out</button> : <button type="button" disabled={dialogBusy} onClick={() => void prepareSignOut()}>Retry checking data</button>}
          {accountBlocked && dialogError ? <button type="button" disabled={dialogBusy} onClick={() => void completeSignOut(true)}>Retry sign out</button> : null}
        </div>
      </> : null}
      {dialogError ? <p className="dialog-error" role="alert">{dialogError}</p> : null}
    </WorkspaceDialog> : null}
    </div>
  </>;
}


async function browserSaveFile(file: NativeFile): Promise<boolean> {
  const url = URL.createObjectURL(new Blob([bytesBuffer(file.bytes)], { type: file.contentType }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = file.name; anchor.click();
  URL.revokeObjectURL(url);
  return true;
}

type WorkspaceBundle = { services: WorkspaceServices; readonly revokedSignOut?: AccountSignOut | undefined; invalidate(definitive?: boolean): void; settle(): Promise<void>; dispose(): void };
export async function buildServices(session: ActiveSession, onAccessChange: () => void): Promise<WorkspaceBundle> {
  const native = session.platform.native;
  const nativeVoice = session.platform.voice;
  const nativeUpdates = session.platform.updates ?? createNativeUpdateClient(native ?? {});
  let device = { id: session.device.id, name: session.device.name };
  const deviceListeners = new Set<(device: Device) => void>();
  const updateDeviceName = (current: AccessDevice) => {
    if (current.updatedAt < session.device.updatedAt) return;
    session.device = { ...session.device, name: current.name, updatedAt: current.updatedAt };
    if (device.name === current.name) return;
    device = { id: current.id, name: current.name };
    for (const listener of deviceListeners) listener(device);
  };
  await prepareHistory(session.firebaseApp);
  const cloud = new FirebaseCloud(session.firebaseApp, session.uid, session.accessToken, session.device);
  const outbox = new DurableOutbox({ projectId: session.config.firebase.projectId, uid: session.uid });
  let accessActive = true;
  let definitiveAccessLoss = false;
  let checkPending: Promise<void> | undefined;
  const checkAccess = (): Promise<void> => {
    if (!accessActive) return Promise.reject(new Error("Device access changed. Refresh to continue."));
    if (!checkPending) {
      const operation = cloud.refreshDevice().then(current => {
        if (current.id !== device.id || current.version !== session.device.version || current.mode !== session.device.mode) {
          invalidate(); onAccessChange(); throw new Error("Device access changed. Reloading your contexts.");
        }
        updateDeviceName(current);
      }).catch(error => {
        if (accessActive && error instanceof PublishFailure && (error.httpStatus === 401 || error.httpStatus === 403)) { invalidate(); onAccessChange(); }
        throw error;
      });
      checkPending = operation;
      void operation.finally(() => { if (checkPending === operation) checkPending = undefined; }).catch(() => {});
    }
    return checkPending;
  };
  // Durable local fences are installed before intake or publishing can restore old work.
  const verifiedPolicy = await cloud.refreshDevice();
  if (verifiedPolicy.id !== device.id || verifiedPolicy.version !== session.device.version || verifiedPolicy.mode !== session.device.mode) {
    cloud.invalidate(); outbox.close(); onAccessChange(); throw new Error("Device access changed. Reloading your contexts.");
  }
  updateDeviceName(verifiedPolicy);
  const initialContexts = await cloud.refreshContexts();
  await applyLocalAccess(outbox.namespace, session.device, initialContexts.records.filter(context => context.syncState === "synced" && context.originDeviceId === device.id).map(context => context.id));
  if (verifiedPolicy.mode === "own") cloud.confirmOwnContexts = ids => confirmOwnContexts(outbox.namespace, verifiedPolicy, ids);
  await outbox.recoverLegacyDeletions();
  if (session.device.mode === "own") {
    localStorage.removeItem(`mdc-confirmed:${outbox.namespace}`);
    localStorage.removeItem(`mdc-read:${session.uid}:${device.id}`);
  }
  const operations = new ContextOperations(outbox, {
    deletionMarkers: async () => { await checkAccess(); return cloud.deletionMarkers(); },
    publish: record => cloud.publish(record), deleteContext: id => cloud.deleteContext(id),
    deleteItem: (id, item, deleteEmptyContext) => cloud.deleteItem(id, item, deleteEmptyContext),
  });
  const runner = operations.runner;
  runner.stop();
  const webVoice = session.platform.kind !== "android" ? new WebVoiceCapture(async draft => {
    if (!accessActive) throw new Error("Device access changed.");
    await outbox.enqueue(draft);
    if (accessActive) void runner.drain().catch(() => {});
  }) : undefined;
  let lastNativeContext: Id | undefined;
  let nativeIntakeEnabled = true;
  let nativeDrainRequested = false;
  let nativeDrainPending: Promise<Id | undefined> | undefined;
  let transferInvalidation: Promise<void> = Promise.resolve();
  const storeNativeSnapshot = async (request: PendingClipboardShare) => {
    const parts = sharePartsFromSnapshot(request.snapshot);
    const drafts = parts.map((part, index): ShareDraft => ({
      contextId: request.id,
      itemId: newId(),
      title: deriveTitle(parts[0]!.content),
      content: part.content,
      device,
      createsContext: index === 0,
      nativeRequestId: request.id,
      ...(part.bytes ? { bytes: part.bytes } : {}),
    }));
    await outbox.enqueueNativeRequest(request.id, drafts);
    if (drafts.length) lastNativeContext = request.id;
  };
  const nativeStore: NativeQueueStore = {
    hasNativeRequest: (id) => outbox.hasNativeRequest(id),
    storeNativeSnapshot,
    markNativeAcknowledged: (id) => outbox.markNativeAcknowledged(id),
  };
  const drainNative = (): Promise<Id | undefined> => {
    if (!native || !nativeIntakeEnabled) return Promise.resolve(undefined);
    nativeDrainRequested = true;
    if (nativeDrainPending) return nativeDrainPending;
    lastNativeContext = undefined;
    nativeDrainPending = (async () => {
      let failure: { cause: unknown } | undefined;
      do {
        nativeDrainRequested = false;
        try {
          await drainNativeClipboardQueue(native, nativeStore, () => nativeIntakeEnabled);
          failure = undefined;
        } catch (cause) { failure = { cause }; }
      } while (nativeDrainRequested && nativeIntakeEnabled);
      if (nativeIntakeEnabled && failure) throw failure.cause;
      return nativeIntakeEnabled ? lastNativeContext : undefined;
    })().finally(() => { nativeDrainPending = undefined; });
    return nativeDrainPending;
  };
  function invalidate(definitive = true) {
    if (!accessActive) return;
    definitiveAccessLoss = definitive;
    accessActive = false; nativeIntakeEnabled = false; runner.stop(); cloud.invalidate();
    webVoice?.discard();
    transferInvalidation = Promise.all([session.platform.invalidateTransfers?.(), definitive ? nativeVoice?.invalidate() : undefined]).then(() => {});
    void transferInvalidation.catch(() => {});
  }
  await checkAccess();
  let initialNativeError: string | undefined;
  const initialNativeId = await drainNative().catch((cause: unknown) => {
    initialNativeError = cause instanceof Error ? cause.message : "Clipboard sharing failed";
    return lastNativeContext;
  });
  let activityActive = session.platform.activity?.initialActive ?? true;
  const stopActivity = session.platform.activity?.subscribe(value => { activityActive = value; });
  const readNativeRequests = native ? async () => native.getPendingSignOutIds
    ? (await native.getPendingSignOutIds()).map(id => ({ id }))
    : (await native.getPendingClipboardShares()).map(request => ({ id: request.id })) : undefined;
  const readVoiceReview = nativeVoice ? async () => nativeVoice.reviewSignOut
    ? nativeVoice.reviewSignOut({ uid: session.uid, deviceId: device.id })
    : nativeVoiceInventory(await nativeVoice.state()) : undefined;
  let reviewedNativeSignedOut = false;
  const accountSignOut = createAccountSignOut({
    namespace: outbox.namespace,
    checkAvailable: () => session.platform.assertCanSignOut?.(),
    ...(readNativeRequests ? { readNativeRequests } : {}),
    pause: () => {
      const wasStopped = runner.stopped, previousIntake = nativeIntakeEnabled;
      nativeIntakeEnabled = false; runner.stop();
      return () => { nativeIntakeEnabled = previousIntake; if (!wasStopped && activityActive) runner.resume(); };
    },
    ...(webVoice ? { readWebVoice: () => webVoice.state().itemId, discardWebVoice: () => webVoice.discard() } : {}),
    ...(readVoiceReview ? { readNativeVoice: () => reviewedNativeSignedOut ? Promise.resolve({ pending: [], active: [] }) : readVoiceReview() } : {}),
    settle: async () => { await Promise.all([runner.stopAndWait(), nativeDrainPending, webVoice?.settle()]); },
    signOut: async (cleanup, nativeIds) => {
      const closeAccess = () => {
        if (!accessActive) return;
        accessActive = false;
        cloud.invalidate();
      };
      try {
        await session.signOut(async () => { reviewedNativeSignedOut = true; closeAccess(); await cleanup(); }, nativeIds);
      } catch (error) {
        if (!(error instanceof NativeSignOutReviewRequired)) closeAccess();
        throw error;
      }
    },
  });
  let nativeRevokedSignedOut = false;
  const revokedSignOut = session.platform.kind === "android" && native && readVoiceReview ? createAccountSignOut({
    namespace: outbox.namespace,
    ...(readNativeRequests ? { readNativeRequests } : {}),
    readNativeVoice: () => nativeRevokedSignedOut ? Promise.resolve({ pending: [], active: [] }) : readVoiceReview(),
    pause: () => () => {},
    settle: async () => { await Promise.all([runner.stopAndWait(), nativeDrainPending, transferInvalidation]); },
    signOut: async (cleanup, ids) => {
      if (!nativeRevokedSignedOut) { await native.signOut(ids); nativeRevokedSignedOut = true; }
      await cleanup();
    },
  }) : undefined;
  const initialNavigation = await native?.takeNavigation?.();
  if (initialNavigation && !initialNavigation.contextId && !initialNativeId) window.history.replaceState({}, "", "/");
  // Every platform starts paused until policy verification, scoped reads and durable cleanup finish.
  runner.stop();
  const stopLocalPolicy = subscribeLocal(() => {
    void readLocalAccess(outbox.namespace).then(local => {
      if (accessActive && !accountSignOut.locked && local && (local.deviceId !== device.id || local.version > session.device.version || local.mode !== session.device.mode)) { invalidate(); onAccessChange(); }
    }).catch(() => { if (accessActive && !accountSignOut.locked) { invalidate(false); onAccessChange(); } });
  });
  const stopPolicy = cloud.subscribeDevice(current => {
    if (!accessActive || accountSignOut.locked) return;
    if (current.id !== device.id || current.version !== session.device.version || current.mode !== session.device.mode) { invalidate(); onAccessChange(); return; }
    updateDeviceName(current);
  }, error => { if (accessActive && !accountSignOut.locked) {
    const code = "code" in error ? error.code : undefined;
    invalidate(code === "permission-denied" || code === "unauthenticated" || error.message === "This installation is no longer registered"); onAccessChange();
  } });
  return {
    services: {
      ...(initialNavigation?.contextId || initialNativeId ? { initialContextId: initialNavigation?.contextId ?? initialNativeId! } : {}),
      ...(initialNativeError ? { initialNativeError } : {}),
      accessMode: session.device.mode,
      accessActive: () => accessActive,
      checkAccess,
      openAccessPanel: async () => {
        if (session.platform.openAccessPanel) await session.platform.openAccessPanel(device.id);
        else window.open(`${session.config.appOrigin}/access?device=${encodeURIComponent(device.id)}`, "_blank", "noopener,noreferrer");
      },
      settings: cloud,
      ...(webVoice ? { webVoice } : {}), ...(nativeVoice ? { nativeVoice } : {}),
      voiceDictionary: cloud, retryTranscription: (contextId, itemId) => cloud.retryTranscription(contextId, itemId),
      remove: (contextId, itemId, deleteEmptyContext, local) => operations.remove(contextId, itemId, deleteEmptyContext, local),
      isDesktop: session.platform.kind === "desktop",
      platformKind: session.platform.kind,
      ...(session.platform.getHour12 ? { getHour12: session.platform.getHour12 } : {}),
      appOrigin: session.config.appOrigin,
      ...(session.platform.activity ? { activity: session.platform.activity } : {}),
      ...(native?.onNavigate ? { subscribeNavigation: (listener: (id?: Id) => void) => {
        let active = true;
        const unsubscribe = native.onNavigate!(event => listener(event.contextId));
        void native.takeNavigation?.().then(event => { if (active && event) listener(event.contextId); }).catch(() => {});
        return () => { active = false; unsubscribe(); };
      } } : {}),
      ...(session.platform.kind === "desktop" && session.bridge ? {
        shortcutPlatform: session.bridge.platform,
        ...(session.bridge.onCommand && session.bridge.completeCommand ? {
          subscribeCommands: (listener: (request: WorkspaceCommandRequest) => void) => session.bridge!.onCommand!(listener),
          completeCommand: (id: string, allow: boolean) => session.bridge!.completeCommand!(id, allow),
        } : {}),
      } : {}),
      viewer: session.viewer,
      ...(session.profile ? { profile: session.profile } : {}),
      get device() { return device; },
      subscribeDevice: listener => { deviceListeners.add(listener); return () => deviceListeners.delete(listener); },
      renameDevice: async name => {
        const current = await cloud.renameDevice(name);
        if (current.id !== device.id || current.version !== session.device.version || current.mode !== session.device.mode) { invalidate(); onAccessChange(); throw new Error("Device access changed. Refresh to continue."); }
        updateDeviceName(current); return device;
      },
      cloud,
      outbox,
      drain: () => accountSignOut.locked || !accessActive ? Promise.resolve() : runner.drain(),
      pause: () => runner.stop(),
      resume: () => { if (!accountSignOut.locked && accessActive) runner.resume(); },
      copyText: native ? (value) => native.copyText(value) : (value) => navigator.clipboard.writeText(value),
      copyFile: native ? (file) => native.copyFile(file) : browserCopyFile,
      saveFile: native ? (file) => native.saveFile(file) : browserSaveFile,
      ...(session.platform.shareFile ? { shareFile: session.platform.shareFile } : {}),
      accountSignOut,
      signOut: async () => { throw new Error("Use the reviewed sign-out flow."); },
      ...(nativeUpdates ? { nativeUpdates } : {}),
      ...(native ? {
        ...(native.getLaunchAtLogin ? { getLaunchAtLogin: () => native.getLaunchAtLogin!() } : {}),
        ...(native.setLaunchAtLogin ? { setLaunchAtLogin: (enabled: boolean) => native.setLaunchAtLogin!(enabled) } : {}),
        pendingNativeCount: async () => (await native.getPendingClipboardShares()).length,
        readClipboard: () => native.readClipboard(),
        subscribeNativeShares: (listener: () => void) => native.onShareClipboard(listener),
        drainNativeShares: async () => {
          const contextId = await drainNative();
          if (nativeIntakeEnabled) window.setTimeout(() => {
            if (nativeIntakeEnabled) void runner.drain().catch(() => undefined);
          }, 0);
          return contextId;
        },
      } : {}),
    },
    invalidate,
    get revokedSignOut() { return definitiveAccessLoss ? revokedSignOut : undefined; },
    settle: async () => { await Promise.all([runner.stopAndWait(), nativeDrainPending ?? Promise.resolve(), transferInvalidation]); },
    dispose: () => { webVoice?.discard(); stopPolicy(); stopLocalPolicy(); stopActivity?.(); nativeIntakeEnabled = false; accessActive = false; cloud.invalidate(); runner.stop(); outbox.close(); },
  };
}

function WorkspaceApp() {
  const manager = useMemo(() => new SessionManager(), []);
  const [session, setSession] = useState<ActiveSession>();
  const [workspace, setWorkspace] = useState<WorkspaceBundle>();
  const [revokedSignOut, setRevokedSignOut] = useState<AccountSignOut>();
  const gateRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<WorkspaceBundle | undefined>(undefined);
  const lastBuiltSession = useRef<ActiveSession | undefined>(undefined);
  const changing = useRef<Promise<void> | undefined>(undefined);
  const [state, setState] = useState<"loading" | "login" | "ready" | "error">("loading");
  const [error, setError] = useState<string>();

  const reloadAccess = useCallback(() => {
    if (changing.current) return;
    const previous = workspaceRef.current;
    previous?.invalidate(false);
    setRevokedSignOut(previous?.revokedSignOut);
    setState("loading");
    const operation = (async () => {
      await previous?.settle();
      const next = await manager.restartDataSession();
      previous?.dispose(); workspaceRef.current = undefined;
      setWorkspace(undefined); setSession(next);
    })().catch(cause => { setError(cause instanceof Error ? cause.message : "Could not verify device access"); setState("error"); });
    changing.current = operation;
    void operation.finally(() => { if (changing.current === operation) changing.current = undefined; });
  }, [manager]);

  const start = useCallback(async () => {
    setState("loading"); setError(undefined);
    try {
      await manager.prepare();
      let restored = await manager.restore();
      if (restored && restored === lastBuiltSession.current) { workspaceRef.current?.invalidate(false); await workspaceRef.current?.settle(); restored = await manager.restartDataSession(); }
      if (!restored) { setState("login"); return; }
      setSession(restored);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Contexts is unavailable"); setState("error"); }
  }, [manager]);
  useEffect(() => { void start(); }, [start]);
  useEffect(() => {
    if (!session) return;
    lastBuiltSession.current = session;
    let cancelled = false;
    void buildServices(session, reloadAccess).then((created) => {
      if (cancelled) created.dispose(); else { workspaceRef.current = created; setWorkspace(created); setRevokedSignOut(undefined); setState("ready"); }
    }).catch((cause: unknown) => { if (cancelled) return; setError(cause instanceof Error ? cause.message : "Could not start synchronization"); setState("error"); });
    return () => { cancelled = true; };
  }, [session, reloadAccess]);
  useEffect(() => () => workspace?.dispose(), [workspace]);

  if (state === "ready" && workspace) return <ContextWorkspace services={workspace.services} />;
  return <><main className="gate"><div className="gate-card" ref={gateRef}><div className="brand gate-brand"><span className="brand-mark"><Icon>▦</Icon></span>Contexts</div>
    {state === "loading" ? <><div className="spinner" /><h1>Connecting your contexts</h1><p>Restoring your private, synchronized history.</p></> : null}
    {state === "login" ? <><h1>Move a thought between your computers.</h1><p>Sign in with your Google account. Your contexts are isolated from other accounts. AI titles are optional; service operators process stored data.</p><button type="button" className="login-button" onClick={() => void manager.login().then((active) => { if (active) setSession(active); }).catch((cause: unknown) => { setError(cause instanceof Error ? cause.message : "Sign in failed"); setState("error"); })}>Continue with Google</button></> : null}
    {state === "error" ? <><h1>Contexts is unavailable</h1><p role="alert">{error}</p><button type="button" className="login-button" onClick={() => void start()}>Retry</button></> : null}
    {(state === "error" || state === "login") && revokedSignOut ? <RevokedLocalSignOut flow={revokedSignOut} backgroundRef={gateRef} onDone={() => window.location.replace("/")} /> : null}
  </div></main></>;
}

const iosSessionPort: IosNativeSessionPort = { read: readIosNativeSession, signIn: signInIosNative, signOut: signOutIosNative };
const iosLivePort = { start: startIosNativeLiveView, next: nextIosNativeLiveChange, stop: stopIosNativeLiveView };
const iosReadPort: IosNativeReadPort = { contexts: readIosNativeContexts, items: readIosNativeItems };
const markIosWorkspaceReady = () => { void notifyIosWorkspaceUiReady().catch(() => {}); };

export default function App() {
  // A bundled iPad app may not enter the hosted/browser credential path.
  if (mobileBuild && Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios") {
    return <IosNativeGate port={iosSessionPort} onWorkspaceReady={markIosWorkspaceReady}
      readyWorkspace={controls => <IosWorkspace controls={controls} />} readyContent={({ attachmentSharing, liveSync }) =>
      <IosNativeContextReader port={iosReadPort} {...(attachmentSharing ? { share: shareIosNativeAttachment } : {})}
        {...(liveSync ? { live: iosLivePort } : {})} />} />;
  }
  return isAccessPageRequest() ? <AccessPage /> : <WorkspaceApp />;
}
