/**
 * NotificationItem: one notification as a card at the full width of the menu, the phone's sheet or the page.
 *
 * A small header drawn by YouEye (the app's icon in its colour, its name or "YouEye", the time it came, a dot while
 * it is new, More and ×), outside anything the app draws (attribution), and below it the body at the full width:
 * the app's own embed when the server gave it a `surface` (only an app's own notification), else the plain body
 * (title, bold while new, message, action link). Clicking the card opens its action; Delete or Backspace clears a
 * focused card; on a touch screen a card swipes left to clear (past a third of its width, or a flick).
 */

"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AlertTriangle, MoreHorizontal, X, XCircle } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { prefersReducedMotion, releaseVelocity, settle, spring, type PointerSample } from "@youeye/motion";
import { resolveLucideIcon } from "@/lib/timeline/icon-map";
import { YOUEYE_SYMBOL_DATA_URL } from "@/lib/youeye-symbol";
import { cardTime } from "@/lib/notifications/days";
import { YOUEYE_GROUP } from "@/lib/notifications/surface";
import { safeActionUrl } from "@/lib/notifications/action-url";
import { NotificationSurfaceEmbed } from "./notification-surface-embed";

export interface NotificationAppMeta {
  name?: string;
  icon: string | null;
  accent_color: string | null;
}

export interface NotificationData {
  id: string;
  type: string;
  title: string;
  message: string | null;
  appId: string | null;
  /** The menu's group: the app's id without `ye-`, or `youeye`. */
  group?: string;
  /** `app` (the app's own), `youeye`, or null for rows made before senders were recorded. */
  sender?: string | null;
  read: boolean;
  createdAt: string;
  action: { type?: string; url?: string; label?: string } | null;
  surface?: {
    surface_id: string;
    embed_path: string;
    name: string | null;
    description: string | null;
    app_url?: string | null;
  };
}

export interface NotificationMenuItem {
  key: string;
  label: string;
  onSelect: () => void;
}

interface NotificationItemProps {
  notif: NotificationData;
  /** The group's name, icon and colour (from the server's `app_meta`). */
  meta?: NotificationAppMeta;
  /** Show it as new (the dot and the bold title): it was unread when the list was shown. */
  unread: boolean;
  onOpen?: (notif: NotificationData) => void;
  onClear?: (notif: NotificationData, how: "swipe" | "button") => void;
  /** The card's More menu. */
  moreItems?: NotificationMenuItem[];
  /** The embed's height cap: 220 px in the menu, 260 on the page. */
  embedMaxHeight?: number;
  mode?: "light" | "dark";
  timeZone?: string;
}

/** The app's mark: its icon, white on its colour; YouEye's own symbol for YouEye. */
function AppMark({ group, meta }: { group: string; meta?: NotificationAppMeta }) {
  if (group === YOUEYE_GROUP) {
    // eslint-disable-next-line @next/next/no-img-element -- a data URL, nothing to optimise
    return <img src={YOUEYE_SYMBOL_DATA_URL} alt="" className="size-[18px] shrink-0" />;
  }
  const accent = meta?.accent_color && /^#[0-9a-fA-F]{6}$/.test(meta.accent_color) ? meta.accent_color : undefined;
  const style: CSSProperties | undefined = accent ? { background: accent } : undefined;
  const icon = meta?.icon ?? null;
  const isImage = !!icon && /^(https?:|\/|data:image\/)/.test(icon);
  const Icon = resolveLucideIcon(isImage ? null : icon);
  return (
    <span aria-hidden className="grid size-[18px] shrink-0 place-items-center overflow-hidden rounded-[5px] bg-primary text-white" style={style}>
      {isImage
        // eslint-disable-next-line @next/next/no-img-element -- the app's own icon address
        ? <img src={icon} alt="" className="size-[18px] object-cover" />
        : <Icon className="size-3" strokeWidth={2.2} />}
    </span>
  );
}

