"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { AlertTriangle, Bot, ChevronDown, Loader2, Plus } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  AgentRequestFailed, AppTicks, Lately, ScopeTicks, agentAppEdits, agentAppsToSend, agentRequest, agentScopeEdits,
  editedAppGrants, editedScopes, newerGrant, pendingAppEdits, pendingScopeEdits, useAgentAccess, useAppSummary, useLastUsed,
  useScopeSummary, type AgentAccessData, type AgentAppEdits, type AgentGrantView, type OfferedAgentApp,
} from "./agent-access-shared";
import { WaitingRequests } from "./agent-requests";
import { TimelineEntries } from "./agent-timeline-entries";
import { ConnectDialog } from "./connect-agent-dialog";

/**
 * Settings → Keys and access → AI agents (design A): the agents the person allowed on YouEye ID's consent page, what
 * each may do (and the apps it uses as the person) and when it was last used; Details opens in place (scope and app ticks,
 * Save changes, Timeline entries, Lately, Remove). Connect an agent (connect-agent-dialog.tsx) gives the prompt that
 * lets the agent set itself up and waits until it is connected.
 */
export function AgentsSection() {
  const t = useTranslations("agentAccess");
  const { data, loading, failed, load, take } = useAgentAccess();
  const [connecting, setConnecting] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  function showDetails(id: string) {
    setConnecting(false);
    setOpen(id);
    window.requestAnimationFrame(() => {
      const toggle = document.querySelector<HTMLElement>(`[aria-controls="agent-details-${CSS.escape(id)}"]`);
      toggle?.focus({ preventScroll: true });
      toggle?.closest("li")?.scrollIntoView({ block: "nearest" });
    });
  }

  return (
    <section className="mt-8" aria-labelledby="agents-heading">
      <div className="mb-2 flex items-center justify-between gap-3 px-1">
        <h2 id="agents-heading" className="text-[15px] font-semibold">{t("agentsTitle")}</h2>
        <Button size="sm" variant="outline" onClick={() => setConnecting(true)} disabled={!data}>
          <Plus className="size-4" aria-hidden="true" />{t("connect")}
        </Button>
      </div>
      <p className="mb-3 px-1 text-sm text-muted-foreground">{t("agentsDescription")}</p>

      {data && <ServerNotices data={data} />}
      {data?.admin && <WaitingRequests />}

      {failed && !data ? (
        <Alert variant="destructive"><AlertDescription>{t("loadFailed")}</AlertDescription></Alert>
      ) : loading && !data ? (
        <div className="flex items-center gap-2 px-1 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />{t("loading")}</div>
      ) : data && data.agents.length === 0 ? (
        <div className="rounded-[.875rem] border border-dashed px-4 py-6 text-center">
          <Bot className="mx-auto size-5 text-muted-foreground" aria-hidden="true" />
          <p className="mt-2 text-[15px] font-medium">{t("agentsEmptyTitle")}</p>
          <p className="mx-auto mt-1 max-w-prose text-sm text-muted-foreground">{t("agentsEmptyBody")}</p>
        </div>
      ) : data ? (
        <ul className="settings-group">
          {data.agents.map(agent => (
            <AgentRow
              key={agent.id}
              agent={agent}
              scopes={data.scopes}
              apps={data.apps ?? []}
              siteName={data.siteName}
              open={open === agent.id}
              onToggle={() => setOpen(open === agent.id ? null : agent.id)}
              onChanged={load}
            />
          ))}
        </ul>
      ) : null}

      {connecting && data && (
        <ConnectDialog
          data={data}
          onConnected={take}
          onDetails={showDetails}
          onClose={() => setConnecting(false)}
        />
      )}
    </section>
  );
}

function ServerNotices({ data }: { data: AgentAccessData }) {
  const t = useTranslations("agentAccess");
  if (!data.served) {
    return <Alert className="mb-3"><AlertDescription>{t(data.admin ? "notServedAdmin" : "notServed")}</AlertDescription></Alert>;
  }
  if (data.server && (data.server.state === "retrying" || data.server.state === "absent")) {
    return (
      <Alert variant="destructive" className="mb-3">
        <AlertTriangle className="size-4" aria-hidden="true" />
        <AlertDescription>{t("serverDown")}</AlertDescription>
      </Alert>
    );
  }
  return null;
}

