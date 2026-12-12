import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import type { IosNativeSessionPhase, IosNativeSessionView } from "./ios.js";
export type IosNativeSessionPort = {
  read(): Promise<IosNativeSessionView>;
  signIn(options: { selectAccount?: boolean }): Promise<IosNativeSessionView>;
  signOut(): Promise<IosNativeSessionView>;
};

type Phase = IosNativeSessionPhase | "waiting" | "error";
const signInMessage = {
  login: "Google sign-in did not finish. Try again.",
  installation: "MDC could not verify this iPad. Try signing in again.",
  sync: "MDC could not start a secure sync session. Try signing in again.",
  storage: "MDC could not save the session. Unlock this iPad and try again.",
} as const;
const SESSION_RECHECK_MS = 1_000;
const MAX_SESSION_RECHECKS = 8;
export function IosNativeGate({ port, readyContent, readyWorkspace, onWorkspaceReady }: {
  port: IosNativeSessionPort;
  readyContent?(capabilities: { attachmentSharing: boolean; liveSync: boolean }): ReactNode;
  readyWorkspace?(actions: { signOut(): void; switchAccount(): void; refreshSession(): void }): ReactNode;
  onWorkspaceReady?(): void;
}) {
  const [phase, setPhase] = useState<Phase>("working");
  const [capabilities, setCapabilities] = useState({ attachmentSharing: false, liveSync: false });
  const [issue, setIssue] = useState<IosNativeSessionView["signInIssue"]>();
  const [workspace, setWorkspace] = useState(false);
  const workspaceReady = useRef(false);
  const pending = useRef<{ recheck: boolean } | undefined>(undefined);
  const run = useCallback((operation: () => Promise<IosNativeSessionView>, recheck = false) => {
    if (pending.current && (recheck || !pending.current.recheck)) return;
    const generation = { recheck };
    pending.current = generation;
    // Remove any previously rendered session data before revalidating or changing accounts.
    if (!recheck) setPhase("working");
    void Promise.resolve().then(operation).then(next => {
      if (pending.current !== generation) return;
      workspaceReady.current = next.phase === "ready" && next.workspace === true;
      setIssue(next.signInIssue);
      setWorkspace(next.workspace === true);
      setCapabilities({ attachmentSharing: next.phase === "ready" && next.attachmentSharing === true,
        liveSync: next.phase === "ready" && next.liveSync === true });
      setPhase(next.phase === "working" ? "waiting" :
        next.phase === "ready" || next.phase === "signedOut" || next.phase === "unavailable" ? next.phase : "error");
    }).catch(() => {
      if (pending.current === generation) setPhase("error");
    }).finally(() => {
      if (pending.current === generation) pending.current = undefined;
    });
  }, []);
  const refresh = useCallback(() => run(() => port.read(), workspaceReady.current), [port, run]);
  useEffect(() => {
    refresh();
    const onVisible = () => { if (!document.hidden) refresh(); };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      pending.current = undefined;
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  useEffect(() => { if (workspace) onWorkspaceReady?.(); }, [workspace, onWorkspaceReady]);

  useEffect(() => {
    if (phase !== "waiting") return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      if (document.hidden || pending.current) return;
      if (attempts >= MAX_SESSION_RECHECKS) {
        setPhase("error");
        return;
      }
      attempts += 1;
      run(() => port.read(), true);
    }, SESSION_RECHECK_MS);
    return () => { window.clearInterval(timer); };
  }, [phase, port, run]);

  const busy = phase === "working" || phase === "waiting";
  const switchAccount = () => run(() => port.signIn({ selectAccount: true }));
  const signOut = () => run(() => port.signOut());
  if (phase === "ready" && workspace && readyWorkspace) return readyWorkspace({ signOut, switchAccount, refreshSession: refresh });
  return <main className="gate">
    <div className="gate-card" aria-busy={busy}>
      <div className="brand gate-brand"><span className="brand-mark" aria-hidden="true">▦</span>Contexts</div>
      {busy && <><div className="spinner" /><h1>Checking iPad sign-in</h1><p role="status">Waiting for the secure iPad session.</p></>}
      {phase === "unavailable" && <><h1>Contexts is unavailable</h1><p role="alert">The iPad app is not ready to sign in.</p><button type="button" className="login-button" onClick={refresh}>Retry</button></>}
      {phase === "error" && <><h1>Contexts is unavailable</h1><p role="alert">The iPad session could not be verified. Try again.</p><button type="button" className="login-button" onClick={refresh}>Retry</button></>}
      {phase === "signedOut" && <><h1>Sign in on this iPad</h1>{issue ? <p role="alert">{signInMessage[issue]}</p> : <p>Your Google sign-in opens in the system browser.</p>}<button type="button" className="login-button" onClick={() => run(() => port.signIn({}))}>Continue with Google</button></>}
      {phase === "ready" && <><h1>Signed in on this iPad</h1>{readyContent?.(capabilities) ?? <p>Context sync is not available in this build.</p>}
        <button type="button" onClick={switchAccount}>Switch account</button>
        <button type="button" onClick={signOut}>Sign out</button></>}
    </div>
  </main>;
}
