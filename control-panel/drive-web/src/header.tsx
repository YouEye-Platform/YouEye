/**
 * Drive's header: the native apps' header (YouEye-Canvas's `AppHeader`), the same on the dashboard, in Settings and in
 * every native app. Drive's icon and name at the top left (to Drive's Home), an optional centre, and Home (the
 * dashboard), the app drawer (Ctrl/Cmd+K), the bell and the account menu at the right. The drawer, All apps, the
 * notification list and the account menu are the dashboard's own pages in sandboxed full-window frames; Drive owns only
 * the buttons. The frames load only while the buttons show (`useHeaderShown`): on a phone and in the installed app
 * the phone's shell (phone.tsx) stands in for them.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api';
import { t } from './i18n';
import { Bell, House } from './icons';
import {
  FRAME_SANDBOX, PHONE_SHELL_MEDIA, accountFrameSrc, anchorOf, badgeText, dashboardOrigin, initialsOf, isDrawerSearchShortcut,
  overlayFrameSrc, readAccountMessage, readOverlayMessage, type OverlayKind,
} from './shell-links';
import { applyThemeMode, resolvedMode } from './theme';

/** Whether a query matches now, kept up to date. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(listener => {
    const list = window.matchMedia(query);
    list.addEventListener('change', listener);
    return () => list.removeEventListener('change', listener);
  }, () => window.matchMedia(query).matches, () => false);
}

/** The phone's shell: a narrow window or the installed app. */
export function usePhoneShell(): boolean {
  return useMedia(PHONE_SHELL_MEDIA);
}

/** Whether the header's buttons show (not in the phone's shell). */
export function useHeaderShown(): boolean {
  return !usePhoneShell();
}

/** A look picked in the account menu: on at once, and Drive's copy of the header dropped so a reload keeps it. */
export function pickLook(mode: Parameters<typeof applyThemeMode>[0]) {
  applyThemeMode(mode);
  void api.forgetHeader().catch(() => {});
}

/** Drive signs out its own way: its sign-out ends the session and says where to go next. */
export async function signOutOfDrive() {
  try {
    const { redirect } = await api.signOut();
    window.location.assign(redirect || '/');
  } catch {
    window.location.assign('/');
  }
}

/** Loads a frame ahead after the first paint (when the browser is idle), so it opens at once. */
function useWarmAfterPaint(enabled: boolean, warm: () => void, timeout = 1200) {
  useEffect(() => {
    if (!enabled) return;
    const idle = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idle.requestIdleCallback) {
      const handle = idle.requestIdleCallback(warm, { timeout });
      return () => idle.cancelIdleCallback?.(handle);
    }
    const handle = window.setTimeout(warm, 600);
    return () => window.clearTimeout(handle);
  }, [enabled, warm, timeout]);
}

function OverlayFrame({ kind, frameRef, active, preload, base, origin, mode, focus, title }: {
  kind: OverlayKind;
  frameRef: MutableRefObject<HTMLIFrameElement | null>;
  active: boolean;
  preload: boolean;
  base: string;
  origin: string;
  mode: 'light' | 'dark';
  /** Opened with Ctrl+K / Cmd+K: the drawer puts the cursor in its search. */
  focus?: 'search';
  title: string;
}) {
  const [mounted, setMounted] = useState(active || preload);
  const [loaded, setLoaded] = useState(false);
  const src = useMemo(() => overlayFrameSrc(base, kind, mode), [base, kind, mode]);

  useEffect(() => { if (active || preload) setMounted(true); }, [active, preload]);
  useEffect(() => { setLoaded(false); }, [src]);

  const postVisibility = useCallback(() => {
    if (!src || !origin) return;
    frameRef.current?.contentWindow?.postMessage(
      { type: 'youeye:overlay-visibility', kind, open: active, ...(active && focus ? { focus } : {}) }, origin);
  }, [active, focus, frameRef, kind, src, origin]);

  useEffect(() => { if (mounted && loaded) postVisibility(); }, [loaded, mounted, postVisibility]);

  if (!mounted || !src) return null;
  const shown = active && loaded;
  return createPortal(
    <iframe ref={frameRef} src={src} title={title} sandbox={FRAME_SANDBOX} allow="clipboard-read; clipboard-write"
      className={`ye-frame${shown ? ' on' : ''}`} style={{ colorScheme: mode }} aria-hidden={!shown} tabIndex={shown ? 0 : -1}
      onLoad={() => { setLoaded(true); window.setTimeout(postVisibility, 0); }} />,
    document.body,
  );
}

function DotsIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" width={16} height={16} aria-hidden="true">
      {[4, 12, 20].map(cy => [4, 12, 20].map(cx => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />))}
    </svg>
  );
}

/** Home: the dashboard, named by the box's own name (Home when it has none). */
export function HomeButton({ base, siteName }: { base: string; siteName?: string }) {
  const label = siteName || t('shell.home');
  return <a className="ye-hb" href={base ? `${base}/` : '/'} title={label} aria-label={label}><House size={16} aria-hidden="true" /></a>;
}

/** The app drawer and All apps: the dashboard's, in two frames; Ctrl+K (Cmd+K on a Mac) opens the drawer's search. */
export function AppDrawer({ base }: { base: string }) {
  const [overlay, setOverlay] = useState<'drawer' | 'launcher' | null>(null);
  const [prewarm, setPrewarm] = useState(false);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [focusSearch, setFocusSearch] = useState(false);
  const shown = useHeaderShown();
  const drawerFrame = useRef<HTMLIFrameElement | null>(null);
  const launcherFrame = useRef<HTMLIFrameElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const origin = useMemo(() => dashboardOrigin(base), [base]);

  const warm = useCallback(() => {
    if (!base || !shown) return;
    setMode(resolvedMode());
    setPrewarm(true);
  }, [base, shown]);
  useWarmAfterPaint(!!base && shown, warm);

  // An open takes the page's look even where the button is hidden (Ctrl+K in the installed app).
  const open = useCallback((kind: 'drawer' | 'launcher', search = false) => {
    setMode(resolvedMode());
    warm();
    setFocusSearch(search);
    setOverlay(kind);
  }, [warm]);
  const close = useCallback(() => {
    setOverlay(null);
    button.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!base) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isDrawerSearchShortcut(event, navigator.platform || navigator.userAgent)) return;
      event.preventDefault();
      open('drawer', true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [base, open]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const own = [drawerFrame.current, launcherFrame.current].some(frame => !!frame && event.source === frame.contentWindow);
      const message = readOverlayMessage(event, origin, own);
      if (!message) return;
      if (message.kind === 'close') close();
      if (message.kind === 'open-launcher') open('launcher');
      // Ctrl+K / Cmd+K pressed inside an overlay (the keys reach the overlay, not this page).
      if (message.kind === 'open-drawer') open('drawer', true);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin, open, close]);

  useEffect(() => {
    if (!overlay) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overlay, close]);

  return (
    <>
      <button ref={button} type="button" className="ye-hb" aria-label={t('shell.drawer')} title={t('shell.drawer')} disabled={!base}
        aria-keyshortcuts="Control+K Meta+K" onFocus={warm} onPointerEnter={warm} onClick={() => open('drawer')}>
        <DotsIcon />
      </button>
      <OverlayFrame kind="drawer" frameRef={drawerFrame} active={overlay === 'drawer'} focus={focusSearch ? 'search' : undefined}
        preload={prewarm} base={base} origin={origin} mode={mode} title={t('shell.drawerFrame')} />
      <OverlayFrame kind="launcher" frameRef={launcherFrame} active={overlay === 'launcher'} preload={prewarm} base={base}
        origin={origin} mode={mode} title={t('shell.launcherFrame')} />
    </>
  );
}

