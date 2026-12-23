/**
 * Notification Bell.
 *
 * The bell with its unread badge, and the notifications menu it opens: each notification a card at the menu's full
 * width (420 px) under a small header YouEye draws, the cards grouped by app (two each, then "N more" and "Clear N
 * from <app>"), Clear all at the top, Undo for six seconds after a clear, "All notifications and settings" at the
 * foot. Opening the menu reads what it shows: the badge goes at once, the cards that were new keep their dot while
 * it stays open.
 *
 * The trigger stays in the host header, but the menu itself is rendered by the UI-owned /embed/notifications route.
 * Embedded mode is that route's content (and, `inSheet`, the phone's You sheet: the same cards and groups, no title
 * and no inner scroll); default mode opens the route in a fullscreen transparent iframe so every host shares one.
 */

"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Bell } from "lucide-react";
import { useTranslations } from "next-intl";
import type { NotificationAppMeta, NotificationData } from "@/components/notifications/notification-item";
import { NotificationFeed, UndoBar, appNameOf } from "@/components/notifications/notification-feed";
import { sendBulk, useNotificationActions } from "@/components/notifications/use-notification-actions";
import { safeActionUrl } from "@/lib/notifications/action-url";
import { groupOf } from "@/lib/notifications/groups";
import {
  getCurrentThemeMode,
  PlatformOverlayFrame,
} from "./platform-overlay-frame";

/** How many notifications the menu loads. */
const MENU_LIMIT = 50;

