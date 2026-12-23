"use client";

/**
 * "Your apps" on an admin's home (docs/home.md): the apps the box installs one at a time (the ones picked during setup,
 * or added from the Market), with one status line, a tile each (Waiting, Installing, Open) and what failed, with its
 * Market page. It reads the Control Panel's snapshot the dashboard keeps (`GET /api/v1/apps/install-queue`) when the
 * home opens or comes back into view, once more 40 seconds after it opens (the picks of setup may be queued just after
 * the owner arrives), and every 5 seconds only while it shows, or after the dashboard restarted while it showed, until
 * the Control Panel has sent the queue again. Members never see it.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AlertCircle, Loader2, X } from "lucide-react";
import {
  installRowView, nextInstallQueue,
  type InstallQueueSnapshot, type InstallRowLine, type InstallRowView,
} from "@/lib/apps/install-queue";

/** An install ended: the home reads its apps again, so the new app is a normal tile at once. */
export const HOME_APPS_CHANGED_EVENT = "youeye:home-apps-changed";
export const INSTALL_ROW_POLL_MS = 5000;
/** The one read after the home opens, when the row does not show yet. */
export const INSTALL_ROW_LATE_READ_MS = 40_000;
/** An installed app the app list answers without an address (it has no page of its own) is asked for this often. */
const ADDRESS_READS = 3;
const DISMISSED_KEY = "youeye.installRow.dismissed";
const DISMISSED_MAX = 50;

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** The row's one status line ("Installing Immich. Then Jellyfin and Vaultwarden. 1 of 3 ready."). */
export function installRowLineText(line: InstallRowLine, t: Translate, list: (names: string[]) => string): string {
  const count = t("count", { ready: line.ready, total: line.total });
  switch (line.kind) {
    case "installing":
      return [t("installing", { name: line.name }), ...(line.next.length ? [t("then", { names: list(line.next) })] : []), count].join(" ");
    case "blocked":
      return `${t(`blocked.${line.by}`)} ${count}`;
    case "next":
      return `${t("next", { names: list(line.next) })} ${count}`;
    case "ready":
      return count;
  }
}

function readDismissed(): ReadonlySet<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const ids: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string").slice(-DISMISSED_MAX) : []);
  } catch {
    return new Set();
  }
}

