/**
 * Drive on a phone (and in the installed app): the native apps' phone shell (YouEye-Canvas's `PhoneBar`,
 * `YouEyeButton` and `BottomSheet`). A rounded bar floats above the page with Drive's places, icons only — Home, Shared
 * with me, Library, Upload (Drive's main action, a filled circle), Recent, Apps — and YouEye's one button, your
 * picture, with a dot when something waits. It opens YouEye's sheet, whose body is the dashboard's own account menu
 * (`/embed/account?surface=sheet&app=drive`); its Apps opens the dashboard's app list in a full-height sheet.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { t } from './i18n';
import { X } from './icons';
import { AccountFallback, ANSWER_WAIT_MS, Avatar, pickLook, signOutOfDrive } from './header';
import { FRAME_SANDBOX, accountFrameSrc, dashboardOrigin, readAccountMessage, readSheetMessage, sheetFrameSrc } from './shell-links';
import { resolvedMode } from './theme';

/** The sheet's body until the frame tells its height. */
const FIRST_HEIGHT = 560;

/**
 * The phone's sheet for bounded tasks, as on the dashboard: it floats above the page's bottom edge with rounded
 * corners. One scrolling area, the title and Close always in view, Escape and the backdrop close it, the focus goes to
 * the sheet and back to the opener afterwards. `flush` hands the whole body to one child (the app list's frame).
 */