export function NotificationBell({
  embedded = false,
  inSheet = false,
  mode,
  onUnreadCountChange,
}: {
  embedded?: boolean;
  /** Inside the phone's You sheet: the sheet names the section and scrolls, so no title and no inner scroll. */
  inSheet?: boolean;
  mode?: "light" | "dark";
  onUnreadCountChange?: (count: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [overlayMode, setOverlayMode] = useState<"light" | "dark">("light");
  const [prewarm, setPrewarm] = useState(false);
  // The list is on screen: the overlay was opened, or the sheet that holds it is (it mounts when it opens).
  const [panelActive, setPanelActive] = useState(!embedded || inSheet);
  const [notifications, setNotifications] = useState<NotificationData[]>([]);
  const [appMeta, setAppMeta] = useState<Record<string, NotificationAppMeta>>({});
  const [appsOff, setAppsOff] = useState<string[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [unreadCount, setUnreadCount] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  // The cards that were new when the list was shown keep their dot and bold title while it stays open.
  const [shownUnread, setShownUnread] = useState<ReadonlySet<string>>(() => new Set());
  // Gates the empty state: until the FIRST fetch succeeds we show a loading
  // skeleton, not "No notifications" — the API can be slow on a cold request and
  // the embed makes that the first visible thing. A failed/slow fetch retries via
  // the 30s poll rather than masking as empty (no silent failure).
  const [loaded, setLoaded] = useState(false);
  const t = useTranslations("notifications");
  const feedRef = useRef<HTMLDivElement>(null);
  // Only the list itself (embedded) reads notifications; the header's bell only counts them.
  const reads = embedded && (inSheet || panelActive);

  const warmOverlay = useCallback(() => {
    setOverlayMode(getCurrentThemeMode());
    setPrewarm(true);
  }, []);

  useEffect(() => {
    if (embedded) return;
    setOverlayMode(getCurrentThemeMode());
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idleWindow.requestIdleCallback && idleWindow.cancelIdleCallback) {
      const id = idleWindow.requestIdleCallback(warmOverlay, { timeout: 2500 });
      return () => idleWindow.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(warmOverlay, 1200);
    return () => window.clearTimeout(id);
  }, [embedded, warmOverlay]);

  const setUnreadAndNotify = useCallback((value: number | ((prev: number) => number)) => {
    setUnreadCount((prev) => {
      const next = typeof value === "function" ? value(prev) : value;
      onUnreadCountChange?.(next);
      return next;
    });
  }, [onUnreadCountChange]);

  const readsRef = useRef(reads);
  useEffect(() => { readsRef.current = reads; }, [reads]);

  /** Opening reads them: everything up to the newest shown is read (one that arrives later still counts). */
  const readShown = useCallback(async (list: NotificationData[]) => {
    const unread = list.filter((n) => !n.read);
    if (!unread.length) return;
    setShownUnread((prev) => new Set([...prev, ...unread.map((n) => n.id)]));
    setNotifications((prev) => prev.map((n) => (n.read ? n : { ...n, read: true })));
    const res = await sendBulk("read", { all: true, before: list[0].createdAt });
    const data = res?.ok ? await res.json().catch(() => null) : null;
    if (typeof data?.unread_count === "number") setUnreadAndNotify(data.unread_count);
  }, [setUnreadAndNotify]);

  const fetchNotifications = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/notifications?limit=${MENU_LIMIT}`);
      if (!res.ok) return;
      const data = await res.json();
      const list: NotificationData[] = data.notifications ?? [];
      setNotifications(list);
      setUnreadAndNotify(data.unread_count ?? 0);
      if (data.app_meta) setAppMeta(data.app_meta);
      setCounts(data.group_counts ?? {});
      if (Array.isArray(data.notifications_off)) setAppsOff(data.notifications_off);
      setLoaded(true);
      if (readsRef.current) await readShown(list);
    } catch {
      // Leave loaded=false so the next poll retries instead of showing a false empty.
    }
  }, [readShown, setUnreadAndNotify]);

  const actions = useNotificationActions({ rootRef: feedRef, off: appsOff, onCommitted: fetchNotifications, onAppsChanged: fetchNotifications });

  // The overlay's list loads once ahead of its first opening (the sheet's loads as it opens, below).
  useEffect(() => {
    if (embedded && !inSheet) fetchNotifications();
  }, [embedded, inSheet, fetchNotifications]);

  useEffect(() => {
    if (!panelActive) return;
    fetchNotifications();
    const interval = setInterval(fetchNotifications, 30000);
    return () => clearInterval(interval);
  }, [fetchNotifications, panelActive]);

  const { flush } = actions;
  useEffect(() => {
    if (!embedded || inSheet) return;
    const handleVisibility = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "youeye:overlay-visibility" || event.data?.kind !== "notifications") return;
      const nextActive = event.data.open === true;
      setPanelActive(nextActive);
      if (!nextActive) {
        // Closed: a clear waiting for Undo is sent now, and the next opening starts fresh.
        flush();
        setShownUnread(new Set());
        setExpanded(new Set());
      }
    };
    window.addEventListener("message", handleVisibility);
    return () => window.removeEventListener("message", handleVisibility);
  }, [embedded, inSheet, flush]);

  // In an iframe, navigate the top window so links open at the top level. Only a web address or a dashboard path:
  // an app's notification from an earlier build may hold any link (javascript: would run in the dashboard).
  const go = (link: string) => {
    const url = safeActionUrl(link);
    if (!url) return;
    flush();
    if (embedded && typeof window !== "undefined" && window.top) window.top.location.href = url;
    else window.location.href = url;
  };

  const visible = notifications.filter(actions.visible);
  const nameOf = (group: string) => appNameOf(group, appMeta);
  const clearedText = (count: number, group?: string) =>
    group ? t("clearedFrom", { count, app: nameOf(group) }) : t("cleared", { count });

  const clearAll = () => {
    if (!visible.length) return;
    const total = Math.max(visible.length, Object.values(counts).reduce((a, b) => a + b, 0));
    actions.clear(visible, { all: true, before: visible[0].createdAt }, clearedText(total));
  };

  const handlers = {
    onOpen: (notif: NotificationData) => {
      if (notif.action?.url) go(notif.action.url);
    },
    onClear: (notif: NotificationData, how: "swipe" | "button") =>
      actions.clear([notif], { ids: [notif.id] }, clearedText(1), how === "swipe" ? [notif.id] : []),
    onClearGroup: (group: string, count: number) => {
      const items = visible.filter((n) => groupOf(n) === group);
      if (items.length) actions.clear(items, { app: group, before: items[0].createdAt }, clearedText(count, group));
    },
    onTurnOff: (group: string) => actions.turnOff(group, t("turnedOff", { app: nameOf(group) })),
    onTurnOn: (group: string) => { void actions.setAppOff(group, false); },
    onSettings: () => go("/notifications#apps"),
    onExpand: (group: string) => {
      actions.capture();
      setExpanded((prev) => new Set([...prev, group]));
    },
  };

  const linkClass = "rounded-md px-2 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

  const content = (
    <div className={`flex flex-col ${embedded ? "w-full" : ""} ${inSheet ? "" : "max-h-[calc(100vh-80px)]"}`}>
      {/* Header */}
      {inSheet ? (
        visible.length > 0 && (
          <div className="flex justify-end px-1.5 pt-1">
            <button type="button" onClick={clearAll} className={`min-h-10 ${linkClass}`}>{t("clearAll")}</button>
          </div>
        )
      ) : (
        <div className="flex items-center gap-1 pb-2 pl-[18px] pr-2.5 pt-3">
          <h2 className="mr-auto text-[15px] font-semibold">{t("title")}</h2>
          {visible.length > 0 && (
            <button type="button" onClick={clearAll} className={`min-h-8 ${linkClass}`}>{t("clearAll")}</button>
          )}
        </div>
      )}

      {/* Feed */}
      {!loaded ? (
        <div className="grid gap-2.5 px-2.5 pb-2.5" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="grid gap-2 rounded-xl bg-muted px-2.5 pb-3 pt-2.5">
              <div className="flex items-center gap-1.5">
                <div className="size-[18px] animate-pulse rounded-[5px] bg-muted-foreground/20" />
                <div className="h-2.5 w-24 animate-pulse rounded bg-muted-foreground/20" />
              </div>
              <div className="h-3 w-2/3 animate-pulse rounded bg-muted-foreground/20" />
              <div className="h-2.5 w-full animate-pulse rounded bg-muted-foreground/15" />
            </div>
          ))}
        </div>
      ) : (
        <div
          ref={feedRef}
          className={`grid content-start gap-2.5 px-2.5 pb-2.5 ${inSheet ? "" : "min-h-0 flex-1 overflow-y-auto overscroll-contain"} ${embedded && !inSheet ? "max-h-[min(560px,calc(100vh-200px))]" : ""}`}
        >
          {visible.length === 0 ? (
            <div className={`px-4 text-center text-[13px] text-muted-foreground ${inSheet ? "py-6" : "py-9"}`}>{t("empty")}</div>
          ) : (
            <NotificationFeed
              notifications={visible}
              appMeta={appMeta}
              counts={counts}
              expanded={expanded}
              isUnread={(n) => !n.read || shownUnread.has(n.id)}
              isOff={actions.isOff}
              handlers={handlers}
              mode={mode}
            />
          )}
        </div>
      )}

      <UndoBar pending={actions.pending} onUndo={actions.undo} className={inSheet ? "sticky bottom-2 z-10 px-2.5 empty:hidden" : "px-2.5 pb-2.5 empty:hidden"} />

      {/* All notifications and the settings */}
      <div className={`border-t ${inSheet ? "" : "px-[18px] py-2.5"}`}>
        <button
          type="button"
          onClick={() => { go("/notifications"); setOpen(false); }}
          className={inSheet
            ? "flex min-h-11 w-full items-center px-4 text-left text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            : "text-[12.5px] text-primary transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-ring"}
        >
          {t("allAndSettings")}
        </button>
      </div>
    </div>
  );

  if (embedded) {
    return <div className="w-full bg-transparent">{content}</div>;
  }

  return (
    <>
      <button
        className="relative inline-flex h-9 w-9 items-center justify-center rounded-md transition-colors hover:bg-accent"
        aria-label={unreadCount > 0 ? t("titleWithNew", { count: unreadCount }) : t("title")}
        data-walkthrough="bell"
        onPointerEnter={warmOverlay}
        onFocus={warmOverlay}
        onClick={() => {
          warmOverlay();
          setOpen(true);
        }}
      >
        <Bell className="h-4 w-4" />
        {unreadCount > 0 && (
          <span className="absolute right-0.5 top-0.5 flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-red-500 px-0.5 text-[9px] font-bold text-white">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>
      {(open || prewarm) && (
        <PlatformOverlayFrame
          kind="notifications"
          active={open}
          preload={prewarm}
          mode={overlayMode}
          onClose={() => setOpen(false)}
          onUnreadCountChange={setUnreadAndNotify}
        />
      )}
    </>
  );
}