export function NotificationItem({
  notif,
  meta,
  unread,
  onOpen,
  onClear,
  moreItems = [],
  embedMaxHeight = 220,
  mode,
  timeZone,
}: NotificationItemProps) {
  const t = useTranslations("notifications");
  const locale = useLocale();
  const group = notif.group ?? YOUEYE_GROUP;
  const actionUrl = safeActionUrl(notif.action?.url);
  const appName = meta?.name ?? (group === YOUEYE_GROUP ? "YouEye" : group.charAt(0).toUpperCase() + group.slice(1));
  const card = useRef<HTMLElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [swiping, setSwiping] = useState(false);

  // Close the More menu on a click outside or Escape (focus back on More).
  useEffect(() => {
    if (!menuOpen) return;
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const onDown = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !moreButton.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMenuOpen(false);
      moreButton.current?.focus();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  const time = cardTime(notif.createdAt, { timeZone, locale });
  const timeText = time.kind === "yesterday" ? t("yesterday") : time.text;
  const Severity = notif.type === "error" ? XCircle : notif.type === "warning" ? AlertTriangle : null;

  const plain = (
    <div className="grid gap-0.5 leading-snug">
      <div className={`text-[14px] text-foreground ${unread ? "font-semibold" : ""}`}>
        {Severity && (
          <Severity
            aria-label={notif.type === "error" ? t("error") : t("warning")}
            className={`mr-1 inline size-3.5 -translate-y-px ${notif.type === "error" ? "text-destructive" : "text-amber-500"}`}
            strokeWidth={2.2}
          />
        )}
        {notif.title}
      </div>
      {notif.message && <div className="text-[13px] text-muted-foreground">{notif.message}</div>}
      {actionUrl && (
        <a
          href={actionUrl}
          onClick={(event) => { event.preventDefault(); event.stopPropagation(); onOpen?.(notif); }}
          className="mt-1 inline-block w-fit text-[13px] text-primary hover:underline"
        >
          {notif.action?.label ?? t("view")}
        </a>
      )}
    </div>
  );

  let body: ReactNode = plain;
  if (notif.surface) {
    body = (
      <NotificationSurfaceEmbed
        notificationId={notif.id}
        title={notif.title}
        message={notif.message}
        appId={notif.appId}
        surface={notif.surface}
        fallback={plain}
        mode={mode}
        maxHeight={embedMaxHeight}
      />
    );
  }

  // ── Swipe left to clear (touch and pen; a mouse uses ×) ──
  const drag = useRef<{ id: number; x: number; y: number; dx: number; on: boolean; samples: PointerSample[] } | null>(null);
  const setX = (x: number) => { if (card.current) card.current.style.transform = x ? `translateX(${x}px)` : ""; };
  const onPointerDown = (event: React.PointerEvent) => {
    if (event.pointerType === "mouse" || !event.isPrimary || !onClear) return;
    if ((event.target as Element).closest("button, a")) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, on: false, samples: [[performance.now(), event.clientX, event.clientY]] };
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    const dx = event.clientX - d.x, dy = event.clientY - d.y;
    if (!d.on) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { drag.current = null; return; } // a scroll
      if (Math.abs(dx) < 8) return;
      d.on = true;
      setSwiping(true);
      try { card.current?.setPointerCapture(event.pointerId); } catch { /* the pointer is gone */ }
    }
    d.samples.push([performance.now(), event.clientX, event.clientY]);
    if (d.samples.length > 8) d.samples.shift();
    d.dx = Math.min(0, dx);
    setX(d.dx);
  };
  const endSwipe = (event: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    if (!d.on) return;
    // The release is not a click on the card. A touch that moved usually fires no click at all, so the guard ends
    // soon after: the next tap opens the card.
    const el = card.current;
    if (el) {
      const swallow = (e: Event) => e.stopPropagation();
      el.addEventListener("click", swallow, { once: true, capture: true });
      setTimeout(() => el.removeEventListener("click", swallow, { capture: true }), 400);
    }
    const width = card.current?.offsetWidth ?? 1;
    const { vx } = event.type === "pointercancel" ? { vx: 0 } : releaseVelocity(d.samples);
    const goes = event.type !== "pointercancel" && settle({ offset: d.dx, size: width, velocity: vx }) < 0;
    const done = () => { setSwiping(false); if (goes) onClear?.(notif, "swipe"); else setX(0); };
    if (prefersReducedMotion()) return done();
    spring({ from: d.dx, to: goes ? -width * 1.1 : 0, velocity: vx, name: goes ? "push" : "reflow", onUpdate: setX, onDone: done });
  };

  /** A clear by × or the keyboard: focus moves to the next card (or the one before), so it is not lost. */
  const clearByButton = () => {
    const cards = [...document.querySelectorAll<HTMLElement>("article[data-notification-card]")];
    const at = card.current ? cards.indexOf(card.current) : -1;
    const next = at >= 0 ? cards[at + 1] ?? cards[at - 1] : undefined;
    if (card.current?.contains(document.activeElement)) next?.focus({ preventScroll: true });
    onClear?.(notif, "button");
  };

  const header = (
    <header className="flex min-h-[26px] items-center gap-1.5 text-[12px] text-muted-foreground">
      <AppMark group={group} meta={meta} />
      <b className="truncate font-semibold text-foreground">{appName}</b>
      <span aria-hidden>·</span>
      <time dateTime={new Date(notif.createdAt).toISOString()} className="shrink-0 tabular-nums">{timeText}</time>
      {unread && <span role="img" aria-label={t("new")} className="ml-0.5 size-[7px] shrink-0 rounded-full bg-primary" />}
      <span className="flex-1" />
      {moreItems.length > 0 && (
        <button
          ref={moreButton}
          type="button"
          aria-label={t("moreFor", { app: appName })}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={t("more")}
          onClick={(event) => { event.stopPropagation(); setMenuOpen((open) => !open); }}
          className="grid h-[26px] w-7 shrink-0 place-items-center rounded-md hover:bg-border hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-9 pointer-coarse:w-10"
        >
          <MoreHorizontal className="size-[15px]" />
        </button>
      )}
      {onClear && (
        <button
          type="button"
          aria-label={t("clearOne", { title: notif.title })}
          title={t("clear")}
          onClick={(event) => { event.stopPropagation(); clearByButton(); }}
          className="grid h-[26px] w-7 shrink-0 place-items-center rounded-md hover:bg-border hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-9 pointer-coarse:w-10"
        >
          <X className="size-[15px]" />
        </button>
      )}
    </header>
  );

  return (
    <div className="relative">
      {swiping && (
        <div aria-hidden className="absolute inset-0 flex items-center justify-end rounded-xl bg-destructive pr-[18px] text-[13px] font-semibold text-white">
          {t("clear")}
        </div>
      )}
      <article
        ref={card}
        data-notification-card=""
        tabIndex={0}
        aria-label={`${appName}: ${notif.title}`}
        onClick={() => onOpen?.(notif)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if ((event.key === "Delete" || event.key === "Backspace") && onClear) { event.preventDefault(); clearByButton(); }
          if (event.key === "Enter") { event.preventDefault(); onOpen?.(notif); }
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endSwipe}
        onPointerCancel={endSwipe}
        className="relative grid cursor-pointer touch-pan-y gap-1.5 rounded-xl bg-muted px-2.5 pb-2.5 pt-2 transition-colors hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
      >
        {header}
        {body}
      </article>
      {menuOpen && (
        <div
          ref={menu}
          role="menu"
          className="absolute right-9 top-[34px] z-10 grid min-w-[220px] rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg animate-in fade-in-0 zoom-in-95 duration-100 motion-reduce:animate-none"
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
            const at = items.indexOf(document.activeElement as HTMLButtonElement);
            items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
          }}
        >
          {moreItems.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={(event) => { event.stopPropagation(); setMenuOpen(false); item.onSelect(); }}
              className="min-h-9 rounded-md px-3 text-left text-[13.5px] hover:bg-muted focus-visible:bg-muted focus-visible:outline-none pointer-coarse:min-h-11"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
