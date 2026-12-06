import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./chat-context-menu.css";
import { CopyAnnouncement, CopyError, useCopyFeedback } from "./copy-feedback.js";

export interface ChatMenuAnchor { x: number; y: number }
export function ChatContextMenu<T extends { id: string; title: string }>({ context, anchor, opener, onClose, onRename, onCopy, onDelete, onPin, pinned, pinDisabled, pinDescription, sourceLabel }: {
  sourceLabel?: string;
  context: T; anchor: ChatMenuAnchor; opener: HTMLElement;
  onPin?: ((context: T) => void) | undefined; pinned?: boolean; pinDisabled?: boolean; pinDescription?: string | undefined;
  onClose(): void; onRename(context: T): void; onCopy?: ((context: T) => void | Promise<boolean | void>) | undefined; onDelete(context: T): void;
}) {
  const { copy, copied, error } = useCopyFeedback();
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(anchor);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  const restore = () => { if (opener.isConnected) opener.focus({ preventScroll: true }); };
  const close = () => { restore(); closeRef.current(); };
  useLayoutEffect(() => {
    const menu = root.current!;
    const place = () => {
      const { width, height } = menu.getBoundingClientRect();
      setPosition({ x: Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8)), y: Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8)) });
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(menu);
    place(); menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => { if (!menu.contains(event.target as Node)) { if (opener.isConnected) opener.focus({ preventScroll: true }); closeRef.current(); } };
    window.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside, true);
      if ((menu.contains(document.activeElement) || document.activeElement === document.body) && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [anchor.x, anchor.y, context.id, opener]);
  const activate = (action: (context: T) => void) => { close(); action(context); };
  return createPortal(<div ref={root} className="chat-context-menu" role="menu" aria-label={`Options for ${context.title}`} aria-description={sourceLabel} style={{ left: position.x, top: position.y }} onContextMenu={event => event.preventDefault()} onKeyDown={event => {
    const buttons = [...root.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else if (["Escape", "Tab", "ContextMenu"].includes(event.key) || (event.shiftKey && event.key === "F10")) {
      event.preventDefault(); event.stopPropagation(); close();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault(); event.stopPropagation(); buttons[index]?.click();
    }
  }}>
    {sourceLabel ? <p className="context-source-metadata">{sourceLabel}</p> : null}
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => activate(onRename)}>Rename chat</button>
    {onPin ? <button type="button" role="menuitem" tabIndex={-1} disabled={pinDisabled} aria-description={pinDescription} title={pinDescription} onClick={() => activate(onPin)}>{pinned ? "Unpin chat" : "Pin chat"}</button> : null}
    {onPin && pinDescription ? <p className="chat-pin-explanation">{pinDescription}</p> : null}
    {onCopy ? <button type="button" role="menuitem" tabIndex={-1} aria-label="Copy link" className={copied ? "copy-confirmed" : undefined} onClick={() => void copy(() => onCopy(context))}>{copied ? "Copied" : "Copy link"}</button> : null}
    {onCopy ? <><CopyAnnouncement copied={copied} /><CopyError error={error} action="Copy link" /></> : null}
    <button type="button" role="menuitem" tabIndex={-1} className="chat-context-menu-delete" onClick={() => activate(onDelete)}>Delete chat…</button>
  </div>, document.body);
}
