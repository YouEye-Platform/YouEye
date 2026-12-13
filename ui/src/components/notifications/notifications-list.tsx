/**
 * NotificationsList — the Notifications page.
 *
 * The same cards as the menu (a header with the app, the time, More and ×; the body at the full width), in day
 * sections (Today, Yesterday, then dates, in the person's time zone), not grouped by app. All / Unread, "From" (every
 * app or one), search, Clear all with Undo, "Show more". Opening the page reads what it shows; the Unread filter
 * keeps showing what was new when the page opened. At the foot, "Which apps may notify you": a switch per app.
 */

"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Bell, Search, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { daySections, dayHeading } from "@/lib/notifications/days";
import { groupOf } from "@/lib/notifications/groups";
import {
  NotificationItem,
  type NotificationData,
  type NotificationAppMeta,
} from "./notification-item";
import { appNameOf, UndoBar, useMoreItems } from "./notification-feed";
import { cardKey, clearCovers, sendBulk, useNotificationActions, type BulkBody } from "./use-notification-actions";
import { safeActionUrl } from "@/lib/notifications/action-url";

type FilterRead = "all" | "unread";

interface NotifyingApp {
  app: string;
  name: string;
  icon: string | null;
  accent_color: string | null;
  off: boolean;
}

const PAGE_SIZE = 50;
/** How many of the notifications that were new when the page opened the Unread filter keeps. */
const UNREAD_KEEP = 100;

