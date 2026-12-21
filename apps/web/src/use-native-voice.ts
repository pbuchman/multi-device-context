import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ItemIdentity } from "./model.js";
import type { SubscribeVoiceLevel } from "./voice-capture.js";
import { emptyNativeVoiceState, type NativeVoiceBridge, type NativeVoiceState } from "./voice-native.js";

type Binding = Parameters<NativeVoiceBridge["configure"]>[0];

export function useNativeVoice(bridge: NativeVoiceBridge | undefined, binding: Binding, enabled: boolean) {
  const [snapshot, setSnapshot] = useState<{ bridge: NativeVoiceBridge; uid: string; value: NativeVoiceState }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const scope = useRef({ bridge, binding, enabled }); scope.current = { bridge, binding, enabled };
  const reads = useRef(0);
  const configuring = useRef(Promise.resolve());
  const changingRecording = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const current = (owner: NativeVoiceBridge, uid: string) => mounted.current && scope.current.bridge === owner && scope.current.binding.uid === uid && scope.current.enabled;

  const refresh = useCallback(async () => {
    if (!bridge || !enabled) return;
    const sequence = ++reads.current;
    try {
      const value = await bridge.state();
      if (sequence === reads.current && current(bridge, binding.uid)) setSnapshot({ bridge, uid: binding.uid, value });
    } catch { if (sequence === reads.current && current(bridge, binding.uid)) setError("Could not check the recorder on this device."); }
  }, [bridge, binding.uid, enabled]);

  useEffect(() => {
    if (!bridge || !enabled) return;
    let mounted = true;
    let unlink: (() => void) | undefined;
    void bridge.addListener("voiceChanged", () => { if (mounted) void refresh(); }).then(handle => {
      if (!mounted) { void handle.remove().catch(() => {}); return; }
      unlink = () => { void handle.remove().catch(() => {}); };
      void refresh();
    }).catch(() => { if (mounted) void refresh(); });
    return () => { mounted = false; reads.current++; unlink?.(); };
  }, [bridge, enabled, refresh]);

  const subscribeLevel = useCallback<SubscribeVoiceLevel>((itemId, receive) => {
    if (!bridge?.setMeterVisible || !enabled || !current(bridge, binding.uid)) return;
    let listening = true;
    let listener: { remove(): Promise<void> } | undefined;
    void bridge.addListener("voiceLevel", event => {
      if (listening && current(bridge, binding.uid) && event?.itemId === itemId && Number.isFinite(event.level)) {
        receive(Math.min(1, Math.max(0, event.level)));
      }
    }).then(async handle => {
      if (!listening || !current(bridge, binding.uid)) { await handle.remove(); return; }
      listener = handle;
      await bridge.setMeterVisible!({ itemId, visible: true });
    }).catch(() => { /* An older Android shell may not support live levels. */ });
    return () => {
      listening = false;
      if (!listener) return;
      void bridge.setMeterVisible!({ itemId, visible: false }).catch(() => {});
      void listener.remove().catch(() => {});
    };
  }, [bridge, binding.uid, enabled]);

  const configure = useCallback(async (owner: NativeVoiceBridge, target: Binding) => {
    const operation = configuring.current.then(async () => {
      if (!current(owner, target.uid)) return false;
      await owner.configure(target);
      return current(owner, target.uid);
    });
    configuring.current = operation.then(() => {}, () => {});
    return operation;
  }, []);
  useEffect(() => {
    if (!bridge || !enabled) return;
    let latest = true;
    void configure(bridge, binding).then(ok => { if (latest && ok) { setError(undefined); void refresh(); } }).catch(() => {
      if (latest && current(bridge, binding.uid)) setError("This chat could not be selected for recording. Try again.");
    });
    return () => { latest = false; };
  }, [binding.uid, binding.deviceId, binding.contextId, binding.chatOpen, binding.createsContext, binding.originDeviceId, bridge, configure, enabled, refresh]);

  const toggle = async (target: Binding = binding, reconfigure = true) => {
    if (!bridge || !enabled || changingRecording.current) return;
    changingRecording.current = true; setBusy(true); setError(undefined);
    try {
      if ((!reconfigure && current(bridge, target.uid)) || await configure(bridge, target)) await bridge.toggle({});
    } catch (cause) {
      if (current(bridge, target.uid)) {
        const denied = typeof cause === "object" && cause !== null && "code" in cause && cause.code === "VOICE_PERMISSION_DENIED";
        setError(denied ? "Allow microphone access in Android Settings under Apps, Multi Device Context, Permissions. Then try again."
          : "Could not change the recording. Check microphone permissions and try again.");
      }
    } finally {
      changingRecording.current = false; if (mounted.current) setBusy(false); await refresh();
    }
  };
  const cancel = async (identity: ItemIdentity) => {
    if (!bridge || !current(bridge, binding.uid) || changingRecording.current) return false;
    changingRecording.current = true; setBusy(true); setError(undefined);
    try { return (await bridge.cancel(identity)).cancelled; }
    catch {
      if (current(bridge, binding.uid)) setError("Could not discard the recording. Try again.");
      return false;
    } finally {
      await refresh();
      changingRecording.current = false; if (mounted.current) setBusy(false);
    }
  };
  const state = snapshot && snapshot.bridge === bridge && snapshot.uid === binding.uid ? snapshot.value : emptyNativeVoiceState;
  return { state, error, busy, toggle, cancel, refresh, subscribeLevel };
}
