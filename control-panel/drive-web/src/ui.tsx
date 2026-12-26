import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from './i18n';
import { ArrowLeft, ChevronRight, X } from './icons';

/** The latest onClose, so effects that set up focus and listeners run once, not on every parent render. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => { ref.current = value; });
  return ref;
}

/** A link that opens its place in this page (a plain click), or as a link (a new tab, a copied address). */
export function plainClick(event: React.MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** A dialog: modal, Escape and the scrim close it, the focus starts inside and goes back after. */
export function Dialog({ title, onClose, children, className = '', footer }: {
  title: string; onClose: () => void; children: ReactNode; className?: string; footer?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const close = useLatest(onClose);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const first = box.current?.querySelector<HTMLElement>('[data-autofocus], input, select, button:not([data-close]), [href]');
    (first ?? box.current)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close.current();
      }
      if (event.key === 'Tab' && box.current) {
        const focusable = [...box.current.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
          .filter(el => !el.hasAttribute('disabled'));
        if (!focusable.length) return;
        const [head, tail] = [focusable[0], focusable[focusable.length - 1]];
        if (event.shiftKey && document.activeElement === head) { event.preventDefault(); tail.focus(); }
        else if (!event.shiftKey && document.activeElement === tail) { event.preventDefault(); head.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      before?.focus?.();
    };
  }, [close]);
  return (
    <div className="layer">
      {/* (The second click of a double click on what opened this is not one beside it.) */}
      <div className="scrim" onClick={event => { if (event.detail < 2) onClose(); }} />
      <div ref={box} className={`dialog ${className}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <div className="dlg-h">
          <h2 className="h">{title}</h2>
          <button type="button" className="ib" data-close onClick={onClose} aria-label={t('close')}><X size={18} /></button>
        </div>
        <div className="dlg-b">{children}</div>
        {footer && <div className="dlg-f">{footer}</div>}
      </div>
    </div>
  );
}

/** Tabs, as tabs work: the arrows move between them. The panel they open has the id `<id>-panel`. */
export function Tabs<T extends string>({ id, label, tabs, tab, onTab }: { id: string; label: string; tabs: Array<[T, ReactNode]>; tab: T; onTab: (tab: T) => void }) {
  return <div className="seg tabs" role="tablist" aria-label={label} onKeyDown={event => {
    const by = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!by) return;
    event.preventDefault();
    const [next] = tabs[(tabs.findIndex(([key]) => key === tab) + by + tabs.length) % tabs.length];
    onTab(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  }}>
    {tabs.map(([key, text]) => <button key={key} id={`${id}-tab-${key}`} type="button" role="tab" aria-selected={tab === key} aria-controls={`${id}-panel`}
      tabIndex={tab === key ? 0 : -1} className={tab === key ? 'on' : ''} onClick={() => onTab(key)}>{text}</button>)}
  </div>;
}

export interface MenuItem {
  label?: string;
  icon?: ReactNode;
  onSelect?: () => void;
  href?: string;
  download?: boolean;
  danger?: boolean;
  /** A line of text, not a choice. */
  note?: ReactNode;
  /** A second line under the label. */
  hint?: string;
  /** More choices, shown in this menu's place with a way back. */
  items?: Array<MenuItem | 'separator'>;
}

/** A menu under (or above, when there is no room) the button that opened it. */
export function Menu({ anchor, items, onClose, label }: {
  anchor: HTMLElement; items: Array<MenuItem | 'separator'>; onClose: () => void; label: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  // The choice whose own choices show (Open with), by its place in the menu, and the one just come back from.
  const [inside, setInside] = useState<number | null>(null);
  const from = useRef<number | null>(null);
  const parent = inside === null ? undefined : items[inside] as MenuItem | undefined;
  const shown = parent?.items ?? items;
  const within = !!parent?.items;
  const leaveInside = useLatest(() => { from.current = inside; setInside(null); });
  useLayoutEffect(() => {
    const rect = anchor.getBoundingClientRect();
    const menu = box.current!.getBoundingClientRect();
    const below = rect.bottom + 4 + menu.height <= window.innerHeight - 8;
    const top = below ? rect.bottom + 4 : Math.max(8, rect.top - 4 - menu.height);
    const left = Math.max(8, Math.min(rect.right - menu.width, window.innerWidth - menu.width - 8));
    setPlace({ top, left });
  }, [anchor, within, shown.length]);
  const close = useLatest(onClose);
  const insideNow = useLatest(within);
  // (A row can take the focus only once the menu has its place: it is hidden until then.)
  const placed = !!place;
  useEffect(() => {
    if (!placed) return;
    const at = within ? null : from.current;
    from.current = null;
    const rows = box.current?.querySelectorAll<HTMLElement>('[role=menuitem]');
    ((at === null ? undefined : box.current?.querySelector<HTMLElement>(`[data-at="${at}"]`)) ?? rows?.[within ? 1 : 0] ?? rows?.[0])?.focus();
  }, [within, placed]);
  useEffect(() => {
    const onClose = () => close.current();
    const onDown = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); anchor.focus(); }
      if (event.key === 'ArrowLeft' && insideNow.current) { event.preventDefault(); leaveInside.current(); }
      if (event.key === 'ArrowRight') {
        const row = document.activeElement as HTMLElement | null;
        if (row?.getAttribute('aria-haspopup') === 'menu' && box.current?.contains(row)) { event.preventDefault(); row.click(); }
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const all = [...box.current!.querySelectorAll<HTMLElement>('[role=menuitem]')];
        const at = all.indexOf(document.activeElement as HTMLElement);
        all[(at + (event.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onClose);
    };
  }, [anchor, close, insideNow, leaveInside]);
  return (
    <div ref={box} className="pop" role="menu" aria-label={within ? parent?.label : label}
      style={place ? { top: place.top, left: place.left } : { visibility: 'hidden', top: 0, left: 0 }}>
      {within && <>
        <button type="button" role="menuitem" className="mi back" onClick={() => leaveInside.current()} aria-label={t('backFrom', { name: parent?.label ?? '' })}>
          <ArrowLeft size={16} aria-hidden="true" /><span>{parent?.label}</span></button>
        <hr />
      </>}
      {shown.map((item, index) => {
        if (item === 'separator') return <hr key={index} />;
        if (item.note) return <div key={index} className="mi-note">{item.note}</div>;
        const content = <>{item.icon}<span className="grow">{item.label}{item.hint && <span className="small muted mi-hint">{item.hint}</span>}</span>
          {item.items && <ChevronRight size={16} className="muted" aria-hidden="true" />}</>;
        const className = `mi${item.danger ? ' danger' : ''}`;
        return item.href
          ? <a key={index} role="menuitem" className={className} href={item.href} download={item.download ? '' : undefined}
            onClick={onClose}>{content}</a>
          : <button key={index} type="button" role="menuitem" className={className}
            data-at={index} aria-haspopup={item.items ? 'menu' : undefined}
            // (Back to its button first: a dialog the choice opens gives the focus back there.)
            onClick={() => { if (item.items) { setInside(index); return; } anchor.focus(); onClose(); item.onSelect?.(); }}>{content}</button>;
      })}
    </div>
  );
}

export function Meter({ used, limit }: { used: number | null | undefined; limit: number | null | undefined }) {
  if (!limit || used === null || used === undefined) return null;
  const share = Math.min(1, used / limit);
  return (
    <div className={`meter${share >= 0.9 ? ' warn' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used}>
      <i style={{ width: `${Math.max(share * 100, used > 0 ? 1 : 0)}%` }} />
    </div>
  );
}

export function Initial({ name, small }: { name: string; small?: boolean }) {
  const letter = [...name.trim()][0]?.toUpperCase() ?? '?';
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) % 6;
  return <span className={`av${small ? ' s' : ''} c${hash}`} aria-hidden="true">{letter}</span>;
}

export function CopyField({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const area = document.createElement('textarea');
      area.value = value;
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    setDone(true);
    setTimeout(() => setDone(false), 2000);
  };
  return (
    <div className="addr">
      <span className="mono" aria-label={label}>{value}</span>
      <button type="button" className="btn" onClick={copy}>{done ? t('copied') : t('copy')}</button>
    </div>
  );
}
