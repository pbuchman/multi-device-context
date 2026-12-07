import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Id } from "@mdc/contracts";
import { itemKey, type ItemRecord } from "./model.js";
import { VOICE_LIMIT_SECONDS, type CaptureState, type SubscribeVoiceLevel } from "./voice-capture.js";
import "./voice-player.css";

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

export function VoiceRecorderStatus({ state, onRetry, onDiscard, cancel, target, meter }: {
  state: CaptureState;
  onRetry(): void;
  onDiscard?: (() => void) | undefined;
  cancel?: { open(opener: HTMLButtonElement): void; disabled: boolean } | undefined;
  target?: { title: string; open(): void } | undefined;
  meter?: Meter | undefined;
}) {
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
      {state.phase === "recording" && state.createdAt ? <time aria-hidden="true">{formatAudioTime(elapsed)}</time> : null}
      {state.phase === "recording" && cancel ? <button className="voice-action" type="button" aria-haspopup="dialog" disabled={cancel.disabled} onClick={event => cancel.open(event.currentTarget)}>Cancel recording</button> : null}
      {target ? <button className="voice-action" type="button" onClick={target.open}>Go to {target.title}</button> : null}
    </div>
    {state.error ? <div className="voice-recorder-error">
      <span role="alert">{state.error}</span>
      {state.phase === "failed" ? <><button type="button" onClick={onRetry}>Retry saving</button>{onDiscard ? <button type="button" onClick={onDiscard}>Discard recording</button> : null}</> : null}
    </div> : null}
  </>;
}

type PlaybackProps = { label: string; load(): Promise<Uint8Array>; disabled: boolean };
type PlaybackPhase = "idle" | "loading" | "playing" | "ended" | "error";
type PlaybackSource = { disabled: boolean; url?: string; failed: boolean; attempt?: { interrupted: boolean } };

const playbackIcons = {
  idle: <path fill="currentColor" stroke="none" d="M7 3.8q0-1.3 1.1-.6l13 8q1 .7 0 1.4l-13 8q-1.1.7-1.1-.6z" />,
  loading: <><circle cx="12" cy="12" r="8" /><path d="M12 7v5l3 2" /></>,
  playing: <path d="M8 5v14m8-14v14" strokeWidth="4" />,
  ended: <path d="M4 10a8 8 0 1 1 1 7M4 4v6h6" />,
};
const emptyPosition = { elapsed: 0, duration: 0 };

function finiteDuration(player: HTMLAudioElement) {
  return Number.isFinite(player.duration) && player.duration > 0 ? player.duration : 0;
}