export function NotificationsList() {
  const t = useTranslations("notifications");
  const locale = useLocale();
  const timeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);

  const [notifications, setNotifications] = useState<NotificationData[]>([]);
  const [appMeta, setAppMeta] = useState<Record<string, NotificationAppMeta>>({});
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // What was new when the page opened (the page reads them as it shows them, so the server no longer knows).
  const [unreadAtOpen, setUnreadAtOpen] = useState<NotificationData[] | null>(null);
  const [notifying, setNotifying] = useState<NotifyingApp[] | null>(null);
  const [appsOff, setAppsOff] = useState<string[]>([]);

  const [readFilter, setReadFilter] = useState<FilterRead>("all");
  const [from, setFrom] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const readOnce = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchNotifyingApps = useCallback(async () => {
    const res = await fetch("/api/v1/settings/notifications").catch(() => null);
    const data = res?.ok ? await res.json().catch(() => null) : null;
    if (Array.isArray(data?.apps)) setNotifying(data.apps);
  }, []);

  const fetchNotifications = useCallback(
    async (offset = 0, append = false) => {
      if (!append) setLoading(true);
      else setLoadingMore(true);

      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (from) params.set("app", from);
      if (debouncedSearch) params.set("search", debouncedSearch);

      try {
        // The first time: also what is new now, kept for the Unread filter, before the page reads it.
        const [res, unreadRes] = await Promise.all([
          fetch(`/api/v1/notifications?${params}`),
          readOnce.current ? null : fetch(`/api/v1/notifications?limit=${UNREAD_KEEP}&read=false`),
        ]);
        if (!res.ok) return;
        const data = await res.json();
        const list: NotificationData[] = data.notifications ?? [];
        setNotifications((prev) => (append ? [...prev, ...list] : list));
        setTotal(data.total ?? 0);
        setCounts(data.group_counts ?? {});
        if (Array.isArray(data.notifications_off)) setAppsOff(data.notifications_off);
        if (data.app_meta) setAppMeta((prev) => ({ ...prev, ...data.app_meta }));

        if (!readOnce.current) {
          readOnce.current = true;
          const unread = unreadRes?.ok ? ((await unreadRes.json()).notifications ?? []) as NotificationData[] : [];
          setUnreadAtOpen(unread);
          // Opening reads them: everything up to the newest shown.
          if (unread.length && list.length) void sendBulk("read", { all: true, before: list[0].createdAt });
        } else {
          // Shown later (a filter, Show more, one that came meanwhile): read what is new among them.
          const unread = list.filter((n) => !n.read).map((n) => n.id);
          if (unread.length) void sendBulk("read", { ids: unread });
        }
      } catch {
        // Network error — leave existing state
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [from, debouncedSearch]
  );

  useEffect(() => {
    fetchNotifications(0, false);
  }, [fetchNotifications]);

  useEffect(() => {
    void fetchNotifyingApps();
  }, [fetchNotifyingApps]);

  const refresh = useCallback(() => {
    void fetchNotifications(0, false);
  }, [fetchNotifications]);
  // A clear of a group or of all took more than the loaded cards: what was new at the opening loses those too, or
  // Unread would still list them.
  const isOffRef = useRef<(group: string) => boolean>(() => false);
  const onCommitted = useCallback((body: BulkBody, ok: boolean) => {
    if (ok && !("ids" in body)) setUnreadAtOpen((prev) => prev && prev.filter((n) => !clearCovers(body, n, isOffRef.current)));
    refresh();
  }, [refresh]);
  const actions = useNotificationActions({
    rootRef: listRef,
    off: appsOff,
    onCommitted,
    onAppsChanged: () => { refresh(); void fetchNotifyingApps(); },
  });
  useEffect(() => { isOffRef.current = actions.isOff; });
  const moreItems = useMoreItems();

  const wasUnread = useMemo(() => new Set((unreadAtOpen ?? []).map((n) => n.id)), [unreadAtOpen]);
  const matches = (n: NotificationData) => {
    if (from && groupOf(n) !== from) return false;
    if (!debouncedSearch) return true;
    const q = debouncedSearch.toLowerCase();
    return n.title.toLowerCase().includes(q) || (n.message ?? "").toLowerCase().includes(q);
  };
  const shown = (readFilter === "unread" ? (unreadAtOpen ?? []).filter(matches) : notifications).filter(actions.visible);
  const sections = daySections(shown, { timeZone });
  const hasMore = readFilter === "all" && notifications.length < total;
  const nameOf = (group: string) => appNameOf(group, appMeta);
  const clearedText = (count: number, group?: string) =>
    group ? t("clearedFrom", { count, app: nameOf(group) }) : t("cleared", { count });

  // Only a web address or a dashboard path (an earlier build stored apps' links unchecked).
  const go = (link: string) => {
    const url = safeActionUrl(link);
    if (!url) return;
    actions.flush();
    // In the account menu's sheet or another page's frame, the link opens in the whole window, as the menu's own
    // links do (on the dashboard itself the top window is this one).
    (window.top ?? window).location.href = url;
  };

  // With words searched for, or on Unread, only the shown ones go (by id), and the labels count those.
  const onlyShown = readFilter === "unread" || !!debouncedSearch;
  const groupCount = (group: string) =>
    onlyShown ? shown.filter((n) => groupOf(n) === group).length : counts[group] ?? 0;
  const clearGroup = (group: string, count: number) => {
    const items = shown.filter((n) => groupOf(n) === group);
    if (!items.length) return;
    if (onlyShown) actions.clear(items, { ids: items.map((n) => n.id) }, clearedText(items.length, group));
    else actions.clear(items, { app: group, before: items[0].createdAt }, clearedText(Math.max(count, items.length), group));
  };

  const clearShown = () => {
    if (!shown.length) return;
    if (readFilter === "unread") {
      actions.clear(shown, { ids: shown.map((n) => n.id) }, clearedText(shown.length));
      return;
    }
    const body = from
      ? { app: from, before: shown[0].createdAt }
      : { all: true as const, before: shown[0].createdAt };
    // With words searched for, only the matching ones that are loaded go.
    if (debouncedSearch) actions.clear(shown, { ids: shown.map((n) => n.id) }, clearedText(shown.length));
    else actions.clear(shown, body, clearedText(Math.max(shown.length, total), from || undefined));
  };

  const fromOptions = useMemo(() => {
    const groups = new Map<string, string>();
    for (const app of notifying ?? []) groups.set(app.app, app.name);
    for (const group of Object.keys(counts)) if (!groups.has(group)) groups.set(group, nameOf(group));
    if (from && !groups.has(from)) groups.set(from, nameOf(from));
    return [...groups].sort((a, b) => a[1].localeCompare(b[1]));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nameOf reads appMeta
  }, [notifying, counts, from, appMeta]);

  const toggleApp = (app: string, off: boolean) => {
    setNotifying((prev) => prev?.map((a) => (a.app === app ? { ...a, off } : a)) ?? prev);
    void actions.setAppOff(app, off);
  };

  const readButtons: { value: FilterRead; label: string }[] = [
    { value: "all", label: t("filterAll") },
    { value: "unread", label: t("filterUnread") },
  ];

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="mx-auto flex max-w-[640px] flex-col gap-2.5 sm:flex-row sm:items-center">
        <div role="radiogroup" aria-label={t("show")} className="flex gap-1 rounded-lg bg-muted p-1">
          {readButtons.map((btn) => (
            <button
              key={btn.value}
              type="button"
              role="radio"
              aria-checked={readFilter === btn.value}
              onClick={() => setReadFilter(btn.value)}
              className={cn(
                "min-h-8 rounded-md px-3 text-[13px] transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                readFilter === btn.value ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {btn.label}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
          {t("from")}
          <select
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="min-h-9 rounded-md border bg-background px-2 text-[13px] text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="">{t("everyApp")}</option>
            {fromOptions.map(([group, name]) => <option key={group} value={group}>{name}</option>)}
          </select>
        </label>
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            aria-label={t("searchPlaceholder")}
            placeholder={t("searchPlaceholder")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-9 w-full rounded-md border bg-background py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        {shown.length > 0 && (
          <button
            type="button"
            onClick={clearShown}
            className="min-h-9 whitespace-nowrap rounded-md px-3 text-[13px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {t("clearAll")}
          </button>
        )}
      </div>

      {/* The list, by day */}
      {loading && !notifications.length ? (
        <div className="flex items-center justify-center py-16">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : shown.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
          <Bell className="mb-3 h-10 w-10 opacity-40" />
          <p className="max-w-sm text-sm">
            {readFilter === "unread" ? t("noUnread") : from || debouncedSearch ? t("noResults") : t("empty")}
          </p>
        </div>
      ) : (
        <div ref={listRef} className="mx-auto grid max-w-[640px] gap-5">
          {sections.map((section) => (
            <section key={section.key} aria-label={section.kind === "date" ? dayHeading(section.key, { timeZone, locale }) : t(section.kind)} className="grid gap-2">
              <h2 className="px-1 text-[13px] font-semibold text-muted-foreground">
                {section.kind === "date" ? dayHeading(section.key, { timeZone, locale }) : t(section.kind)}
              </h2>
              {section.items.map((notif) => {
                const group = groupOf(notif);
                return (
                  <div key={notif.id} data-flip-key={cardKey(notif.id)}>
                    <NotificationItem
                      notif={notif}
                      meta={appMeta[group]}
                      unread={!notif.read || wasUnread.has(notif.id)}
                      onOpen={(n) => { if (n.action?.url) go(n.action.url); }}
                      onClear={(n, how) => actions.clear([n], { ids: [n.id] }, clearedText(1), how === "swipe" ? [n.id] : [])}
                      moreItems={moreItems(group, nameOf(group), groupCount(group), {
                        onClearGroup: clearGroup,
                        onTurnOff: (g) => actions.turnOff(g, t("turnedOff", { app: nameOf(g) })),
                        onTurnOn: (g) => toggleApp(g, false),
                        onSettings: () => document.getElementById("apps")?.scrollIntoView({ behavior: "smooth", block: "start" }),
                      }, actions.isOff(group))}
                      embedMaxHeight={260}
                      timeZone={timeZone}
                    />
                  </div>
                );
              })}
            </section>
          ))}

          {hasMore && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => fetchNotifications(notifications.length, true)}
                disabled={loadingMore}
                className="min-h-9 rounded-md bg-muted px-4 text-sm transition-colors hover:bg-accent disabled:opacity-50"
              >
                {loadingMore ? <Loader2 className="h-4 w-4 animate-spin" /> : t("loadMore")}
              </button>
            </div>
          )}
        </div>
      )}

      <UndoBar pending={actions.pending} onUndo={actions.undo} className="sticky bottom-4 z-10 mx-auto max-w-[640px] empty:hidden" />

      {/* Which apps may notify you */}
      <section id="apps" aria-labelledby="notify-apps-title" className="mx-auto max-w-[640px] scroll-mt-20 pt-6">
        <h2 id="notify-apps-title" className="text-base font-semibold">{t("appsTitle")}</h2>
        <p className="mt-1 text-[13px] text-muted-foreground">{t("appsHint")}</p>
        <div className="mt-3 overflow-hidden rounded-xl border">
          {notifying === null ? (
            <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
          ) : notifying.length === 0 ? (
            <p className="px-4 py-5 text-[13px] text-muted-foreground">{t("appsEmpty")}</p>
          ) : notifying.map((app, i) => (
            <label key={app.app} className={cn("flex min-h-12 cursor-pointer items-center gap-3 px-4", i > 0 && "border-t")}>
              <span className="flex-1 text-sm">{app.name}</span>
              <input
                type="checkbox"
                role="switch"
                checked={!app.off}
                onChange={(e) => toggleApp(app.app, !e.target.checked)}
                aria-label={t("appSwitch", { app: app.name })}
                className="peer sr-only"
              />
              <span aria-hidden className="relative h-6 w-10 shrink-0 rounded-full bg-muted-foreground/30 transition-colors after:absolute after:left-0.5 after:top-0.5 after:size-5 after:rounded-full after:bg-white after:shadow after:transition-transform peer-checked:bg-primary peer-checked:after:translate-x-4 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring motion-reduce:after:transition-none" />
            </label>
          ))}
        </div>
      </section>
    </div>
  );
}
