"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Check, Copy, Loader2, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AgentActivityLine, AgentGrantView } from "@/lib/identity/agents";
import type { AgentAppGrants, OfferedAgentApp } from "@/lib/identity/agent-apps";
import type { BoxCertificate } from "@/lib/agents/box-certificate";
import type { SpineAgentServerStatus } from "@/lib/spine/client";
import { isBoxManageTool } from "@/lib/agents/box-manage-tools";

/** What Settings → Keys and access reads for the AI agents and personal keys sections (GET /settings/api/agents). */
export interface AgentAccessData {
  address: string;
  /** The box's name, for the prompt and the words around it. */
  siteName: string;
  /** Whether the agent's computer has to trust the box's certificate first (trust-box.tsx). */
  certificate: BoxCertificate;
  /** Whether the signed-in person is an admin: only they answer what waits for an admin. */
  admin: boolean;
  server: SpineAgentServerStatus | null;
  /** What the person may give an agent (Manage the box too, for an admin). */
  scopes: string[];
  /** What a personal key may hold: never Manage the box. */
  keyScopes: string[];
  keyDays: (number | null)[];
  agents: AgentGrantView[];
  keys: AgentGrantView[];
  /** The apps agents may use as the person (those with tools for agents that the person may open). */
  apps: OfferedAgentApp[];
}

export type { AgentActivityLine, AgentAppGrants, AgentGrantView, OfferedAgentApp };

/** The message key for each scope (the same words as YouEye ID's consent page). */
export const SCOPE_LABELS: Record<string, "scopeAppsRead" | "scopeNotificationsRead" | "scopeTimelineRead" | "scopeBoxManage"> = {
  "apps:read": "scopeAppsRead",
  "notifications:read": "scopeNotificationsRead",
  "timeline:read": "scopeTimelineRead",
  "box:manage": "scopeBoxManage",
};

export async function csrfToken(): Promise<string> {
  const response = await fetch("/settings/api/auth/csrf", { cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.csrfToken !== "string") throw new Error("csrf");
  return body.csrfToken as string;
}

/** A refused change: the answer's error text, its code (`key_limit`, `invalid_scope`, …) and its status. */
export class AgentRequestFailed extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
  }
}

