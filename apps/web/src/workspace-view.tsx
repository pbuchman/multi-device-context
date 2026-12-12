import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ContextOrigin } from "@mdc/contracts";
import { CONTEXT_ORIGIN_PALETTE, EMPTY_ORIGINS, contextOrigin, contextSourceLabel } from "./context-origins.js";
import type { ContextRecord, ItemRecord } from "./model.js";
import type { WorkspaceCloud } from "./App.js";
import { AttachmentPreview } from "./media.js";
import { AccountAvatar } from "./account-avatar.js";
import { VoicePlayback, VoiceRecorderStatus } from "./voice-view.js";
import type { CaptureState, SubscribeVoiceLevel } from "./voice-capture.js";
import { VoiceCopyMenu, type VoiceCopyOption } from "./voice-copy-menu.js";
import { CopyAnnouncement, CopyError, useCopyFeedback } from "./copy-feedback.js";
import { formatMessageTime } from "./message-time.js";

const paths = {
  pin: "M9 3h6l-1 6 4 4v2h-5v7l-2-2v-5H6v-2l4-4-1-6Z",
  menu: "M4 7h16M4 16h11", close: "m6 6 12 12M18 6 6 18", plus: "M12 5v14M5 12h14",
  refresh: "M3 12a9 9 0 0 1 15.4-6.4L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16M3 21v-5h5",
  copy: "M8 8h12v12H8zM15 8V4H4v11h4", send: "M12 19V5M6 11l6-6 6 6",
  check: "m5 12 4 4L19 6", chevron: "m6 9 6 6 6-6", transcript: "M4 5h16M4 10h16M4 15h11M4 20h8",
  audio: "M3 10v4m4-8v12m5-16v20m5-16v12m4-8v4",
  paste: "M8 5H5v16h14V5h-3M8 2h8v5H8z", search: "M17 17l4 4M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  edit: "M13 5H5v14h14v-8M10 14l1-4 8-8 3 3-8 8-4 1Z", stack: "M4 4h12v12H4zM9 20h11V9",
  file: "M6 2h8l4 4v16H6zM14 2v5h4M9 12h6M9 16h5", save: "M12 3v12M7 10l5 5 5-5M4 17v4h16v-4",
  share: "M9 6h12v12M21 6 9 18M15 3H3v18h12", code: "m7 6-6 6 6 6M17 6l6 6-6 6M14 3l-4 18",
  image: "M3 4h18v16H3zM3 17l5-5 4 4 3-3 6 5M16 8h.1",
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V5ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6",
  stop: "M4 4h16v16H4z",
  trash: "M3 5h18M9 5V2h6v3M5 5l1 16h12l1-16M10 9v8M14 9v8", link: "m9 15 6-6M8 8l3-3a5 5 0 0 1 7 7l-2 2M16 16l-3 3a5 5 0 0 1-7-7l2-2",
  settings: "m10 3 1-2h2l1 2 2 1 2-1 2 2-1 2 1 2 2 1v2l-2 1-1 2 1 2-2 2-2-1-2 1-1 2h-2l-1-2-2-1-2 1-2-2 1-2-1-2-2-1v-2l2-1 1-2-1-2 2-2 2 1 2-1M15 11a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
} as const;
export type IconName = keyof typeof paths | "more";
export function WorkspaceIcon({ name }: { name: IconName }) {
  return <svg className="workspace-icon" viewBox="0 0 24 24" aria-hidden="true">{name === "more" ? <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></> : <path d={paths[name]} />}</svg>;
}
export function displayTitle(title?: string) { return !title || title === "New context" ? "New chat" : title; }
export function formatFileSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`; }

function ContextOptionsButton({ context, sourceLabel, blocked, onOptions }: {
  context: ContextRecord; sourceLabel: string; blocked: boolean; onOptions(context: ContextRecord, opener: HTMLElement): void;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const visible = !blocked && !dismissed && (hovered || focused);
  useLayoutEffect(() => {
    if (!visible) return;
    const place = () => {
      const rect = button.current!.getBoundingClientRect();
      const bounds = tooltip.current!.getBoundingClientRect();
      setPosition({ left: Math.max(8, Math.min(rect.right - bounds.width, window.innerWidth - bounds.width - 8)),
        top: rect.bottom + bounds.height + 8 < window.innerHeight ? rect.bottom + 5 : Math.max(8, rect.top - bounds.height - 5) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [visible, sourceLabel]);
  return <>
    <button ref={button} type="button" className="icon-button" aria-label={`Options for ${displayTitle(context.title)}`} aria-describedby={visible ? id : undefined}
      onMouseEnter={() => { setHovered(true); setDismissed(false); }} onMouseLeave={() => setHovered(false)}
      onFocus={() => { setFocused(true); setDismissed(false); }} onBlur={() => setFocused(false)}
      onKeyDown={event => { if (event.key === "Escape") { setDismissed(true); event.stopPropagation(); } }}
      onClick={event => { setHovered(false); setDismissed(true); onOptions(context, event.currentTarget); }} disabled={blocked}><WorkspaceIcon name="more" /></button>
    {visible ? createPortal(<div ref={tooltip} id={id} role="tooltip" className="context-source-tooltip" style={position}>{sourceLabel}</div>, document.body) : null}
  </>;
}

function originStyle(origin: ContextOrigin | undefined): CSSProperties | undefined {
  if (!origin) return undefined;
  const palette = CONTEXT_ORIGIN_PALETTE[origin.colorIndex];
  if (!palette) return undefined;
  return { "--origin-light": palette[0], "--origin-light-active": palette[1], "--origin-dark": palette[2], "--origin-dark-active": palette[3] } as CSSProperties;
}

export function ChatSidebar({ elementRef, compact, open, contexts, origins = EMPTY_ORIGINS, selectedId, search, onSearch, onSelect, onNew, onClose, onOptions, onContextMenu, onSettings, onRefresh, refreshing, blocked, navigationBlocked, name, email, avatarUrl, listNotice, listControls }: {
  elementRef: RefObject<HTMLElement | null>; compact: boolean; open: boolean; contexts: ContextRecord[]; origins?: ReadonlyMap<string, ContextOrigin>; selectedId: string; search: string; onSearch(value: string): void;
  onSelect(id: string): void; onNew(): void; onClose(): void; onOptions(context: ContextRecord, opener: HTMLElement): void; onContextMenu(context: ContextRecord, anchor: { x: number; y: number }, opener: HTMLElement): void; onSettings(): void; onRefresh(): void; refreshing: boolean; blocked: boolean; navigationBlocked?: boolean; name: string; email?: string | null | undefined; avatarUrl?: string | undefined;
  listNotice?: string;
  listControls?: ReactNode;
}) {
  return <aside ref={elementRef} className="sidebar" aria-label="Chats sidebar" role={compact && open ? "dialog" : undefined} aria-modal={compact && open ? true : undefined}>
    <div className="brand"><span className="brand-mark"><WorkspaceIcon name="stack" /></span><span>Multi Device Context<small>Chat with yourself</small></span><button type="button" className="icon-button drawer-close" aria-label="Close chats menu" onClick={onClose}><WorkspaceIcon name="close" /></button></div>
    <button type="button" className="new-context" aria-label="New chat" onClick={onNew} aria-disabled={navigationBlocked || undefined} disabled={blocked}><WorkspaceIcon name="edit" />New chat</button>
    <div className="search"><WorkspaceIcon name="search" /><input type="text" role="searchbox" aria-label="Search chat titles" placeholder="Search chats" value={search} onChange={event => onSearch(event.target.value)} />{search ? <button type="button" className="icon-button" aria-label="Clear search" onClick={() => onSearch("")}><WorkspaceIcon name="close" /></button> : null}</div>
    <div className="context-list-wrap"><div className="sidebar-label"><span>{refreshing ? "Refreshing…" : "Your chats"}</span><button className="icon-button refresh" type="button" aria-label="Refresh chats and messages" disabled={refreshing || blocked} aria-busy={refreshing} onClick={onRefresh}><WorkspaceIcon name="refresh" /></button></div>
      {listNotice ? <p className="ipad-workspace-note" role="status">{listNotice}</p> : null}
      {listControls}
      <nav className="context-list" aria-label="Your chats">{contexts.length ? contexts.map(context => <div className={`context-row ${context.id === selectedId ? "selected" : ""}`} key={context.id} data-origin-color={contextOrigin(context, origins)?.colorIndex} style={originStyle(contextOrigin(context, origins))}
        onContextMenu={event => { if (blocked) return; event.preventDefault(); event.stopPropagation(); const opener = (event.target as HTMLElement).closest("button") ?? event.currentTarget.querySelector("button")!; onContextMenu(context, { x: event.clientX, y: event.clientY }, opener); }}
        onKeyDown={event => { if (blocked || !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return; event.preventDefault(); event.stopPropagation(); const opener = (event.target as HTMLElement).closest("button") ?? event.currentTarget.querySelector("button")!; const rect = opener.getBoundingClientRect(); onContextMenu(context, { x: rect.left, y: rect.bottom }, opener); }}>
        <button type="button" className="context-select" title={displayTitle(context.title)} aria-label={context.title === "New context" ? "Open new chat" : displayTitle(context.title)} aria-description={[context.pinnedAt != null ? "Pinned chat" : "", context.unread ? "Unread messages" : ""].filter(Boolean).join(". ") || undefined} aria-current={context.id === selectedId ? "page" : undefined} aria-disabled={navigationBlocked && context.id !== selectedId || undefined} onClick={event => { if (event.ctrlKey) { event.preventDefault(); event.stopPropagation(); onContextMenu(context, { x: event.clientX, y: event.clientY }, event.currentTarget); } else onSelect(context.id); }} disabled={blocked}><span>{displayTitle(context.title)}</span>{context.pinnedAt != null ? <span className="chat-pin" aria-hidden="true"><WorkspaceIcon name="pin" /></span> : null}{context.unread ? <i aria-hidden="true" /> : null}</button>
        <ContextOptionsButton context={context} sourceLabel={contextSourceLabel(context, origins)} blocked={blocked} onOptions={onOptions} />
      </div>) : <p className="no-results">No chats match this title. Clear your search to see all chats.</p>}</nav>
    </div>
    <div className="sidebar-footer"><button type="button" className="account" aria-label="Open settings" onClick={onSettings} disabled={blocked}><AccountAvatar name={name} avatarUrl={avatarUrl} /><span className="account-details"><span title={name}>{name}</span>{email === null ? null : <small title={email}>{email ?? "Account details unavailable"}</small>}</span><WorkspaceIcon name="settings" /></button></div>
  </aside>;
}

export function ChatTopbar({ title, status, offline, drawerOpen, menuRef, onMenu, onRefresh, onOptions, refreshing, blocked }: {
  title?: string | undefined; status: string; offline: boolean; drawerOpen: boolean; menuRef: RefObject<HTMLButtonElement | null>; onMenu(): void; onRefresh(): void; onOptions(): void; refreshing: boolean; blocked: boolean;
}) {
  return <header className="titlebar"><button ref={menuRef} className="icon-button menu-button" aria-label="Open chats menu" aria-expanded={drawerOpen} disabled={blocked} onClick={onMenu}><WorkspaceIcon name="menu" /></button>
    <div className="title-group"><h1 tabIndex={-1} title={displayTitle(title)}>{displayTitle(title)}</h1><small aria-live="polite" aria-atomic="true"><span className={`status-dot ${offline ? "offline" : ""}`} />{status}</small></div>
    <button type="button" className="icon-button refresh" aria-label="Refresh" title="Refresh chats and messages" aria-description="Refresh chats, messages, and deletions" disabled={refreshing || blocked} aria-busy={refreshing} onClick={onRefresh}><WorkspaceIcon name="refresh" /></button>
    <button type="button" className="icon-button" aria-label="Chat options" disabled={blocked} onClick={onOptions}><WorkspaceIcon name="more" /></button>
  </header>;
}

type VoiceActions = {
  label: string;
  load(): Promise<Uint8Array>;
  playbackBlocked: boolean;
  copyTranscription?: () => Promise<boolean>;
  copyAudio?: () => Promise<boolean>;
  saveAudio(): void;
  retryTranscription?: () => void;
  retryStatus?: string;
};

function VoiceCopyButton({ voice, blocked, audioReady, feedback }: { voice: VoiceActions; blocked: boolean; audioReady: boolean; feedback: ReturnType<typeof useCopyFeedback> }) {
  const { copyTranscription, copyAudio, saveAudio } = voice;
  const { copy, copied } = feedback;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuFocus, setMenuFocus] = useState<"first" | "last">();
  const closeMenu = useCallback(() => setMenuFocus(undefined), []);
  const hasTranscript = !!copyTranscription;
  useLayoutEffect(() => {
    if (blocked || !hasTranscript) closeMenu();
  }, [blocked, closeMenu, hasTranscript]);

  const copyIcon = copied ? "check" : "copy";
  const className = `voice-copy-button${copied ? " copy-confirmed" : ""}`;
  if (!copyTranscription) return <button type="button" className={className} aria-label={copyAudio ? "Copy audio" : "Save audio file"}
    disabled={blocked || !audioReady} onClick={copyAudio ? () => void copy(copyAudio) : saveAudio}>
    <WorkspaceIcon name={copyAudio ? copyIcon : "save"} />{copyAudio ? copied ? "Copied" : "Copy audio" : "Save audio file"}
  </button>;

  const open = !blocked && menuFocus;
  const options: VoiceCopyOption[] = [
    { label: "Copy transcript", icon: <WorkspaceIcon name="transcript" />, action: () => void copy(copyTranscription) },
    { label: "Copy voice note", icon: <WorkspaceIcon name="audio" />, action: audioReady && copyAudio ? () => void copy(copyAudio) : undefined,
      disabledReason: !copyAudio ? "Available in the app" : !audioReady ? "Audio is still uploading" : undefined },
  ];
  if (!copyAudio) options.push({ label: "Save audio file", icon: <WorkspaceIcon name="save" />, action: audioReady ? saveAudio : undefined,
    disabledReason: audioReady ? undefined : "Audio is still uploading" });
  return <>
    <button ref={trigger} type="button" className={className} aria-label="Copy" aria-haspopup="menu" aria-expanded={!!open} aria-controls={open ? id : undefined}
      disabled={blocked} onClick={() => open ? closeMenu() : setMenuFocus("first")} onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        setMenuFocus(event.key === "ArrowDown" ? "first" : "last");
      }}>
      <WorkspaceIcon name={copyIcon} />{copied ? "Copied" : "Copy"}<span className="voice-copy-chevron"><WorkspaceIcon name="chevron" /></span>
    </button>
    {open ? <VoiceCopyMenu id={id} trigger={trigger} initialFocus={open} options={options} onClose={closeMenu} /> : null}
  </>;
}

type MessageSync = {
  label: string;
  showAfter?: number;
  failed?: boolean;
  retry?: { action(): void; label: string; busy: boolean };
};

function MessageSyncStatus({ status, blocked }: { status: MessageSync; blocked: boolean }) {
  const { showAfter } = status;
  const [elapsed, setElapsed] = useState<number>();
  useEffect(() => {
    if (showAfter === undefined) return;
    const timer = window.setTimeout(() => setElapsed(showAfter), Math.max(0, showAfter - Date.now()));
    return () => window.clearTimeout(timer);
  }, [showAfter]);
  const visible = showAfter === undefined || elapsed === showAfter;
  return <div className="message-sync" hidden={!visible && !status.retry}>
    <span role={status.failed ? "alert" : "status"} className={status.failed ? "message-sync-error" : undefined}>{visible ? status.label : ""}</span>
    {status.retry ? <button type="button" className="voice-action" disabled={blocked || status.retry.busy} onClick={status.retry.action}>{status.retry.label}</button> : null}
  </div>;
}

export function DialogCopyAction({ label, onCopy, disabled, description }: {
  label: string; onCopy(): Promise<boolean>; disabled: boolean; description?: string;
}) {
  const { copy, copied, error } = useCopyFeedback();
  return <>
    <button type="button" className={`dialog-action${copied ? " copy-confirmed" : ""}`} aria-label={label} aria-description={description} disabled={disabled} onClick={() => void copy(onCopy)}>
      <WorkspaceIcon name={copied ? "check" : "copy"} /><span>{copied ? "Copied" : label}{description ? <small>{description}</small> : null}</span>
    </button>
    <CopyAnnouncement copied={copied} />
    <CopyError error={error} action={label} />
  </>;
}

export function ChatMessage({ item, cloud, onCopy, onDelete, onMore, blocked, playbackBlocked, voice, sync, hour12, savedHighlight, canDelete = true }: {
  item: ItemRecord; cloud: Pick<WorkspaceCloud, "attachmentBytes">; onCopy(item: ItemRecord): Promise<boolean>; onDelete(item: ItemRecord): void; onMore(item: ItemRecord): void; blocked: boolean; canDelete?: boolean;
  playbackBlocked?: boolean; voice?: VoiceActions | undefined; sync?: MessageSync | undefined; hour12?: boolean | undefined; savedHighlight?: boolean;
}) {
  const feedback = useCopyFeedback();
  const syncStatus = sync ? <MessageSyncStatus status={sync} blocked={blocked} /> : null;
  const attachment = item.content.kind === "attachment" ? item.content : undefined;
  const text = item.content.kind !== "attachment" ? item.content.text : "";
  const isUrl = item.content.kind === "text" && /^https?:\/\/\S+$/.test(text);
  const time = formatMessageTime(item.createdAt, hour12);

  const transcript = item.transcription;
  const transcriptLabels = { queued: "Transcription queued", processing: "Transcription in progress", failed: "Transcription failed", completed: "Transcription" };
  const actions = <>
    {voice ? <VoiceCopyButton voice={voice} blocked={blocked} audioReady={!!attachment && item.ready} feedback={feedback} />
      : <button type="button" className={`icon-button${feedback.copied ? " copy-confirmed" : ""}`} aria-label={attachment ? `Copy ${attachment.name}` : "Copy message"} title={feedback.copied ? "Copied" : "Copy to this device"} disabled={blocked || (!!attachment && !item.ready)} onClick={() => void feedback.copy(() => onCopy(item))}><WorkspaceIcon name={feedback.copied ? "check" : "copy"} /></button>}
    {canDelete ? <button type="button" className={`icon-button danger${voice ? " voice-item-delete" : ""}`} aria-label={attachment ? `Delete ${attachment.name}` : "Delete message"} title="Delete" disabled={blocked} onClick={() => onDelete(item)}><WorkspaceIcon name="trash" /></button> : null}
    <button type="button" className="icon-button" aria-label={attachment ? `Options for ${attachment.name}` : "Message options"} aria-haspopup="dialog" disabled={blocked} onClick={() => onMore(item)}><WorkspaceIcon name="more" /></button>
  </>;
  return <article className={voice ? "item-card voice-item" : "item-card"} data-item-id={item.id} tabIndex={voice || sync?.retry ? -1 : undefined}
    aria-label={voice ? `Voice note from ${voice.label}` : undefined} data-saved-highlight={savedHighlight ? "" : undefined}>
    {item.content.kind === "code" ? <div className="code-card"><div className="code-label">Code</div><pre>{text}</pre></div>
      : voice ? <div className="file-card voice-card">
        <VoicePlayback item={item} label={`voice note from ${voice.label}`} load={voice.load} disabled={voice.playbackBlocked || blocked} />
        {syncStatus}
        {transcript ? <div className="transcription-card">
          <div className={`transcription-label${transcript.state === "failed" ? " voice-error" : ""}`} role="status">{transcriptLabels[transcript.state]}</div>
          {transcript.state === "completed" ? <div className="transcription-text">{transcript.text}</div> : null}
          {transcript.state === "failed" ? <div className="voice-error">{transcript.error}</div> : null}
          {voice.retryTranscription ? <button type="button" className="voice-action" disabled={blocked || voice.retryStatus === "Requesting retry…"} onClick={voice.retryTranscription}>Retry transcription</button> : null}
          {voice.retryStatus ? <p role="status" className="voice-detail">{voice.retryStatus}</p> : null}
        </div> : null}
      </div>
      : attachment ? <div className="file-card"><AttachmentPreview item={item} cloud={cloud} onCopy={() => onCopy(item)} blocked={blocked} playbackBlocked={playbackBlocked} /><div className="file-detail"><WorkspaceIcon name="file" /><span title={attachment.name}>{attachment.name}<small>{formatFileSize(attachment.size)} · {attachment.contentType}</small></span></div></div>
      : isUrl ? <a className="text-card link-card" href={text} target="_blank" rel="noreferrer">{text}</a> : <div className="text-card">{text}</div>}
    {voice ? null : syncStatus}
    <div className={voice ? "item-actions voice-item-actions" : "item-actions"}><span className="item-meta" title={`${item.device.name} · ${time}`}>
      {voice ? <><span className="voice-item-device">{item.device.name}</span><span aria-hidden="true">·</span><time dateTime={new Date(item.createdAt).toISOString()}>{time}</time></> : `${item.device.name} · ${time}`}
    </span>
      {voice ? <div className="voice-item-tools">{actions}</div> : actions}
      <CopyAnnouncement copied={feedback.copied} />
    </div>
    <CopyError error={feedback.error} />
  </article>;
}

export function ChatComposer({ text, code, android, nativeClipboard, blocked, sending, textareaRef, onText, onPaste, onKey, onAdd, onCodeOff, onFastPaste, onSend, voice, enterMode }: {
  text: string; code: boolean; android: boolean; nativeClipboard: boolean; blocked: boolean; sending: boolean; textareaRef: RefObject<HTMLTextAreaElement | null>; enterMode?: "modified";
  onText(value: string): void; onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void; onKey(event: KeyboardEvent<HTMLTextAreaElement>): void;
  onAdd(): void; onCodeOff(): void; onFastPaste(): void; onSend(): void;
  voice?: { state: CaptureState; disabled: boolean; subscribeLevel?: SubscribeVoiceLevel | undefined; toggle(): void; retry(): void;
    cancel?: (opener: HTMLButtonElement) => void; discard?: () => void; target?: { title: string; open(): void };
    notificationSettings?: { label: string; open(): void } } | undefined;
}) {
  useLayoutEffect(() => {
    const element = textareaRef.current; if (!element) return;
    const grow = () => { element.style.height = "auto"; element.style.height = `${Math.max(48, Math.min(element.scrollHeight, 160, (window.visualViewport?.height ?? window.innerHeight) * 0.25))}px`; };
    grow(); window.addEventListener("resize", grow); return () => window.removeEventListener("resize", grow);
  }, [text, code, textareaRef]);
  const recording = voice?.state.phase === "recording";
  const voiceLabel = recording ? "Stop and save recording" : "Record voice note";
  return <div className="composer-wrap"><div className={`composer ${code ? "code-mode" : ""}`}>
    {code ? <div className="code-indicator"><span>Code mode</span><button type="button" className="icon-button" aria-label="Turn off code mode" disabled={blocked} onClick={onCodeOff}><WorkspaceIcon name="close" /></button></div> : null}
    <textarea ref={textareaRef} rows={2} value={text} aria-label="Message to yourself" placeholder={code ? "Write or paste code…" : "Message yourself…"} disabled={blocked} onPointerDown={event => {
      const field = event.currentTarget;
      if (field.disabled || !event.isPrimary || event.button !== 0 || field.ownerDocument.activeElement === field) return;
      // Cancel this activation's native caret placement, then focus within the user gesture.
      // Focused pointer gestures retain native caret placement, selection and long press.
      event.preventDefault();
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    }} onChange={event => onText(event.target.value)} onPaste={onPaste} onKeyDown={onKey} />
    {voice ? <VoiceRecorderStatus state={voice.state} onRetry={voice.retry} onDiscard={voice.discard} target={voice.target}
      cancel={voice.cancel ? { open: voice.cancel, disabled: blocked || voice.disabled } : undefined}
      meter={!blocked && !voice.disabled && voice.subscribeLevel ? { subscribe: voice.subscribeLevel, icon: <WorkspaceIcon name="mic" /> } : undefined} /> : null}
    {android && recording && voice?.notificationSettings ? <div className="voice-notification-warning">
      <span role="status">The recording indicator may not be visible outside Multi Device Context.</span>
      <button type="button" className="voice-action" disabled={blocked} onClick={voice.notificationSettings.open}>{voice.notificationSettings.label}</button>
    </div> : null}
    <div className="composer-tools"><button type="button" className="icon-button" aria-label="Add files or code" aria-haspopup="dialog" disabled={blocked} onClick={onAdd}><WorkspaceIcon name="plus" /></button>
      {nativeClipboard ? <button type="button" className="paste-send" disabled={blocked} onClick={onFastPaste}><WorkspaceIcon name="paste" />Paste and send</button> : null}
      {voice ? <button type="button" className={`icon-button voice-mic${recording ? " voice-mic-recording" : ""}`} aria-label={voiceLabel} title={recording ? voiceLabel : "Record voice note (up to 2 hours)"}
        aria-describedby={recording ? undefined : "voice-recording-description"} disabled={blocked || voice.disabled} onClick={voice.toggle}><WorkspaceIcon name={recording ? "stop" : "mic"} /></button> : null}
      <button type="button" className="send" aria-label="Send" title="Send message" disabled={blocked || sending || !text.length} onClick={onSend}><WorkspaceIcon name="send" /></button>
    </div>
    {voice ? <span id="voice-recording-description" className="voice-sr-only">Voice notes can record up to two hours. After syncing, audio is sent for transcription with your account’s dictionary hints.</span> : null}
  </div><div className="composer-note">{android ? "Chat with yourself · Your devices" : code || enterMode === "modified" ? "Enter for a new line · Ctrl/⌘+Enter to send" : "Enter to send · Shift+Enter for a new line"}</div></div>;
}