/** The bell: the unread count, and the dashboard's notification list in a frame. */
export function NotificationBell({ base, count, onCount }: { base: string; count: number; onCount: (count: number) => void }) {
  const [open, setOpen] = useState(false);
  const [prewarm, setPrewarm] = useState(false);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const shown = useHeaderShown();
  const frame = useRef<HTMLIFrameElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const origin = useMemo(() => dashboardOrigin(base), [base]);

  const warm = useCallback(() => {
    if (!base || !shown) return;
    setMode(resolvedMode());
    setPrewarm(true);
  }, [base, shown]);
  useWarmAfterPaint(!!base && shown, warm);

  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = readOverlayMessage(event, origin, !!frame.current && event.source === frame.current.contentWindow);
      if (message?.kind === 'close') close();
      if (message?.kind === 'unread') onCount(message.count);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin, close, onCount]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, close]);

  return (
    <>
      <button ref={button} type="button" className="ye-hb" aria-label={t('shell.notifications')} title={t('shell.notifications')}
        disabled={!base} onFocus={warm} onPointerEnter={warm} onClick={() => { if (!open) warm(); setOpen(!open); }}>
        <Bell size={16} aria-hidden="true" />
        {count > 0 && <span className="ye-badge">{badgeText(count)}</span>}
      </button>
      <OverlayFrame kind="notifications" frameRef={frame} active={open} preload={prewarm} base={base} origin={origin} mode={mode}
        title={t('shell.notifications')} />
    </>
  );
}

/** The picture (initials until it loads, or when there is none). */
export function Avatar({ name, url, className }: { name: string; url?: string | null; className: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className={className}>
      <span aria-hidden="true" className="ye-initials">{initialsOf(name)}</span>
      {url && failed !== url && <img src={url} alt="" onError={() => setFailed(url)} />}
    </span>
  );
}

/** How long an opened menu waits for the frame's answer before Drive's own short menu shows. */
export const ANSWER_WAIT_MS = 4000;

/**
 * What the account menu shows when the dashboard's menu does not answer (a dashboard too old to have it, a sign-in that
 * ended there, no network): a line that says so, Home and Sign out of Drive. With `at`, a panel under the picture with a
 * cover that closes it; without, the body of the phone's sheet.
 */
export function AccountFallback({ base, siteName, at, onClose }: {
  base: string;
  siteName?: string;
  at?: { top: number; right: number } | null;
  onClose?: () => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (at) box.current?.querySelector<HTMLElement>('a, button')?.focus({ preventScroll: true });
  }, [at]);
  const body = (
    <div ref={box} data-account-fallback={at ? 'panel' : 'sheet'} className={`ye-fallback${at ? '' : ' sheet'}`}>
      <p role="status" className="muted">{t('shell.accountUnavailable')}</p>
      {base && <a className="ye-fb-row" href={`${base}/`}>{siteName || t('shell.home')}</a>}
      <button type="button" className="ye-fb-row" onClick={() => void signOutOfDrive()}>{t('shell.signOut')}</button>
    </div>
  );
  if (!at) return body;
  return createPortal(
    <>
      <button type="button" tabIndex={-1} aria-hidden="true" className="ye-cover" onClick={onClose} />
      <div role="dialog" aria-label={t('shell.you')} className="ye-fb-panel" style={{ top: at.top, right: at.right }}>{body}</div>
    </>,
    document.body,
  );
}

/**
 * The account menu: the picture here, the menu the dashboard's (`/embed/account?surface=panel&app=drive`), in a
 * transparent full-window frame that draws its panel under the picture. The frame shows only once the menu says it is
 * ready, never on its load alone; no answer within a few seconds: Drive's own short menu for that open, and a fresh
 * frame for the next.
 */
