import { useId } from "react";
import type { ComponentPropsWithRef, ReactNode, Ref } from "react";
import "./theme.css";

export type Theme = "system" | "light" | "dark";

export function readTheme(): Theme {
  try {
    const stored = localStorage.getItem("mdc-theme");
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    // Some private browsing contexts block access to local storage.
  }
  return "system";
}

// Preserve native events, focus handles and stable DOM hooks.
const commands = {
  secondary: "secondary",
  submit: "primary",
  confirm: "primary",
  destroy: "destructive",
  revoke: "danger",
  signOut: "signout",
  enter: "login-button",
  option: "dialog-action",
  removeOption: "dialog-action danger",
  menu: "",
  deleteMenu: "chat-context-menu-delete",
  icon: "icon-button",
  refresh: "icon-button refresh",
  openDrawer: "icon-button menu-button",
  closeDrawer: "icon-button drawer-close",
  backdrop: "drawer-backdrop",
  account: "account",
  newChat: "new-context",
  chat: "context-select",
  latest: "new-messages",
  paste: "paste-send",
  send: "send",
  deleteMessage: "icon-button danger",
  deleteVoice: "icon-button danger voice-item-delete",
  mic: "icon-button voice-mic",
  recording: "icon-button voice-mic voice-mic-recording",
  copyVoice: "voice-copy-button",
  play: "voice-player-toggle",
  preview: "image-preview-trigger",
  media: "ipad-media-button",
  inline: "voice-action",
} as const;

type Native<T extends "button" | "textarea" | "input" | "select"> = Omit<
  ComponentPropsWithRef<T>,
  "className" | "style" | "type" | "color" | "dangerouslySetInnerHTML"
>;

export function Command({
  intent = "secondary",
  copied,
  ...props
}: Native<"button"> & {
  intent?: keyof typeof commands;
  copied?: boolean;
}) {
  return (
    <button
      {...props}
      type={intent === "submit" ? "submit" : "button"}
      className={[commands[intent], copied && "copy-confirmed"]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

export function Field({
  kind = "text",
  ...props
}: Native<"input"> & {
  kind?: "text" | "search" | "filter" | "files";
}) {
  return (
    <input
      {...props}
      type={kind === "files" ? "file" : kind === "filter" ? "search" : "text"}
      className={
        kind === "text" || kind === "filter" ? "rename-input" : undefined
      }
    />
  );
}

export function Multiline({
  composer,
  ...props
}: Native<"textarea"> & { composer?: boolean }) {
  return (
    <textarea {...props} className={composer ? undefined : "rename-input"} />
  );
}

export function Choice(props: Native<"select">) {
  return <select {...props} />;
}

type Content = { children: ReactNode };

// Keep each command in normal tab order. Only mounted commands share edges.
export function CommandGroup({ label, children }: Content & { label: string }) {
  return <div className="command-group" role="group" aria-label={label}>{children}</div>;
}

export function Gate({
  children,
  busy,
  cardRef,
}: Content & { busy?: boolean; cardRef?: Ref<HTMLDivElement> }) {
  return (
    <main className="gate">
      <div className="gate-card" ref={cardRef} aria-busy={busy}>
        {children}
      </div>
    </main>
  );
}

export function DialogActions({ children }: Content) {
  return <div className="dialog-buttons">{children}</div>;
}

export function SettingsScreen({
  title,
  children,
}: Content & { title: string }) {
  return (
    <main className="settings-screen">
      <h1>{title}</h1>
      {children}
    </main>
  );
}

export function SettingsSection({
  title,
  children,
}: Content & { title: string }) {
  return (
    <section className="settings-section" aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function SettingValue({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <div className="setting-row">
      <span>{label}</span>
      <strong>{value || "Unknown"}</strong>
    </div>
  );
}

export function SettingSwitch({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
}) {
  const descriptionId = useId();
  return (
    <label className="setting-row">
      <span>
        {label}
        {description && <small id={descriptionId}>{description}</small>}
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        aria-describedby={description ? descriptionId : undefined}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  );
}
