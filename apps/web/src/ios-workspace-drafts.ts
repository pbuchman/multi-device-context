import { useEffect, useRef, useState } from "react";
import type { IpadDraft, IpadWorkspacePort } from "./ios-workspace.js";

const empty: IpadDraft = { text: "", code: false };
type Entry = { value?: IpadDraft; saved?: IpadDraft; loading?: Promise<void>; writing?: Promise<void>; error?: true };

export function useIpadDrafts(port: Pick<IpadWorkspacePort, "draft" | "saveDraft">, contextId: string | undefined, enabled: boolean) {
  const entries = useRef(new Map<string | undefined, Entry>());
  const mounted = useRef(false);
  const [, render] = useState(0);
  const redraw = () => { if (mounted.current) render(version => version + 1); };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const getEntry = () => {
    let entry = entries.current.get(contextId);
    if (!entry) {
      entry = {};
      entries.current.set(contextId, entry);
    }
    return entry;
  };

  function read() {
    const entry = getEntry();
    if (entry.value || entry.loading) return;
    delete entry.error;
    entry.loading = port.draft(contextId).then(value => {
      entry.saved = value;
      entry.value = value;
    }).catch(() => { entry.error = true; }).finally(() => {
      delete entry.loading;
      redraw();
    });
    redraw();
  }

  useEffect(() => { if (enabled) read(); }, [port, contextId, enabled]);

  function persist(entry: Entry, key: string | undefined) {
    if (entry.writing) return entry.writing;
    if (!entry.value || entry.saved === entry.value) return Promise.resolve();
    delete entry.error;
    entry.writing = (async () => {
      // Keep at most one outstanding save per chat. Keystrokes during a save
      // coalesce into the latest draft, regardless of which chat is visible.
      while (mounted.current && entry.value && entry.saved !== entry.value) {
        const value = entry.value;
        await port.saveDraft(key, value);
        entry.saved = value;
      }
    })().catch(() => {
      entry.error = true;
      throw new Error("The draft could not be saved on this iPad.");
    }).finally(() => {
      delete entry.writing;
      redraw();
    });
    return entry.writing;
  }

  const entry = getEntry();
  return {
    value: entry.value ?? empty,
    ready: entry.value !== undefined,
    saving: entry.writing !== undefined,
    error: entry.error === true,
    change(value: IpadDraft) {
      if (!entry.value) return;
      entry.value = value;
      void persist(entry, contextId).catch(() => {});
      redraw();
    },
    flush: () => persist(entry, contextId),
    async flushAll() {
      await Promise.all([...entries.current].map(([key, draft]) => persist(draft, key)));
    },
    retry() {
      if (!entry.value) read();
      else void persist(entry, contextId).catch(() => {});
      redraw();
    },
    consumed() { entry.value = empty; entry.saved = empty; redraw(); },
    forget(key: string) { entries.current.delete(key); redraw(); },
  };
}
