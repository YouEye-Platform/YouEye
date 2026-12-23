"use client";

import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ChevronRight, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { APP_AUTO_UPDATES_AVAILABLE } from "@/lib/updates/flags";
import type { UpdatesSettingsResponse } from "@/lib/updates/updates-view";
import { PageHeader } from "./page-header";
import { ReleaseChannelSetting } from "./release-channel";
import { deviceZone, timeZoneGroups, zoneCity } from "./time-zones";
import { displayRelease } from "@/lib/version";

const API = "/settings/api/settings/updates";
const HELD_CODES = ["owner-request", "owner-request-awaiting-restart", "busy", "backup", "setup", "failed-before", "window-short", "check-failed", "start-failed", "admission", "waiting-restart"] as const;

async function csrfToken(): Promise<string> {
  const body = await fetch("/settings/api/auth/csrf", { cache: "no-store" }).then((response) => response.json());
  return String(body.csrfToken ?? "");
}

/** "03:00–05:00" in a zone, as a time range in the reader's language. */
function clockRange(start: string, end: string, zone: string, locale: string): string {
  try {
    const format = new Intl.DateTimeFormat(locale, { timeZone: zone, hour: "numeric", minute: "2-digit" });
    return format.formatRange(new Date(start), new Date(end));
  } catch {
    return "";
  }
}

/** The browser's time zone never changes while the page is open: nothing to subscribe to. */
function noSubscription(): () => void {
  return () => {};
}

/**
 * Settings → Updates: whether the server installs updates by itself, the nightly window and the server's time zone
 * it is read in, the release channel, what the nightly update did or why it waits, and what was updated lately.
 * `appsSection` (automatic app updates) sits between the System part and "Recently updated".
 */
