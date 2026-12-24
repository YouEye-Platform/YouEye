"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Switch } from "@/components/ui/switch";
import { refusalReason } from "@/lib/drive/refusals";

/** GET /settings/api/drive's `versions` (lib/drive/service.ts DriveVersionsOverview). */
export interface DriveVersionsOverview {
  available: boolean;
  homes: { on: boolean; chosen: boolean | null; bytes: number | null };
  spaces: Array<{ group: string; on: boolean; chosen: boolean | null; defaultOn: boolean; bytes: number | null;
    /** Its storage can't keep versions. */
    available?: false }>;
  note: { at: string; deleted: number; free: number } | null;
  pausedSince: string | null;
}

/** What a switch sends to PATCH /settings/api/drive/versions: the choice, or null when it is the default again. */
export function versionsChange(target: { kind: "homes" } | { kind: "space"; group: string; defaultOn: boolean }, on: boolean) {
  if (target.kind === "homes") return { homes: on === true ? null : false };
  return { spaces: { [target.group]: on === target.defaultOn ? null : on } };
}

/**
 * Settings → Drive → Older versions: on or off for the Homes and for each space, the room their versions take, and
 * what the box did when its disk was nearly full. A switch saves at once; the row says while it saves.
 */
export function DriveVersionsSection({ versions, nameOf, format, change, onChanged }: {
  versions: DriveVersionsOverview;
  /** A space's name in the admin's language. */
  nameOf: (group: string) => string;
  format: (bytes: number | null | undefined) => string;
  change: (body: unknown) => Promise<void>;
  onChanged: (notice: string) => Promise<void>;
}) {
  const t = useTranslations("driveAdmin.versions");
  const why = useTranslations("driveRefusals");
  const locale = useLocale();
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function toggle(key: string, name: string, body: unknown, on: boolean) {
    setSaving(key);
    setError("");
    try {
      await change(body);
      await onChanged(on ? t("turnedOn", { name }) : t("turnedOff", { name }));
    } catch (failure) {
      const reason = refusalReason(failure, why);
      setError(reason ? t("failedReason", { name, reason }) : t("failed", { name }));
    } finally {
      setSaving(null);
    }
  }

  const line = (on: boolean, chosen: boolean | null, bytes: number | null, offByDefault = false) => {
    const state = on ? t("on") : (chosen === null && offByDefault ? t("offDefault") : t("off"));
    return bytes === null || bytes === undefined || (!on && bytes === 0) ? state : t("withSize", { state, size: format(bytes) });
  };
  const date = (iso: string) => new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "long" });

  return (
    <section aria-labelledby="drive-versions-heading">
      <h2 id="drive-versions-heading" className="mb-1 text-[15px] font-semibold">{t("heading")}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t("description")}</p>
      {!versions.available ? <p className="text-sm text-muted-foreground">{t("needsZfs")}</p> : (
        <>
          {versions.note && (
            <Alert className="mb-3"><AlertDescription>
              {t("guardNote", { date: date(versions.note.at), count: versions.note.deleted, free: Math.round(versions.note.free * 100) })}
            </AlertDescription></Alert>
          )}
          {versions.pausedSince && (
            <Alert className="mb-3"><AlertDescription>{t("paused", { date: date(versions.pausedSince) })}</AlertDescription></Alert>
          )}
          <ul className="settings-group">
            <li className="flex min-h-[3.25rem] min-w-0 items-center gap-x-4 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-medium">{t("homes")}</p>
                <p className="text-[13px] text-muted-foreground tabular-nums">
                  {saving === "homes" ? t("saving") : line(versions.homes.on, versions.homes.chosen, versions.homes.bytes)}
                </p>
              </div>
              <Switch checked={versions.homes.on} disabled={saving !== null} aria-label={t("switchNamed", { name: t("homes") })}
                onCheckedChange={on => void toggle("homes", t("homesName"), versionsChange({ kind: "homes" }, on), on)} />
            </li>
            {versions.spaces.map(space => ({ ...space, name: nameOf(space.group) })).map(space => (
              <li key={space.group} className="flex min-h-[3.25rem] min-w-0 items-center gap-x-4 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[15px] font-medium">{space.name}</p>
                  <p className="text-[13px] text-muted-foreground tabular-nums">
                    {space.available === false ? t("spaceNeedsZfs")
                      : saving === `space:${space.group}` ? t("saving") : line(space.on, space.chosen, space.bytes, !space.defaultOn)}
                  </p>
                </div>
                {space.available !== false && (
                  <Switch checked={space.on} disabled={saving !== null} aria-label={t("switchNamed", { name: space.name })}
                    onCheckedChange={on => void toggle(`space:${space.group}`, space.name,
                      versionsChange({ kind: "space", group: space.group, defaultOn: space.defaultOn }, on), on)} />
                )}
              </li>
            ))}
          </ul>
          {error && <p role="alert" className="mt-2 px-1 text-sm text-destructive">{error}</p>}
          <p className="mt-3 px-1 text-sm text-muted-foreground">{t("foot")}</p>
        </>
      )}
    </section>
  );
}