/** A change to /settings/api/agents…; throws an AgentRequestFailed. */
export async function agentRequest<T>(path: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown): Promise<T> {
  const csrf = await csrfToken();
  const response = await fetch(`/settings/api/agents${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new AgentRequestFailed(typeof answer.error === "string" ? answer.error : String(response.status),
      typeof answer.code === "string" ? answer.code : "", response.status);
  }
  return answer as T;
}

/** The page's data, or null when it could not be read (or `signal` gave up on it). */
export async function readAgentAccess(signal?: AbortSignal): Promise<AgentAccessData | null> {
  try {
    const response = await fetch("/settings/api/agents", { cache: "no-store", signal });
    return response.ok ? await response.json() as AgentAccessData : null;
  } catch {
    return null;
  }
}

export function useAgentAccess() {
  const [data, setData] = useState<AgentAccessData | null>(null);
  // Only the first load's: a reload keeps the list shown meanwhile.
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const apply = useCallback((answer: AgentAccessData | null) => {
    if (answer) setData(answer);
    setFailed(!answer);
    setLoading(false);
  }, []);
  // Only the newest read is applied: an older one that answers later (another row's reload, started before a Save
  // went through) never puts back what the grant was before.
  const latest = useRef(0);
  const read = useCallback(async () => {
    const asked = ++latest.current;
    const answer = await readAgentAccess();
    return asked === latest.current ? answer : undefined;
  }, []);
  const load = useCallback(async () => {
    const answer = await read();
    if (answer !== undefined) apply(answer);
  }, [apply, read]);
  useEffect(() => {
    let live = true;
    void read().then(answer => { if (live && answer !== undefined) apply(answer); });
    return () => { live = false; };
  }, [apply, read]);
  /** Data read elsewhere (the Connect dialog's) is the newest: a read still under way is not applied over it. */
  const take = useCallback((answer: AgentAccessData) => {
    latest.current += 1;
    apply(answer);
  }, [apply]);
  return { data, loading, failed, load, take };
}

/** "Last used 5 minutes ago" or "Never used". */
export function useLastUsed() {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  return (iso: string | null) => (iso ? t("lastUsed", { when: format.relativeTime(new Date(iso)) }) : t("neverUsed"));
}

/** Scopes shown apart, unticked unless chosen, marked powerful: they act on the whole box, for everyone on it. */
export const POWERFUL_SCOPES: readonly string[] = ["box:manage"];

/** The line under a scope that needs one more word. */
const SCOPE_DETAILS: Record<string, "scopeTimelineReadDetail" | "scopeBoxManageDetail"> = {
  "timeline:read": "scopeTimelineReadDetail",
  "box:manage": "scopeBoxManageDetail",
};

export function ScopeTicks({ scopes, chosen, onChange, disabled, idPrefix }: {
  scopes: string[];
  chosen: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  idPrefix: string;
}) {
  const t = useTranslations("agentAccess");
  const plain = scopes.filter(scope => !POWERFUL_SCOPES.includes(scope));
  const powerful = scopes.filter(scope => POWERFUL_SCOPES.includes(scope));
  const tick = (scope: string) => {
    const id = `${idPrefix}-${scope.replace(/[^a-z]/g, "-")}`;
    const label = SCOPE_LABELS[scope];
    const detail = SCOPE_DETAILS[scope];
    return (
      <label key={scope} htmlFor={id} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md py-2 text-sm">
        <input
          id={id}
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-primary"
          checked={chosen.includes(scope)}
          aria-describedby={detail ? `${id}-detail` : undefined}
          onChange={event => onChange(event.target.checked ? [...chosen, scope] : chosen.filter(item => item !== scope))}
        />
        <span className="min-w-0">
          <span className="block">{label ? t(label) : scope}</span>
          {detail && <span id={`${id}-detail`} className="mt-0.5 block text-xs text-muted-foreground">{t(detail)}</span>}
        </span>
      </label>
    );
  };
  return (
    <fieldset className="grid gap-2" disabled={disabled}>
      <legend className="sr-only">{t("scopesLegend")}</legend>
      {plain.map(tick)}
      {powerful.length > 0 && (
        <div className="mt-1 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-1">
          <div className="flex items-center gap-1.5 pt-2 text-xs font-semibold text-amber-700 dark:text-amber-400">
            <ShieldAlert className="size-3.5" aria-hidden="true" />{t("consentPowerful")}
          </div>
          {powerful.map(tick)}
        </div>
      )}
    </fieldset>
  );
}

/** The grant's apps among those offered now (an app no longer installed or no longer the person's is left out). */
export function offeredGrantApps(apps: OfferedAgentApp[], given: AgentAppGrants): AgentAppGrants {
  const kept: AgentAppGrants = {};
  for (const app of apps) if (given[app.id]) kept[app.id] = given[app.id] === "change" && app.change ? "change" : "read";
  return kept;
}

/**
 * Details keeps only what the person changed (an app → read, change or none; a scope → on or off), on top of the grant
 * as the page last read it. An edit stays until the grant shows it (a Save that went through and a reload that read
 * it), so a failed or late reload never takes it back; Save sends only the edited apps (as the apps it changes) and
 * the scopes only when one was edited, so what was changed elsewhere is not put back.
 */
export type AgentAppEdits = Record<string, "read" | "change" | null>;

const appAccess = (app: OfferedAgentApp, access: "read" | "change" | null | undefined) =>
  access ? (access === "change" && app.change ? "change" : "read") : null;

/** The app ticks shown: the grant's apps among those offered now, with the person's edits on top. */
export function editedAppGrants(apps: OfferedAgentApp[], held: AgentAppGrants, edits: AgentAppEdits): AgentAppGrants {
  const ticks: AgentAppGrants = {};
  for (const app of apps) {
    const access = appAccess(app, Object.hasOwn(edits, app.id) ? edits[app.id] : held[app.id]);
    if (access) ticks[app.id] = access;
  }
  return ticks;
}

/**
 * The edits once the ticks are `next`: only the apps whose tick the person just changed get a new edit (or lose theirs
 * when it is back to what the grant holds); the others, and edits for apps away, stay as they are.
 */
export function agentAppEdits(edits: AgentAppEdits, apps: OfferedAgentApp[], held: AgentAppGrants, next: AgentAppGrants): AgentAppEdits {
  const ticks = editedAppGrants(apps, held, edits);
  const kept: AgentAppEdits = { ...edits };
  for (const app of apps) {
    const access = appAccess(app, next[app.id]);
    if (access === (ticks[app.id] ?? null)) continue;
    if (access === appAccess(app, held[app.id])) delete kept[app.id];
    else kept[app.id] = access;
  }
  return kept;
}

/**
 * The edits the grant does not hold yet, compared as stored (an "Also make changes" taken away waits while the app
 * offers no changes, rather than counting as done because both show as read).
 */
export function pendingAppEdits(edits: AgentAppEdits, held: AgentAppGrants): AgentAppEdits {
  return Object.fromEntries(Object.entries(edits).filter(([id, access]) => access !== (held[id] ?? null)));
}

/**
 * What Save sends for the apps: the edited apps offered now whose tick differs from the grant's, as the apps that
 * change (`shownApps`) and what each gets (none: left out of `apps`); null when there is nothing to send.
 */
export function agentAppsToSend(edits: AgentAppEdits, apps: OfferedAgentApp[], held: AgentAppGrants): { apps: AgentAppGrants; shownApps: string[] } | null {
  const changed = apps.filter(app => Object.hasOwn(edits, app.id) && appAccess(app, edits[app.id]) !== appAccess(app, held[app.id]));
  if (changed.length === 0) return null;
  const sent: AgentAppGrants = {};
  for (const app of changed) {
    const access = appAccess(app, edits[app.id]);
    if (access) sent[app.id] = access;
  }
  return { apps: sent, shownApps: changed.map(app => app.id) };
}

/**
 * The grant a Details panel works on: the page's copy, or the one its own last Save answered when that is newer (a
 * reload that failed or was overtaken still leaves the panel with the grant as saved).
 */
export function newerGrant<T extends { updatedAt: string }>(read: T, saved: T | null): T {
  return saved && Date.parse(saved.updatedAt) > Date.parse(read.updatedAt) ? saved : read;
}

/** The scope ticks shown (of `scopes`), the grant's own with the person's edits on top. */
export function editedScopes(scopes: string[], held: string[], edits: Record<string, boolean>): string[] {
  return scopes.filter(scope => (Object.hasOwn(edits, scope) ? edits[scope] : held.includes(scope)));
}

/** The scope edits once the ticks are `next`, of the scopes shown; an edit the grant already shows is done. */
export function agentScopeEdits(edits: Record<string, boolean>, scopes: string[], held: string[], next: string[]): Record<string, boolean> {
  const kept = { ...edits };
  for (const scope of scopes) {
    if (next.includes(scope) !== held.includes(scope)) kept[scope] = next.includes(scope);
    else delete kept[scope];
  }
  return kept;
}

/** The scope edits the grant does not show yet. */
export function pendingScopeEdits(edits: Record<string, boolean>, held: string[]): Record<string, boolean> {
  return Object.fromEntries(Object.entries(edits).filter(([scope, on]) => held.includes(scope) !== on));
}

export function sameAppGrants(a: AgentAppGrants, b: AgentAppGrants): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}

/** A tick per app the agent may use as the person (search and read), and "Also make changes" where the app offers it. */
export function AppTicks({ apps, chosen, onChange, disabled, idPrefix }: {
  apps: OfferedAgentApp[];
  chosen: AgentAppGrants;
  onChange: (next: AgentAppGrants) => void;
  disabled?: boolean;
  idPrefix: string;
}) {
  const t = useTranslations("agentAccess");
  if (apps.length === 0) return null;
  const set = (id: string, access: "read" | "change" | null) => {
    const next = { ...chosen };
    if (access) next[id] = access;
    else delete next[id];
    onChange(next);
  };
  return (
    <fieldset className="grid gap-1" disabled={disabled}>
      <legend className="mb-0.5 text-[13px] font-semibold">{t("appsLegend")}</legend>
      <p className="mb-1 text-xs text-muted-foreground">{t("appsDetail")}</p>
      {apps.map(app => {
        const id = `${idPrefix}-app-${app.id}`;
        return (
          <div key={app.id}>
            <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md py-2 text-sm">
              <input
                id={id}
                type="checkbox"
                className="size-4 accent-primary"
                checked={Boolean(chosen[app.id])}
                onChange={event => set(app.id, event.target.checked ? "read" : null)}
              />
              <span>{app.name}<span className="block text-xs text-muted-foreground">{t("appRead")}</span></span>
            </label>
            {app.change && chosen[app.id] && (
              <label htmlFor={`${id}-change`} className="ms-7 flex min-h-11 cursor-pointer items-center gap-3 rounded-md py-2 text-sm">
                <input
                  id={`${id}-change`}
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={chosen[app.id] === "change"}
                  onChange={event => set(app.id, event.target.checked ? "change" : "read")}
                />
                <span>{t("appChange")}</span>
              </label>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

/** The apps a grant uses as the person, in words ("Uses Immich and Paperless-ngx as you"), or "" with none. */
export function useAppSummary() {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  return (apps: OfferedAgentApp[], given: AgentAppGrants) => {
    const names = apps.filter(app => given[app.id]).map(app => app.name);
    return names.length ? t("appsSummary", { apps: format.list(names, { type: "conjunction" }) }) : "";
  };
}

/** What a grant may do, in words, as the language lists them ("See which apps you have and Read your notifications"), or "Nothing yet". */
export function useScopeSummary() {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  return (scopes: string[]) => {
    const words = scopes.map(scope => (SCOPE_LABELS[scope] ? t(SCOPE_LABELS[scope]) : scope));
    return words.length ? format.list(words, { type: "conjunction" }) : t("scopesNone");
  };
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const t = useTranslations("agentAccess");
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0"
      aria-label={t("copyLabel", { what: label })}
      onClick={() => navigator.clipboard.writeText(value).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); }).catch(() => undefined)}
    >
      {copied ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
      <span aria-live="polite">{copied ? t("copied") : t("copy")}</span>
    </Button>
  );
}

/** A line of text to copy: the address, a command, a key. */
export function CopyLine({ value, label, multiline = false }: { value: string; label: string; multiline?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <code className={`min-w-0 flex-1 rounded-md border bg-muted/40 px-3 py-2 font-mono text-[13px] ${multiline ? "whitespace-pre-wrap break-all" : "truncate"}`} title={value}>
        {value}
      </code>
      <CopyButton value={value} label={label} />
    </div>
  );
}

const ENTRY_PARTS: Record<string, string> = { history: "partHistory", future: "partFuture", imported: "partImported" };

/**
 * The timeline entries one read returned: which part each is in and when it was added (their contents stay locked:
 * the box keeps them encrypted, so even this list names them only by these).
 */
function EntriesRead({ entries }: { entries: NonNullable<AgentActivityLine["entries"]> }) {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  return (
    <details className="w-full text-xs text-muted-foreground">
      <summary className="cursor-pointer py-1">{t("latelyEntries", { count: entries.length })}</summary>
      <ul className="mt-1 grid gap-0.5 ps-4">
        {entries.map(entry => (
          <li key={entry.id} title={entry.id}>
            {t(ENTRY_PARTS[entry.part] ?? "partHistory")}
            {entry.added && `, ${t("entryAdded", { date: format.dateTime(new Date(entry.added), { dateStyle: "medium", timeStyle: "short" }) })}`}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** An agent's or key's calls, newest first; `before` a line, those before it. */
async function readActivity(grantId: string, before?: string): Promise<{ activity: AgentActivityLine[]; more: boolean }> {
  const query = before ? `?before=${encodeURIComponent(before)}` : "";
  const response = await fetch(`/settings/api/agents/${grantId}/activity${query}`, { cache: "no-store" });
  if (!response.ok) throw new Error(String(response.status));
  return await response.json() as { activity: AgentActivityLine[]; more: boolean };
}

/** "Lately": an agent's or key's last calls, and older ones on request (every timeline read stays within reach). */
export function Lately({ grantId }: { grantId: string }) {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  const [lines, setLines] = useState<AgentActivityLine[] | null>(null);
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  useEffect(() => {
    let live = true;
    readActivity(grantId)
      .then(answer => { if (live) { setLines(answer.activity); setMore(answer.more); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [grantId]);
  async function older() {
    if (!lines?.length) return;
    setLoadingOlder(true);
    setFailed(false);
    try {
      const answer = await readActivity(grantId, lines[lines.length - 1].id);
      setLines([...lines, ...answer.activity]);
      setMore(answer.more);
    } catch {
      setFailed(true);
    } finally {
      setLoadingOlder(false);
    }
  }
  return (
    <section>
      <h4 className="text-[13px] font-semibold">{t("lately")}</h4>
      {lines === null ? (
        <p className="mt-1 text-sm text-muted-foreground" role="status">{t(failed ? "latelyFailed" : "loading")}</p>
      ) : lines.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">{t("latelyNone")}</p>
      ) : (
        <ul className="mt-1.5 divide-y text-sm">
          {lines.map(line => (
            <li key={line.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2">
              <span className="font-mono text-[13px]">{line.tool}</span>
              {line.detail ? <span className="min-w-0">{line.detail}</span> : line.app && <span className="text-muted-foreground">{line.app}</span>}
              {isBoxManageTool(line.tool) && <span className="text-xs text-amber-700 dark:text-amber-400">({t("scopeBoxManage")})</span>}
              <span className={line.outcome === "ok" ? "text-muted-foreground" : "text-destructive"}>
                {line.outcome === "ok" ? t("outcomeOk") : line.outcome === "refused" ? t("outcomeRefused") : t("outcomeError")}
              </span>
              <span className="ms-auto text-xs text-muted-foreground">{format.dateTime(new Date(line.at), { dateStyle: "medium", timeStyle: "short" })}</span>
              {line.entries && line.entries.length > 0 && <EntriesRead entries={line.entries} />}
            </li>
          ))}
        </ul>
      )}
      {lines !== null && failed && <p className="mt-1 text-sm text-muted-foreground" role="status">{t("latelyFailed")}</p>}
      {more && (
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void older()} disabled={loadingOlder}>
          {loadingOlder && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("activityOlder")}
        </Button>
      )}
    </section>
  );
}
