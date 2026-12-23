"use client";

import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AgentRequestFailed, agentRequest, type AgentGrantView } from "./agent-access-shared";

/** The lifetimes of "for a while" in hours, with their message keys (shared/agent-timeline-seal.ts). */
const HOURS: [number, string][] = [[1, "timelineForHour"], [24, "timelineForDay"], [168, "timelineForWeek"], [720, "timelineFor30Days"]];
type Mode = "once" | "expires" | "always";

/** What a refusal says (lib/identity/agent-timeline.ts and agents.ts timelineGiven). */
const ERRORS: Record<string, string> = {
  timeline_pin: "timelineErrorPin", timeline_wait: "timelineErrorWait", timeline_no_pin: "timelineErrorNoPin",
  timeline_unavailable: "timelineErrorUnavailable", timeline_choice: "timelineErrorChoice", timeline_scope: "entriesNeedsScope",
  timeline_reconnect: "entriesReconnect",
};

/**
 * Details → Timeline entries: whether the agent or key may read the person's timeline entries now and until when, and
 * the way to let it (the timeline PIN once, and for how long) or to stop it. Plain words say the agent's AI service
 * sees every entry it reads and that each read shows under Lately.
 */
export function TimelineEntries({ grant, onChanged }: { grant: AgentGrantView; onChanged: () => Promise<void> }) {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  const [asking, setAsking] = useState(false);
  const [pin, setPin] = useState("");
  const [mode, setMode] = useState<Mode>("once");
  const [hours, setHours] = useState(24);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // What the last Allow or Stop answered, until the list shows something newer than what it showed then.
  const [given, setGiven] = useState<{ over: string; value: AgentGrantView["timeline"] } | null>(null);
  const shown = JSON.stringify(grant.timeline);
  // Once the list shows anything else, it is newer: the override goes for good (it must not come back when the list
  // later returns to what it showed before, after a one-time read is used, say).
  if (given && given.over !== shown) setGiven(null);
  const timeline = given && given.over === shown ? given.value : grant.timeline;
  const holdsScope = grant.scopes.includes("timeline:read");
  const id = `timeline-${grant.id}`;
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" });

  const now = !holdsScope || !timeline
    ? t("entriesOff")
    : timeline.mode === "always"
      ? t("entriesAlways")
      : timeline.mode === "once"
        ? t("entriesOnce", { date: timeline.expiresAt ? when(timeline.expiresAt) : "" })
        : t("entriesUntil", { date: timeline.expiresAt ? when(timeline.expiresAt) : "" });

  async function allow() {
    if (!pin) {
      setError(t("timelineErrorPinMissing"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const answer = await agentRequest<{ timeline: AgentGrantView["timeline"] }>(`/${grant.id}/timeline`, "PUT",
        { pin, mode, ...(mode === "expires" ? { hours } : {}) });
      setGiven({ over: shown, value: answer.timeline });
      setPin("");
      setAsking(false);
      await onChanged();
    } catch (failure) {
      const code = failure instanceof AgentRequestFailed ? failure.code : "";
      setError(t(code === "timeline_reconnect" && grant.kind === "key" ? "entriesKeyTooOld" : ERRORS[code] ?? "entriesFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    setError("");
    try {
      await agentRequest(`/${grant.id}/timeline`, "DELETE");
      setGiven({ over: shown, value: null });
      await onChanged();
    } catch {
      setError(t("entriesFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`}>
      <h4 id={`${id}-title`} className="text-[13px] font-semibold">{t("entriesTitle")}</h4>
      <p className="mt-1 text-sm text-muted-foreground" role="status">{now}</p>
      {!holdsScope ? (
        <p className="mt-1 text-xs text-muted-foreground">{t("entriesNeedsScope")}</p>
      ) : !grant.timelineReady && !timeline ? (
        <p className="mt-1 text-xs text-muted-foreground">{t(grant.kind === "key" ? "entriesKeyTooOld" : "entriesReconnect")}</p>
      ) : asking ? (
        <form className="mt-3 grid gap-3 border-t pt-3" onSubmit={event => { event.preventDefault(); void allow(); }}>
          <p className="text-sm text-amber-700 dark:text-amber-400">{t("consentEntriesSeen", { agent: grant.name })}</p>
          <label htmlFor={`${id}-pin`} className="grid gap-1 text-sm font-medium">
            {t("timelinePin")}
            <Input id={`${id}-pin`} type="password" autoComplete="off" maxLength={1024} value={pin}
              onChange={event => setPin(event.target.value)} disabled={busy} className="max-w-xs" />
          </label>
          <fieldset className="grid gap-2" disabled={busy}>
            <legend className="mb-1 text-sm font-medium">{t("timelineHowLong")}</legend>
            {([["once", "timelineModeOnce", "timelineModeOnceDetail"], ["expires", "timelineModeExpires", "timelineModeExpiresDetail"],
              ["always", "timelineModeAlways", "timelineModeAlwaysDetail"]] as [Mode, string, string][]).map(([value, title, detail]) => (
              <div key={value}>
                <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1 text-sm">
                  <input type="radio" name={`${id}-mode`} value={value} checked={mode === value} onChange={() => setMode(value)}
                    className="mt-0.5 size-4 shrink-0 accent-primary" />
                  <span className="min-w-0">
                    <span className="block">{t(title)}</span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">{t(detail)}</span>
                  </span>
                </label>
                {value === "expires" && mode === "expires" && (
                  <select aria-label={t("timelineHowLong")} value={hours} onChange={event => setHours(Number(event.target.value))}
                    className="ms-7 h-9 rounded-md border bg-transparent px-2 text-sm">
                    {HOURS.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
                  </select>
                )}
              </div>
            ))}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" type="submit" disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("entriesAllow")}
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => { setAsking(false); setPin(""); setError(""); }} disabled={busy}>
              {t("cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => { setAsking(true); setError(""); }} disabled={busy}>
            {t(timeline ? "entriesChange" : "entriesAllowOpen")}
          </Button>
          {timeline && (
            <Button size="sm" variant="outline" className="text-destructive" onClick={() => void stop()} disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("entriesStop")}
            </Button>
          )}
        </div>
      )}
      {error && <Alert variant="destructive" className="mt-2"><AlertDescription>{error}</AlertDescription></Alert>}
    </section>
  );
}
