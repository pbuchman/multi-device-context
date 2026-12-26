import { Command } from "./material.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { IosNativeLiveView } from "./ios.js";
import { runIosNativeLiveView, type IosNativeLivePort } from "./ios-live-view.js";

export type IosReadContext = { id: string; title: string; createdAt: number; updatedAt: number };
export type IosReadItem = {
  id: string;
  contextId: string;
  createdAt: number;
  content: { kind: "text" | "code"; text: string } | { kind: "attachment"; name: string; contentType: string; size: number; shareable: boolean };
};
export type IosNativeReadPort = {
  contexts(): Promise<IosReadContext[]>;
  items(contextId: string): Promise<IosReadItem[]>;
};

export type IosNativeAttachmentShare = (contextId: string, itemId: string) => Promise<"completed" | "cancelled">;

export function IosNativeContextReader({ port, share, live }: {
  port: IosNativeReadPort; share?: IosNativeAttachmentShare; live?: IosNativeLivePort;
}) {
  const request = useRef(0);
  const stopLive = useRef<(() => void) | undefined>(undefined);
  const liveInFlight = useRef<symbol | undefined>(undefined);
  const activeShare = useRef<symbol | undefined>(undefined);
  const [contexts, setContexts] = useState<IosReadContext[]>([]);
  const [items, setItems] = useState<IosReadItem[]>([]);
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [shareFailed, setShareFailed] = useState(false);
  const [liveReady, setLiveReady] = useState<{ generation: number; view: IosNativeLiveView }>();
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);

  const invalidateView = useCallback((error: boolean) => {
    ++request.current;
    liveInFlight.current = undefined;
    stopLive.current?.();
    setLiveReady(undefined);
    setContexts([]);
    setSelected(undefined);
    setItems([]);
    setLoading(false);
    setRefreshing(false);
    setStale(false);
    setFailed(error);
  }, []);

  const permissionCheckedItems = useCallback(async (id: string) => {
    const result = await port.items(id);
    if (result.some(record => record.contextId !== id)) throw new Error("Context changed");
    return result;
  }, [port]);

  const read = useCallback((operation: () => Promise<void>, generation: number) => {
    setFailed(false);
    setShareFailed(false);
    setStale(false);
    setLoading(true);
    void operation().catch(() => {
      if (request.current !== generation) return;
      setContexts([]);
      setSelected(undefined);
      setItems([]);
      setFailed(true);
    }).finally(() => {
      if (request.current === generation) setLoading(false);
    });
  }, []);
  const reload = useCallback(() => {
    if (activeShare.current || liveInFlight.current) return;
    stopLive.current?.();
    setLiveReady(undefined);
    const generation = ++request.current;
    setContexts([]);
    setSelected(undefined);
    setItems([]);
    read(async () => {
      const result = await port.contexts();
      if (request.current === generation) {
        if (document.hidden) { invalidateView(false); return; }
        setContexts(result);
        setLiveReady({ generation, view: { kind: "contexts" } });
      }
    }, generation);
  }, [port, read, invalidateView]);
  useEffect(() => {
    reload();
    return () => { ++request.current; activeShare.current = undefined; stopLive.current?.(); };
  }, [reload]);
  const open = (id: string) => {
    if (activeShare.current || liveInFlight.current) return;
    stopLive.current?.();
    setLiveReady(undefined);
    const generation = ++request.current;
    setSelected(id);
    setItems([]);
    read(async () => {
      const result = await permissionCheckedItems(id);
      if (request.current === generation) {
        if (document.hidden) { invalidateView(false); return; }
        setItems(result);
        setLiveReady({ generation, view: { kind: "items", contextId: id } });
      }
    }, generation);
  };

  useEffect(() => {
    if (!live || !liveReady) return;
    if (document.hidden) { if (request.current === liveReady.generation) invalidateView(false); return; }
    const { generation, view } = liveReady;
    const stop = runIosNativeLiveView(live, view, {
      expired: () => { if (request.current === generation) invalidateView(true); },
      stale: value => { if (request.current === generation) setStale(value); },
      reload: async current => {
        if (request.current !== generation) return true;
        if (activeShare.current || liveInFlight.current) return false;
        const operation = Symbol();
        liveInFlight.current = operation;
        setRefreshing(true);
        try {
          if (view.kind === "contexts") {
            const result = await port.contexts();
            if (request.current === generation && !document.hidden && current()) setContexts(result);
          } else {
            const result = await permissionCheckedItems(view.contextId);
            if (request.current === generation && !document.hidden && current()) setItems(result);
          }
          return true;
        } finally {
          if (liveInFlight.current === operation) liveInFlight.current = undefined;
          if (request.current === generation) setRefreshing(false);
        }
      },
    });
    stopLive.current = stop;
    const onVisibility = () => { if (document.hidden && request.current === generation) invalidateView(false); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
      if (stopLive.current === stop) stopLive.current = undefined;
    };
  }, [live, liveReady, port, permissionCheckedItems, invalidateView]);

  const shareItem = (record: IosReadItem) => {
    if (!share || loading || liveInFlight.current || activeShare.current || selected !== record.contextId || (record.content.kind !== "attachment" || !record.content.shareable)) return;
    const generation = Symbol();
    activeShare.current = generation;
    setShareFailed(false);
    setSharing(true);
    void Promise.resolve().then(() => {
      if (activeShare.current === generation) return share(record.contextId, record.id);
    }).catch(() => {
      if (activeShare.current === generation) setShareFailed(true);
    }).finally(() => {
      if (activeShare.current !== generation) return;
      activeShare.current = undefined;
      setSharing(false);
    });
  };

  return <section aria-label="iPad contexts" aria-busy={loading || sharing || refreshing || stale}>
    <p>{share ? "Editing and uploading are not yet available on iPad." : "Read-only on iPad. Editing and file transfers are not yet available."}</p>
    <Command disabled={loading || sharing || refreshing} onClick={reload}>{live && selected ? "Back to contexts" : "Refresh contexts"}</Command>
    {(loading || (stale && !sharing)) && <p role="status">Loading contexts securely.</p>}
    {sharing && <p role="status">Preparing the attachment for iPad sharing.</p>}
    {shareFailed && <p role="alert">Could not share this attachment. Try again.</p>}
    {failed && <p role="alert">Could not verify access to these contexts. Refresh to try again.</p>}
    {!loading && !failed && !stale && !selected && contexts.length === 0 && <p>No contexts available for this installation.</p>}
    {!(live && selected) && !stale && <ul>{contexts.map(context => <li key={context.id}><Command disabled={loading || sharing || refreshing} aria-pressed={selected === context.id} onClick={() => open(context.id)}>{context.title}</Command></li>)}</ul>}
    {selected && !loading && !failed && !stale && <section aria-label="Context items">
      {items.length === 0 ? <p>No items.</p> : <ul>{items.map(record => <li key={record.id}>
        {record.content.kind === "attachment" ? <><span>{record.content.name} (file)</span>
          {share && record.content.shareable && <Command disabled={sharing || refreshing} aria-label={`Share ${record.content.name}`} onClick={() => shareItem(record)}>Share</Command>}
        </> :
          record.content.kind === "code" ? <pre>{record.content.text}</pre> : <p>{record.content.text}</p>}
      </li>)}</ul>}
    </section>}
  </section>;
}
