import { comparePinnedContexts, ContentSchema } from "@mdc/contracts";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AccountAvatar } from "./account-avatar.js";
import { ChatContextMenu, type ChatMenuAnchor } from "./chat-context-menu.js";
import { DeviceNameEditor } from "./device-name-editor.js";
import { enableIosNativeWorkspaceWrites } from "./ios.js";
import { useIpadDrafts } from "./ios-workspace-drafts.js";
import { IpadWorkspaceAccountUnavailable, IpadWorkspaceSessionChanged, iosWorkspacePort, type IpadCapture, type IpadDiagnostics, type IpadImport, type IpadImportSource, type IpadItem, type IpadPageInfo, type IpadSnapshot, type IpadTarget, type IpadTimeline, type IpadWorkspacePort } from "./ios-workspace.js";
import { dayLabel } from "./media.js";
import type { ContextRecord } from "./model.js";
import { SidebarResize } from "./sidebar-resize.js";
import { useTimelineScroll } from "./use-timeline-scroll.js";
import { VoiceDictionaryPanel } from "./voice-dictionary.js";
import { WorkspaceDialog, trapFocus } from "./workspace-overlay.js";
import { ChatComposer, ChatMessage, ChatSidebar, ChatTopbar, DialogCopyAction, WorkspaceIcon, displayTitle, formatFileSize, type IconName } from "./workspace-view.js";
import "./ios-workspace.css";

const COMPACT_WIDTH = "(max-width: 839px)";
const REFRESH_INTERVAL = 8_000;
const MAX_PAGE_CURSORS = 32;
const latestPage: readonly string[] = [];
const emptyCapture: IpadCapture = { phase: "idle" };
const emptyItems: IpadItem[] = [];
const noInlineMedia = { attachmentBytes: async () => { throw new Error("Use the iPad attachment preview."); } };
type SessionControls = { signOut(): void; switchAccount(): void; refreshSession?(): void };
type OpenDialog =
  | { kind: "add" | "settings" | "dictionary" | "cancelRecording" }
  | { kind: "rename" | "deleteChat"; context: ContextRecord }
  | { kind: "message" | "deleteItem"; item: IpadItem }
  | { kind: "file"; file: IpadImport; target: IpadTarget }
  | { kind: "paste"; text: string; target: IpadTarget }
  | { kind: "diagnostics" | "signOut" | "switchAccount"; diagnostics: IpadDiagnostics };
type Theme = "system" | "light" | "dark";
type DraftIntent = { key: string; text: string; code: boolean; target: IpadTarget };

const titleForText = (text: string) => Array.from(text.trim().split(/\s+/).slice(0, 7).join(" ")).slice(0, 80).join("") || "New chat";
const workspaceScope = ({ account, device }: IpadSnapshot) =>
  JSON.stringify([device.id, device.access, device.version, account.name, account.email]);
