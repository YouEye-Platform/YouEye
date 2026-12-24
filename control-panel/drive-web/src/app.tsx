import { Star } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, ownerOf, setCsrf, type Header, type Me, type Opener, type Openers } from './api';
import { setLanguage, t } from './i18n';
import { AppWindow, Clock, Grid3x3, HandHelping, House, Laptop, PlaceIcon, Trash2, Upload, Users, X } from './icons';
import { AppHeader, usePhoneShell } from './header';
import { PhoneBar, type PhonePlace } from './phone';
import { dashboardBase } from './shell-links';
import { applyTheme } from './theme';
import { showsDotNames } from './appfiles';
import { ConnectDialog } from './dialogs';
import { inLibrary, libraryFolders, placeName } from './places';
import { Meter } from './ui';
import { AppsView, BY_ME_URL, filesURL, FolderView, LibraryView, olderURL, TrashView, uploadFiles, WITH_ME_URL, type FileOpening, type Route } from './views';
import { SharedView } from './with-me';
import { CollectionView } from './results';
import { OlderView } from './older';
import { busy, cancelAll, clearFinished, retryFailed, setupUploads, subscribe, uploadJobs } from './upload';
import { codeText, errorText } from './errors';
import { choiceFor, editOf, editURL } from './openwith';
import { DefaultAppsDialog, OpenWithDialog } from './opendialogs';
import { EditorView } from './editor';
import { extension, usage } from './format';
import { driveShows } from './media';

/** Where a file lies: its folder, with it selected; one that is shared by itself lies in no folder but in Shared with me. */
export function whereOf(path: string, me: Me): Route {
  const [root, ...rest] = path.split('/').slice(1);
  if (rest.length < 3 && me.places.some(place => place.kind === 'with-me' && place.root === root)) return { view: 'with-me' };
  return { view: 'files', path: path.slice(0, path.lastIndexOf('/')), select: path.slice(path.lastIndexOf('/') + 1) };
}