function AgentRow({ agent, scopes, apps, siteName, open, onToggle, onChanged }: {
  agent: AgentGrantView;
  scopes: string[];
  apps: OfferedAgentApp[];
  siteName: string;
  open: boolean;
  onToggle: () => void;
  onChanged: () => Promise<void>;
}) {
  const t = useTranslations("agentAccess");
  const lastUsed = useLastUsed();
  const summary = useScopeSummary();
  const appSummary = useAppSummary();
  // Only the person's edits are kept, on top of the grant: the page's copy, or the one this panel's own last Save
  // answered when that is newer (so a failed or overtaken reload leaves the grant as saved). An edit ends when the
  // grant holds it.
  const [savedGrant, setSavedGrant] = useState<AgentGrantView | null>(null);
  const grant = newerGrant(agent, savedGrant);
  const held = grant.apps ?? {};
  const [scopeEdits, setScopeEdits] = useState<Record<string, boolean>>({});
  const [appEdits, setAppEdits] = useState<AgentAppEdits>({});
  const pendingApps = pendingAppEdits(appEdits, held);
  if (Object.keys(pendingApps).length !== Object.keys(appEdits).length) setAppEdits(pendingApps);
  const pendingScopes = pendingScopeEdits(scopeEdits, grant.scopes);
  if (Object.keys(pendingScopes).length !== Object.keys(scopeEdits).length) setScopeEdits(pendingScopes);
  const chosenApps = editedAppGrants(apps, held, appEdits);
  const appsToSend = agentAppsToSend(appEdits, apps, held);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Scopes the grant holds that this person can no longer give (an admin's, after they stopped being one) are shown
  // too: they may be kept or taken away (YouEye ID refuses adding one again).
  const shown = Array.from(new Set([...scopes, ...grant.scopes]));
  const chosen = editedScopes(shown, grant.scopes, scopeEdits);
  const scopesChanged = chosen.length !== grant.scopes.length || chosen.some(scope => !grant.scopes.includes(scope));
  const changed = scopesChanged || appsToSend !== null;
  const panel = `agent-details-${agent.id}`;

  async function save() {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      // Only what the person changed: the scopes when one was edited, and the edited apps as the apps that change
      // (shownApps), so an app or a scope changed elsewhere, or away when the list was read, keeps what it has.
      const answer = await agentRequest<{ grant?: AgentGrantView }>(`/${agent.id}`, "PATCH",
        { ...(scopesChanged ? { scopes: chosen } : {}), ...(appsToSend ?? {}) });
      if (answer.grant) setSavedGrant(answer.grant);
      setSaved(true);
      await onChanged();
    } catch {
      setError(t("saveFailed"));
      // Read the page again: the next Save then starts from the grant as it is (changed elsewhere, say).
      void onChanged();
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError("");
    try {
      await agentRequest(`/${agent.id}`, "DELETE");
      setRemoving(false);
      await onChanged();
    } catch (failure) {
      setRemoving(false);
      // Already removed (in another tab): the list is read again, and nothing is wrong.
      if (failure instanceof AgentRequestFailed && failure.status === 404) await onChanged();
      else setError(t("removeFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="min-w-0">
      <div className="flex min-h-[3.75rem] min-w-0 items-center gap-3.5 px-4 py-2.5">
        <span className="settings-row-icon" aria-hidden="true"><Bot className="size-[18px]" /></span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-medium">{agent.name}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            <span className="block truncate">{summary(grant.scopes)}</span>
            {appSummary(apps, held) && <span className="block truncate">{appSummary(apps, held)}</span>}
            <span className="block">{lastUsed(agent.lastUsedAt)}</span>
          </div>
        </div>
        <Button variant="ghost" size="sm" className="shrink-0 [@media(pointer:coarse)]:min-h-11" aria-expanded={open} aria-controls={panel} onClick={onToggle}>
          {t("details")}
          <ChevronDown className={`size-4 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </Button>
      </div>
      {open && (
        <div id={panel} className="space-y-4 border-t px-4 pb-4 pt-3">
          {agent.software && <p className="text-xs text-muted-foreground">{t("software", { software: agent.software })}</p>}
          <div>
            <h4 className="mb-1.5 text-[13px] font-semibold">{t("mayDo")}</h4>
            <ScopeTicks scopes={shown} chosen={chosen} onChange={next => { setScopeEdits(agentScopeEdits(scopeEdits, shown, grant.scopes, next)); setSaved(false); }} disabled={busy} idPrefix={`agent-${agent.id}`} />
            <div className="mt-3">
              <AppTicks apps={apps} chosen={chosenApps} onChange={next => { setAppEdits(agentAppEdits(appEdits, apps, held, next)); setSaved(false); }} disabled={busy} idPrefix={`agent-${agent.id}`} />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <Button size="sm" onClick={() => void save()} disabled={busy || !changed}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("save")}
              </Button>
              {saved && !changed && <span className="text-sm text-muted-foreground" role="status">{t("saved")}</span>}
            </div>
          </div>
          <TimelineEntries grant={grant} onChanged={onChanged} />
          <Lately grantId={agent.id} />
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          <div className="border-t pt-3">
            <Button size="sm" variant="outline" className="text-destructive" onClick={() => setRemoving(true)} disabled={busy}>
              {t("remove")}
            </Button>
            <p className="mt-1.5 text-xs text-muted-foreground">{t("removeHint")}</p>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={removing}
        title={t("removeTitle", { name: agent.name })}
        description={t("removeBody", { name: agent.name, site: siteName })}
        confirmLabel={t("remove")}
        cancelLabel={t("cancel")}
        confirmDisabled={busy}
        destructive
        onConfirm={() => void remove()}
        onCancel={() => { if (!busy) setRemoving(false); }}
      />
    </li>
  );
}