function formatAudioTime(seconds: number) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const secondsPart = String(whole % 60).padStart(2, "0");
  if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${secondsPart}`;
  return `${minutes}:${secondsPart}`;
}

export function VoicePlayback({ item, ...props }: PlaybackProps & { item: ItemRecord }) {
  if (item.content.kind !== "attachment") return null;
  return <VoicePlayer key={`${itemKey(item.contextId, item.id)}:${item.content.contentType}`} type={item.content.contentType}
    savedDuration={(item.durationMs ?? 0) / 1000} {...props} />;
}

function VoicePlayer({ label, load, disabled, type, savedDuration }: PlaybackProps & { type: string; savedDuration: number }) {
  const [phase, setPhase] = useState<PlaybackPhase>("idle");
  const [{ elapsed, duration: mediaDuration }, setPosition] = useState(emptyPosition);
  const audio = useRef<HTMLAudioElement>(null);
  const currentSource = useRef<PlaybackSource | null>(null);
  const durationDescription = useId();
  useLayoutEffect(() => {
    const player = audio.current!;
    const source: PlaybackSource = { disabled: true, failed: false };
    currentSource.current = source;
    return () => {
      currentSource.current = null;
      if (!source.url) return;
      if (!player.paused) player.pause();
      player.removeAttribute("src");
      player.load();
      URL.revokeObjectURL(source.url);
    };
  }, []);
  useLayoutEffect(() => {
    const source = currentSource.current!;
    const player = audio.current!;
    source.disabled = disabled;
    if (!disabled) return;
    // A download can finish after the recording has already ended.
    if (source.attempt) source.attempt.interrupted = true;
    if (!player.paused) player.pause();
  }, [disabled]);

  const syncPosition = (player: HTMLAudioElement) => {
    const source = currentSource.current;
    if (!source?.url || source.failed) return;
    const duration = finiteDuration(player);
    const elapsed = Number.isFinite(player.currentTime) ? Math.max(0, player.currentTime) : 0;
    setPosition(previous => previous.elapsed === elapsed && previous.duration === duration ? previous : { elapsed, duration });
  };

  const togglePlayback = async () => {
    const source = currentSource.current;
    const player = audio.current!;
    if (!source || source.disabled || source.attempt) return;
    if (!player.paused && !player.ended) { player.pause(); return; }
    const attempt = { interrupted: false };
    source.attempt = attempt;
    setPhase("loading");
    try {
      if (!source.url || source.failed || player.error) {
        const bytes = await load();
        if (currentSource.current !== source) return;
        const next = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type }));
        const previous = source.url;
        source.url = next;
        source.failed = false;
        player.src = next;
        if (previous) URL.revokeObjectURL(previous);
      }
      if (attempt.interrupted) return;
      if (player.ended) player.currentTime = 0;
      await player.play();
    } catch {
      if (currentSource.current === source && !attempt.interrupted) setPhase("error");
    } finally {
      if (currentSource.current === source) {
        delete source.attempt;
        if (attempt.interrupted) setPhase(current => current === "loading" ? "idle" : current);
      }
    }
  };

  const seek = (player: HTMLAudioElement, elapsed: number) => {
    const duration = finiteDuration(player);
    if (!duration || !Number.isFinite(elapsed)) return;
    player.currentTime = Math.max(0, Math.min(elapsed, duration));
    if (player.currentTime < duration) setPhase(current => current === "ended" ? "idle" : current);
    syncPosition(player);
  };

  const loading = phase === "loading";
  const failed = phase === "error";
  const controlLabel = loading ? "Loading audio" : failed ? "Retry playback" : `${phase === "playing" ? "Pause" : phase === "ended" ? "Replay" : "Play"} ${label}`;
  const duration = mediaDuration || savedDuration;
  const subsecond = duration > 0 && duration < 1;
  const playhead = Math.min(elapsed, duration);
  const durationLabel = subsecond ? "<0:01" : duration ? formatAudioTime(duration) : undefined;
  const durationText = subsecond ? "Duration less than one second" : durationLabel ? `Duration ${durationLabel}` : "Duration unavailable";
  const positionLabel = durationLabel ? `${formatAudioTime(playhead)} / ${durationLabel}` : "—:—";
  const showDurationOnly = phase === "idle" && !mediaDuration && !elapsed;
  const timeLabel = showDurationOnly && durationLabel ? durationLabel : positionLabel;
  const progressStyle = { "--voice-progress": `${duration && !failed ? playhead / duration * 100 : 0}%` } as CSSProperties;

  return <div className="voice-playback" inert={disabled}>
    <audio ref={audio} preload="none" hidden
      onLoadedMetadata={event => syncPosition(event.currentTarget)}
      onDurationChange={event => syncPosition(event.currentTarget)}
      onTimeUpdate={event => syncPosition(event.currentTarget)}
      onSeeked={event => syncPosition(event.currentTarget)}
      onPlaying={event => {
        const source = currentSource.current;
        if (!source || source.disabled || source.attempt?.interrupted) { event.currentTarget.pause(); return; }
        if (event.currentTarget.paused || source.failed) return;
        syncPosition(event.currentTarget);
        setPhase("playing");
      }}
      onPause={event => {
        if (!event.currentTarget.paused || event.currentTarget.ended) return;
        syncPosition(event.currentTarget);
        setPhase(current => current === "playing" ? "idle" : current);
      }}
      onEnded={event => { syncPosition(event.currentTarget); setPhase("ended"); }}
      onError={event => {
        const source = currentSource.current;
        if (!source?.url) return;
        source.failed = true;
        if (!event.currentTarget.paused) event.currentTarget.pause();
        setPosition(emptyPosition);
        setPhase("error");
      }} />
    <button className="voice-player-toggle" type="button" aria-label={controlLabel} aria-describedby={showDurationOnly ? durationDescription : undefined}
      aria-disabled={loading || undefined} disabled={disabled}
      onClick={() => { if (!loading) void togglePlayback(); }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {playbackIcons[failed ? "ended" : phase]}
      </svg>
    </button>
    <div className="voice-player-rail">
      <input type="range" min={0} max={duration || 1} step="any" value={playhead} style={progressStyle}
        aria-label="Playback position" aria-valuetext={duration && !failed ? positionLabel : "Duration unavailable"}
        disabled={disabled || loading || failed || !mediaDuration}
        onChange={event => { if (audio.current) seek(audio.current, event.currentTarget.valueAsNumber); }} />
      <span className={`voice-player-time${failed ? " voice-player-failed" : ""}`} aria-hidden="true">{loading ? "Loading…" : failed ? "Playback failed" : timeLabel}</span>
    </div>
    {showDurationOnly ? <span className="voice-sr-only" id={durationDescription}>{durationText}</span> : null}
    <span className="voice-sr-only" role="status">{loading ? "Loading audio." : failed ? "Audio could not be played." : ""}</span>
  </div>;
}
