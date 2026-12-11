import { IOS_NATIVE_LIVE_FRESHNESS_MS, type IosNativeLiveChange, type IosNativeLiveView } from "./ios.js";

export type IosNativeLivePort = {
  start(view: IosNativeLiveView): Promise<{ handle: string; freshnessMs: number }>;
  next(handle: string): Promise<IosNativeLiveChange>;
  stop(handle: string): Promise<void>;
};

const MINIMUM_RECHECK_INTERVAL_MS = 250;

// Native transports only an invalidation and proof-of-freshness indication.
// A bounded renderer timer removes otherwise-stale data even if WK stops
// replying. Local rows carry no authority to open files or make writes.
export function runIosNativeLiveView(
  port: IosNativeLivePort,
  view: IosNativeLiveView,
  callbacks: { reload(current: () => boolean): Promise<boolean>; stale?(stale: boolean): void; expired(): void },
): () => void {
  let stopped = false;
  let handle: string | undefined;
  let expiry: ReturnType<typeof setTimeout>;
  let deadline = 0;
  const release = (id: string) => { void port.stop(id).catch(() => {}); };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(expiry);
    if (handle) release(handle);
  };
  const expire = () => {
    if (stopped) return;
    stop();
    callbacks.expired();
  };
  const renew = (milliseconds: number) => {
    if (milliseconds !== IOS_NATIVE_LIVE_FRESHNESS_MS) throw new Error("iPad live view expired");
    clearTimeout(expiry);
    deadline = performance.now() + milliseconds;
    expiry = setTimeout(expire, milliseconds);
  };
  const current = () => !stopped && performance.now() < deadline;
  renew(IOS_NATIVE_LIVE_FRESHNESS_MS);
  void (async () => {
    const start = await port.start(view);
    if (stopped) { release(start.handle); return; }
    handle = start.handle;
    if (performance.now() >= deadline) { expire(); return; }
    renew(start.freshnessMs);
    let dirty = false;
    while (!stopped) {
      const result = await port.next(handle);
      if (stopped) return;
      if (performance.now() >= deadline || result.event === "unavailable") { expire(); return; }
      renew(result.freshnessMs);
      if (!dirty && result.event === "changed") {
        dirty = true;
        callbacks.stale?.(true);
      }
      if (dirty && await callbacks.reload(current)) {
        if (!current()) { expire(); return; }
        dirty = false;
        callbacks.stale?.(false);
      }
      // An unexpectedly immediate native reply must not create a tight loop.
      if (!stopped) await new Promise(resolve => setTimeout(resolve, MINIMUM_RECHECK_INTERVAL_MS));
    }
  })().catch(expire);
  return stop;
}