export function BottomSheet({ open, onClose, title, tall = false, flush = false, children }: {
  open: boolean;
  onClose: () => void;
  title: string;
  tall?: boolean;
  flush?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onCloseRef.current(); };
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      opener?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="ye-shell ye-sheet-layer">
      <button type="button" tabIndex={-1} aria-label={t('shell.close')} className="ye-sheet-scrim" onClick={onClose} />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={`ye-sheet${tall ? ' tall' : ''}`}>
        <div aria-hidden="true" className="ye-sheet-grab" />
        <div className="ye-sheet-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="ye-sheet-close" aria-label={t('shell.close')} onClick={onClose}><X size={20} aria-hidden="true" /></button>
        </div>
        <div className={flush ? 'ye-sheet-flush' : 'ye-sheet-body'}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/** YouEye's one button: your picture and YouEye's sheet (the dashboard's account menu), and the app list's sheet. */
export function YouEyeButton({ base, siteName, name, avatarUrl, isAdmin, unread }: {
  base: string;
  siteName?: string;
  name: string;
  avatarUrl?: string | null;
  isAdmin: boolean;
  unread: number;
}) {
  const [open, setOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [appsFrame, setAppsFrame] = useState<'drawer' | 'launcher'>('drawer');
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [sheetMode, setSheetMode] = useState<'light' | 'dark'>('light');
  // The count the sheet's list last told, kept while the page's own count it answered is still this one.
  const [told, setTold] = useState<{ from: number; count: number } | null>(null);
  const count = told && told.from === unread ? told.count : unread;
  const [height, setHeight] = useState<number | null>(null);
  const [opened, setOpened] = useState(0);
  const [waitedOut, setWaitedOut] = useState(0);
  const unavailable = open && waitedOut === opened;
  const frameShown = height !== null && !unavailable;
  const accountFrame = useRef<HTMLIFrameElement | null>(null);
  const appsFrameRef = useRef<HTMLIFrameElement | null>(null);
  const origin = useMemo(() => dashboardOrigin(base), [base]);

  const openApps = useCallback(() => {
    setOpen(false);
    setAppsFrame('drawer');
    setAppsOpen(true);
  }, []);

  useEffect(() => {
    if (!open || height !== null) return;
    const handle = window.setTimeout(() => setWaitedOut(opened), ANSWER_WAIT_MS);
    return () => window.clearTimeout(handle);
  }, [open, height, opened]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const account = readAccountMessage(event, origin, !!accountFrame.current && event.source === accountFrame.current.contentWindow);
      if (account) {
        if (account.kind === 'resize') setHeight(account.height);
        if (account.kind === 'unread') setTold({ from: unread, count: account.count });
        // A closed or hidden sheet can't be used: anything else it says now is not the person's.
        if (!open || unavailable) return;
        if (account.kind === 'close') setOpen(false);
        if (account.kind === 'open-apps') openApps();
        if (account.kind === 'theme') { pickLook(account.mode); setMode(resolvedMode()); }
        if (account.kind === 'sign-out') void signOutOfDrive();
        return;
      }
      const message = readSheetMessage(event, origin, !!appsFrameRef.current && event.source === appsFrameRef.current.contentWindow, appsOpen);
      if (message?.kind === 'close') setAppsOpen(false);
      if (message?.kind === 'open-launcher') { setOpen(false); setAppsFrame('launcher'); setAppsOpen(true); }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin, open, appsOpen, unavailable, openApps, unread]);

  const accountSrc = useMemo(() => (open ? accountFrameSrc(base, 'sheet', sheetMode) : ''), [base, sheetMode, open]);
  const appsSrc = sheetFrameSrc(base, appsFrame, { mode, isAdmin });

  return (
    <>
      <button type="button" className="ye-slot" aria-haspopup="dialog" aria-expanded={open} title={t('shell.you')}
        aria-label={count > 0 ? t('shell.youWithUnread', { count }) : t('shell.you')}
        onClick={() => {
          setMode(resolvedMode());
          setSheetMode(resolvedMode());
          setHeight(null);
          setOpened(n => n + 1);
          setOpen(true);
        }}>
        <span className="ye-you">
          <Avatar name={name} url={avatarUrl} className="ye-you-pic" />
          {count > 0 && <span aria-hidden="true" className="ye-dot" />}
        </span>
      </button>

      <BottomSheet open={open} onClose={() => setOpen(false)} title={t('shell.you')}>
        {accountSrc && (
          <iframe ref={accountFrame} title={t('shell.you')} src={accountSrc} sandbox={FRAME_SANDBOX} allow="clipboard-read; clipboard-write"
            aria-hidden={!frameShown} className="ye-sheet-frame"
            style={{ colorScheme: mode, height: unavailable ? 0 : (height ?? FIRST_HEIGHT), opacity: frameShown ? 1 : 0, visibility: frameShown ? 'visible' : 'hidden' }} />
        )}
        {(!accountSrc || unavailable) && <AccountFallback base={base} siteName={siteName} />}
      </BottomSheet>

      <BottomSheet open={appsOpen} onClose={() => setAppsOpen(false)} title={t('shell.apps')} tall flush>
        {appsSrc ? (
          <iframe ref={appsFrameRef} title={t('shell.appList')} src={appsSrc} sandbox={FRAME_SANDBOX} allow="clipboard-read; clipboard-write"
            className="ye-apps-frame" style={{ colorScheme: mode }} />
        ) : <p className="ye-sheet-note">{t('shell.appListUnavailable')}</p>}
      </BottomSheet>
    </>
  );
}

export interface PhonePlace {
  key: string;
  label: string;
  /** The place's address (a link), or none for an action (Upload). */
  href?: string;
  icon: ReactNode;
  /** Drive's main action: a filled circle. */
  primary?: boolean;
  active?: boolean;
  onSelect: () => void;
}

/** The floating bar: Drive's places, then YouEye's button. */
export function PhoneBar({ places, ...you }: { places: PhonePlace[] } & Parameters<typeof YouEyeButton>[0]) {
  return (
    <nav aria-label={t('shell.navLabel')} className="ye-mobile-shell-only ye-shell ye-bar">
      {places.map(place => {
        const pill = <span className={`ye-pill${place.primary ? ' primary' : place.active ? ' on' : ''}`}>{place.icon}</span>;
        return place.href ? (
          <a key={place.key} href={place.href} className="ye-slot" aria-label={place.label} title={place.label}
            aria-current={place.active ? 'page' : undefined}
            onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              place.onSelect();
            }}>{pill}</a>
        ) : (
          <button key={place.key} type="button" className="ye-slot" aria-label={place.label} title={place.label} onClick={place.onSelect}>{pill}</button>
        );
      })}
      <YouEyeButton {...you} />
    </nav>
  );
}

