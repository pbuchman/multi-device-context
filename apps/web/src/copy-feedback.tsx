import { useEffect, useRef, useState } from "react";

export function useCopyFeedback() {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const timer = useRef<number | undefined>(undefined);
  const operation = useRef(0);
  useEffect(() => () => {
    operation.current += 1;
    window.clearTimeout(timer.current);
  }, []);

  const copy = async (action: () => void | Promise<boolean | void>) => {
    const current = ++operation.current;
    window.clearTimeout(timer.current);
    setCopied(false);
    try {
      if (await action() === false || operation.current !== current) return;
      setError(undefined);
      setCopied(true);
      timer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch (cause) {
      if (operation.current === current) setError(cause instanceof Error && cause.message ? cause.message : "Clipboard unavailable.");
    }
  };
  return { copy, copied, error };
}

export function CopyAnnouncement({ copied }: { copied: boolean }) {
  return <span className="copy-announcement" role="status">{copied ? "Copied" : ""}</span>;
}

export function CopyError({ error, action = "Copy" }: { error: string | undefined; action?: string }) {
  return error ? <p className="copy-error" role="alert">{/[.!?]$/.test(error) ? error : `${error}.`} Try {action} again.</p> : null;
}
