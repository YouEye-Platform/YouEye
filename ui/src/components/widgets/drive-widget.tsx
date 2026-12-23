/**
 * Drive Widget: the person's Home in Drive, with the space used of its limit; a click opens Drive's own pages.
 *
 * The dashboard asks only where Drive is (`/api/v1/drive`); the space comes from Drive itself (`/api/usage`, with
 * Drive's own sign-in cookie, which the browser sends on the box's own domain). Before the person has opened Drive
 * once there is no Drive sign-in yet, so the widget shows the way in without the numbers.
 */

"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { DRIVE_APP_ICON } from "@/lib/apps/drive-app";
import { formatDriveBytes, isDriveUsage, type DriveUsage } from "@/lib/drive-address";
import type { WidgetComponentProps } from "./index";

type State =
  | { kind: "loading" }
  | { kind: "off" }
  | { kind: "signed-out"; url: string }
  | { kind: "ready"; url: string; usage: DriveUsage };

/** The gallery draws the widget with these numbers instead of asking Drive. */
const SAMPLE: DriveUsage = { used_bytes: 12_400_000_000, limit_bytes: 50_000_000_000 };
/** The space is asked again this often while the home is open. */
const REFRESH_MS = 5 * 60 * 1000;

export function DriveWidget({ settings }: WidgetComponentProps) {
  const t = useTranslations("widgets.drive");
  const locale = useLocale();
  const sample = settings?.sample === true;
  const [state, setState] = useState<State>(sample ? { kind: "ready", url: "", usage: SAMPLE } : { kind: "loading" });

  useEffect(() => {
    if (sample) return;
    let active = true;
    let url: string | null = null;
    async function refresh() {
      try {
        if (url === null) {
          const res = await fetch("/api/v1/drive", { cache: "no-store" });
          if (!res.ok) {
            // Signed out or the dashboard restarting: ask again at the next refresh.
            if (active) setState({ kind: "off" });
            return;
          }
          const body = await res.json() as { url?: unknown };
          // No Drive yet: asked again at the next refresh, so a Drive switched on later shows up.
          if (typeof body?.url === "string" && body.url) url = body.url;
        }
        if (!url) {
          if (active) setState({ kind: "off" });
          return;
        }
        const res = await fetch(`${url}/api/usage`, { credentials: "include", cache: "no-store" });
        // (A 401 is a visit signed out of Drive; Drive restarting, or unable to check the visit now, says nothing of it.)
        if (res.status >= 500) throw new Error(`Drive answered ${res.status}`);
        const body: unknown = res.ok ? await res.json() : null;
        if (!active) return;
        setState(isDriveUsage(body) ? { kind: "ready", url, usage: body } : { kind: "signed-out", url });
      } catch {
        // Drive not answering (being set up, or another app has its address): the way in stays, without numbers.
        if (active && url) setState((now) => (now.kind === "ready" ? now : { kind: "signed-out", url: url! }));
        else if (active) setState({ kind: "off" });
      }
    }
    void refresh();
    const timer = setInterval(() => { void refresh(); }, REFRESH_MS);
    return () => { active = false; clearInterval(timer); };
  }, [sample]);

  if (state.kind === "off") {
    return (
      <div className="flex h-full items-center gap-3 rounded-xl border border-border/20 bg-card/50 p-3 backdrop-blur-md">
        {/* eslint-disable-next-line @next/next/no-img-element -- Drive's own icon, a small SVG */}
        <img src={DRIVE_APP_ICON} alt="" className="size-7 shrink-0 opacity-60 grayscale" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground/80">{t("title")}</p>
          <p className="text-xs text-muted-foreground">{t("off")}</p>
        </div>
      </div>
    );
  }

  const usage = state.kind === "ready" ? state.usage : null;
  const used = usage?.used_bytes ?? null;
  const limit = usage?.limit_bytes ?? null;
  const share = used !== null && limit ? Math.min(1, used / limit) : null;
  let line = t("open");
  if (state.kind === "loading") line = "";
  else if (used !== null && limit) line = t("usedOf", { used: formatDriveBytes(used, locale), limit: formatDriveBytes(limit, locale) });
  else if (used !== null) line = t("used", { used: formatDriveBytes(used, locale) });
  const href = state.kind === "ready" || state.kind === "signed-out" ? state.url || undefined : undefined;

  return (
    <a
      href={href}
      aria-label={line ? `${t("title")}: ${line}` : t("title")}
      className="flex h-full flex-col justify-center gap-2 rounded-xl border border-border/20 bg-card/50 p-3 text-foreground no-underline backdrop-blur-md transition-colors hover:bg-card/70 focus-visible:outline-2 focus-visible:outline-ring"
      data-drive-widget=""
    >
      <span className="flex min-w-0 items-center gap-2.5">
        {/* eslint-disable-next-line @next/next/no-img-element -- Drive's own icon, a small SVG */}
        <img src={DRIVE_APP_ICON} alt="" className="size-7 shrink-0" />
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold">{t("title")}</span>
          <span className="block truncate text-xs text-muted-foreground tabular-nums" aria-live="polite">{line}</span>
        </span>
      </span>
      {share !== null && (
        <span className="block h-1.5 w-full overflow-hidden rounded-full bg-foreground/10" aria-hidden="true">
          <span
            className={share >= 0.9 ? "block h-full rounded-full bg-destructive" : "block h-full rounded-full bg-primary"}
            style={{ width: `${Math.max(2, Math.round(share * 100))}%` }}
          />
        </span>
      )}
    </a>
  );
}
