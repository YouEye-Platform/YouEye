"use client";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { UpdatesSettingsResponse } from "@/lib/updates/updates-view";
import { zoneCity } from "./time-zones";

/** One line under the System update: whether updates install by themselves, when (box time), and where to change it. */
export function AutomaticUpdatesLine() {
  const t = useTranslations("settingsUpdates");
  const [settings, setSettings] = useState<UpdatesSettingsResponse["settings"] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/settings/api/settings/updates", { cache: "no-store", signal: controller.signal })
      .then(async (response) => { const body = await response.json(); if (response.ok && body?.settings) setSettings(body.settings); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3 text-sm text-muted-foreground">
    <span className="min-w-0 flex-1">{settings === null ? t("summary.unknown") : settings.system
      ? t("summary.on", { start: settings.window.start, end: settings.window.end, zone: zoneCity(settings.timezone) })
      : t("summary.off")}</span>
    <Link className="settings-link" href="/settings/updates">{t("summary.change")}</Link>
  </div>;
}
