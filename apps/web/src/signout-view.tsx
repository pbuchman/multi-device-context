import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { AccountSignOut, SignOutSummary } from "./account-signout.js";
import { WorkspaceDialog } from "./workspace-overlay.js";

export function SignOutCounts({ summary }: { summary: SignOutSummary }) {
  return <dl className="signout-counts">
    <div><dt>Unsent voice notes</dt><dd>{summary.voiceNotes}</dd></div>
    <div><dt>Unsaved recordings</dt><dd>{summary.activeRecordings}</dd></div>
    <div><dt>Unsent drafts</dt><dd>{summary.drafts}</dd></div>
    <div><dt>Queued messages and files</dt><dd>{summary.webShares}</dd></div>
    <div><dt>Incoming native share batches</dt><dd>{summary.nativeBatches}</dd></div>
    <div><dt>Unfinished deletions</dt><dd>{summary.deletions}</dd></div>
  </dl>;
}

export function RevokedLocalSignOut({ flow, backgroundRef, onDone }: {
  flow: AccountSignOut;
  backgroundRef: RefObject<HTMLElement | null>;
  onDone(): void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<SignOutSummary>();
  const [error, setError] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (busy || flow.locked) return;
    setOpen(false); window.setTimeout(() => button.current?.focus({ preventScroll: true }), 0);
  };
  useEffect(() => {
    if (!open || busy || flow.locked) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); } };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, busy, flow]);
  const prepare = async () => {
    setOpen(true); setBusy(true); setError(undefined); setSummary(undefined);
    try { setSummary(await flow.prepare()); }
    catch { setError("Could not check the local data for sign-out. Try again."); }
    finally { setBusy(false); }
  };
  const confirm = async () => {
    if (!summary || busy) return;
    setBusy(true); setError(undefined);
    try {
      const result = flow.locked ? await flow.retry() : await flow.confirm(summary);
      if (result.status === "changed") {
        setSummary(result.summary); setError("Local data changed. Review the updated counts before confirming again.");
      } else onDone();
    } catch { setError("Sign-out is incomplete. Retry to finish."); }
    finally { setBusy(false); }
  };
  return <>
    <button ref={button} className="signout" type="button" onClick={() => void prepare()}>Sign out on this device…</button>
    {open ? createPortal(<WorkspaceDialog title="Sign out on this device?" viewKey="revoked-signout" backgroundRef={backgroundRef} busy={busy || flow.locked} onClose={close}>
      <p className="dialog-description">Signing out removes this account’s local drafts and pending work from this device. Messages already synchronized remain on your other devices.</p>
      {summary ? <SignOutCounts summary={summary} /> : busy ? <p className="dialog-description" role="status">Checking local data…</p> : null}
      {error ? <p className="dialog-error" role="alert">{error}</p> : null}
      <div className="dialog-buttons">
        <button type="button" disabled={busy || flow.locked} onClick={close}>Cancel</button>
        {summary ? <button type="button" className="destructive" disabled={busy} onClick={() => void confirm()}>{flow.locked && error ? "Retry sign out" : "Confirm sign out"}</button>
          : !busy ? <button type="button" onClick={() => void prepare()}>Retry checking data</button> : null}
      </div>
    </WorkspaceDialog>, document.body) : null}
  </>;
}
