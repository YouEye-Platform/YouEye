"use client";

import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { KeyRound, Loader2, Plus } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TimelineEntries } from "./agent-timeline-entries";
import {
  AgentRequestFailed, AppTicks, CopyLine, Lately, ScopeTicks, agentRequest, useAgentAccess, useAppSummary, useLastUsed, useScopeSummary,
  type AgentAppGrants, type AgentGrantView, type OfferedAgentApp,
} from "./agent-access-shared";
import { CertificateHint, TrustBox } from "./trust-box";

/**
 * Settings → Keys and access → Personal keys (design A): a key for an agent or a script that can't open a browser.
 * The key is shown once, with Copy; YouEye keeps only its fingerprint, so the list shows `yek_…` and its last four.
 */
export function PersonalKeysSection() {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  const lastUsed = useLastUsed();
  const summary = useScopeSummary();
  const appSummary = useAppSummary();
  const { data, loading, failed, load } = useAgentAccess();
  const [making, setMaking] = useState(false);
  const [made, setMade] = useState<{ key: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<AgentGrantView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    setError("");
    try {
      await agentRequest(`/${revoking.id}`, "DELETE");
      setRevoking(null);
      await load();
    } catch (failure) {
      setRevoking(null);
      // Already revoked (in another tab): the list is read again, and nothing is wrong.
      if (failure instanceof AgentRequestFailed && failure.status === 404) await load();
      else setError(t("revokeFailed"));
    } finally {
      setBusy(false);
    }
  }

  const expiry = (key: AgentGrantView) => {
    if (key.expired) return t("keyExpired");
    if (!key.expiresAt) return t("keyNoExpiry");
    return t("keyExpires", { date: format.dateTime(new Date(key.expiresAt), { dateStyle: "medium" }) });
  };

  return (
    <section className="mt-8" aria-labelledby="personal-keys-heading">
      <div className="mb-2 flex items-center justify-between gap-3 px-1">
        <h2 id="personal-keys-heading" className="text-[15px] font-semibold">{t("keysTitle")}</h2>
        {!making && !made && (
          <Button size="sm" variant="outline" onClick={() => setMaking(true)} disabled={!data}>
            <Plus className="size-4" aria-hidden="true" />{t("newKey")}
          </Button>
        )}
      </div>
      <p className="mb-3 px-1 text-sm text-muted-foreground">{t("keysDescription")}</p>

      {error && <Alert variant="destructive" className="mb-3"><AlertDescription>{error}</AlertDescription></Alert>}

      {made && (
        <div className="mb-4 space-y-2 rounded-[.875rem] border border-primary/40 bg-primary/5 p-4">
          <div className="space-y-2" role="status">
            <p className="text-[15px] font-medium">{t("keyMadeTitle", { name: made.name })}</p>
            <CopyLine value={made.key} label={t("keyLabel")} multiline />
            <p className="text-sm text-muted-foreground">{t("keyShownOnce")}</p>
            <p className="text-sm text-muted-foreground">{t("keyHowToUse")}</p>
          </div>
          {data && <CertificateHint certificate={data.certificate} siteName={data.siteName} />}
          {data?.certificate.kind === "own" && (
            <TrustBox certificate={data.certificate} siteName={data.siteName} address={data.address} startOpen={false} />
          )}
          <Button size="sm" onClick={() => setMade(null)}>{t("done")}</Button>
        </div>
      )}

      {making && data && (
        <NewKeyForm
          scopes={data.keyScopes}
          apps={data.apps ?? []}
          days={data.keyDays}
          onCancel={() => setMaking(false)}
          onMade={async result => { setMaking(false); setMade(result); await load(); }}
        />
      )}

      {failed && !data ? (
        <Alert variant="destructive"><AlertDescription>{t("loadFailed")}</AlertDescription></Alert>
      ) : loading && !data ? (
        <div className="flex items-center gap-2 px-1 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />{t("loading")}</div>
      ) : data && data.keys.length === 0 ? (
        !making && !made && <p className="rounded-[.875rem] border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">{t("keysEmpty")}</p>
      ) : data ? (
        <ul className="settings-group">
          {data.keys.map(key => (
            <li key={key.id} className="min-w-0 px-4 py-2.5">
              <div className="flex min-h-[2.5rem] min-w-0 items-center gap-3.5">
                <span className="settings-row-icon" aria-hidden="true"><KeyRound className="size-[18px]" /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span className="truncate text-[15px] font-medium">{key.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">{`yek_…${key.keyHint}`}</span>
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    <span className="block truncate">{summary(key.scopes)}</span>
                    {appSummary(data.apps ?? [], key.apps ?? {}) && <span className="block truncate">{appSummary(data.apps ?? [], key.apps ?? {})}</span>}
                    <span className="flex flex-wrap gap-x-3">
                      <span className={key.expired ? "text-destructive" : ""}>{expiry(key)}</span>
                      <span>{lastUsed(key.lastUsedAt)}</span>
                    </span>
                  </div>
                </div>
                <Button variant="ghost" size="sm" className="shrink-0 text-destructive [@media(pointer:coarse)]:min-h-11" onClick={() => setRevoking(key)} disabled={busy}>
                  {t("revoke")}<span className="sr-only"> {key.name}</span>
                </Button>
              </div>
              {key.scopes.includes("timeline:read") && !key.expired && <KeyTimeline grant={key} onChanged={load} />}
            </li>
          ))}
        </ul>
      ) : null}

      <ConfirmDialog
        open={revoking !== null}
        title={t("revokeTitle", { name: revoking?.name ?? "" })}
        description={t("revokeBody")}
        confirmLabel={t("revoke")}
        cancelLabel={t("cancel")}
        confirmDisabled={busy}
        destructive
        onConfirm={() => void revoke()}
        onCancel={() => { if (!busy) setRevoking(null); }}
      />
    </section>
  );
}

/**
 * Under a key that may read the timeline: whether it may read the entries, and its last calls, so every read the key
 * makes (with the entries it got) shows to the person, as under an agent's Details.
 */
export function KeyTimeline({ grant, onChanged }: { grant: AgentGrantView; onChanged: () => Promise<void> }) {
  return (
    <div className="mt-2 grid gap-4 border-t pt-2 ps-[3.125rem]">
      <TimelineEntries grant={grant} onChanged={onChanged} />
      <Lately grantId={grant.id} />
    </div>
  );
}

function NewKeyForm({ scopes, apps, days, onCancel, onMade }: {
  scopes: string[];
  apps: OfferedAgentApp[];
  days: (number | null)[];
  onCancel: () => void;
  onMade: (result: { key: string; name: string }) => Promise<void>;
}) {
  const t = useTranslations("agentAccess");
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [chosenApps, setChosenApps] = useState<AgentAppGrants>({});
  const [lifetime, setLifetime] = useState(String(days.includes(90) ? 90 : days[0] ?? "never"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function make() {
    setBusy(true);
    setError("");
    try {
      const answer = await agentRequest<{ key: string; grant: AgentGrantView }>("/keys", "POST", {
        name: name.trim(),
        scopes: chosen,
        apps: chosenApps,
        days: lifetime === "never" ? null : Number(lifetime),
      });
      await onMade({ key: answer.key, name: answer.grant.name });
    } catch (failure) {
      setError(failure instanceof AgentRequestFailed && failure.code === "key_limit" ? t("keyLimit") : t("keyFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="mb-4 space-y-3 rounded-[.875rem] border p-4" onSubmit={event => { event.preventDefault(); void make(); }}>
      <div>
        <label htmlFor="personal-key-name" className="text-[13px] font-semibold">{t("keyName")}</label>
        <Input id="personal-key-name" className="mt-1.5" value={name} maxLength={60} onChange={event => setName(event.target.value)}
          placeholder={t("keyNamePlaceholder")} autoComplete="off" disabled={busy} autoFocus />
      </div>
      <div>
        <p className="mb-1.5 text-[13px] font-semibold">{t("mayDo")}</p>
        <ScopeTicks scopes={scopes} chosen={chosen} onChange={setChosen} disabled={busy} idPrefix="new-key" />
        <div className="mt-3">
          <AppTicks apps={apps} chosen={chosenApps} onChange={setChosenApps} disabled={busy} idPrefix="new-key" />
        </div>
      </div>
      <div>
        <label htmlFor="personal-key-lifetime" className="text-[13px] font-semibold">{t("keyLifetime")}</label>
        <Select value={lifetime} onValueChange={setLifetime} disabled={busy}>
          <SelectTrigger id="personal-key-lifetime" className="mt-1.5 sm:w-60"><SelectValue /></SelectTrigger>
          <SelectContent>
            {days.map(value => (
              <SelectItem key={value ?? "never"} value={value === null ? "never" : String(value)}>
                {value === null ? t("keyLifetimeNever") : t("keyLifetimeDays", { days: value })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || !name.trim() || (chosen.length === 0 && Object.keys(chosenApps).length === 0)}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("makeKey")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={busy}>{t("cancel")}</Button>
      </div>
    </form>
  );
}
