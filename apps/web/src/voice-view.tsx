import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Id } from "@mdc/contracts";
import type { ItemRecord } from "./model.js";
import { VOICE_LIMIT_SECONDS, type CaptureState, type SubscribeVoiceLevel } from "./voice-capture.js";

const historyBars = Array.from({ length: 28 }, (_, index) => <span className="voice-level-bar" key={index} />);
const levelSegments = Array.from({ length: 5 }, (_, index) => <span className="voice-level-segment" key={index} />);
type Meter = { subscribe: SubscribeVoiceLevel; icon: ReactNode };

function VoiceRecorderMeter({ itemId, subscribe, icon }: Meter & { itemId: Id }) {
  const microphone = useRef<HTMLSpanElement>(null);
  const waveform = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const mic = microphone.current!;
    const wave = waveform.current!;
    const bars = [...wave.querySelectorAll<HTMLElement>(".voice-level-bar")];
    const segments = [...wave.querySelectorAll<HTMLElement>(".voice-level-segment")];
    const history = bars.map(() => 0);
    let stop: (() => void) | undefined;
    const show = (level: number) => {
      history.shift();
      history.push(level);
      bars.forEach((bar, index) => { bar.style.transform = `scaleY(${Math.max(0.09, history[index]!).toFixed(2)})`; });
      const lit = Math.ceil(level * segments.length);
      segments.forEach((segment, index) => { segment.classList.toggle("voice-level-segment-lit", index < lit); });
      mic.style.setProperty("--voice-level-glow", `${level * 7}px`);
      mic.hidden = false;
      wave.hidden = false;
    };
    const syncVisibility = () => {
      stop?.();
      mic.hidden = true;
      wave.hidden = true;
      history.fill(0);
      stop = document.visibilityState === "hidden" ? undefined : subscribe(itemId, show);
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => { document.removeEventListener("visibilitychange", syncVisibility); stop?.(); };
  }, [itemId, subscribe]);

  return <>
    <span ref={microphone} className="voice-level-mic" aria-hidden="true" hidden>{icon}</span>
    <span ref={waveform} className="voice-level-wave" aria-hidden="true" hidden>
      <span className="voice-level-history">{historyBars}</span>
      <span className="voice-level-segments">{levelSegments}</span>
    </span>
  </>;
}

export function VoiceRecorderStatus({ state, onRetry, onDiscard, target, meter }: { state: CaptureState; onRetry(): void; onDiscard?: (() => void) | undefined; target?: { title: string; open(): void } | undefined; meter?: Meter | undefined }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (state.phase !== "recording" || !state.createdAt) return;
    const tick = () => setElapsed(Math.max(0, Math.min(VOICE_LIMIT_SECONDS, Math.floor((Date.now() - state.createdAt!) / 1000))));
    tick(); const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [state.phase, state.createdAt]);
  const label = state.phase === "starting" ? "Opening microphone…" : state.phase === "recording" ? "Recording voice note" : state.phase === "saving" ? "Saving recording on this device…" : state.notice;
  return <>
    <div className="voice-recorder-status" data-phase={state.phase} hidden={!label}>
      {state.phase === "recording" ? <span className="status-dot" aria-hidden="true" /> : null}
      <span role="status">{label}</span>
      {state.phase === "recording" && state.itemId && meter ? <VoiceRecorderMeter key={state.itemId} itemId={state.itemId} {...meter} /> : null}
      {state.phase === "recording" && state.createdAt ? <time aria-hidden="true">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</time> : null}
      {target ? <button className="voice-action" type="button" onClick={target.open}>Go to {target.title}</button> : null}
    </div>
    {state.error ? <div className="voice-recorder-error">
      <span role="alert">{state.error}</span>
      {state.phase === "failed" ? <><button type="button" onClick={onRetry}>Retry saving</button>{onDiscard ? <button type="button" onClick={onDiscard}>Discard recording</button> : null}</> : null}
    </div> : null}
  </>;
}

export function VoicePlayback({ item, label, load, disabled }: { item: ItemRecord; label: string; load(): Promise<Uint8Array>; disabled: boolean }) {
  const [url, setUrl] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const scoped = useRef({ live: false, disabled, url: undefined as string | undefined });
  scoped.current.disabled = disabled;
  useEffect(() => {
    const scope = scoped.current; scope.live = true;
    return () => { scope.live = false; if (scope.url) URL.revokeObjectURL(scope.url); };
  }, []);
  useEffect(() => { if (disabled && audio.current && !audio.current.paused) audio.current.pause(); }, [disabled]);
  const play = async () => {
    if (loading || disabled || item.content.kind !== "attachment") return;
    const type = item.content.contentType;
    setLoading(true); setError(false);
    try {
      const bytes = await load();
      if (!scoped.current.live) return;
      const next = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type }));
      if (scoped.current.url) URL.revokeObjectURL(scoped.current.url);
      scoped.current.url = next; setUrl(next);
      const player = audio.current;
      if (player && !scoped.current.disabled) {
        player.src = next;
        await player.play().catch(() => { /* The system player stays available if autoplay is denied. */ });
      }
    } catch { if (scoped.current.live) setError(true); }
    finally { if (scoped.current.live) setLoading(false); }
  };
  return <div className="voice-playback" inert={disabled}>
    <audio ref={audio} className="attachment-preview" hidden={!url} controls aria-label={label} onPlay={event => { if (scoped.current.disabled) event.currentTarget.pause(); }} onError={() => setError(true)} />
    {!url || error ? <button type="button" className="voice-action" aria-label={`${error ? "Retry playing" : "Play"} ${label}`} disabled={disabled || loading} onClick={() => void play()}>{loading ? "Loading audio…" : error ? "Retry playback" : "Play recording"}</button> : null}
    {error ? <p className="voice-error" role="alert">This audio could not be played. Try again when it is available.</p> : null}
  </div>;
}