export function routeOf(location: { pathname: string; search: string }, me: Me): Route {
  const path = location.pathname;
  // The Library was called Household, and Shared before that: the old addresses still open it.
  if (path === '/library' || path === '/household' || path === '/shared') return { view: 'library' };
  if (path === WITH_ME_URL) return { view: 'with-me' };
  if (path === BY_ME_URL) return { view: 'with-me', tab: 'by-me' };
  if (path === '/recent') return { view: 'recent' };
  if (path === '/starred') return { view: 'starred' };
  if (path === '/apps') return { view: 'apps' };
  if (path === '/trash') return { view: 'trash' };
  const edit = editOf(path, location.search);
  if (edit?.app) return { view: 'edit', ...edit };
  // Such an address without its app shows the file where it lies.
  if (edit) return whereOf(edit.path, me);
  for (const [top, view] of [['/files/', 'files'], ['/versions/', 'older']] as const) {
    if (!path.startsWith(top)) continue;
    const parts = path.slice(top.length).split('/').filter(Boolean).map(part => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    if (parts.length && !parts.some(part => part === '.' || part === '..')) {
      const target = `/${parts.join('/')}`;
      return view === 'files' ? { view, path: target } : { view, path: target, at: new URLSearchParams(location.search).get('at') ?? undefined };
    }
  }
  const home = me.places.find(place => place.kind === 'home');
  return home ? { view: 'files', path: `/${home.root}` } : { view: 'library' };
}

/** The page's title: Drive and the box's own name (Drive alone when the box has none). */
export function pageTitle(siteName: string | undefined) {
  return siteName ? `${t('drive')} – ${siteName}` : t('drive');
}

/** An office app may save a last time a moment after its page is closed: the folder is read again then. */
const SAVED_AFTER_MS = 5_000;

/** How often the header (the unread count, the person's look) is read again. */
const HEADER_REFRESH_MS = 60_000;

function urlOf(route: Route) {
  if (route.view === 'edit') return editURL(route.path, route.app);
  if (route.view === 'older') return olderURL(route.path, route.at);
  if (route.view === 'files') return filesURL(route.path);
  return route.view === 'with-me' ? (route.tab === 'by-me' ? BY_ME_URL : WITH_ME_URL) : `/${route.view}`;
}

/** The place a route is in: its top folder's root (files, now or as they were), else "". */
function rootOf(route: Route) {
  return route.view === 'files' || route.view === 'older' ? route.path.split('/')[1] : '';
}

function homeRouteOf(me: Me): Route {
  const home = me.places.find(place => place.kind === 'home');
  return home ? { view: 'files', path: `/${home.root}` } : { view: 'library' };
}

/** A link that opens its place in this page (a plain click), or as a link (a new tab, a copied address). */
function plainClick(event: React.MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** Shared with me, or something in it. */
function inWithMe(me: Me, route: Route) {
  const at = rootOf(route);
  return route.view === 'with-me' || !!at && me.places.some(place => place.kind === 'with-me' && place.root === at);
}

/**
 * Drive's places on a phone (the floating bar): Home · Shared with me · Library · Upload (the main action) · Recent ·
 * Apps, then YouEye's button (phone.tsx). Starred is a switch in Recent: an eighth button would be too narrow to tap.
 */
export function phonePlaces(me: Me, route: Route, go: (route: Route) => void, onUpload: () => void): PhonePlace[] {
  const home = me.places.find(place => place.kind === 'home');
  const at = rootOf(route);
  const homeRoute = homeRouteOf(me);
  // An app's folder (under the apps folder) belongs to Apps, like a Library folder to the Library.
  const inApps = route.view === 'apps' || (!!me.apps_root && at === me.apps_root);
  return [
    { key: 'home', label: t('home'), href: urlOf(homeRoute), icon: <House aria-hidden="true" />, active: !!home && at === home.root, onSelect: () => go(homeRoute) },
    { key: 'with-me', label: t('withMe'), href: WITH_ME_URL, icon: <HandHelping aria-hidden="true" />, active: inWithMe(me, route), onSelect: () => go({ view: 'with-me' }) },
    { key: 'library', label: t('library'), href: '/library', icon: <Users aria-hidden="true" />, active: route.view === 'library' || inLibrary(me, at), onSelect: () => go({ view: 'library' }) },
    { key: 'upload', label: t('upload'), icon: <Upload aria-hidden="true" />, primary: true, onSelect: onUpload },
    { key: 'recent', label: t('recent'), href: '/recent', icon: <Clock aria-hidden="true" />, active: route.view === 'recent' || route.view === 'starred', onSelect: () => go({ view: 'recent' }) },
    { key: 'apps', label: t('apps'), href: '/apps', icon: <Grid3x3 aria-hidden="true" />, active: inApps, onSelect: () => go({ view: 'apps' }) },
  ];
}

/**
 * Drive's sidebar on a desktop: Home, Shared with me, Recent, Starred, Apps, the Library with its folders under it,
 * then Trash; at its foot the space used and Connect your computer.
 */
export function Sidebar({ me, route, go, onConnect, onDefaults }: {
  me: Me; route: Route; go: (route: Route) => void; onConnect: () => void;
  /** Absent while no app opens files. */
  onDefaults?: () => void;
}) {
  const home = me.places.find(place => place.kind === 'home');
  const at = rootOf(route);
  const navLink = (target: Route, label: string, icon: React.ReactNode, on: boolean, key?: string) => (
    <a key={key} className={`nav${key ? ' in' : ''}${on ? ' on' : ''}`} href={urlOf(target)} aria-current={on ? 'page' : undefined}
      onClick={event => { if (!plainClick(event)) return; event.preventDefault(); go(target); }}>{icon}<span>{label}</span></a>
  );
  return (
    <aside className="dside" aria-label={t('drive')}>
      <nav>
        {home && navLink({ view: 'files', path: `/${home.root}` }, t('home'), <House size={18} aria-hidden="true" />, at === home.root)}
        {navLink({ view: 'with-me' }, t('withMe'), <HandHelping size={18} aria-hidden="true" />, inWithMe(me, route))}
        {navLink({ view: 'recent' }, t('recent'), <Clock size={18} aria-hidden="true" />, route.view === 'recent')}
        {navLink({ view: 'starred' }, t('starred'), <Star size={18} aria-hidden="true" />, route.view === 'starred')}
        {navLink({ view: 'apps' }, t('apps'), <Grid3x3 size={18} aria-hidden="true" />, route.view === 'apps' || (!!me.apps_root && at === me.apps_root))}
        {navLink({ view: 'library' }, t('library'), <Users size={18} aria-hidden="true" />, route.view === 'library')}
        {libraryFolders(me).map(place => navLink({ view: 'files', path: `/${place.root}` }, place.name, <PlaceIcon icon={place.icon} />, at === place.root, place.root))}
        <div className="side-gap" />
        {navLink({ view: 'trash' }, t('trash'), <Trash2 size={18} aria-hidden="true" />, route.view === 'trash')}
      </nav>
      <div className="dside-foot">
        {home?.used_bytes !== null && home?.used_bytes !== undefined && <>
          <div className="small">{usage(home.used_bytes, home.limit_bytes)}</div>
          <Meter used={home.used_bytes} limit={home.limit_bytes} />
        </>}
        {onDefaults && <button type="button" className="nav" onClick={onDefaults}><AppWindow size={18} aria-hidden="true" /><span>{t('defaultApps')}</span></button>}
        <button type="button" className="nav" onClick={onConnect}><Laptop size={18} aria-hidden="true" /><span>{t('connect')}</span></button>
      </div>
    </aside>
  );
}

/** How long the apps' answer of what they open is good while the page stays open, and while one of them was starting. */
const OPENERS_FRESH_MS = 60_000;
const OPENERS_STARTING_MS = 5_000;
/** How often it is asked again by itself then, each time after twice as long: an app may take a minute to start. */
const OPENERS_TRIES = 4;
/** How long the first click on a file waits for the apps' first answer; after it Drive opens the file its own way. */
const FIRST_ANSWER_MS = 1_500;

/** Which apps open files: read when Drive opens, and again on a look at a menu or a file once the answer is old. */
function useOpeners(ready: boolean) {
  const [openers, setOpeners] = useState<Openers | null>(null);
  const asked = useRef<{ at: number; answer: Promise<Openers | null> } | null>(null);
  const known = useRef<Openers | null>(null);
  const load = useCallback((): Promise<Openers | null> => {
    const fresh = known.current?.apps.some(app => !app.ready) || !known.current ? OPENERS_STARTING_MS : OPENERS_FRESH_MS;
    if (asked.current && Date.now() - asked.current.at < fresh) return asked.current.answer;
    const answer = api.openers().then(next => {
      known.current = next;
      setOpeners(next);
      return next;
    }, () => {
      // (For the next try below.)
      setOpeners(now => now && { ...now });
      return known.current;
    });
    asked.current = { at: Date.now(), answer };
    return answer;
  }, []);
  useEffect(() => { if (ready) void load(); }, [ready, load]);
  const tries = useRef(0);
  useEffect(() => {
    if (!openers) return;
    if (openers.apps.every(app => app.ready)) { tries.current = 0; return; }
    if (tries.current >= OPENERS_TRIES) return;
    const timer = window.setTimeout(() => { tries.current++; void load(); }, OPENERS_STARTING_MS * 2 ** tries.current);
    return () => window.clearTimeout(timer);
  }, [openers, load]);
  const setDefault = useCallback((type: string, app: string) => {
    if (!known.current) return;
    const defaults = { ...known.current.defaults };
    if (app) defaults[type] = app;
    else delete defaults[type];
    known.current = { ...known.current, defaults };
    setOpeners(known.current);
  }, []);
  /** What is known now, or the first answer when it comes soon: a click on a file must not hang on it. */
  const get = useCallback(async () => known.current
    ?? await Promise.race([load(), new Promise<null>(done => { window.setTimeout(() => done(null), FIRST_ANSWER_MS); })]), [load]);
  return { openers, load, get, setDefault };
}

interface Toast { key: number; text: string; action?: { label: string; run: () => void } }

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState('');
  const [route, setRoute] = useState<Route | null>(null);
  const [connect, setConnect] = useState(false);
  const [toastState, setToast] = useState<Toast | null>(null);
  const [tick, setTick] = useState(0);
  const [header, setHeader] = useState<Header | null>(null);
  const [unread, setUnread] = useState(0);
  const themeKey = useRef('');
  const [uploadPicker, setUploadPicker] = useState<HTMLInputElement | null>(null);
  // Whether the open folder takes files, as its listing said ('' or the code of why not).
  const [folderUploads, setFolderUploads] = useState<{ path: string; refusal: string } | null>(null);
  const takesUploads = useCallback((path: string, refusal: string) => setFolderUploads({ path, refusal }), []);
  const phone = usePhoneShell();
  const jobs = useSyncExternalStore(subscribe, uploadJobs);
  const { openers, load: loadOpeners, get: getOpeners, setDefault } = useOpeners(!!me);
  const [asking, setAsking] = useState<{ full: string; name: string; apps: Opener[]; own: () => void } | null>(null);
  const [defaults, setDefaults] = useState(false);

  // The header as the dashboard has it: the look is put on only when it changed (a look picked in the menu a moment ago
  // is not undone by the minute's refresh, which may still hold the one before).
  const takeHeader = useCallback((next: Header | null) => {
    if (next) {
      setHeader(next);
      setUnread(next.unread);
    }
    const key = JSON.stringify(next?.theme ?? null);
    if (key !== themeKey.current) {
      themeKey.current = key;
      applyTheme(next?.theme ?? null);
    }
  }, []);

  const loadMe = useCallback(async () => {
    try {
      const answer = await api.me();
      setLanguage(answer.language);
      setCsrf(answer.csrf);
      setupUploads({ csrf: answer.csrf, maxPiece: answer.max_piece, onLanded: () => setTick(value => value + 1) });
      setMe(answer);
      takeHeader(answer.header ?? null);
      setRoute(current => {
        if (current) return current;
        const first = routeOf(window.location, answer);
        if (first.view === 'library' && window.location.pathname !== '/library') window.history.replaceState(null, '', '/library');
        return first;
      });
    } catch (err) {
      setFailed(errorText(err));
    }
  }, [takeHeader]);
  useEffect(() => { void loadMe(); }, [loadMe]);
  // The header each minute: the unread count, and the look when the person changed it elsewhere.
  useEffect(() => {
    if (!me) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void api.header().then(answer => { if (answer.header) takeHeader(answer.header); }, () => {});
    }, HEADER_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [me, takeHeader]);
  // Space used changes with uploads and deletes: the numbers are read again now and then.
  useEffect(() => {
    if (!tick) return;
    const timer = setTimeout(() => { void api.me(true).then(setMe, () => {}); }, 1500);
    return () => clearTimeout(timer);
  }, [tick]);

  useEffect(() => {
    if (!me) return;
    const onPop = () => setRoute(routeOf(window.location, me));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [me]);
  const siteName = me?.site_name;
  const openName = route?.view === 'edit' ? route.path.slice(route.path.lastIndexOf('/') + 1) : '';
  useEffect(() => {
    if (me) document.title = openName ? `${openName} – ${pageTitle(siteName)}` : pageTitle(siteName);
  }, [me, siteName, openName]);
  useEffect(() => {
    const onLeave = (event: BeforeUnloadEvent) => {
      if (busy()) { event.preventDefault(); event.returnValue = t('uploadLeave'); }
    };
    window.addEventListener('beforeunload', onLeave);
    return () => window.removeEventListener('beforeunload', onLeave);
  }, []);

  const go = useCallback((next: Route, instead = false) => {
    const url = urlOf(next);
    const here = window.location.pathname + window.location.search;
    setRoute(next);
    if (instead) return window.history.replaceState(null, '', url);
    // A file open in an app remembers the page it was opened from.
    if (url !== here) window.history.pushState(next.view === 'edit' ? { from: here } : null, '', url);
    window.scrollTo(0, 0);
  }, []);
  const openIn = useCallback((full: string, app: string) => go({ view: 'edit', path: full, app }), [go]);
  const clicks = useRef(0);
  const openOwn = useCallback(async (full: string, name: string, own: () => void) => {
    const click = ++clicks.current;
    const here = window.location.href;
    const now = await getOpeners();
    // (Another file was clicked, or another page opened, while this one waited.)
    if (click !== clicks.current || here !== window.location.href) return;
    const choice = choiceFor(now, name);
    if (choice.by === 'app') openIn(full, choice.app);
    else if (choice.by === 'ask') setAsking({ full, name, apps: choice.apps, own });
    else own();
  }, [getOpeners, openIn]);
  // Back from a file open in an app: to the page it was opened from, else to where the file lies. Not the browser's
  // Back: what the app did in its frame can be in the browser's history too.
  const leaveFile = useCallback((path: string) => {
    if (!me) return;
    const from = (window.history.state as { from?: unknown } | null)?.from;
    const where = whereOf(path, me);
    window.history.replaceState(null, '', typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') && !from.startsWith('/edit/')
      ? from : urlOf(where));
    const next = routeOf(window.location, me);
    setRoute(next.view === 'files' && where.view === 'files' && next.path === where.path ? where : next);
  }, [me]);
  const toast = useCallback((text: string, action?: Toast['action']) => setToast({ key: Date.now(), text, action }), []);
  useEffect(() => {
    if (!toastState) return;
    const timer = setTimeout(() => setToast(null), toastState.action ? 8000 : 5000);
    return () => clearTimeout(timer);
  }, [toastState]);

  if (failed) {
    return <div className="center"><p>{t('loadFailed')}</p><p className="muted">{failed}</p>
      <button type="button" className="btn" onClick={() => { setFailed(''); void loadMe(); }}>{t('retry')}</button></div>;
  }
  if (!me || !route) return <div className="center muted" aria-busy="true">{t('loading')}</div>;

  const home = me.places.find(place => place.kind === 'home');
  const at = rootOf(route);
  const files: FileOpening = {
    openers, openIn, look: () => void loadOpeners(),
    // What Drive shows itself is not held up while the apps haven't answered yet: music may only start with the click.
    open: (full, name, own) => { if (!openers && driveShows(name)) own(); else void openOwn(full, name, own); },
    onDefaults: openers?.apps.length ? () => { void loadOpeners(); setDefaults(true); } : undefined,
  };
  const props = { me, phone, go, toast, tick, files, onChanged: () => setTick(value => value + 1), onConnect: () => setConnect(true) };
  const homeMissing = !home || !home.mounted;
  const noHome = t(home?.unavailable ? 'errors.storage_missing' : 'noHome');

  const editing = route.view === 'edit';
  let view;
  if (route.view === 'edit') {
    view = <EditorView key={`${route.path}?${route.app}`} path={route.path} app={route.app} phone={phone} onLeave={() => leaveFile(route.path)}
      onSaved={() => { setTick(value => value + 1); setTimeout(() => setTick(value => value + 1), SAVED_AFTER_MS); }}
      onLost={name => toast(t('lostChanges', { name }))} />;
  } else if (route.view === 'files') {
    view = route.path === `/${home?.root}` && homeMissing
      ? <main className="dmain"><p className="muted pad">{noHome}</p></main>
      : <FolderView key={route.path} {...props} path={route.path} select={route.select} onUploads={takesUploads} />;
  } else if (route.view === 'older') view = <OlderView key={route.path} {...props} path={route.path} at={route.at} />;
  else if (route.view === 'with-me') view = <SharedView {...props} tab={route.tab ?? 'with-me'} />;
  else if (route.view === 'library') view = <LibraryView {...props} />;
  else if (route.view === 'recent' || route.view === 'starred') view = <CollectionView {...props} kind={route.view} />;
  else if (route.view === 'apps') view = <AppsView {...props} />;
  else view = <TrashView {...props} />;

  const inHome = route.view === 'files' && at === home?.root;
  const active = jobs.filter(job => job.state !== 'cancelled');
  const running = active.filter(job => job.state === 'waiting' || job.state === 'sending' || job.state === 'retrying');
  const failedJobs = active.filter(job => job.state === 'failed');
  const done = active.filter(job => job.state === 'done');
  const total = active.reduce((sum, job) => sum + job.file.size, 0);
  const sent = active.reduce((sum, job) => sum + (job.state === 'done' ? job.file.size : job.sent), 0);

  // The phone bar's Upload: into the open folder, else into Home. A folder that takes no files says so: a file meant for
  // it must not land in Home.
  const refusal = route.view === 'files' && folderUploads?.path === route.path ? folderUploads.refusal : '';
  const openPlace = me.places.find(place => place.root === at);
  const uploadTarget = route.view === 'files' && !(inHome && homeMissing)
    ? { dir: route.path, name: route.path.split('/').length > 2 ? route.path.slice(route.path.lastIndexOf('/') + 1) : placeName(openPlace?.kind, openPlace?.name ?? '') }
    : home && !homeMissing ? { dir: `/${home.root}`, name: t('home') } : null;
  const homeRoute = homeRouteOf(me);
  const places = phonePlaces(me, route, go, () => {
    // (What is shown is as it was: a file put here would not show.)
    if (route.view === 'older') toast(t('olderNoUpload'));
    else if (refusal) toast(codeText(refusal));
    else if (uploadTarget) uploadPicker?.click();
    else toast(noHome);
  });
  const base = dashboardBase(me.dashboard);
  const personName = header?.user.name || me.person.name || me.person.username;
  const you = { base, siteName: me.site_name, name: personName, avatarUrl: header?.user.avatar_url, isAdmin: me.person.admin, unread };

  return (
    <>
      {!(editing && phone) && <AppHeader {...you} homeHref={urlOf(homeRoute)} onUnread={setUnread} onHome={() => go(homeRoute)} />}
      <input ref={setUploadPicker} type="file" multiple hidden
        onChange={event => { if (uploadTarget) uploadFiles(event.target.files, uploadTarget.dir, uploadTarget.name, toast, { dots: showsDotNames(me, uploadTarget.dir) }); event.target.value = ''; }} />
      {editing ? view : <div className="drive">
        {!phone && <Sidebar me={me} route={route} go={go} onConnect={() => setConnect(true)} onDefaults={files.onDefaults} />}
        <div className="dcol">{view}</div>
      </div>}
      {!editing && <PhoneBar places={places} {...you} />}
      <div className="toasts" aria-live="polite">
        {!!active.length && (
          <div className="toast">
            <div className="grow">
              <div>{running.length
                ? (jobs.find(job => job.state === 'retrying') ? t('uploadWaiting')
                  : active.length === 1 ? t('uploadingOne', { name: active[0].file.name })
                    : t('uploadingMany', { count: active.length, done: Math.min(done.length + failedJobs.length + 1, active.length), folder: running[0].dirName }))
                : failedJobs.length ? t('uploadFailed', { name: failedJobs[0].file.name, reason: codeText(failedJobs[0].error ?? 'other', failedJobs[0].dir) })
                  : done.length === 1 ? done[0].replace ? t('replacedOne', { name: done[0].dirName }) : t('uploadedOne', { name: done[0].file.name }) : t('uploadedMany', { count: done.length })}</div>
              {!!running.length && <div className="meter"><i style={{ width: `${total ? (sent / total) * 100 : 0}%` }} /></div>}
            </div>
            {running.length ? <button type="button" className="btn ghost" onClick={cancelAll}>{t('cancel')}</button>
              : <>
                {!!failedJobs.length && <button type="button" className="btn ghost" onClick={retryFailed}>{t('retry')}</button>}
                <button type="button" className="ib" aria-label={t('close')} onClick={clearFinished}><X size={16} /></button>
              </>}
          </div>
        )}
        {toastState && (
          <div className="toast" key={toastState.key} role="status">
            <div className="grow">{toastState.text}</div>
            {toastState.action && <button type="button" className="btn ghost" onClick={() => { const run = toastState.action!.run; setToast(null); run(); }}>{toastState.action.label}</button>}
            <button type="button" className="ib" aria-label={t('close')} onClick={() => setToast(null)}><X size={16} /></button>
          </div>
        )}
      </div>
      {connect && <ConnectDialog me={me} onClose={() => setConnect(false)} />}
      {defaults && openers && <DefaultAppsDialog openers={openers} onChanged={setDefault} onClose={() => setDefaults(false)} />}
      {asking && <OpenWithDialog name={asking.name} apps={asking.apps} onClose={() => setAsking(null)} onPick={(app, always) => {
        const { full, name, own } = asking;
        const type = extension(name);
        setAsking(null);
        // (Kept for the next time; the file opens now either way.)
        if (always) api.openDefault(type, app).then(() => setDefault(type, app), err => toast(errorText(err)));
        if (app) openIn(full, app);
        else own();
      }} />}
    </>
  );
}