export function UpdatesClient({ initial = null, appsSection }: { initial?: UpdatesSettingsResponse | null; appsSection?: React.ReactNode }) {
  const t = useTranslations("settingsUpdates");
  const locale = useLocale();
  const [data, setData] = useState<UpdatesSettingsResponse | null>(initial);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState<"system" | "window" | "timezone" | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [start, setStart] = useState(initial?.settings.window.start ?? "");
  const [end, setEnd] = useState(initial?.settings.window.end ?? "");
  // The browser's zone: null while rendering on the server, so the zone list fills in only in the browser.
  const device = useSyncExternalStore(noSubscription, deviceZone, () => null);

  const accept = useCallback((next: UpdatesSettingsResponse) => {
    setData(next);
    setStart(next.settings.window.start);
    setEnd(next.settings.window.end);
  }, []);

  useEffect(() => {
    if (initial) return;
    const controller = new AbortController();
    void fetch(API, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      const body = await response.json();
      if (!response.ok || !body?.settings) throw new Error("unavailable");
      accept(body);
    }).catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [accept, initial]);

  async function save(change: Record<string, unknown>, what: "system" | "window" | "timezone", saved: string) {
    setSaving(what);
    setStatus(null);
    try {
      const response = await fetch(API, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfToken() },
        body: JSON.stringify(change),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body?.settings) throw new Error(typeof body?.error === "string" ? body.error : "");
      accept(body);
      setStatus({ text: saved, error: false });
    } catch {
      setStatus({ text: t("saveFailed"), error: true });
      if (data) { setStart(data.settings.window.start); setEnd(data.settings.window.end); }
    } finally {
      setSaving(null);
    }
  }

  const zone = data?.settings.timezone ?? null;
  const zoneGroups = useMemo(() => (device && zone ? timeZoneGroups(zone) : []), [device, zone]);

  if (loadError) {
    return <div><PageHeader title={t("title")} description={t("description")} /><p className="settings-note text-destructive" role="alert">{t("loadFailed")}</p></div>;
  }
  if (!data) {
    return <div><PageHeader title={t("title")} description={t("description")} /><p className="settings-note" role="status">{t("loading")}</p></div>;
  }

  const { settings, nextWindow, system, history } = data;
  const windowChanged = start !== settings.window.start || end !== settings.window.end;
  const windowValid = /^\d{2}:\d{2}$/.test(start) && /^\d{2}:\d{2}$/.test(end) && start !== end;
  const boxRange = clockRange(nextWindow.start, nextWindow.end, settings.timezone, locale);
  const yourRange = device && device !== settings.timezone ? clockRange(nextWindow.start, nextWindow.end, device, locale) : "";
  const nextDay = (() => {
    try { return new Intl.DateTimeFormat(locale, { timeZone: settings.timezone, weekday: "long", day: "numeric", month: "long" }).format(new Date(nextWindow.start)); } catch { return ""; }
  })();
  const held = system?.held && (HELD_CODES as readonly string[]).includes(system.held.code) ? system.held : undefined;
  const when = (at: string) => { const date = new Date(at); return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }); };

  return (
    <div>
      <PageHeader title={t("title")} description={t("description")} />
      <div className="settings-sections">
        <section className="settings-section" aria-labelledby="updates-automatic">
          <h2 id="updates-automatic" className="settings-section-title">{t("automatic.title")}</h2>
          <div className="settings-group">
            <label className="settings-item">
              <span className="settings-item-text">
                <span className="settings-item-label">{t("automatic.system")}</span>
                <span className="settings-item-hint">{t("automatic.systemHint")}</span>
              </span>
              {saving === "system" && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />}
              <Switch checked={settings.system} disabled={saving !== null} aria-label={t("automatic.system")}
                onCheckedChange={(on) => void save({ system: on }, "system", on ? t("automatic.systemOn") : t("automatic.systemOff"))} />
            </label>
            <div className="settings-item settings-item-top">
              <span className="settings-item-text">
                <span className="settings-item-label" id="updates-window-label">{t("window.label")}</span>
                <span className="settings-item-hint">{t("window.hint", { zone: zoneCity(settings.timezone) })}</span>
              </span>
              {/* w-32 holds a 12-hour browser's "03:00 AM" beside its clock icon; both times and the dash fit sm:w-72, and Save
                  wraps below them. */}
              <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-72" role="group" aria-labelledby="updates-window-label">
                <Input type="time" className="w-32" aria-label={t("window.start")} value={start} disabled={saving !== null} onChange={(event) => setStart(event.target.value)} />
                <span aria-hidden="true" className="text-muted-foreground">–</span>
                <Input type="time" className="w-32" aria-label={t("window.end")} value={end} disabled={saving !== null} onChange={(event) => setEnd(event.target.value)} />
                {windowChanged && (
                  <Button variant="outline" size="sm" disabled={!windowValid || saving !== null}
                    onClick={() => void save({ window: { start, end } }, "window", t("window.saved"))}>
                    {saving === "window" && <Loader2 className="size-4 animate-spin" />}{t("save")}
                  </Button>
                )}
              </div>
            </div>
            <div className="settings-item">
              <label htmlFor="updates-timezone" className="settings-item-text">
                <span className="settings-item-label">{t("timezone.label")}</span>
                <span className="settings-item-hint">{t("timezone.hint")}</span>
              </label>
              <div className="w-full min-w-0 sm:w-72">
                <select id="updates-timezone" className="settings-select" value={settings.timezone} disabled={!device || saving !== null}
                  onChange={(event) => void save({ timezone: event.target.value }, "timezone", t("timezone.saved", { zone: zoneCity(event.target.value) }))}>
                  {zoneGroups.length === 0 && <option value={settings.timezone}>{zoneCity(settings.timezone)}</option>}
                  {zoneGroups.map(([region, zones]) => (
                    <optgroup key={region || "other"} label={region || t("timezone.other")}>
                      {zones.map(({ zone: name, label }) => <option key={name} value={name}>{label}</option>)}
                    </optgroup>
                  ))}
                </select>
              </div>
            </div>
          </div>
          <p role="status" className={`settings-note empty:hidden ${status?.error ? "text-destructive" : ""}`}>{status?.text ?? ""}</p>
          {(settings.system || (settings.apps && APP_AUTO_UPDATES_AVAILABLE)) && (
            <p className="settings-note">
              {nextWindow.inside ? t("window.now", { range: boxRange }) : t("window.next", { day: nextDay, range: boxRange })}
              {yourRange && ` ${t("window.yourTime", { range: yourRange })}`}
            </p>
          )}
        </section>

        <section className="settings-section" aria-labelledby="updates-system">
          <h2 id="updates-system" className="settings-section-title">{t("system.title")}</h2>
          <div className="settings-group space-y-3 px-4 py-3">
            <p className="text-sm">{data.installedVersion ? t("system.installed", { version: displayRelease(data.installedVersion) }) : t("system.installedUnknown")}</p>
            {system?.current && <p className="text-sm text-muted-foreground" role="status">{t("system.current", { version: displayRelease(system.current.target_version) })}</p>}
            {settings.system && system?.lastCheck && !system.current && (
              <p className="text-sm text-muted-foreground">
                {system.lastCheck.result === "up-to-date" ? t("system.checkedUpToDate", { date: when(system.lastCheck.at) })
                  : system.lastCheck.result === "available" ? t("system.checkedAvailable", { date: when(system.lastCheck.at), version: displayRelease(system.lastCheck.version ?? "") })
                  : system.lastCheck.result === "reinstall" ? t("system.checkedReinstall", { date: when(system.lastCheck.at), version: displayRelease(system.lastCheck.version ?? "") })
                  : t("system.checkFailed", { date: when(system.lastCheck.at) })}
              </p>
            )}
            {settings.system && held && !system?.current && (
              <p className="text-sm text-muted-foreground">{t(`held.${held.code}`, { version: displayRelease(held.detail ?? ""), detail: held.detail ?? "" })}</p>
            )}
            {!settings.system && (
              <p className="text-sm text-muted-foreground">
                {t.rich("system.off", { link: (chunks) => <Link className="settings-link" href="/settings/system">{chunks}</Link> })}
              </p>
            )}
            {(system?.failed.length ?? 0) > 0 && (
              <ul className="space-y-1">
                {system!.failed.map((item) => (
                  <li key={`${item.version}-${item.at}`} className="flex items-start gap-1.5 text-sm text-muted-foreground">
                    <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                    <span>{t("system.notRetried", { version: displayRelease(item.version), date: when(item.at) })}</span>
                  </li>
                ))}
              </ul>
            )}
            <ReleaseChannelSetting />
          </div>
        </section>

        {appsSection}

        <section className="settings-section" aria-labelledby="updates-recent">
          <h2 id="updates-recent" className="settings-section-title">{t("recent.title")}</h2>
          {history.length === 0
            ? <p className="settings-note">{t("recent.empty")}</p>
            : <ul className="settings-group">{history.map((entry) => <HistoryRow key={entry.id} entry={entry} when={when} />)}</ul>}
        </section>
      </div>
    </div>
  );
}

