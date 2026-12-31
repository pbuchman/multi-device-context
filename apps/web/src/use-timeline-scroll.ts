import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Id } from "@mdc/contracts";

type Anchor = { id: string; offset: number; character?: { index: number; offset: number } };
type Position = { top: number; follow: boolean; anchor?: Anchor; ids: Set<string>; unread: boolean };
const BOTTOM_THRESHOLD = 80;

// Measure a single rendered character without moving the editor selection or
// retaining a DOM node (and its message contents) across chat changes.
function characterTop(node: ChildNode | null, index: number) {
  if (!(node instanceof Text) || index >= node.length) return;
  const range = document.createRange();
  range.setStart(node, index);
  range.setEnd(node, index + 1);
  return range.getClientRects()[0]?.top;
}

function captureCharacter(anchor: Anchor, block: HTMLElement | null, top: number) {
  if (!block) return;
  const rect = block.getBoundingClientRect();
  if (rect.top >= top || rect.bottom <= top) return;
  // Sample the first visible line. Older WebKit provides only the Range API.
  const x = rect.left + rect.width / 2, y = Math.min(top + 12, rect.bottom - 1);
  const caret = document.caretPositionFromPoint?.(x, y);
  const range = caret ? null : document.caretRangeFromPoint?.(x, y);
  const index = caret?.offset ?? range?.startOffset;
  if (index === undefined || (caret?.offsetNode ?? range?.startContainer) !== block.firstChild) return;
  const line = characterTop(block.firstChild, index);
  if (line !== undefined) anchor.character = { index, offset: line - top };
}

/** UI-only scroll memory. It never selects a context or writes a message. */
export function useTimelineScroll(contextId: Id, itemIds: readonly Id[], readingText?: string) {
  const viewport = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<Id, Position>());
  const active = useRef(contextId); active.current = contextId;
  const [newMessages, setNewMessages] = useState(false);
  const [forceTick, setForceTick] = useState(0);
  const applying = useRef(false);
  const hasItems = itemIds.length > 0;
  const signature = itemIds.join(":");

  const capture = useCallback((id: Id) => {
    const element = viewport.current, state = positions.current.get(id);
    if (!element || !state || active.current !== id || (state.ids.size > 0 && !element.querySelector("[data-item-id]"))) return;
    // Exclude iOS elastic overscroll from the saved geometry used below.
    state.top = readingText ? Math.min(element.scrollTop, element.scrollHeight - element.clientHeight) : element.scrollTop;
    const top = element.getBoundingClientRect().top;
    const anchor = [...element.querySelectorAll<HTMLElement>("[data-item-id]")].find(node => node.getBoundingClientRect().bottom > top);
    if (anchor) {
      state.anchor = { id: anchor.dataset.itemId!, offset: anchor.getBoundingClientRect().top - top };
      if (readingText && !state.follow) captureCharacter(state.anchor, anchor.querySelector(readingText), top);
    }
  }, [readingText]);
  const apply = useCallback(() => {
    const element = viewport.current, state = positions.current.get(active.current);
    if (!element || !state || (state.ids.size > 0 && !element.querySelector("[data-item-id]"))) return;
    applying.current = true;
    if (state.follow) element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    else {
      const anchor = state.anchor && [...element.querySelectorAll<HTMLElement>("[data-item-id]")].find(node => node.dataset.itemId === state.anchor!.id);
      const character = state.anchor?.character;
      const line = anchor && character && readingText
        ? characterTop(anchor.querySelector(readingText)?.firstChild ?? null, character.index) : undefined;
      if (line !== undefined && character) {
        element.scrollTop += line - element.getBoundingClientRect().top - character.offset;
        // Keep the original character when multiple resize frames rewrap it.
        state.top = element.scrollTop;
        applying.current = false;
        return;
      }
      element.scrollTop = anchor
        ? element.scrollTop + anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - state.anchor!.offset
        : state.top;
    }
    capture(active.current);
    applying.current = false;
  }, [capture, readingText]);
  useLayoutEffect(() => {
    let state = positions.current.get(contextId);
    if (!state) {
      state = { top: 0, follow: true, ids: new Set(itemIds), unread: false };
      positions.current.set(contextId, state);
    } else if (hasItems) {
      if (!state.follow && itemIds.some(id => !state!.ids.has(id))) state.unread = true;
      state.ids = new Set(itemIds);
    }
    if (state.follow) state.unread = false;
    setNewMessages(state.unread);
    // A returning context can briefly have no rendered items while its listener
    // reconnects. Keep its previous anchor until those items arrive.
    if (hasItems) apply();
  }, [contextId, hasItems, signature, forceTick, apply]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!hasItems || !element) return;
    const scroll = () => {
      if (applying.current) return;
      const state = positions.current.get(active.current);
      if (!state || (state.ids.size > 0 && !element.querySelector("[data-item-id]"))) return;
      const bottom = element.scrollHeight - element.clientHeight;
      // WebKit can clamp to an intermediate layout before ResizeObserver
      // restores the line or follows the end. The sidebar can then move the
      // bottom again. Only defer when the old position no longer fits.
      if (readingText && (state.top === element.scrollTop || (observer && state.top > bottom + 1))) return;
      state.follow = bottom - element.scrollTop <= BOTTOM_THRESHOLD;
      if (state.follow) { state.unread = false; setNewMessages(false); }
      capture(active.current);
    };
    element.addEventListener("scroll", scroll, { passive: true });
    let resizeFrame: number | undefined;
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (resizeFrame !== undefined) return;
      // Restoring scroll can force layout. Keep it outside resize notification delivery.
      resizeFrame = window.requestAnimationFrame(() => { resizeFrame = undefined; apply(); });
    });
    observer?.observe(element);
    if (content.current) observer?.observe(content.current);
    return () => {
      element.removeEventListener("scroll", scroll);
      observer?.disconnect();
      if (resizeFrame !== undefined) window.cancelAnimationFrame(resizeFrame);
    };
  }, [hasItems, apply, capture, readingText]);
  const scrollToBottom = useCallback((target: Id = active.current) => {
    if (active.current !== target) return;
    const state = positions.current.get(target);
    if (state) { state.follow = true; state.unread = false; }
    setNewMessages(false); setForceTick(value => value + 1);
  }, []);
  return { viewport, content, newMessages, scrollToBottom };
}
