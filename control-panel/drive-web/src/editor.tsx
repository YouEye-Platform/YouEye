/**
 * A file open in an app, over the whole page under Drive's header: a bar with the way back, the file's name and the
 * app's, and the app in a frame. An office app is opened by a form with the file's token sent into the frame, an app
 * that takes links by its own address, and one that takes messages gets the file from here (exchange.ts). The token
 * works while this page says every minute that the file is open, and ends when the page closes it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, DriveError, endOpen, readOpened, someoneElse, writeOpened, type Opened } from './api';
import { t } from './i18n';
import { ArrowLeft } from './icons';
import { errorText } from './errors';
import { Exchange, type SaveState } from './exchange';
import { readOfficeMessage } from './openwith';
import { openOnceThere, Reopening, type OfficeNote } from './reopen';
import { SignInLink } from './signin';
import { StillOpen } from './stillopen';

/** How long going back waits for the last changes before it asks. */
const LEAVE_WAIT_MS = 10_000;

/**
 * The page's own rules name the frames it may show, as they were when it was loaded. An app installed since is not
 * among them: the page is loaded again, once.
 */
function loadAgainFor(origin: string): boolean {
  const key = 'drive-loaded-for';
  try {
    const last = JSON.parse(sessionStorage.getItem(key) ?? 'null') as { origin: string; at: number } | null;
    if (last && last.origin === origin && Date.now() - last.at < 60_000) return false;
    sessionStorage.setItem(key, JSON.stringify({ origin, at: Date.now() }));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

/** How long changes wait for a save that does not go through until the page offers the person their own version. */
const LATE_MS = 15_000;

function saveText(state: SaveState, error: string): string {
  if (state === 'saving') return t('saving');
  if (state === 'saved') return t('saved');
  if (state === 'retrying') return t('notSavedYet');
  if (state === 'failed') return error;
  return '';
}

export function EditorView({ path, app, appName, phone, onLeave, onSaved, onLost }: {
  path: string;
  app: string;
  /** The app's name, once Drive has said it. */
  appName?: string;
  phone: boolean;
  /** Back to where the file was opened from. */
  onLeave: () => void;
  /** The file may have changed. */
  onSaved: () => void;
  /** The page left before the last changes were written. */
  onLost: (name: string) => void;
}) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [error, setError] = useState('');
  // Bumped to open the file again (another token, a fresh frame).
  const [round, setRound] = useState(0);
  const [closed, setClosed] = useState(false);
  // Bumped to give the same open file to the office app again.
  const [sent, setSent] = useState(0);
  const [note, setNote] = useState<OfficeNote>('');
  // The file isn't open yet: its app is still starting.
  const [early, setEarly] = useState(false);
  const wasEarly = useRef(false);
  const [save, setSave] = useState<{ state: SaveState; error: string }>({ state: 'clean', error: '' });
  // Saving has been tried again for a while (the app may be switched off or gone).
  const [late, setLate] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // Nobody is signed in any more; the page and its frame stay.
  const [out, setOut] = useState(false);
  // Someone else is signed in: the app, which has this person's file, is taken away.
  const [taken, setTaken] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const exchange = useRef<Exchange | null>(null);
  const office = useRef<Reopening | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  // Going back happens once: a click and the app's own "closed" may come together, or after the view is gone.
  const going = useRef(false);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    back.current?.focus({ preventScroll: true });
    return () => { gone.current = true; };
  }, []);
  const calls = useRef({ onLeave, onSaved, onLost });
  useLayoutEffect(() => { calls.current = { onLeave, onSaved, onLost }; });
  // (Changes that could not be written were offered as a download before this.)
  const again = useCallback(() => {
    if (someoneElse()) return window.location.reload();
    exchange.current?.stop();
    exchange.current = null;
    setOpened(null);
    setError('');
    setClosed(false);
    setOut(false);
    setNote('');
    setSave({ state: 'clean', error: '' });
    setRound(value => value + 1);
  }, []);

  // Back: what an app saved by messages is written first, and the changes it says it has are waited for; when they
  // can't be written, the person is told and stays.
  const leave = useCallback(async () => {
    if (going.current || gone.current) return;
    going.current = true;
    const current = exchange.current;
    if (current?.unsaved) {
      setLeaving(true);
      let slow = false;
      await Promise.race([current.finish(), new Promise<void>(done => { window.setTimeout(() => { slow = true; done(); }, LEAVE_WAIT_MS); })]);
      if (gone.current) return; // (the browser's own Back came first)
      setLeaving(false);
      if (exchange.current !== current) { going.current = false; return; } // (opened again meanwhile)
      if (current.unsaved && !window.confirm(t('leaveUnsaved', { name }))) { going.current = false; return; }
      // A write still under way goes on after the view is gone; one that can't be has been told.
      if (!slow || !current.unwritten) {
        current.stop();
        exchange.current = null;
      }
    }
    calls.current.onLeave();
  }, [name]);

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    wasEarly.current = false;
    openOnceThere(() => api.openIn(path, app, phone), {
      starting: () => { if (live) { wasEarly.current = true; setEarly(true); } },
      // (The view is gone: it is not asked again.)
      pause: ms => new Promise(done => { if (live) timer = window.setTimeout(done, ms); }),
      now: () => Date.now(),
    }).then(answer => {
      if (!live) return endOpen(answer.id);
      setEarly(false);
      setOpened(answer);
    }, err => {
      if (!live) return;
      setEarly(false);
      setError(errorText(err));
    });
    return () => { live = false; window.clearTimeout(timer); };
    // (`phone` is how it was when the file was opened: turning the phone must not open it again.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, app, round]);

  // The open file's life: said to be open each minute and when the page is looked at again, closed when it goes.
  useEffect(() => {
    if (!opened) return;
    const mine = new Reopening(opened.run ?? '', {
      alive: () => api.openAlive(opened.id),
      frame: () => setSent(value => value + 1),
      fresh: again,
      note: setNote,
      inFrame: () => !!frame.current && document.activeElement === frame.current,
      later: (run, ms) => window.setTimeout(run, ms),
      forget: waiting => window.clearTimeout(waiting as number),
    });
    office.current = mine;
    mine.begin(opened.kind === 'wopi' ? 'office' : opened.kind === 'link' ? 'link' : 'message', wasEarly.current);
    const still = new StillOpen(opened.id, {
      // (A file that is only looked at is opened again after the sign-in.)
      keeps: () => opened.write,
      signedOut: setOut,
      open: (run, asked) => mine.answered(run, asked),
      away: () => mine.unanswered(),
      ended: () => {
        setClosed(true);
        // (An app that saves by itself would go on under the token for some minutes, whoever types.)
        if (someoneElse() && opened.kind !== 'message') setTaken(true);
        exchange.current?.halt(new DriveError('not_found', 404));
      },
      later: (run, ms) => window.setTimeout(run, ms),
      forget: waiting => window.clearTimeout(waiting as number),
    });
    const onLook = () => { if (document.visibilityState === 'visible') still.back(true); };
    const onFocus = () => still.back(false);
    const onHide = () => {
      const current = exchange.current;
      // Unwritten changes go with the page's last breath; the token then ends by itself.
      if (current?.unwritten) current.lastBreath();
      else endOpen(opened.id);
    };
    // A page kept by the browser and shown again: its token has ended.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) again(); };
    document.addEventListener('visibilitychange', onLook);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      still.stop();
      mine.stop();
      if (office.current === mine) office.current = null;
      document.removeEventListener('visibilitychange', onLook);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
      const current = exchange.current;
      exchange.current = null;
      const finish = () => {
        endOpen(opened.id);
        if (opened.write) calls.current.onSaved();
      };
      if (!current) return finish();
      // The browser's own Back: the page is gone already, its last changes are still written.
      void current.flush().then(() => {
        if (current.unsaved) calls.current.onLost(opened.name);
        current.stop();
        finish();
      });
    };
  }, [opened, again]);

  // The frame: an office app's form, the messages, and a page that does not know the app yet.
  useEffect(() => {
    if (!opened) return;
    let over = false;
    let lateTimer: number | undefined;
    const inTime = () => { window.clearTimeout(lateTimer); lateTimer = undefined; setLate(false); };
    const post = (message: unknown) => { if (!over) frame.current?.contentWindow?.postMessage(message, opened.origin); };
    if (opened.kind === 'message' && opened.message && opened.file) {
      const file = opened.file;
      let mime = '';
      const mine = new Exchange(opened.message, {
        name: opened.name, type: opened.type, write: opened.write, get mime() { return mime.split(';')[0] || 'application/octet-stream'; },
      }, {
        post,
        read: async () => {
          const answer = await readOpened(file);
          mime = answer.mime;
          return answer;
        },
        write: (content, version, last) => writeOpened(file, content, version, last),
        revive: () => api.openAlive(opened.id).then(() => true, err => {
          if (err instanceof DriveError && err.status === 404) return false;
          throw err;
        }),
        close: () => { if (!over) void leave(); },
        ready: () => { if (!over) office.current?.has(); },
        state: (state, err) => {
          if (over) return;
          setSave({ state, error: err ? errorText(err) : '' });
          if (state === 'retrying') lateTimer ??= window.setTimeout(() => setLate(true), LATE_MS);
          else if (state !== 'saving') inTime();
        },
        failed: err => {
          if (over) return;
          office.current?.stop();
          setError(errorText(err));
        },
        later: (run, ms) => window.setTimeout(run, ms),
        forget: timer => window.clearTimeout(timer as number),
        now: () => Date.now(),
      });
      exchange.current?.stop(); // (of a frame whose app was never there)
      exchange.current = mine;
      // (Said when the app is ready; read now so it need not wait.)
      mine.start().catch(() => {});
    }
    const onMessage = (event: MessageEvent) => {
      const fromFrame = !!frame.current && event.source === frame.current.contentWindow;
      if (!fromFrame || event.origin !== opened.origin) return;
      if (opened.kind === 'message') { void exchange.current?.take(event.data); return; }
      if (opened.kind !== 'wopi') return;
      office.current?.heard();
      const said = readOfficeMessage(event, opened.origin, fromFrame);
      if (said === 'close') void leave();
      if (said === 'loaded' || said === 'gave_up') office.current?.take(said);
      if (said === 'ready') post(JSON.stringify({ MessageId: 'Host_PostmessageReady', SendTime: Date.now(), Values: {} }));
    };
    const onRefused = (event: SecurityPolicyViolationEvent) => {
      if (!['frame-src', 'form-action'].includes(event.effectiveDirective)) return;
      let refused = '';
      try { refused = new URL(event.blockedURI).origin; } catch { return; }
      if (refused === opened.origin && !loadAgainFor(opened.origin)) setError(t('errors.app_unreachable'));
    };
    window.addEventListener('message', onMessage);
    document.addEventListener('securitypolicyviolation', onRefused);
    const shown = frame.current;
    // (A new frame is empty first, and some browsers say that it has loaded that.)
    const onPage = () => { if (shown?.contentDocument?.URL !== 'about:blank') office.current?.loadedPage(); };
    shown?.addEventListener('load', onPage);
    if (opened.kind === 'wopi') form.current?.submit();
    else if (frame.current) frame.current.src = opened.url;
    return () => {
      over = true;
      shown?.removeEventListener('load', onPage);
      inTime();
      window.removeEventListener('message', onMessage);
      document.removeEventListener('securitypolicyviolation', onRefused);
    };
  }, [opened, leave, sent]);

  // Closing the tab while changes are not written yet asks first.
  useEffect(() => {
    const onClose = (event: BeforeUnloadEvent) => {
      if (exchange.current?.unsaved) { event.preventDefault(); event.returnValue = t('notSavedYet'); }
    };
    window.addEventListener('beforeunload', onClose);
    return () => window.removeEventListener('beforeunload', onClose);
  }, []);

  const downloadMine = () => {
    const content = exchange.current?.latest;
    if (!content) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content]));
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  };
  const frameName = opened ? `drive-open-${opened.id}-${sent}` : '';
  const stuck = save.state === 'changed' || save.state === 'failed';
  const status = opened && !opened.write ? t('viewOnly') : late && !stuck ? '' : saveText(save.state, '');
  return (
    <main className="editor">
      <div className="ebar">
        <button ref={back} type="button" className="ib" onClick={() => void leave()} disabled={leaving} aria-label={t('back')} title={t('back')}><ArrowLeft size={20} /></button>
        <h1 className="h" title={name}>{name}</h1>
        <span className="small muted estate" role="status">{status}</span>
        {opened && <span className="small muted eapp">{opened.app_name}</span>}
      </div>
      {out && !stuck && !closed && !error && (
        <div className="enote" role="alert">
          <span className="grow">{t('signedOut')}</span>
          {late && <button type="button" className="btn" onClick={downloadMine}>{t('downloadMine')}</button>}
          <SignInLink />
        </div>
      )}
      {late && !out && !stuck && !closed && !error && (
        <div className="enote" role="alert">
          <span className="grow">{t('notSavedYet')}</span>
          <button type="button" className="btn" onClick={downloadMine}>{t('downloadMine')}</button>
        </div>
      )}
      {(stuck || closed) && !error && (
        <div className="enote" role="alert">
          <span className="grow">{closed ? t('openEnded') : save.state === 'changed' ? t('changedElsewhere', { name }) : t('notSaved', { reason: save.error })}</span>
          {(stuck || save.state === 'retrying') && <button type="button" className="btn" onClick={downloadMine}>{t('downloadMine')}</button>}
          <button type="button" className="btn" onClick={again}>{t('openAgain')}</button>
        </div>
      )}
      {!opened && early && appName && !error && (
        <div className="enote" role="alert"><span className="grow">{t('appStarts', { app: appName })}</span></div>
      )}
      {opened && note && !out && !closed && !error && (
        <div className="enote" role="alert">
          <span className="grow">{t(note === 'starting' ? 'appStarts' : note === 'waiting' ? 'appWaits' : note === 'away' ? 'driveWasAway' : 'appGaveUp', { app: opened.app_name })}</span>
          {note !== 'waiting' && note !== 'starting' && <>
            <button type="button" className="btn" onClick={() => office.current?.openAgain()}>{t('openAgain')}</button>
            <button type="button" className="btn" onClick={() => setNote('')}>{t('close')}</button>
          </>}
        </div>
      )}
      {error ? (
        <div className="empty" role="alert"><p>{error}</p>
          <div className="appstate-actions">
            <button type="button" className="btn" onClick={() => void leave()}>{t('back')}</button>
            <button type="button" className="btn primary" onClick={again}>{t('retry')}</button>
          </div></div>
      ) : taken ? null : (
        <div className="eframe">
          <p className="muted" aria-hidden={opened ? true : undefined}>{opened ? t('openingIn', { app: opened.app_name }) : t('loading')}</p>
          {opened && <>
            {/* No sandbox: an app's printing, downloads and own windows need what it would take away. The app is its own
                address, so the browser already keeps it out of Drive's page. */}
            <iframe key={frameName} ref={frame} name={frameName} title={t('openedIn', { name, app: opened.app_name })}
              allow={`clipboard-read ${opened.origin}; clipboard-write ${opened.origin}; fullscreen ${opened.origin}`} />
            {opened.kind === 'wopi' && (
              <form ref={form} hidden method="post" target={frameName} action={opened.url}>
                <input type="hidden" name="access_token" value={opened.token ?? ''} />
                <input type="hidden" name="access_token_ttl" value={String(opened.token_ttl ?? 0)} />
              </form>
            )}
          </>}
        </div>
      )}
    </main>
  );
}