export function UserMenu({ base, siteName, name, avatarUrl }: { base: string; siteName?: string; name: string; avatarUrl?: string | null }) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [open, setOpen] = useState(false);
  const [preload, setPreload] = useState(false);
  const [readyId, setReadyId] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState(0);
  const [waitedOut, setWaitedOut] = useState(0);
  const [fallbackAt, setFallbackAt] = useState<{ top: number; right: number } | null>(null);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [frameMode, setFrameMode] = useState<'light' | 'dark' | null>(null);
  const headerShown = useHeaderShown();
  const origin = useMemo(() => dashboardOrigin(base), [base]);
  const src = useMemo(() => (frameMode ? accountFrameSrc(base, 'panel', frameMode) : ''), [base, frameMode]);

  const frameId = src ? `${src}#${attempt}` : '';
  const ready = !!frameId && readyId === frameId;
  const gaveUp = waitedOut === opened;
  const shown = open && ready && !gaveUp;
  const unavailable = open && gaveUp;
  const waiting = open && !shown && !unavailable;

  const warm = useCallback(() => {
    if (!base) return;
    const now = resolvedMode();
    setMode(now);
    setFrameMode(loadedWith => loadedWith ?? now);
    setPreload(true);
  }, [base]);
  useWarmAfterPaint(!!base && headerShown, warm, 1500);

  const post = useCallback((message: unknown) => {
    if (origin) frame.current?.contentWindow?.postMessage(message, origin);
  }, [origin]);
  const tellFrame = useCallback(() => {
    const rect = anchorOf(trigger.current);
    if (rect) post({ type: 'youeye:account-anchor', rect });
    post({ type: 'youeye:overlay-visibility', kind: 'account', open: shown });
  }, [shown, post]);

  useEffect(() => { if (ready) tellFrame(); }, [ready, tellFrame]);
  useEffect(() => { if (shown) frame.current?.focus({ preventScroll: true }); }, [shown]);
  useEffect(() => {
    if (!open || ready) return;
    const handle = window.setTimeout(() => { setWaitedOut(opened); setAttempt(count => count + 1); }, ANSWER_WAIT_MS);
    return () => window.clearTimeout(handle);
  }, [open, ready, opened]);
  // Waiting, nothing is drawn: a click or the focus anywhere but the picture means the person moved on.
  useEffect(() => {
    if (!waiting) return;
    const away = (event: Event) => { if (!trigger.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('focusin', away, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('focusin', away, true);
    };
  }, [waiting]);

  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = readAccountMessage(event, origin, !!frame.current && event.source === frame.current.contentWindow);
      if (!message) return;
      if (message.kind === 'ready') { setReadyId(frameId); tellFrame(); }
      // A hidden menu can't be used: anything else it says now is not the person's.
      if (!shown) return;
      if (message.kind === 'close') close();
      if (message.kind === 'theme') { pickLook(message.mode); setMode(resolvedMode()); }
      if (message.kind === 'sign-out') void signOutOfDrive();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin, frameId, shown, tellFrame, close]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const onResize = () => tellFrame();
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [open, close, tellFrame]);

  return (
    <>
      <button ref={trigger} type="button" className={`ye-hb${open ? ' on' : ''}`} aria-label={t('shell.you')} title={t('shell.you')}
        aria-haspopup="dialog" aria-expanded={open} disabled={!base} onPointerEnter={warm} onFocus={warm}
        onClick={() => {
          warm();
          if (!open) {
            const rect = anchorOf(trigger.current);
            setFallbackAt(rect ? { top: rect.bottom + 8, right: Math.max(8, window.innerWidth - rect.right) } : { top: 56, right: 8 });
            setOpened(count => count + 1);
          }
          setOpen(!open);
        }}>
        <Avatar name={name} url={avatarUrl} className="ye-avatar" />
      </button>
      {(open || preload) && src && createPortal(
        <iframe ref={frame} key={frameId} src={src} title={t('shell.you')} sandbox={FRAME_SANDBOX} aria-hidden={!shown}
          inert={!shown} tabIndex={shown ? 0 : -1} className={`ye-frame${shown ? ' on' : ''}`}
          style={{ colorScheme: mode, visibility: shown ? 'visible' : 'hidden' }} />,
        document.body,
      )}
      {unavailable && <AccountFallback base={base} siteName={siteName} at={fallbackAt} onClose={close} />}
    </>
  );
}

/** The header: Drive at the left (to Drive's Home), the centre, and the dashboard's buttons at the right. */
export function AppHeader({ base, siteName, name, avatarUrl, unread, onUnread, homeHref, onHome, children }: {
  base: string;
  /** Drive's Home (the brand's link): its address, and the move there without a reload. */
  homeHref: string;
  onHome: () => void;
  siteName?: string;
  name: string;
  avatarUrl?: string | null;
  unread: number;
  onUnread: (count: number) => void;
  children?: ReactNode;
}) {
  return (
    <header className="ye-top">
      <a className="ye-app-title" href={homeHref} title={t('drive')} onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onHome();
      }}>
        <img src="/icons/drive.svg" alt="" width={24} height={24} />
        <span>{t('drive')}</span>
      </a>
      <div className="ye-top-c">{children}</div>
      <div className="ye-top-a">
        <HomeButton base={base} siteName={siteName} />
        <AppDrawer base={base} />
        <NotificationBell base={base} count={unread} onCount={onUnread} />
        <UserMenu base={base} siteName={siteName} name={name} avatarUrl={avatarUrl} />
      </div>
    </header>
  );
}
