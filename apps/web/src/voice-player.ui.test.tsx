// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ItemRecord } from "./model.js";
import { VoicePlayback } from "./voice-view.js";

const item: ItemRecord = {
  id: "00000000-0000-4000-8000-000000000001", contextId: "00000000-0000-4000-8000-000000000002",
  content: { kind: "attachment", name: "Voice note.ogg", contentType: "audio/ogg", size: 3 },
  device: { id: "00000000-0000-4000-8000-000000000003", name: "Browser" },
  createdAt: 1, syncState: "synced", ready: true, voiceNote: true,
};
const bytes = new Uint8Array([0x4f, 0x67, 0x67]);
const createObjectURL = vi.fn(() => "blob:voice-test");
const revokeObjectURL = vi.fn();

beforeEach(() => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function renderPlayer(load = vi.fn<() => Promise<Uint8Array>>(async () => bytes), recording = item) {
  const view = (disabled = false) => <StrictMode><VoicePlayback item={recording} label="voice note from Browser" load={load} disabled={disabled} /></StrictMode>;
  const { container, rerender, unmount } = render(view());
  const audio = container.querySelector("audio")!;
  const media = { paused: true, ended: false, duration: NaN };
  const play = vi.fn(async () => { media.paused = false; });
  const pause = vi.fn(() => { media.paused = true; fireEvent.pause(audio); });
  Object.defineProperties(audio, {
    play: { value: play }, pause: { value: pause }, load: { value: vi.fn() },
    paused: { get: () => media.paused }, ended: { get: () => media.ended }, duration: { get: () => media.duration },
  });
  return { audio, media, load, play, pause, unmount, block: (disabled: boolean) => rerender(view(disabled)) };
}

const playControl = (name = /^Play voice note/) => screen.getByRole("button", { name });
const position = () => screen.getByRole<HTMLInputElement>("slider", { name: "Playback position" });

it("shows the saved duration before playback without loading the audio", async () => {
  const recording = { ...item, durationMs: 65_200 };
  const { audio, media, load, play } = renderPlayer(undefined, recording);
  expect(screen.getByText("1:05", { exact: true })).toBeTruthy();
  expect(playControl().getAttribute("aria-describedby")).toBeTruthy();
  expect(position().disabled).toBe(true);
  expect(audio.hasAttribute("src")).toBe(false);
  expect(load).not.toHaveBeenCalled();

  fireEvent.click(playControl());
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  media.duration = Infinity;
  audio.currentTime = 3;
  fireEvent.playing(audio);
  expect(screen.getByText("0:03 / 1:05")).toBeTruthy();
  expect(position().disabled).toBe(true);

  media.duration = 64;
  fireEvent.durationChange(audio);
  expect(screen.getByText("0:03 / 1:04")).toBeTruthy();
  expect(position().disabled).toBe(false);
});

it("labels a positive subsecond recording without rounding it down to zero", () => {
  renderPlayer(undefined, { ...item, durationMs: 200 });
  expect(screen.getByText("<0:01", { exact: true })).toBeTruthy();
  const descriptionId = playControl().getAttribute("aria-describedby")!;
  expect(document.getElementById(descriptionId)?.textContent).toBe("Duration less than one second");
});

it("keeps duration unknown until metadata reports a finite duration and tracks the playhead from media events", async () => {
  const { audio, media, load, play } = renderPlayer();
  expect(screen.getByText("—:—")).toBeTruthy();
  expect(position().disabled).toBe(true);
  expect(load).not.toHaveBeenCalled();
  expect(audio.controls).toBe(false);

  fireEvent.click(playControl());
  expect(screen.getByText("Loading…")).toBeTruthy();
  expect(playControl(/^Loading audio/).getAttribute("aria-busy")).toBe("true");
  expect(audio.parentElement?.dataset.phase).toBe("loading");
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  media.duration = Infinity;
  fireEvent.loadedMetadata(audio);
  fireEvent.playing(audio);
  expect(screen.getByText("—:—")).toBeTruthy();
  expect(position().disabled).toBe(true);

  media.duration = 18;
  fireEvent.durationChange(audio);
  expect(position().disabled).toBe(false);
  audio.currentTime = 6.4;
  fireEvent.timeUpdate(audio);
  expect(screen.getByText("0:06 / 0:18")).toBeTruthy();
  expect(position().valueAsNumber).toBeCloseTo(6.4);
  fireEvent.change(position(), { target: { value: "12.5" } });
  expect(audio.currentTime).toBeCloseTo(12.5);
});

it("pauses and resumes locally, then replays an ended note from the beginning", async () => {
  const { audio, media, load, play, pause } = renderPlayer();
  fireEvent.click(playControl());
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  media.duration = 18;
  audio.currentTime = 6;
  fireEvent.playing(audio);
  expect(audio.parentElement?.dataset.phase).toBe("playing");
  expect(playControl(/^Pause voice note/).hasAttribute("aria-busy")).toBe(false);
  fireEvent.click(playControl(/^Pause voice note/));
  expect(audio.parentElement?.dataset.phase).toBe("idle");
  expect(pause).toHaveBeenCalledOnce();
  expect(screen.getByText("0:06 / 0:18")).toBeTruthy();

  fireEvent.click(playControl());
  expect(play).toHaveBeenCalledTimes(2);
  expect(audio.currentTime).toBe(6);
  await act(async () => fireEvent.playing(audio));
  audio.currentTime = 18;
  media.ended = true;
  media.paused = true;
  fireEvent.ended(audio);
  expect(screen.getByText("0:18 / 0:18")).toBeTruthy();
  await act(async () => fireEvent.click(playControl(/^Replay voice note/)));
  expect(play).toHaveBeenCalledTimes(3);
  expect(audio.currentTime).toBe(0);
  expect(load).toHaveBeenCalledOnce();
});

it("retries a failed download and uses the existing source when play is rejected", async () => {
  const load = vi.fn(async () => bytes).mockRejectedValueOnce(new Error("Offline"));
  const { audio, play } = renderPlayer(load);
  fireEvent.click(playControl());
  await screen.findByText("Playback failed");
  expect(audio.hasAttribute("src")).toBe(false);

  play.mockRejectedValueOnce(new DOMException("User gesture required", "NotAllowedError"));
  fireEvent.click(playControl(/^Retry playback/));
  await screen.findByText("Playback failed");
  expect(load).toHaveBeenCalledTimes(2);
  expect(audio.getAttribute("src")).toBe("blob:voice-test");

  await act(async () => fireEvent.click(playControl(/^Retry playback/)));
  fireEvent.playing(audio);
  expect(playControl(/^Pause voice note/)).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});

it("reloads the source on retry after a media decoding error", async () => {
  const { audio, load, play } = renderPlayer();
  fireEvent.click(playControl());
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  fireEvent.error(audio);
  expect(screen.getByText("Playback failed")).toBeTruthy();
  expect(position().disabled).toBe(true);
  expect(audio.paused).toBe(true);

  const oldSource = audio.src;
  createObjectURL.mockReturnValueOnce("blob:replacement");
  fireEvent.click(playControl(/^Retry playback/));
  await waitFor(() => expect(audio.src).toBe("blob:replacement"));
  expect(load).toHaveBeenCalledTimes(2);
  expect(revokeObjectURL).toHaveBeenCalledWith(oldSource);
});

it("does not autoplay a download interrupted by recording, even when recording has already ended", async () => {
  let release!: (value: Uint8Array) => void;
  const load = vi.fn(() => new Promise<Uint8Array>(resolve => { release = resolve; }));
  const { audio, block, play } = renderPlayer(load);
  fireEvent.click(playControl());
  block(true);
  expect(playControl(/voice note|loading audio/i).closest(".voice-playback")?.hasAttribute("inert")).toBe(true);
  block(false);
  await act(async () => release(bytes));
  expect(audio.getAttribute("src")).toBe("blob:voice-test");
  expect(play).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(playControl()));
  expect(play).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledOnce();
});

it("pauses active playback when recording blocks it and cleans up audio on leaving the chat", async () => {
  const { audio, block, play, pause, unmount } = renderPlayer();
  fireEvent.click(playControl());
  await waitFor(() => expect(play).toHaveBeenCalledOnce());
  fireEvent.playing(audio);
  block(true);
  expect(pause).toHaveBeenCalledOnce();
  block(false);
  expect(playControl()).toBeTruthy();
  await act(async () => fireEvent.click(playControl()));
  fireEvent.playing(audio);
  unmount();
  expect(pause).toHaveBeenCalledTimes(2);
  expect(audio.hasAttribute("src")).toBe(false);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:voice-test");
});

it("discards audio bytes that arrive after leaving the chat", async () => {
  let release!: (value: Uint8Array) => void;
  const load = vi.fn(() => new Promise<Uint8Array>(resolve => { release = resolve; }));
  const { audio, unmount, play } = renderPlayer(load);
  fireEvent.click(playControl());
  unmount();
  await act(async () => release(bytes));
  expect(audio.hasAttribute("src")).toBe(false);
  expect(createObjectURL).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
});