function HistoryRow({ entry, when }: { entry: UpdatesSettingsResponse["history"][number]; when: (at: string) => string }) {
  const t = useTranslations("settingsUpdates");
  const locale = useLocale();
  const tApps = useTranslations("appAutoUpdates");
  const name = entry.kind === "system" ? "YouEye" : entry.name || entry.appId || "";
  // YouEye and native apps in the 0.Y.Z numbering ("0.7"); other apps as they report their versions.
  const shown = (version: string) => entry.kind === "system" || entry.releaseNumbering ? displayRelease(version) : version;
  const failed = entry.result !== "installed";
  // Nothing changed: the nightly job tries the same release again.
  const retry = entry.result === "failed" && entry.retry === true;
  return (
    <li className="settings-item settings-item-top">
      <span className="settings-item-text">
        <span className="settings-item-label">
          {entry.from ? t("recent.fromTo", { name, from: shown(entry.from), to: shown(entry.to) }) : t("recent.to", { name, to: shown(entry.to) })}
        </span>
        <span className="settings-item-hint">
          {when(entry.at)} · {entry.automatic ? t("recent.automatic") : t("recent.byHand")}
        </span>
        {failed && entry.reason && <span className="settings-item-hint break-words">{t("recent.reason", { reason: entry.reason })}</span>}
        {retry && <span className="settings-item-hint">{t("recent.retryHint")}</span>}
        {!failed && !!entry.addedSharedFolders?.length && (
          <span className="settings-item-hint break-words">
            {t("recent.sharedFolders", { name, count: entry.addedSharedFolders.length,
              folders: new Intl.ListFormat(locale, { type: "conjunction" }).format(entry.addedSharedFolders) })}
          </span>
        )}
        {!failed && entry.notes && (
          <details className="group settings-item-hint">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
              {tApps("whatsNew")}
            </summary>
            <p className="mt-1 max-w-prose whitespace-pre-line break-words">{entry.notes}</p>
          </details>
        )}
      </span>
      <span className={`shrink-0 text-sm ${failed && !retry ? "text-destructive" : "text-muted-foreground"}`}>
        {entry.result === "installed" ? t("recent.installed") : entry.result === "rolled-back" ? t("recent.rolledBack") : retry ? t("recent.notYet") : t("recent.failed")}
      </span>
    </li>
  );
}
