import { useCallback, useEffect, useRef, useState } from "react";

export type IosReadContext = { id: string; title: string; createdAt: number; updatedAt: number };
export type IosReadItem = {
  id: string;
  contextId: string;
  createdAt: number;
  content: { kind: "text" | "code"; text: string } | { kind: "attachment"; name: string; contentType: string; size: number };
};
export type IosNativeReadPort = {
  contexts(): Promise<IosReadContext[]>;
  items(contextId: string): Promise<IosReadItem[]>;
};

export function IosNativeContextReader({ port }: { port: IosNativeReadPort }) {
  const request = useRef(0);
  const [contexts, setContexts] = useState<IosReadContext[]>([]);
  const [items, setItems] = useState<IosReadItem[]>([]);
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const read = useCallback((operation: () => Promise<void>, generation: number) => {
    setFailed(false);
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
    const generation = ++request.current;
    setContexts([]);
    setSelected(undefined);
    setItems([]);
    read(async () => {
      const result = await port.contexts();
      if (request.current === generation) setContexts(result);
    }, generation);
  }, [port, read]);
  useEffect(() => {
    reload();
    return () => { ++request.current; };
  }, [reload]);
  const open = (id: string) => {
    const generation = ++request.current;
    setSelected(id);
    setItems([]);
    read(async () => {
      const result = await port.items(id);
      if (result.some(record => record.contextId !== id)) throw new Error("Context changed");
      if (request.current === generation) setItems(result);
    }, generation);
  };

  return <section aria-label="iPad contexts" aria-busy={loading}>
    <p>Read-only on iPad. Editing and file transfers are not yet available.</p>
    <button type="button" disabled={loading} onClick={reload}>Refresh contexts</button>
    {loading && <p role="status">Loading contexts securely.</p>}
    {failed && <p role="alert">Could not verify access to these contexts. Refresh to try again.</p>}
    {!loading && !failed && contexts.length === 0 && <p>No contexts available for this installation.</p>}
    <ul>{contexts.map(context => <li key={context.id}><button type="button" disabled={loading} aria-pressed={selected === context.id} onClick={() => open(context.id)}>{context.title}</button></li>)}</ul>
    {selected && !loading && !failed && <section aria-label="Context items">
      {items.length === 0 ? <p>No items.</p> : <ul>{items.map(record => <li key={record.id}>
        {record.content.kind === "attachment" ? <span>{record.content.name} (file)</span> :
          record.content.kind === "code" ? <pre>{record.content.text}</pre> : <p>{record.content.text}</p>}
      </li>)}</ul>}
    </section>}
  </section>;
}