export function InstallQueueRowView({ view, urls, variant, onDismiss }: {
  view: InstallRowView;
  /** Where each installed app opens (its id → address), once the home knows it. */
  urls: ReadonlyMap<string, string>;
  variant: "phone" | "desktop";
  onDismiss(jobId: string): void;
}) {
  const t = useTranslations("installRow");
  const locale = useLocale();
  const titleId = useId();
  const list = (names: string[]) => new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
  if (!view.show) return null;
  const place = variant === "phone"
    ? "mx-4 mt-[max(12px,env(safe-area-inset-top))] max-h-[38dvh] min-h-0 overflow-y-auto overscroll-contain"
    : "absolute bottom-6 right-6 z-30 w-[min(400px,calc(100%-3rem))]";
  return (
    <section
      aria-labelledby={titleId}
      data-install-row
      className={`${place} rounded-2xl border border-border/70 bg-background/85 p-3 text-foreground shadow-lg backdrop-blur-xl`}
    >
      <h2 id={titleId} className="text-sm font-semibold">{t("title")}</h2>
      {view.line && <p role="status" className="mt-0.5 text-[13px] leading-snug text-muted-foreground">{installRowLineText(view.line, t, list)}</p>}
      <ul className="mt-2.5 flex gap-2 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {view.tiles.map((tile) => {
          const url = tile.state === "done" && tile.kind === "install" ? urls.get(tile.appId) : undefined;
          const dim = tile.state === "waiting" || tile.state === "running" || tile.state === "failed";
          const face = (
            <>
              {tile.icon
                // The Market's own picture as a data URL: nothing for next/image to fetch or optimise.
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={tile.icon} alt="" width={44} height={44} className={`size-11 rounded-xl bg-white object-contain p-0.5 ${dim ? "opacity-50 grayscale" : ""}`} />
                : <span aria-hidden="true" className={`grid size-11 place-items-center rounded-xl border border-border bg-muted text-base font-semibold ${dim ? "opacity-50" : ""}`}>{tile.name.slice(0, 1).toUpperCase()}</span>}
              <span className="w-full truncate text-xs">{tile.name}</span>
              <span data-tile-state={tile.state} className={`flex items-center gap-1 text-[11px] leading-none ${tile.state === "done" ? "font-medium text-primary" : tile.state === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                {tile.state === "running" && <Loader2 aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" />}
                {t(`state.${tile.state === "done" ? (url ? "open" : "ready") : tile.state}`)}
              </span>
            </>
          );
          const box = "flex w-[76px] shrink-0 flex-col items-center gap-1 rounded-xl px-1 py-1.5 text-center";
          return (
            <li key={tile.id} className="shrink-0">
              {url
                ? <a href={url} className={`${box} outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring`}>{face}</a>
                : <div className={box}>{face}</div>}
            </li>
          );
        })}
      </ul>
      {view.failures.length > 0 && (
        <ul className="mt-2 space-y-2 border-t border-border/70 pt-2">
          {view.failures.map((failure) => (
            <li key={failure.id} className="flex items-start gap-2 text-[13px] leading-snug">
              <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="min-w-0 flex-1">
                <p className="break-words">{failure.error ? t("failed", { name: failure.name, reason: failure.error }) : t("failedNoReason", { name: failure.name })}</p>
                <a href={failure.kind === "install" ? `/market/${encodeURIComponent(failure.appId)}` : "/market"} className="font-medium text-primary hover:underline">
                  {t("inMarket")}
                </a>
              </div>
              <button
                type="button"
                onClick={() => onDismiss(failure.id)}
                aria-label={t("dismiss", { name: failure.name })}
                title={t("dismiss", { name: failure.name })}
                className="-m-1.5 grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function InstallQueueRow({ isAdmin, variant, hidden = false }: {
  isAdmin: boolean;
  variant: "phone" | "desktop";
  /** The home is being edited: nothing is drawn, but an install that ends still brings its app to the home. */
  hidden?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<InstallQueueSnapshot | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(readDismissed);
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  const view = useMemo(() => installRowView(snapshot, dismissed), [snapshot, dismissed]);
  /** A 403 (no longer an admin): the row asks no more. A 401 (the sign-in being renewed) is asked again later. */
  const refused = useRef(false);
  /** The dashboard restarted while the row showed: asked again until the Control Panel has sent it the queue. */
  const [lost, setLost] = useState(false);
  const showed = useRef(false);
  useEffect(() => { showed.current = view.show; }, [view.show]);
  /** The snapshot the last answer left, for `?boot=&revision=` (answers come back out of order). */
  const keptRef = useRef<InstallQueueSnapshot | null>(null);
  /** The installs (their job ids) already seen ended well. */
  const seenDone = useRef<ReadonlySet<string>>(new Set());
  const unmounted = useRef(false);
  useEffect(() => { unmounted.current = false; return () => { unmounted.current = true; }; }, []);

  const load = useCallback(async () => {
    if (!isAdmin || refused.current) return;
    try {
      const kept = keptRef.current;
      const query = kept ? `?boot=${encodeURIComponent(kept.bootId)}&revision=${kept.revision}` : "";
      const response = await fetch(`/api/v1/apps/install-queue${query}`, { cache: "no-store" });
      if (response.status === 403) { refused.current = true; return; }
      if (!response.ok) return;
      const answer: unknown = await response.json();
      if (unmounted.current) return;
      const next = nextInstallQueue(keptRef.current, answer, Date.now());
      if (next) setLost(false);
      else if (showed.current) setLost(true);
      keptRef.current = next;
      setSnapshot(next);
    } catch {
      // The dashboard is restarting: the next look reads it again.
    }
  }, [isAdmin]);

  // Once when the home opens, and when it comes back into view (another tab, the Market, a phone woken).
  useEffect(() => {
    void load();
    const again = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("pageshow", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("pageshow", again);
    };
  }, [load]);

  // Once more a little later: picks confirmed at the hand-off reach the dashboard a moment after the home opens.
  useEffect(() => {
    const timer = setTimeout(() => { if (document.visibilityState === "visible") void load(); }, INSTALL_ROW_LATE_READ_MS);
    return () => clearTimeout(timer);
  }, [load]);

  // The installed apps in the row whose address is not known yet: read when one shows, and again with the polls
  // (each time after a read that failed; a few times for an app the list does not have).
  const unaddressed = view.tiles.filter((tile) => tile.state === "done" && tile.kind === "install" && !urls.has(tile.appId))
    .map((tile) => tile.id).join(" ");
  const unaddressedRef = useRef("");
  const addressReads = useRef(new Map<string, number>());
  const readingAddresses = useRef(false);
  const loadAddresses = useCallback(async () => {
    const reads = addressReads.current;
    const wanted = unaddressedRef.current.split(" ").filter((id) => id && (reads.get(id) ?? 0) < ADDRESS_READS);
    if (!wanted.length || readingAddresses.current) return;
    readingAddresses.current = true;
    try {
      const response = await fetch("/api/v1/apps/drawer", { cache: "no-store" });
      const data = response.ok ? await response.json() as { apps?: { id?: unknown; url?: unknown }[] } | null : null;
      if (unmounted.current || !Array.isArray(data?.apps)) return;
      for (const id of wanted) reads.set(id, (reads.get(id) ?? 0) + 1);
      setUrls(new Map(data.apps.flatMap((app) => typeof app.id === "string" && typeof app.url === "string" && app.url ? [[app.id, app.url] as const] : [])));
    } catch {
      // Asked again with the next poll.
    } finally {
      readingAddresses.current = false;
    }
  }, []);
  useEffect(() => {
    unaddressedRef.current = unaddressed;
    void loadAddresses();
  }, [unaddressed, loadAddresses]);

  // Every 5 seconds, only while the row shows or the dashboard lost it (and the page is in view).
  const asking = view.show || lost;
  useEffect(() => {
    if (!asking) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void load();
      void loadAddresses();
    }, INSTALL_ROW_POLL_MS);
    return () => clearInterval(timer);
  }, [asking, load, loadAddresses]);

  // An install that ended well, not seen before: the home reads its apps again. So do the first ones seen: whether the
  // home read its apps before or after they ended is not known (the dashboard had no snapshot yet, a read failed).
  useEffect(() => {
    if (!snapshot) return;
    const done = new Set(snapshot.jobs.filter((job) => job.state === "done" && job.kind === "install").map((job) => job.id));
    const before = seenDone.current;
    seenDone.current = done;
    if ([...done].some((id) => !before.has(id))) window.dispatchEvent(new Event(HOME_APPS_CHANGED_EVENT));
  }, [snapshot]);

  const dismiss = useCallback((jobId: string) => {
    setDismissed((current) => {
      const next = new Set([...current, jobId]);
      try { window.localStorage.setItem(DISMISSED_KEY, JSON.stringify([...next].slice(-DISMISSED_MAX))); } catch { /* storage refused: dismissed until a reload */ }
      return next;
    });
  }, []);

  if (!isAdmin || hidden) return null;
  return <InstallQueueRowView view={view} urls={urls} variant={variant} onDismiss={dismiss} />;
}
