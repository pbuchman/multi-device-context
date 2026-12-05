import { useEffect, useRef, useState, type FormEvent } from "react";
import { VoiceDictionarySchema, VoiceWordSchema, voiceWordKey, type VoiceDictionary } from "@mdc/contracts";
import { PublishFailure } from "./outbox.js";

export type VoiceDictionaryService = {
  getVoiceDictionary(): Promise<VoiceDictionary>;
  setVoiceDictionary(value: VoiceDictionary): Promise<VoiceDictionary>;
};
type Editor = { original?: string; spelling: string; pronunciations: string };
const PAGE_SIZE = 50;

export function VoiceDictionaryPanel({ service, online, allowed }: { service: VoiceDictionaryService; online: boolean; allowed: boolean }) {
  const [dictionary, setDictionary] = useState<VoiceDictionary>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [editor, setEditor] = useState<Editor>();
  const [removing, setRemoving] = useState<string>();
  const [loadVersion, setLoadVersion] = useState(0);
  const mounted = useRef(false);
  const search = useRef<HTMLInputElement>(null);

  const failureMessage = (cause: unknown) => cause instanceof PublishFailure && cause.httpStatus === 403
    ? "This dictionary is available on devices with access to all chats."
    : cause instanceof PublishFailure && cause.httpStatus === 401 ? "Sign in again to manage your dictionary."
    : "Could not reach the dictionary. Check your connection and try again.";

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!online || !allowed) return;
    let live = true;
    setBusy(true); setError(undefined);
    void service.getVoiceDictionary().then(value => { if (live) setDictionary(value); })
      .catch(cause => { if (live) setError(failureMessage(cause)); })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; setBusy(false); };
  }, [service, online, allowed, loadVersion]);

  const commit = async (entries: VoiceDictionary["entries"], message: string) => {
    if (!dictionary || busy || !online || !allowed) return;
    const parsed = VoiceDictionarySchema.safeParse({ revision: dictionary.revision, entries });
    if (!parsed.success) { setError("The dictionary exceeds the storage limit."); return; }
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const refreshed = await service.setVoiceDictionary(parsed.data);
      if (!mounted.current) return;
      setDictionary(refreshed); setEditor(undefined); setRemoving(undefined); setNotice(message);
      search.current?.focus({ preventScroll: true });
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof PublishFailure && cause.httpStatus === 409) {
        try {
          const refreshed = await service.getVoiceDictionary();
          if (!mounted.current) return;
          setDictionary(refreshed); setError("The dictionary changed on another device. Review the current entries before saving again.");
        } catch { if (mounted.current) { setDictionary(undefined); setError("The dictionary changed. Reload it to continue editing."); } }
      } else setError(failureMessage(cause));
    } finally { if (mounted.current) setBusy(false); }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!editor || !dictionary) return;
    const soundsLike = editor.pronunciations.split(/\r?\n/u).map(value => value.trim()).filter(Boolean);
    const parsed = VoiceWordSchema.safeParse({ content: editor.spelling, ...(soundsLike.length ? { sounds_like: soundsLike } : {}) });
    if (!parsed.success) { setError("Enter a spelling of up to six words. Use up to six words for each pronunciation, one per line."); return; }
    const key = voiceWordKey(parsed.data.content);
    const entries = dictionary.entries.filter(entry => voiceWordKey(entry.content) !== editor.original);
    if (entries.some(entry => voiceWordKey(entry.content) === key)) { setError("That spelling is already in your dictionary."); return; }
    void commit([...entries, parsed.data], "Dictionary entry saved.");
  };

  if (!allowed) return <p className="dialog-description">This dictionary is available on devices with access to all chats. Recordings here still use your account’s dictionary.</p>;
  const phrase = voiceWordKey(filter);
  const entries = dictionary?.entries.filter(entry => !phrase || [entry.content, ...entry.sounds_like ?? []].some(part => voiceWordKey(part).includes(phrase)));
  const active = online && !!dictionary && !busy;
  return <section className="voice-dictionary">
    <p className="dialog-description">Spelling and pronunciation hints help transcribe future voice notes across your devices. Your dictionary belongs to your account.</p>
    {!online ? <p className="dialog-error" role="status">Connect to the internet to load or edit your dictionary.</p> : null}
    {busy && !dictionary ? <p className="dialog-description" role="status">Loading dictionary…</p> : null}
    {error ? <p className="dialog-error" role="alert">{error}</p> : null}
    {notice ? <p className="dialog-description" role="status">{notice}</p> : null}
    {!dictionary && !busy && online ? <div className="dialog-buttons"><button type="button" onClick={() => setLoadVersion(value => value + 1)}>Reload dictionary</button></div> : null}
    {dictionary ? <>
      <div className="voice-dictionary-tools"><label>Find an entry<input ref={search} className="rename-input" type="search" value={filter} onChange={event => { setFilter(event.target.value); setLimit(PAGE_SIZE); }} /></label>
        <button type="button" disabled={!active || !!editor || !!removing} onClick={() => { setEditor({ spelling: "", pronunciations: "" }); setRemoving(undefined); setError(undefined); setNotice(undefined); }}>Add entry</button></div>
      {editor ? <form className="voice-dictionary-editor" onSubmit={save}>
        <label>Spelling<input className="rename-input" autoFocus value={editor.spelling} onChange={event => setEditor({ ...editor, spelling: event.target.value })} required /></label>
        <label>Pronunciations <small>Optional, one per line</small><textarea className="rename-input" rows={3} value={editor.pronunciations} onChange={event => setEditor({ ...editor, pronunciations: event.target.value })} /></label>
        <div className="dialog-buttons"><button type="button" onClick={() => { setEditor(undefined); setError(undefined); search.current?.focus({ preventScroll: true }); }}>Cancel</button><button type="submit" className="primary" disabled={!active}>Save entry</button></div>
      </form> : null}
      {removing !== undefined ? <div className="voice-dictionary-editor" role="group" aria-label="Remove dictionary entry">
        <p>Remove “{removing}” from future transcriptions?</p>
        <div className="dialog-buttons"><button type="button" autoFocus onClick={() => { setRemoving(undefined); search.current?.focus({ preventScroll: true }); }}>Keep entry</button><button type="button" className="destructive" disabled={!active} onClick={() => void commit(dictionary.entries.filter(entry => voiceWordKey(entry.content) !== voiceWordKey(removing)), "Dictionary entry removed.")}>Remove entry</button></div>
      </div> : null}
      {entries?.length ? <ul className="voice-dictionary-entries">{entries.slice(0, limit).map(entry => <li key={voiceWordKey(entry.content)}>
        <span>{entry.content}{entry.sounds_like?.length ? <small>{entry.sounds_like.join(" · ")}</small> : null}</span>
        <button type="button" disabled={!active || !!editor || !!removing} aria-label={`Edit ${entry.content}`} onClick={() => { setEditor({ original: voiceWordKey(entry.content), spelling: entry.content, pronunciations: entry.sounds_like?.join("\n") ?? "" }); setRemoving(undefined); setError(undefined); setNotice(undefined); }}>Edit</button>
        <button type="button" disabled={!active || !!editor || !!removing} aria-label={`Remove ${entry.content}`} onClick={() => { setRemoving(entry.content); setEditor(undefined); setError(undefined); setNotice(undefined); }}>Remove</button>
      </li>)}</ul> : <p className="dialog-description">{phrase ? "No matching entries." : "Your dictionary is empty."}</p>}
      {(entries?.length ?? 0) > limit ? <div className="dialog-buttons"><button type="button" onClick={() => setLimit(value => value + PAGE_SIZE)}>Show more entries</button></div> : null}
    </> : null}
  </section>;
}
