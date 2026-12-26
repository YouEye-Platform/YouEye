/**
 * Drive's own editor for a plain text file: a field with the text, over the whole page under Drive's header, with the
 * bar an app's file has. It saves when the person says so, over the version they opened and no other, and writes the
 * file the way it was (textfile.ts).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, DriveError, endOpen, readOpened, someoneElse, writeOpened, type Opened } from './api';
import { currentLanguage, t } from './i18n';
import { ArrowLeft } from './icons';
import { extension } from './format';
import { errorText } from './errors';
import { editable, encoded, encodingChoices, fieldText, missingLetter, readText, TextSaver, withLineEnds, type Encoding, type TextFile } from './textfile';
import { SignInLink } from './signin';
import { StillOpen } from './stillopen';
import { encodingName } from './viewer';

interface Loaded { opened: Opened; field: string; saver: TextSaver }
/** What the bar says; `changed`: someone else's version is there; `ended`: Drive closed the file. */
type State = { is: '' | 'unsaved' | 'saving' | 'saved' | 'changed' | 'ended' } | { is: 'failed'; error: string } | { is: 'unfit'; letter: string };

export function TextEditor({ path, guard, onLeave, onSaved }: {
  path: string;
  /** Takes the question to ask before anything else opens in this page; null: none. */
  guard: (may: (() => boolean) | null) => void;
  onLeave: () => void;
  /** The file was changed. */
  onSaved: () => void;
}) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState('');
  const [state, setState] = useState<State>({ is: '' });
  // Nobody is signed in any more, and the page stayed for the text that isn't saved.
  const [out, setOut] = useState(false);
  // Bumped to open the file again.
  const [round, setRound] = useState(0);
  const [encoding, setEncoding] = useState<Encoding>('utf-8');
  const [choices, setChoices] = useState<Encoding[]>([]);
  const area = useRef<HTMLTextAreaElement>(null);
  /** The text as the file has it, and as the field had it then. */
  const kept = useRef<{ file: TextFile; field: string; /** A save's answer was lost: the file may hold something else. */ doubt?: boolean } | null>(null);
  /** The person's own text as they last downloaded it. */
  const downloaded = useRef<string | null>(null);
  const wrote = useRef(false);
  const saving = useRef<Promise<void> | null>(null);
  const still = useRef<StillOpen | null>(null);
  const latestSave = useRef<(as?: Encoding) => Promise<void>>(async () => {});
  /** A save waits for someone to be signed in again: as what it was to be written. */
  const pending = useRef<{ as?: Encoding } | null>(null);
  const calls = useRef({ onLeave, onSaved });
  useLayoutEffect(() => { calls.current = { onLeave, onSaved }; });
  const unsaved = () => !!area.current && !!kept.current && (area.current.value !== kept.current.field || !!kept.current.doubt);

  const again = useCallback(() => {
    if (someoneElse()) return window.location.reload();
    setLoaded(null);
    kept.current = null;
    downloaded.current = null;
    setError('');
    setState({ is: '' });
    setOut(false);
    pending.current = null;
    setRound(value => value + 1);
  }, []);

  useEffect(() => {
    let live = true;
    let opened: Opened | undefined;
    const open = async () => {
      opened = await api.openText(path).catch(err => {
        throw err instanceof DriveError && err.code === 'too_large' ? new DriveError('text_too_large', err.status) : err;
      });
      if (!live) return endOpen(opened.id);
      const { id, file: address } = opened;
      const { content, version } = await readOpened(address!);
      const file = readText(content, currentLanguage());
      if (!editable(content, file.encoding)) throw new DriveError('not_editable', 0);
      if (!live) return;
      const field = fieldText(file.text);
      kept.current = { file, field };
      setEncoding(file.encoding);
      setChoices(encodingChoices(content));
      setLoaded({ opened, field, saver: new TextSaver(version, {
        read: () => readOpened(address!),
        write: (bytes, over) => writeOpened(address!, bytes, over),
        revive: () => api.openAlive(id).then(() => true, err => {
          if (err instanceof DriveError && err.status === 404) return false;
          throw err;
        }),
      }) });
    };
    open().catch(err => { if (live) setError(errorText(err)); });
    return () => {
      live = false;
      // (A save under way still needs the file.)
      void (saving.current ?? Promise.resolve()).finally(() => {
        if (opened) endOpen(opened.id);
        if (wrote.current) calls.current.onSaved();
        wrote.current = false;
      });
    };
  }, [path, round]);

  useEffect(() => { if (loaded) { area.current?.focus(); area.current?.setSelectionRange(0, 0); } }, [loaded]);

  // The file stays open while the page says so, each minute and when it is looked at again.
  useEffect(() => {
    if (!loaded) return;
    const { id } = loaded.opened;
    const mine = new StillOpen(id, {
      keeps: unsaved,
      signedOut: setOut,
      open: () => {
        const waits = pending.current;
        pending.current = null;
        if (waits) void latestSave.current(waits.as);
      },
      ended: () => setState(now => now.is === 'changed' ? now : { is: 'ended' }),
      later: (run, ms) => window.setTimeout(run, ms),
      forget: waiting => window.clearTimeout(waiting as number),
    });
    still.current = mine;
    const onLook = () => { if (document.visibilityState === 'visible') mine.back(true); };
    const onFocus = () => mine.back(false);
    const onHide = () => endOpen(id);
    // A page the browser kept and shows again: the file was closed when it went.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) { if (unsaved()) setState({ is: 'ended' }); else again(); } };
    document.addEventListener('visibilitychange', onLook);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      mine.stop();
      still.current = null;
      document.removeEventListener('visibilitychange', onLook);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, [loaded, again]);

  // Leaving with changes that aren't saved asks first: Back, another page of Drive, a closed tab.
  const mayLeave = useCallback(() => !unsaved() || window.confirm(t('leaveUnsaved', { name })), [name]);
  useEffect(() => {
    guard(mayLeave);
    const onClose = (event: BeforeUnloadEvent) => {
      if (unsaved()) { event.preventDefault(); event.returnValue = t('unsavedChanges'); }
    };
    window.addEventListener('beforeunload', onClose);
    return () => {
      guard(null);
      window.removeEventListener('beforeunload', onClose);
    };
  }, [guard, mayLeave]);
  const leave = () => {
    if (!mayLeave()) return;
    guard(null);
    onLeave();
  };

  const stuck = state.is === 'changed' || state.is === 'ended';
  const save = async (as?: Encoding) => {
    if (!loaded || !kept.current || !area.current || stuck || saving.current) return;
    const field = area.current.value;
    const { file } = kept.current;
    const next: TextFile = {
      text: withLineEnds(field, file.text), encoding: as ?? file.encoding,
      // (Spreadsheets take a list without a mark for the old letters.)
      mark: as && as !== file.encoding ? extension(name) === 'csv' : file.mark,
    };
    if (!unsaved() && next.encoding === file.encoding) return setState({ is: 'saved' });
    const letter = missingLetter(next.text, next.encoding);
    if (letter) return setState({ is: 'unfit', letter });
    setState({ is: 'saving' });
    const bytes = encoded(next.text, next.encoding, next.mark);
    pending.current = null;
    const { saver } = loaded;
    const written = async () => {
      if (await still.current?.mayWrite() === false) return false;
      await saver.save(bytes);
      return true;
    };
    const write = written().then(done => {
      if (!done) return; // (it says that the file isn't open here any more)
      wrote.current = true;
      kept.current = { file: next, field };
      setEncoding(next.encoding);
      // Other ways to read it may do now, or no more.
      setChoices(now => now.length > 1 || next.encoding !== 'utf-8' ? encodingChoices(bytes) : now);
      setState({ is: unsaved() ? 'unsaved' : 'saved' });
    }, err => {
      const known = err instanceof DriveError ? err : new DriveError('other', 0);
      if (kept.current) kept.current.doubt = loaded.saver.inDoubt;
      pending.current = known.code === 'sign_in' ? { as } : null;
      setState(pending.current ? { is: 'unsaved' } : known.code === 'changed' ? { is: 'changed' } : { is: 'failed', error: errorText(known) });
    });
    saving.current = write;
    await write;
    saving.current = null;
  };
  useLayoutEffect(() => { latestSave.current = save; });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (!event.repeat) void latestSave.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const onInput = () => {
    if (saving.current) return; // (its end says how it stands)
    const next = unsaved();
    setState(now => now.is === 'changed' || now.is === 'ended' ? now : now.is === (next ? 'unsaved' : '') ? now : { is: next ? 'unsaved' : '' });
  };
  /** Reads the same bytes another way: only while nothing was typed. */
  const readAs = (chosen: Encoding) => {
    if (!loaded || !kept.current || !area.current || unsaved()) return;
    const file = readText(encoded(kept.current.file.text, kept.current.file.encoding, kept.current.file.mark), currentLanguage(), chosen);
    kept.current = { file, field: fieldText(file.text) };
    area.current.value = kept.current.field;
    setEncoding(chosen);
  };
  const downloadMine = () => {
    if (!area.current || !kept.current) return;
    const { file } = kept.current;
    const text = withLineEnds(area.current.value, file.text);
    const own = missingLetter(text, file.encoding) ? 'utf-8' : file.encoding;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([encoded(text, own, own === file.encoding && file.mark)]));
    link.download = name;
    link.click();
    downloaded.current = area.current.value;
    window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  };

  /** The file as it is now, in the place of what was typed; asked first unless the person has that as a download. */
  const openAgain = () => {
    if (area.current?.value === downloaded.current || mayLeave()) again();
  };

  const status = state.is === 'saving' ? t('saving') : state.is === 'saved' ? t('saved') : state.is === 'unsaved' ? t('unsavedChanges') : '';
  const typed = !['', 'saved'].includes(state.is);
  return (
    <main className="editor">
      <div className="ebar">
        <button type="button" className="ib" onClick={leave} aria-label={t('back')} title={t('back')}><ArrowLeft size={20} /></button>
        <h1 className="h" title={name}>{name}</h1>
        <span className="small muted estate" role="status">{status}</span>
        <span className="grow" />
        {loaded && !error && <button type="button" className="btn primary" aria-disabled={stuck || state.is === 'saving'} onClick={() => void save()}>{t('save')}</button>}
      </div>
      {state.is === 'unfit' && (
        <div className="enote" role="alert">
          <span className="grow">{t('letterMissing', { letter: state.letter, encoding: encodingName(encoding) })}</span>
          <button type="button" className="btn" onClick={() => void save('utf-8')}>{t('saveAsUtf8')}</button>
        </div>
      )}
      {out && !stuck && <div className="enote" role="alert"><span className="grow">{t('signedOut')}</span><SignInLink /></div>}
      {(stuck || state.is === 'failed' && !out) && (
        <div className="enote" role="alert">
          <span className="grow">{state.is === 'failed' ? t('notSaved', { reason: state.error }) : state.is === 'ended' ? t('openEnded') : t('changedElsewhere', { name })}</span>
          <button type="button" className="btn" onClick={downloadMine}>{t('downloadMine')}</button>
          {stuck && <button type="button" className="btn" onClick={openAgain}>{t('openAgain')}</button>}
        </div>
      )}
      {error ? (
        <div className="empty" role="alert"><p>{error}</p>
          <div className="appstate-actions">
            <button type="button" className="btn" onClick={leave}>{t('back')}</button>
            <button type="button" className="btn primary" onClick={again}>{t('retry')}</button>
          </div></div>
      ) : !loaded ? <p className="muted pad" role="status">{t('loading')}</p> : <>
        <textarea key={round} ref={area} className="textfield" aria-label={name} defaultValue={loaded.field} onInput={onInput} spellCheck={false} />
        {choices.length > 1 && <label className="encoding small muted"><span>{t('encoding')}</span>
          <select className="input" value={encoding} disabled={typed} onChange={event => readAs(event.target.value as Encoding)}>
            {choices.map(value => <option key={value} value={value}>{encodingName(value)}</option>)}
          </select></label>}
      </>}
    </main>
  );
}