const targetFor = (context: ContextRecord | undefined, title: string): IpadTarget => ({
  contextId: context?.id ?? crypto.randomUUID(), itemId: crypto.randomUUID(), title: context?.title ?? title, createsContext: !context,
});
function initialTheme(): Theme {
  try {
    const theme = localStorage.getItem("mdc-theme");
    if (theme === "light" || theme === "dark") return theme;
  } catch { /* The preference is optional. */ }
  return "system";
}
function focusWasInsideEditable(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

function Action({ icon, children, onClick, disabled, danger }: {
  icon: IconName; children: ReactNode; onClick(): void; disabled?: boolean; danger?: boolean;
}) {
  return <button type="button" className={`dialog-action${danger ? " danger" : ""}`} disabled={disabled} onClick={onClick}>
    <WorkspaceIcon name={icon} /><span>{children}</span>
  </button>;
}

function HistoryControls({ subject, page, path, disabled, historicalUnavailable, navigate }: {
  subject: "chats" | "messages"; page: IpadPageInfo; path: readonly string[]; disabled: boolean;
  historicalUnavailable: boolean; navigate(path: readonly string[]): void;
}) {
  const next = page.next && !path.includes(page.next) ? page.next : undefined;
  if (!next && !path.length) return null;
  return <nav className="ipad-history-controls" aria-label={`${subject === "chats" ? "Chat" : "Message"} history pages`}>
    {path.length ? <button type="button" className="voice-action" onClick={() => navigate(latestPage)} disabled={disabled}>Latest {subject}</button> : null}
    {path.length > 1 ? <button type="button" className="voice-action" onClick={() => navigate(path.slice(0, -1))} disabled={disabled || historicalUnavailable}>Newer {subject}</button> : null}
    {next ? <button type="button" className="voice-action" onClick={() => navigate([...path.slice(-(MAX_PAGE_CURSORS - 1)), next])} disabled={disabled || historicalUnavailable}>Older {subject}</button> : null}
  </nav>;
}

function useCompactWorkspace() {
  const [compact, setCompact] = useState(() => window.matchMedia?.(COMPACT_WIDTH).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(COMPACT_WIDTH);
    if (!media) return;
    const update = () => setCompact(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return compact;
}

export function IosWorkspace({ port = iosWorkspacePort, controls, enableWrites = enableIosNativeWorkspaceWrites }: {
  port?: IpadWorkspacePort; controls: SessionControls; enableWrites?: typeof enableIosNativeWorkspaceWrites;
}) {
  const [snapshot, setSnapshot] = useState<IpadSnapshot>();
  const [chatPath, setChatPath] = useState(latestPage);
  const [chatPageError, setChatPageError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const page = useRef(latestPage);
  const scope = useRef<string | undefined>(undefined);
  const request = useRef<Promise<void> | undefined>(undefined);
  const life = useRef<symbol | undefined>(undefined);
  const freshUntil = useRef(0);
  const refreshSession = controls.refreshSession;

  const navigateChats = useCallback(function loadChatPage(path?: readonly string[]): Promise<void> {
    const generation = life.current;
    if (!generation || document.hidden) return Promise.resolve();
    const activeScope = scope.current;
    if (request.current) return path === undefined ? request.current : request.current.then(() => {
      if (life.current === generation && scope.current === activeScope) return loadChatPage(path);
    });
    const target = path ?? page.current;
    const before = target.at(-1);
    setRefreshing(true);
    setChatPageError(false);
    const next = (before ? port.snapshot(before) : port.snapshot()).then(async value => {
      if (life.current !== generation) return;
      let acceptedPage = target;
      const currentScope = workspaceScope(value);
      if (before && scope.current !== currentScope) {
        // A cursor belongs to the access scope that issued it.
        setSnapshot(undefined);
        page.current = latestPage;
        setChatPath(latestPage);
        acceptedPage = latestPage;
        value = await port.snapshot();
        if (life.current !== generation) return;
      }
      scope.current = workspaceScope(value);
      page.current = acceptedPage;
      freshUntil.current = performance.now() + 2 * REFRESH_INTERVAL;
      setChatPath(acceptedPage); setSnapshot({ ...value }); setStale(false); setAccountUnavailable(false);
    }).catch((error: unknown) => {
      if (life.current !== generation) return;
      if (error instanceof IpadWorkspaceSessionChanged) {
        page.current = latestPage;
        scope.current = undefined;
        freshUntil.current = 0;
        if (error instanceof IpadWorkspaceAccountUnavailable) setAccountUnavailable(true);
        setChatPath(latestPage);
        setStale(true);
        setSnapshot(undefined);
        refreshSession?.();
      } else if (path !== undefined && performance.now() <= freshUntil.current) setChatPageError(true);
      else {
        setStale(true);
        if (performance.now() > freshUntil.current) {
          page.current = latestPage;
          setChatPath(latestPage);
          setSnapshot(undefined);
        }
      }
    }).finally(() => {
      if (request.current === next) request.current = undefined;
      if (life.current === generation) setRefreshing(false);
    });
    request.current = next;
    return next;
  }, [port, refreshSession]);
  const refresh = useCallback(() => navigateChats(), [navigateChats]);

  const invalidate = useCallback(() => {
    if (!life.current) return;
    life.current = Symbol();
    request.current = undefined;
    page.current = latestPage;
    scope.current = undefined;
    setChatPath(latestPage);
    freshUntil.current = 0;
    setSnapshot(undefined);
    refreshSession?.();
    void refresh();
  }, [refresh, refreshSession]);

  useEffect(() => {
    life.current = Symbol();
    void refresh();
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(update, REFRESH_INTERVAL);
    window.addEventListener("focus", update);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      life.current = undefined;
      request.current = undefined;
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refresh]);

  if (!snapshot) return <main className="gate">
    <div className="gate-card" aria-busy={refreshing}>
      <div className="brand gate-brand"><span className="brand-mark"><WorkspaceIcon name="stack" /></span>Multi Device Context</div>
      <h1>{accountUnavailable ? "Sign in on this iPad" : stale ? "Could not load chats" : "Loading chats"}</h1>
      {accountUnavailable ? <><p role="alert">Your Google account details could not be verified. Sign in again to open your chats.</p><button type="button" className="login-button" onClick={controls.switchAccount}>Continue with Google</button></>
        : stale ? <><p role="alert">Check your connection and try again.</p><button type="button" className="login-button" disabled={refreshing} onClick={() => void refresh()}>Retry</button></> : <div className="spinner" />}
    </div>
  </main>;

  return <Workspace key={workspaceScope(snapshot)} port={port} controls={controls} enableWrites={enableWrites}
    snapshot={snapshot} refreshing={refreshing} stale={stale} refresh={refresh} invalidate={invalidate}
    chatPath={chatPath} navigateChats={navigateChats} chatPageError={chatPageError} />;
}

function Workspace({ port, controls, enableWrites, snapshot, refreshing, stale, refresh, invalidate, chatPath, navigateChats, chatPageError }: {
  port: IpadWorkspacePort; controls: SessionControls; enableWrites: typeof enableIosNativeWorkspaceWrites;
  snapshot: IpadSnapshot; refreshing: boolean; stale: boolean; refresh(): Promise<void>; invalidate(): void;
  chatPath: readonly string[]; navigateChats(path: readonly string[]): Promise<void>; chatPageError: boolean;
}) {
  const { account, contexts, device, online, writesEnabled, pendingCount } = snapshot;
  const [selectedId, setSelectedId] = useState<string>();
  const [search, setSearch] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [dialog, setDialog] = useState<OpenDialog>();
  const [menu, setMenu] = useState<{ context: ContextRecord; point: ChatMenuAnchor; opener: HTMLElement }>();
  const [rename, setRename] = useState("");
  const [theme, setTheme] = useState(initialTheme);
  const [alert, setAlert] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const activeOperation = useRef<symbol | undefined>(undefined);
  const mounted = useRef(false);
  const [settings, setSettings] = useState<{ aiTitlesEnabled: boolean }>();
  const [capture, setCapture] = useState<IpadCapture>(emptyCapture);
  const captureTarget = useRef<IpadTarget | undefined>(undefined);
  const captureWriteVersion = useRef(0);
  const volume = useRef<((level: number) => void) | undefined>(undefined);
  const [messages, setMessages] = useState<IpadTimeline & { contextId: string; path: readonly string[] }>();
  const [timelinePage, setTimelinePage] = useState<{ contextId: string; path: readonly string[] }>();
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string>();
  const [pinOverride, setPinOverride] = useState<Map<string, ContextRecord["pinnedAt"]>>(() => new Map());
  const draftIntent = useRef<DraftIntent | undefined>(undefined);
  const shell = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const dialogOpener = useRef<HTMLElement | undefined>(undefined);
  const compact = useCompactWorkspace();
  const selectedRow = contexts.find(row => row.id === selectedId);
  const previousRow = useRef<{ context: ContextRecord; before: string | undefined } | undefined>(undefined);
  const chatBefore = chatPath.at(-1);
  const lastRow = previousRow.current;
  const context = selectedRow ?? (lastRow && lastRow.context.id === selectedId && lastRow.before !== chatBefore ? lastRow.context : undefined);
  const contextId = context?.id;
  const timeline = messages?.contextId === contextId ? messages : undefined;
  const items = timeline?.items ?? emptyItems;
  const timelinePath = timeline?.path ?? latestPage;
  const requestedTimelinePath = timelinePage?.contextId === contextId ? timelinePage?.path ?? latestPage : latestPage;
  const timelineBefore = requestedTimelinePath.at(-1);
  const drafts = useIpadDrafts(port, contextId, writesEnabled);
  const scroll = useTimelineScroll(contextId ?? "", items.map(item => item.id));
  const writeBlocked = !writesEnabled || stale;
  const captureActive = capture.phase !== "idle" && capture.phase !== "failed";

  useLayoutEffect(() => {
    if (selectedRow) previousRow.current = { context: selectedRow, before: chatBefore };
  }, [selectedRow, chatBefore]);
  useLayoutEffect(() => {
    const list = sidebar.current?.querySelector(".context-list-wrap");
    if (list) list.scrollTop = 0;
  }, [chatBefore]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; activeOperation.current = undefined; };
  }, []);
  useEffect(() => {
    window.document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("mdc-theme", theme); } catch { /* The theme is still applied for this session. */ }
    return () => { delete window.document.documentElement.dataset.theme; };
  }, [theme]);
  useLayoutEffect(() => {
    const root = shell.current, viewport = window.visualViewport;
    if (!root || !viewport) return;
    const update = () => { root.style.setProperty("--ipad-viewport-height", `${viewport.height}px`); };
    update();
    viewport.addEventListener("resize", update);
    return () => viewport.removeEventListener("resize", update);
  }, []);
  useLayoutEffect(() => {
    const side = sidebar.current, panel = main.current;
    if (side) side.inert = compact && !drawer;
    if (panel) panel.inert = compact && drawer;
    if (compact && drawer) side?.querySelector<HTMLButtonElement>(".drawer-close")?.focus({ preventScroll: true });
  }, [compact, drawer]);
  useEffect(() => {
    if (dialog?.kind !== "settings" || device.access !== "all") return;
    let active = true;
    void port.getSettings().then(value => { if (active) setSettings(value); }).catch(() => {});
    return () => { active = false; };
  }, [port, dialog?.kind, device.access]);

  useEffect(() => {
    setTimelineError(undefined);
    if (!contextId) { setMessages(undefined); setTimelineLoading(false); return; }
    let valid = true;
    setTimelineLoading(true);
    const request = timelineBefore ? port.items(contextId, snapshot.device, timelineBefore) : port.items(contextId, snapshot.device);
    void request.then(result => {
      if (valid) setMessages({ ...result, contextId, path: requestedTimelinePath, items: [...result.items].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)) });
    }).catch((error: unknown) => {
      if (!valid) return;
      if (error instanceof IpadWorkspaceSessionChanged) invalidate();
      else setTimelineError("Could not refresh this chat.");
    }).finally(() => { if (valid) setTimelineLoading(false); });
    return () => { valid = false; };
  }, [port, contextId, snapshot, invalidate, timelineBefore, requestedTimelinePath]);
  useLayoutEffect(() => { scroll.scrollToBottom(); }, [timelinePath]);

  const publishCapture = useCallback((value: IpadCapture) => {
    if (value.level !== undefined) volume.current?.(value.level);
    setCapture(previous => {
      const { level: _level, ...details } = value;
      return previous.phase === details.phase && previous.itemId === details.itemId && previous.createdAt === details.createdAt
        && previous.error === details.error && previous.notice === details.notice ? previous : details;
    });
  }, []);
  useEffect(() => {
    let active = true;
    let reading = false;
    const update = () => {
      if (reading || document.hidden || activeOperation.current) return;
      reading = true;
      const version = captureWriteVersion.current;
      void port.voice({ kind: "status" }).then(value => {
        if (!active || version !== captureWriteVersion.current) return;
        publishCapture(value);
        if (capture.phase !== "idle" && value.phase === "idle") {
          captureTarget.current = undefined;
          void refresh();
        }
      }).catch(() => {}).finally(() => { reading = false; });
    };
    update();
    const timer = captureActive ? window.setInterval(update, 140) : undefined;
    window.addEventListener("focus", update);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", update); };
  }, [port, capture.phase, captureActive, publishCapture, refresh]);
  const subscribeLevel = useCallback((_item: string, receive: (level: number) => void) => {
    volume.current = receive;
    return () => { if (volume.current === receive) volume.current = undefined; };
  }, []);

  function closeDrawer(restoreFocus: boolean) {
    if (!drawer) return;
    setDrawer(false);
    if (restoreFocus) window.requestAnimationFrame(() => drawerButton.current?.focus());
  }
  function select(id?: string) {
    if (id !== selectedId) setTimelinePage(undefined);
    setSelectedId(id); setMenu(undefined);
    setAlert(undefined); setNotice(undefined);
    closeDrawer(true);
  }
  function show(next: OpenDialog) {
    if (!dialog && document.activeElement instanceof HTMLElement) dialogOpener.current = document.activeElement;
    setMenu(undefined);
    setDialog(next);
  }
  function closeDialog() {
    if (activeOperation.current) return;
    if (dialog?.kind === "file") void port.discardImport(dialog.file.handle).catch(() => {});
    setDialog(undefined);
    const opener = dialogOpener.current;
    dialogOpener.current = undefined;
    window.requestAnimationFrame(() => { if (opener?.isConnected && !opener.closest("[inert]")) opener.focus(); });
  }
  function action(work: () => Promise<void>, failure: string) {
    if (activeOperation.current) return;
    const token = Symbol();
    activeOperation.current = token; setBusy(true); setAlert(undefined); setNotice(undefined);
    void work().catch(() => { if (activeOperation.current === token) setAlert(failure); }).finally(() => {
      if (activeOperation.current === token) { activeOperation.current = undefined; setBusy(false); }
    });
  }
  function finishDialog() {
    setDialog(undefined);
    const opener = dialogOpener.current;
    dialogOpener.current = undefined;
    window.requestAnimationFrame(() => { if (opener?.isConnected && !opener.closest("[inert]")) opener.focus(); });
  }

  function send() {
    if (writeBlocked || !drafts.ready || activeOperation.current) return;
    const { text, code } = drafts.value;
    const key = contextId ?? "";
    if (!text.length) return;
    if (!ContentSchema.safeParse({ kind: code ? "code" : "text", text }).success) {
      setAlert("This message exceeds the 256 KiB text limit."); return;
    }
    const previous = draftIntent.current;
    const target = previous?.key === key && previous.text === text && previous.code === code ? previous.target : targetFor(context, titleForText(text));
    draftIntent.current = { key, text, code, target };
    action(async () => {
      await drafts.flush();
      await port.write({ kind: "send", text, code, ...target });
      if (!mounted.current) return;
      drafts.consumed(); draftIntent.current = undefined; setSelectedId(target.contextId);
      setTimelinePage(undefined);
      setNotice("Message saved to the outbox.");
      await (target.createsContext ? navigateChats(latestPage) : refresh());
      scroll.scrollToBottom(target.contextId);
    }, "Could not confirm the send. Your draft is available to retry.");
  }

  function openContextMenu(row: ContextRecord, point: ChatMenuAnchor, opener: HTMLElement) {
    if (stale) return;
    setMenu({ context: row, point, opener });
  }
  function showRename(row: ContextRecord) {
    setRename(row.title); show({ kind: "rename", context: row });
  }
  function pin(row: ContextRecord) {
    if (writeBlocked) return;
    const pinned = row.pinnedAt == null;
    action(async () => {
      await port.write({ kind: "pin", contextId: row.id, pinned });
      if (!mounted.current) return;
      setPinOverride(previous => new Map(previous).set(row.id, pinned ? Date.now() : null));
      await refresh();
    }, "Could not change the pin. Try again.");
  }
  useEffect(() => {
    if (!pinOverride.size) return;
    const matching = [...pinOverride.keys()].filter(id => {
      const row = contexts.find(candidate => candidate.id === id);
      return !row || (row.pinnedAt != null) === (pinOverride.get(id) != null);
    });
    if (matching.length) setPinOverride(previous => new Map([...previous].filter(([key]) => !matching.includes(key))));
  }, [contexts, pinOverride]);

  function chooseFile(source: IpadImportSource) {
    if (writeBlocked) return;
    const capturedContext = context;
    action(async () => {
      const file = await port.prepareImport(source);
      if (!mounted.current) { if (file) await port.discardImport(file.handle); return; }
      if (!file) {
        if (source === "clipboard") setAlert("There is no image on the pasteboard.");
        return;
      }
      show({ kind: "file", file, target: targetFor(capturedContext, titleForText(file.name)) });
    }, source === "clipboard" ? "Could not paste this image. Allow Paste when prompted."
      : "Could not import that file. Choose a non-empty file up to 100 MiB.");
  }

  function prepareClipboard() {
    if (writeBlocked) return;
    action(async () => {
      const text = await port.readClipboard();
      if (!mounted.current) return;
      if (!text) {
        const file = await port.prepareImport("clipboard");
        if (!mounted.current) { if (file) await port.discardImport(file.handle); return; }
        if (file) show({ kind: "file", file, target: targetFor(undefined, titleForText(file.name)) });
        else setNotice("There is no text or image on the pasteboard.");
        return;
      }
      show({ kind: "paste", text, target: targetFor(undefined, titleForText(text)) });
    }, "Could not read the pasteboard. Allow Paste when prompted.");
  }

  function playbackAction(kind: "preview" | "copy" | "save" | "share", item: IpadItem) {
    if (stale || !item.ready) return;
    action(async () => {
      await port.attachment(kind, item);
    }, "Could not open the attachment on this iPad.");
  }
  const copy = async (item: IpadItem) => {
    if (stale) return false;
    if (item.content.kind !== "attachment") return port.copyText(item.content.text);
    await port.attachment("copy", item);
    return true;
  };

  function voice(kind: "start" | "stop" | "cancel" | "retry") {
    if ((kind === "start" && writeBlocked) || stale || activeOperation.current) return;
    const target = kind === "start" ? targetFor(context, "Voice note") : captureTarget.current;
    if (kind === "start" && !target) return;
    if (kind === "start") captureTarget.current = target;
    captureWriteVersion.current += 1;
    action(async () => {
      const value = await port.voice(kind === "start" ? { kind, ...target! } : { kind });
      if (!mounted.current) return;
      publishCapture(value);
      if (kind === "cancel") finishDialog();
      if (value.phase === "idle" && kind !== "start") {
        captureTarget.current = undefined;
        if (kind !== "cancel" && target) { setSelectedId(target.contextId); setTimelinePage(undefined); }
        await (kind !== "cancel" && target?.createsContext ? navigateChats(latestPage) : refresh());
      }
    }, kind === "start" ? "Could not start recording. Check microphone access in Settings." : "Could not complete the recording action. Try again.");
  }

  function settingsDetails(kind: "diagnostics" | "signOut" | "switchAccount") {
    action(async () => {
      if (kind !== "diagnostics") await drafts.flushAll();
      const diagnostics = await port.diagnostics();
      if (mounted.current) show({ kind, diagnostics });
    }, "Could not verify local work. Try again before leaving this account.");
  }

  function confirm(event?: FormEvent) {
    event?.preventDefault();
    if (!dialog || activeOperation.current) return;
    if (dialog.kind === "cancelRecording") { voice("cancel"); return; }
    if (dialog.kind === "signOut" || dialog.kind === "switchAccount") {
      if (captureActive) return;
      if (dialog.kind === "signOut") controls.signOut();
      else controls.switchAccount();
      return;
    }
    if (writeBlocked) return;
    const pending = dialog;
    action(async () => {
      if (pending.kind === "rename") {
        await port.write({ kind: "rename", contextId: pending.context.id, expectedTitle: pending.context.title, title: rename.trim() });
      } else if (pending.kind === "deleteChat") {
        await drafts.flushAll();
        await port.write({ kind: "deleteChat", contextId: pending.context.id });
        if (mounted.current) { drafts.forget(pending.context.id); if (selectedId === pending.context.id) select(); }
      } else if (pending.kind === "deleteItem") {
        await port.write({ kind: "deleteItem", contextId: pending.item.contextId, itemId: pending.item.id });
      } else if (pending.kind === "file") {
        await port.sendImport(pending.file.handle, pending.target);
        if (mounted.current) { setSelectedId(pending.target.contextId); setTimelinePage(undefined); setNotice("File saved to the outbox."); }
      } else if (pending.kind === "paste") {
        await port.write({ kind: "send", text: pending.text, code: false, preserveDraft: true, ...pending.target });
        if (mounted.current) { setSelectedId(pending.target.contextId); setTimelinePage(undefined); setNotice("Message saved to the outbox."); }
      } else return;
      if (!mounted.current) return;
      finishDialog();
      await ((pending.kind === "paste" || pending.kind === "file") && pending.target.createsContext ? navigateChats(latestPage) : refresh());
    }, "Could not confirm the change. Try again.");
  }

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.key === "Escape") {
        if (dialog) { event.preventDefault(); closeDialog(); }
        else if (drawer && !menu) { event.preventDefault(); closeDrawer(true); }
        return;
      }
      if (drawer && !dialog && !menu && event.key === "Tab" && sidebar.current) trapFocus(event, sidebar.current);
      if (dialog || menu || busy || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "r" && !event.shiftKey) { event.preventDefault(); void refresh(); }
      if (key === "n" && !event.shiftKey && !writeBlocked && !focusWasInsideEditable(event.target)) { event.preventDefault(); select(); }
      if (key === "f" && !event.shiftKey) {
        event.preventDefault();
        if (compact) setDrawer(true);
        window.requestAnimationFrame(() => sidebar.current?.querySelector<HTMLInputElement>('[role="searchbox"]')?.focus());
      }
      if (key === "backspace" && event.shiftKey && context && !writeBlocked && !focusWasInsideEditable(event.target)) {
        event.preventDefault(); show({ kind: "deleteChat", context });
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });

  const chatRows = contexts.filter(row => row.title.toLowerCase().includes(search.trim().toLowerCase()))
    .map(row => pinOverride.has(row.id) ? { ...row, pinnedAt: pinOverride.get(row.id) ?? null } : row)
    .sort((a, b) => comparePinnedContexts(a, b) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const status = stale ? "Connection interrupted" : !online ? "Offline" : pendingCount ? `${pendingCount} pending` : "Connected";
  const canEdit = !writeBlocked && !busy;
  const currentMenu = menu && chatRows.find(row => row.id === menu.context.id);
  const subtitle = device.access === "all" ? "All chats" : "Chats created on this iPad";
  let day: string | undefined;

  const itemView = (item: IpadItem) => {
    const label = dayLabel(item.createdAt);
    const showDay = day !== label; day = label;
    const attachment = item.content.kind === "attachment" ? item.content : undefined;
    const transcript = item.transcription;
    const sync = item.syncState === "pending" || item.syncState === "paused" || item.syncState === "failed";
    return <Fragment key={item.id}>
      {showDay ? <div className="day-label">{label}</div> : null}
      {(attachment || sync || item.voiceNote) ? <article className={`item-card${item.voiceNote ? " voice-item" : ""}`} data-item-id={item.id}>
        {item.content.kind === "attachment" ? <div className="file-card">
          <div className="file-detail"><WorkspaceIcon name={item.voiceNote ? "audio" : "file"} />
            <span>{item.voiceNote ? "Voice note" : item.content.name}<small>{formatFileSize(item.content.size)}{item.durationMs ? ` · ${Math.round(item.durationMs / 1000)} s` : ""}</small></span>
          </div>
          {item.ready ? <button className="ipad-media-button" type="button" disabled={stale || busy} onClick={() => playbackAction("preview", item)}>
            <WorkspaceIcon name={item.voiceNote ? "audio" : "file"} />{item.voiceNote ? "Play recording" : "Preview file"}
          </button> : null}
          {transcript ? <div className="transcription-card">
            <div className="transcription-label" role="status">{transcript.state === "completed" ? "Transcription" : transcript.state === "failed" ? "Transcription failed"
              : transcript.state === "processing" ? "Transcribing…" : "Transcription queued"}</div>
            {transcript.state === "completed" ? <div className="transcription-text">{transcript.text}</div> : null}
            {transcript.state === "failed" && transcript.retryable ? <button type="button" className="voice-action" disabled={!canEdit || !online}
              onClick={() => action(async () => { await port.voice({ kind: "retryTranscription", contextId: item.contextId, itemId: item.id }); await refresh(); }, "Could not retry the transcription.")}>Retry transcription</button> : null}
          </div> : null}
        </div> : item.content.kind === "code" ? <div className="code-card"><div className="code-label">Code</div><pre>{item.content.text}</pre></div>
          : <div className="text-card">{item.content.text}</div>}
        {sync ? <div className="message-sync"><span role="status">{item.syncState === "pending" ? "Pending sync" : "Sync needs attention"}</span>
          {item.syncState !== "pending" ? <button type="button" className="voice-action" disabled={!canEdit} onClick={() => action(async () => {
            await port.write({ kind: "retry", contextId: item.contextId, itemId: item.id }); await refresh();
          }, "Could not retry this message.")}>Retry sync</button> : null}</div> : null}
        <div className="item-actions"><span className="item-meta">{item.device.name}</span>
          <button type="button" className="icon-button" disabled={busy || stale} aria-label={attachment ? `Options for ${attachment.name}` : "Message options"} onClick={() => show({ kind: "message", item })}><WorkspaceIcon name="more" /></button>
        </div>
      </article> : <ChatMessage item={item} cloud={noInlineMedia} blocked={stale || busy} canDelete={writesEnabled} onCopy={() => copy(item)}
        onDelete={() => { if (canEdit) show({ kind: "deleteItem", item }); }} onMore={() => show({ kind: "message", item })} />}
    </Fragment>;
  };

  const modal = (title: string, children: ReactNode, description?: string, submit?: () => void) => <WorkspaceDialog title={title}
    {...(description ? { description } : {})} viewKey={dialog?.kind ?? title} backgroundRef={shell} busy={busy} onClose={closeDialog} onConfirm={submit}>
    {children}{alert ? <p role="alert" className="dialog-error">{alert}</p> : null}
  </WorkspaceDialog>;
  const confirmButtons = (label: string, destructive = false, disabled = false) => <div className="dialog-buttons">
    <button type="button" disabled={busy} onClick={closeDialog}>Cancel</button>
    <button type="button" disabled={busy || disabled} className={destructive ? "destructive" : "primary"} onClick={() => confirm()}>{label}</button>
  </div>;
  const modalView = () => {
    if (!dialog) return null;
    switch (dialog.kind) {
      case "add": return modal("Add to chat", <>
        <Action icon="file" onClick={() => chooseFile("files")} disabled={!canEdit}>Choose a file</Action>
        <Action icon="image" onClick={() => chooseFile("photos")} disabled={!canEdit}>Choose a photo</Action>
        <Action icon="save" onClick={() => chooseFile("drop")} disabled={!canEdit}>Drop a file</Action>
        <Action icon="paste" onClick={() => chooseFile("clipboard")} disabled={!canEdit}>Paste image</Action>
        <Action icon="code" disabled={!canEdit || !drafts.ready} onClick={() => { drafts.change({ ...drafts.value, code: !drafts.value.code }); closeDialog(); }}>
          {drafts.value.code ? "Turn off code mode" : "Write code"}
        </Action>
      </>);
      case "rename": return modal("Rename chat", <form className="rename-form" onSubmit={event => {
        if (!rename.trim() || !canEdit) event.preventDefault(); else confirm(event);
      }}>
        <label htmlFor="ipad-chat-title">Chat title</label>
        <input id="ipad-chat-title" className="rename-input" maxLength={160} value={rename} disabled={busy} onChange={event => setRename(event.target.value)} />
        <div className="dialog-buttons"><button type="button" onClick={closeDialog} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={!canEdit || !rename.trim() || rename.trim() === dialog.context.title}>Save title</button></div>
      </form>);
      case "deleteChat": return modal("Delete chat?", confirmButtons("Delete chat", true, writeBlocked),
        `Delete “${displayTitle(dialog.context.title)}” and its messages from your devices?`);
      case "deleteItem": return modal("Delete message?", confirmButtons("Delete message", true, writeBlocked), "This removes the message from your devices.");
      case "cancelRecording": return modal("Discard this recording?", confirmButtons("Discard recording", true, stale), "The recording will be removed from this iPad.");
      case "file": return modal("Send file?", <>
        <div className="file-detail"><WorkspaceIcon name="file" /><span>{dialog.file.name}<small>{formatFileSize(dialog.file.size)}</small></span></div>
        {confirmButtons("Send file", false, writeBlocked)}
      </>, dialog.target.createsContext ? "Start a new chat with this file." : `Send to “${dialog.target.title}”.`);
      case "paste": return modal("Send clipboard text?", <><pre className="clipboard-text">{dialog.text}</pre>
        {confirmButtons("Send to new chat", false, writeBlocked)}</>, "This starts a new chat and keeps your current draft.");
      case "message": {
        const item = dialog.item;
        const transcript = item.transcription;
        const localRecording = item.voiceNote === true && (item.syncState === "pending" || item.syncState === "paused" || item.syncState === "failed");
        return modal(item.content.kind === "attachment" ? item.content.name : "Message options", <>
          {!localRecording ? <DialogCopyAction label={item.content.kind === "attachment" ? "Copy file" : "Copy message"} onCopy={() => copy(item)} disabled={stale || busy || !item.ready} /> : null}
          {transcript?.state === "completed" ? <DialogCopyAction label="Copy transcript" disabled={stale || busy} onCopy={() => port.copyText(transcript.text)} /> : null}
          {item.content.kind === "attachment" ? <>
            <Action icon="file" onClick={() => playbackAction("preview", item)} disabled={stale || busy || !item.ready}>Preview</Action>
            {!localRecording ? <Action icon="save" onClick={() => playbackAction("save", item)} disabled={stale || busy || !item.ready}>Save to Files</Action> : null}
            <Action icon="share" onClick={() => playbackAction("share", item)} disabled={stale || busy || !item.ready || !item.shareable}>Share</Action>
          </> : null}
          <Action icon="trash" danger disabled={!canEdit || localRecording} onClick={() => show({ kind: "deleteItem", item })}>Delete message…</Action>
        </>);
      }
      case "dictionary": return modal("Voice dictionary", <VoiceDictionaryPanel service={port} online={online && !stale} allowed={device.access === "all"} />);
      case "diagnostics": return modal("iPad diagnostics", <dl className="ipad-diagnostics">
        {dialog.diagnostics.version ? <><dt>App version</dt><dd>{dialog.diagnostics.version}</dd></> : null}
        <dt>App build</dt><dd>{dialog.diagnostics.build}</dd>
        {dialog.diagnostics.expires ? <><dt>Signing expires</dt><dd>{dialog.diagnostics.expires}</dd></> : null}
        <dt>Installation ID</dt><dd><code>{device.id}</code></dd>
        <dt>Connection</dt><dd>{status}</dd>
        <dt>Access</dt><dd>{subtitle}</dd>
        {dialog.diagnostics.synced !== undefined ? <><dt>Sync</dt><dd>{dialog.diagnostics.synced ? "Recently synchronized" : "Waiting to synchronize"}</dd></> : null}
        {dialog.diagnostics.writesEnabled !== undefined ? <><dt>Editing</dt><dd>{dialog.diagnostics.writesEnabled ? "Enabled" : "Read-only"}</dd></> : null}
        <dt>Saved drafts</dt><dd>{dialog.diagnostics.draftCount}</dd>
        <dt>Pending changes</dt><dd>{dialog.diagnostics.pendingCount}</dd>
      </dl>);
      case "signOut":
      case "switchAccount": {
        const switching = dialog.kind === "switchAccount";
        return modal(switching ? "Switch account?" : "Sign out?", <>
          <dl className="ipad-diagnostics"><dt>Saved drafts</dt><dd>{dialog.diagnostics.draftCount}</dd>
            <dt>Pending changes</dt><dd>{dialog.diagnostics.pendingCount}</dd></dl>
          {confirmButtons(switching ? "Switch account" : "Sign out", true, captureActive)}
        </>, "Saved drafts and pending changes stay on this iPad under this account.");
      }
      case "settings": return modal("Settings", <>
        <div className="profile-row"><AccountAvatar name={account.name} large /><span><strong>{account.name}</strong>{account.email ? <small>{account.email}</small> : null}</span></div>
        <DeviceNameEditor name={device.name} disabled={busy || stale || !online} onSave={async name => { await port.renameDevice(name); await refresh(); return name; }} />
        <label className="setting-row"><span>Appearance</span><select value={theme} onChange={event => setTheme(event.target.value as Theme)}>
          <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
        </select></label>
        {device.access === "all" && settings ? <label className="setting-row"><span>AI chat titles</span><input type="checkbox" checked={settings.aiTitlesEnabled} disabled={busy || stale || !online}
          onChange={event => {
            const aiTitlesEnabled = event.target.checked;
            action(async () => { const saved = await port.putSettings({ aiTitlesEnabled }); if (mounted.current) setSettings(saved); }, "Could not save your title preference.");
          }} /></label> : null}
        <Action icon="settings" onClick={() => action(() => port.openAccess(), "Could not open Access management.")} disabled={busy || stale}>
          Access management<small>{subtitle} · Manage devices and agent keys</small>
        </Action>
        {!writesEnabled ? <Action icon="edit" disabled={busy || stale || !online} onClick={() => action(async () => {
          await enableWrites(); await refresh();
        }, "Editing is awaiting approval for this iPad.")}>Check editing access</Action> : null}
        <Action icon="mic" onClick={() => show({ kind: "dictionary" })} disabled={busy}>Voice dictionary</Action>
        <Action icon="refresh" onClick={() => action(async () => { await port.write({ kind: "retry" }); await refresh(); }, "Could not retry pending changes.")}
          disabled={!canEdit || !pendingCount}>Retry pending changes</Action>
        <Action icon="file" onClick={() => settingsDetails("diagnostics")} disabled={busy}>iPad diagnostics</Action>
        <div className="dialog-divider" />
        <Action icon="stack" onClick={() => settingsDetails("switchAccount")} disabled={busy || captureActive}>Switch account…</Action>
        <Action icon="close" onClick={() => settingsDetails("signOut")} disabled={busy || captureActive}>Sign out…</Action>
      </>);
    }
  };

  return <>
    <div ref={shell} className={`app-shell ipad-workspace${drawer && compact ? " drawer-open" : ""}`}>
      <ChatSidebar elementRef={sidebar} compact={compact} open={drawer} contexts={chatRows} selectedId={contextId ?? ""} search={search}
        onSearch={setSearch} onSelect={select} onNew={() => select()} onClose={() => closeDrawer(true)} onOptions={(row, opener) => {
          const rect = opener.getBoundingClientRect(); openContextMenu(row, { x: rect.right, y: rect.bottom }, opener);
        }} onContextMenu={openContextMenu} onSettings={() => show({ kind: "settings" })} onRefresh={() => void refresh()}
        refreshing={refreshing} blocked={false} name={account.name} email={account.email ?? null}
        {...(chatPath.length ? { listNotice: "Showing earlier chats." } : snapshot.limited ? { listNotice: "Showing pinned and recent chats." } : {})}
        listControls={<>
          <HistoryControls subject="chats" page={snapshot} path={chatPath} disabled={refreshing || busy} historicalUnavailable={stale || !online}
            navigate={path => void navigateChats(path)} />
          {chatPageError ? <p className="ipad-workspace-note" role="alert">Could not open this page. Try again or return to the latest chats.</p> : null}
        </>} />
      <SidebarResize accountId={device.id} sidebarRef={sidebar} compact={compact} />
      {compact && drawer ? <button type="button" className="drawer-backdrop" aria-label="Close chat sidebar" tabIndex={-1} onClick={() => closeDrawer(true)} /> : null}
      <main className="main-panel" ref={main}>
        <ChatTopbar title={context?.title} status={status} offline={!online || stale} drawerOpen={drawer && compact} menuRef={drawerButton}
          onMenu={() => setDrawer(value => !value)} onRefresh={() => void refresh()} refreshing={refreshing}
          onOptions={() => {
            const opener = document.activeElement;
            if (context && opener instanceof HTMLElement && !writeBlocked) {
              const rect = opener.getBoundingClientRect(); openContextMenu(context, { x: rect.right, y: rect.bottom }, opener);
            } else show({ kind: "settings" });
          }} blocked={false} />
        {alert && !dialog ? <div className="error-banner" role="alert"><span>{alert}</span><button type="button" className="icon-button" aria-label="Dismiss error" onClick={() => setAlert(undefined)}><WorkspaceIcon name="close" /></button></div> : null}
        {contextId && timeline ? <HistoryControls subject="messages" page={timeline} path={timelinePath} disabled={timelineLoading || busy}
          historicalUnavailable={stale || !online} navigate={path => setTimelinePage({ contextId, path })} /> : null}
        <div className="timeline-region">
          <section className="timeline" ref={scroll.viewport} aria-label="Messages">
            <div className="timeline-content" ref={scroll.content}>
              {contextId && timelineError ? <p role="alert" className="ipad-workspace-note">{timelineError} <button type="button" className="voice-action" onClick={() => void refresh()}>Retry</button></p> : null}
              {timelinePath.length ? <p className="ipad-workspace-note" role="status">Showing earlier messages.</p> : timeline?.limited && !timeline.next ?
                <p className="ipad-workspace-note" role="status">Showing recent messages. Older messages are outside this view.</p> : null}
              {items.length > 0 ? items.map(itemView) : <div className="empty">
                <WorkspaceIcon name="stack" /><strong>{contextId ? messages?.contextId === contextId ? "No messages yet" : "Loading messages" : "Start a chat with yourself"}</strong>
                {!contextId && writesEnabled ? <span>Send a message, attach a file, or record a voice note.</span> : null}
              </div>}
            </div>
          </section>
          {scroll.newMessages ? <button type="button" className="new-messages" onClick={() => scroll.scrollToBottom()}>New messages <WorkspaceIcon name="chevron" /></button> : null}
        </div>
        {notice ? <p className="ipad-workspace-note" role="status">{notice}</p> : null}
        {!writesEnabled ? <div className="ipad-read-only"><span>Read-only on this iPad</span><button type="button" className="voice-action" onClick={() => show({ kind: "settings" })}>Settings</button></div> : null}
        {writesEnabled ? <>
          {drafts.error ? <p className="ipad-workspace-note" role="alert">Could not save or load this draft. <button className="voice-action" type="button" onClick={drafts.retry}>Retry draft</button></p> : null}
          <ChatComposer text={drafts.value.text} code={drafts.value.code} android={false} nativeClipboard blocked={stale || busy || !drafts.ready} sending={busy} textareaRef={textarea}
            onText={text => drafts.change({ ...drafts.value, text })} onKey={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return;
              event.preventDefault(); send();
            }} onPaste={event => {
              if (!canEdit || event.clipboardData.getData("text/plain") || !Array.from(event.clipboardData.files).some(file => file.type.startsWith("image/"))) return;
              event.preventDefault();
              chooseFile("clipboard");
            }} onAdd={() => show({ kind: "add" })} onCodeOff={() => drafts.change({ ...drafts.value, code: false })}
            onFastPaste={prepareClipboard} onSend={send} enterMode="modified"
            voice={{
              state: capture, disabled: busy || stale || capture.phase === "starting" || capture.phase === "saving" || capture.phase === "failed",
              subscribeLevel, toggle: () => voice(capture.phase === "recording" ? "stop" : "start"),
              retry: () => voice("retry"), cancel: () => show({ kind: "cancelRecording" }), discard: () => show({ kind: "cancelRecording" }),
              ...(captureActive && captureTarget.current && captureTarget.current.contextId !== contextId && !captureTarget.current.createsContext
                ? { target: { title: captureTarget.current.title, open: () => select(captureTarget.current?.contextId) } } : {}),
            }} />
        </> : null}
      </main>
    </div>
    {menu && currentMenu && canEdit ? <ChatContextMenu context={currentMenu} anchor={menu.point} opener={menu.opener} onClose={() => setMenu(undefined)}
      onRename={showRename} onPin={pin} pinned={currentMenu.pinnedAt != null} onDelete={row => show({ kind: "deleteChat", context: row })} /> : null}
    {modalView()}
  </>;
}
