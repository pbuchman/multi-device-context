import { Command } from "./material.js";
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import "./voice-copy-menu.css";

export type VoiceCopyOption = {
  label: string;
  icon: ReactNode;
  action?: (() => void) | undefined;
  disabledReason?: string | undefined;
};

export function VoiceCopyMenu({ id, trigger, initialFocus, options, onClose }: {
  id: string;
  trigger: RefObject<HTMLButtonElement | null>;
  initialFocus: "first" | "last";
  options: VoiceCopyOption[];
  onClose(): void;
}) {
  const root = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = root.current!;
    const opener = trigger.current!;
    const viewport = window.visualViewport;
    const place = () => {
      const inset = 8;
      const gap = 4;
      const viewLeft = viewport?.offsetLeft ?? 0;
      const viewTop = viewport?.offsetTop ?? 0;
      const viewWidth = viewport?.width ?? window.innerWidth;
      const viewHeight = viewport?.height ?? window.innerHeight;
      menu.style.maxWidth = `${Math.max(0, viewWidth - 2 * inset)}px`;
      menu.style.maxHeight = `${Math.max(0, viewHeight - 2 * inset)}px`;
      const anchor = opener.getBoundingClientRect();
      const { width, height } = menu.getBoundingClientRect();
      const left = Math.max(viewLeft + inset, Math.min(anchor.right - width, viewLeft + viewWidth - width - inset));
      const below = viewTop + viewHeight - inset - anchor.bottom - gap;
      const above = anchor.top - gap - viewTop - inset;
      const preferredTop = height > below && above > below ? anchor.top - height - gap : anchor.bottom + gap;
      const top = Math.max(viewTop + inset, Math.min(preferredTop, viewTop + viewHeight - height - inset));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    };
    place();
    const buttons = menu.querySelectorAll<HTMLButtonElement>("[role=menuitem]");
    buttons[initialFocus === "last" ? buttons.length - 1 : 0]?.focus();
    const outside = (event: PointerEvent) => {
      if (!menu.contains(event.target as Node) && !opener.contains(event.target as Node)) onClose();
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(menu);
    observer?.observe(opener);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [initialFocus, onClose, trigger]);

  const closeAndRestoreFocus = () => {
    trigger.current?.focus({ preventScroll: true });
    onClose();
  };

  return createPortal(<div ref={root} id={id} role="menu" aria-label="Copy options" className="voice-copy-menu"
    onBlur={event => {
      if (event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) onClose();
    }}
    onKeyDown={event => {
      if (event.key === "Tab") {
        // Resume normal tab order from the trigger, since the menu is rendered in a portal.
        closeAndRestoreFocus();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAndRestoreFocus();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }}>
    {options.map(({ label, icon, action, disabledReason }, index) => {
      const descriptionId = `${id}-description-${index}`;
      return <Command intent="menu" key={label} role="menuitem" tabIndex={-1} aria-label={label}
        aria-disabled={!action || undefined} aria-describedby={disabledReason ? descriptionId : undefined}
        onClick={() => {
          if (!action) return;
          closeAndRestoreFocus();
          action();
        }}>
        {icon}<span>{label}{disabledReason ? <small id={descriptionId}>{disabledReason}</small> : null}</span>
      </Command>;
    })}
  </div>, document.body);
}
