import { afterEach, expect, it, vi } from "vitest";
import { runIosNativeLiveView, type IosNativeLivePort } from "./ios-live-view.js";
import type { IosNativeLiveChange } from "./ios.js";

const handle = "22222222-2222-4222-8222-222222222222";
const view = { kind: "contexts" } as const;
afterEach(() => vi.useRealTimers());

function fixture() {
  return {
    start: vi.fn<IosNativeLivePort["start"]>(async () => ({ handle, freshnessMs: 12000 })),
    next: vi.fn<IosNativeLivePort["next"]>(),
    stop: vi.fn<IosNativeLivePort["stop"]>(async () => {}),
  };
}

it("expires and clears instead of retaining rows when native wait hangs", async () => {
  vi.useFakeTimers();
  const live = fixture();
  live.next.mockImplementation(() => new Promise(() => {}));
  const expired = vi.fn();
  const reload = vi.fn(async () => true);
  runIosNativeLiveView(live, view, { expired, reload });
  await vi.advanceTimersByTimeAsync(0);
  expect(live.next).toHaveBeenCalledExactlyOnceWith(handle);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(expired).toHaveBeenCalledTimes(1);
  expect(live.stop).toHaveBeenCalledExactlyOnceWith(handle);
  expect(reload).not.toHaveBeenCalled();
});

it("defers one changed view while sharing, then consumes it at the next verified heartbeat", async () => {
  vi.useFakeTimers();
  const live = fixture();
  live.next.mockResolvedValueOnce({ event: "changed", freshnessMs: 12_000 })
    .mockResolvedValueOnce({ event: "idle", freshnessMs: 12_000 })
    .mockResolvedValueOnce({ event: "unavailable", freshnessMs: 0 });
  const expired = vi.fn();
  const reload = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  runIosNativeLiveView(live, view, { expired, reload });
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reload).toHaveBeenCalledTimes(2);
  expect(expired).toHaveBeenCalledTimes(1);
  expect(live.stop).toHaveBeenCalledExactlyOnceWith(handle);
});

it("stops a late handle without using it after navigation", async () => {
  vi.useFakeTimers();
  const live = fixture();
  let resolve!: (lease: { handle: string; freshnessMs: number }) => void;
  live.start.mockImplementation(() => new Promise(r => { resolve = r; }));
  const expired = vi.fn();
  const reload = vi.fn(async () => true);
  const stop = runIosNativeLiveView(live, view, { expired, reload });
  stop();
  resolve({ handle, freshnessMs: 12_000 });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(live.stop).toHaveBeenCalledExactlyOnceWith(handle);
  expect(live.next).not.toHaveBeenCalled();
  expect(expired).not.toHaveBeenCalled();
});

it("does not deliver an old signal after the view has closed", async () => {
  vi.useFakeTimers();
  const live = fixture();
  let resolve!: (change: IosNativeLiveChange) => void;
  live.next.mockImplementation(() => new Promise(r => { resolve = r; }));
  const expired = vi.fn();
  const reload = vi.fn(async () => true);
  const stop = runIosNativeLiveView(live, view, { expired, reload });
  await vi.advanceTimersByTimeAsync(0);
  stop();
  resolve({ event: "changed", freshnessMs: 12_000 });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(reload).not.toHaveBeenCalled();
  expect(expired).not.toHaveBeenCalled();
  expect(live.stop).toHaveBeenCalledExactlyOnceWith(handle);
});

it("keeps a dirty view hidden through idle heartbeats and fences a read that completes after expiry", async () => {
  vi.useFakeTimers();
  const live = fixture();
  live.next.mockResolvedValueOnce({ event: "changed", freshnessMs: 12_000 })
    .mockResolvedValueOnce({ event: "idle", freshnessMs: 12_000 });
  const stale = vi.fn();
  const expired = vi.fn();
  let resolve!: (value: boolean) => void;
  let stillCurrent!: () => boolean;
  const reload = vi.fn<(current: () => boolean) => Promise<boolean>>().mockResolvedValueOnce(false)
    .mockImplementationOnce(current => {
      stillCurrent = current;
      return new Promise(r => { resolve = r; });
    });
  runIosNativeLiveView(live, view, { expired, stale, reload });
  await vi.advanceTimersByTimeAsync(500);
  expect(stale.mock.calls).toEqual([[true]]);
  expect(stillCurrent()).toBe(true);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(stillCurrent()).toBe(false);
  resolve(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(expired).toHaveBeenCalledTimes(1);
  expect(stale.mock.calls).toEqual([[true]]);
  expect(live.stop).toHaveBeenCalledExactlyOnceWith(handle);
});
