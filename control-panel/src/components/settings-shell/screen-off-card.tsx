"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, MonitorOff } from "lucide-react";
import { SCREEN_OFF_MINUTES } from "@/lib/console-access/screen-off";

const API = "/settings/api/appliance/console-access";

async function csrfToken(): Promise<string> {
  const body = await fetch("/settings/api/auth/csrf").then((response) => response.json());
  return body.csrfToken as string;
}

/** The value in force, or null: an older Spine has no such setting (or it can't be read), and the card is hidden. */
async function readScreenOff(): Promise<number | null> {
  try {
    const response = await fetch(API, { cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json();
    return typeof body?.screenOffAfterMinutes === "number" ? body.screenOffAfterMinutes : null;
  } catch {
    return null;
  }
}

/**
 * Settings → System → This machine: after how long without a key press the box's own screen turns off. Saved on
 * change through the console-access route (as the console-access card saves its settings). `initial` skips the first
 * read (tests); null hides the card.
 */
export function ScreenOffCard({ initial }: { initial?: number | null }) {
  const t = useTranslations("screenOff");
  const [minutes, setMinutes] = useState<number | null>(initial ?? null);
  const [loaded, setLoaded] = useState(initial !== undefined);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    if (initial !== undefined) return;
    let stopped = false;
    void readScreenOff().then((value) => {
      if (stopped) return;
      setMinutes(value);
      setLoaded(true);
    });
    return () => { stopped = true; };
  }, [initial]);

  if (!loaded || minutes === null) return null;

  const label = (value: number) => (value === 0 ? t("never") : t("minutes", { minutes: value }));

  async function save(next: number) {
    const previous = minutes;
    setMinutes(next);
    setSaving(true);
    setStatus(null);
    try {
      const response = await fetch(API, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfToken() },
        body: JSON.stringify({ screenOffAfterMinutes: next }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMinutes(previous);
        setStatus({ text: body.error || t("saveFailed"), error: true });
        return;
      }
      const saved = typeof body.screenOffAfterMinutes === "number" ? body.screenOffAfterMinutes : next;
      setMinutes(saved);
      setStatus({ text: saved === 0 ? t("savedNever") : t("saved", { minutes: saved }), error: false });
    } catch {
      setMinutes(previous);
      setStatus({ text: t("saveFailed"), error: true });
    } finally {
      setSaving(false);
    }
  }

  // A value Spine has that is not one of the choices (set by hand) is still shown as it is.
  const choices = (SCREEN_OFF_MINUTES as readonly number[]).includes(minutes) ? [...SCREEN_OFF_MINUTES] : [...SCREEN_OFF_MINUTES, minutes];

  return (
    <section id="screen" className="scroll-mt-20" aria-labelledby="screen-off-title">
      <div className="mb-2 flex items-start justify-between gap-4 px-1">
        <div className="min-w-0">
          <h2 id="screen-off-title" className="flex items-center gap-2 text-[15px] font-semibold">
            <MonitorOff className="size-4 shrink-0" aria-hidden="true" />{t("title")}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t("description")}</p>
        </div>
        {saving && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
      <div className="settings-group">
        <div className="settings-item">
          <label htmlFor="screen-off-after" className="settings-item-text">
            <span className="settings-item-label">{t("label")}</span>
          </label>
          <div className="w-full min-w-0 sm:w-48">
            <select id="screen-off-after" className="settings-select" value={minutes} disabled={saving}
              onChange={(event) => void save(Number(event.target.value))}>
              {choices.map((value) => <option key={value} value={value}>{label(value)}</option>)}
            </select>
          </div>
        </div>
      </div>
      <div className="mt-2 space-y-1.5 px-1 text-xs text-muted-foreground">
        <p>{t("hint")}</p>
        {status && <p role={status.error ? "alert" : "status"} className={status.error ? "text-destructive" : undefined}>{status.text}</p>}
      </div>
    </section>
  );
}
