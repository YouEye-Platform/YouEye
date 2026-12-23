"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Bot, Loader2, ShieldAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { AgentRequestPersonView } from "@/lib/agents/request-runner";
import { namesIn } from "@/lib/market/household-lines";
import { AgentRequestFailed, agentRequest } from "./agent-access-shared";

/**
 * What an admin's AI agent asked to do on the box and waits for (removing an app, updating YouEye, installing or
 * updating an app the Market would ask about first): Allow or Deny, here
 * on the box. The dashboard notification opens one request's page; the AI agents section lists the waiting ones.
 */
export type AgentRequestView = AgentRequestPersonView;

async function readRequests(): Promise<AgentRequestView[] | null> {
  try {
    const response = await fetch("/settings/api/agents/requests", { cache: "no-store" });
    if (!response.ok) return null;
    return ((await response.json()) as { requests: AgentRequestView[] }).requests;
  } catch {
    return null;
  }
}

async function readRequest(id: string): Promise<AgentRequestView | "missing" | null> {
  try {
    const response = await fetch(`/settings/api/agents/requests/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (response.status === 404) return "missing";
    if (!response.ok) return null;
    return ((await response.json()) as { request: AgentRequestView }).request;
  } catch {
    return null;
  }
}

/** The request in the person's language: "Your AI agent Claude Code wants to uninstall Jellyfin". */
function useRequestTitle() {
  const t = useTranslations("agentAccess");
  return (request: AgentRequestView) => {
    const agent = request.clientName;
    const name = request.appName ?? request.app ?? "";
    // An app nobody checked named itself: its id goes beside that name.
    const app = request.unverified && request.app && request.appName && request.appName !== request.app ? `${name} (${request.app})` : name;
    if (request.action === "install_app") return t("requestInstall", { agent, app });
    if (request.action === "update_app") {
      return request.version ? t("requestUpdateAppTo", { agent, app, version: request.version }) : t("requestUpdateApp", { agent, app });
    }
    if (request.action === "uninstall_app") {
      return request.deleteData ? t("requestUninstallDelete", { agent, app }) : t("requestUninstall", { agent, app });
    }
    return request.version ? t("requestUpdateTo", { agent, version: request.version }) : t("requestUpdate", { agent });
  };
}

function StateLine({ request }: { request: AgentRequestView }) {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" });
  switch (request.state) {
    case "waiting":
      return <p className="text-xs text-muted-foreground">{t("requestExpires", { time: format.dateTime(new Date(request.expiresAt), { timeStyle: "short" }) })}</p>;
    case "running":
      return <p className="flex items-center gap-1.5 text-sm" role="status"><Loader2 className="size-4 animate-spin" aria-hidden="true" />{t("requestRunning")}</p>;
    case "done":
      return <p className="text-sm" role="status">{t("requestDone", { when: when(request.endedAt ?? request.decidedAt ?? request.createdAt) })}{request.outcome ? `: ${request.outcome}` : ""}</p>;
    case "failed":
      return <p className="text-sm text-destructive" role="status">{t("requestFailed")}{request.outcome ? `: ${request.outcome}` : ""}</p>;
    case "denied":
      return <p className="text-sm text-muted-foreground" role="status">{t("requestDenied", { when: when(request.decidedAt ?? request.createdAt) })}</p>;
    case "expired":
      return <p className="text-sm text-muted-foreground" role="status">{t("requestExpired")}</p>;
  }
}

const BODY: Record<AgentRequestView["action"], "requestUninstallBody" | "requestUpdateBody" | "requestInstallBody" | "requestUpdateAppBody"> = {
  uninstall_app: "requestUninstallBody",
  start_youeye_update: "requestUpdateBody",
  install_app: "requestInstallBody",
  update_app: "requestUpdateAppBody",
};

/** One line of what the app runs and asks of the box, as the Market's install dialog says it. */
function useCautionText() {
  const t = useTranslations("agentAccess");
  const locale = useLocale();
  return (caution: NonNullable<AgentRequestView["cautions"]>[number]) => {
    const value = caution.value ?? "";
    const folders = { folders: namesIn(caution.names ?? [], locale), count: caution.names?.length ?? 0 };
    switch (caution.kind) {
      case "image": return t("requestCautionImage", { value });
      case "home_network": return t("requestCautionHomeNetwork", { value });
      case "home_network_refused": return t("requestCautionHomeNetworkRefused");
      case "port": return t("requestCautionPort", { value });
      case "usb": return t("requestCautionUsb", { value });
      case "folders_sees": return t("requestCautionFoldersSees", folders);
      case "folders_changes": return t("requestCautionFoldersChanges", folders);
      case "folders_whole": return t("requestCautionFoldersWhole", folders);
      case "folders_internet": return t("requestCautionFoldersInternet", folders);
      default: return null;
    }
  };
}

/** What allowing it does, and for an install or update what the Market's dialog would have said first. */
function RequestBody({ request }: { request: AgentRequestView }) {
  const t = useTranslations("agentAccess");
  const caution = useCautionText();
  const warnings = [
    ...(request.unverified ? [t("requestUnverified")] : []),
    ...(request.setups?.length ? [t("requestSetups", { files: request.setups.join(", ") })] : []),
    ...(request.cautions ?? []).map(caution).filter((line): line is string => line !== null),
  ];
  return (
    <div className="space-y-1.5 text-sm text-muted-foreground">
      <p>{request.action === "uninstall_app" && request.deleteData ? t("requestUninstallDeleteBody") : t(BODY[request.action])}</p>
      {request.sourceName && (request.action === "install_app" || request.action === "update_app") && <p>{t("requestFrom", { source: request.sourceName })}</p>}
      {warnings.length > 0 && (
        <ul className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-foreground">
          {warnings.map(line => <li key={line} className="flex gap-2"><ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />{line}</li>)}
        </ul>
      )}
    </div>
  );
}

/** One request: what it is, and Allow / Deny while it waits. */
export function AgentRequestCard({ request, onChanged }: { request: AgentRequestView; onChanged: (next: AgentRequestView | null) => void }) {
  const t = useTranslations("agentAccess");
  const title = useRequestTitle();
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [error, setError] = useState("");
  const risky = request.action === "start_youeye_update" || request.deleteData === true || request.unverified === true
    || (request.setups?.length ?? 0) > 0 || (request.cautions ?? []).some(caution => caution.kind !== "image");

  async function decide(decision: "allow" | "deny") {
    setBusy(decision);
    setError("");
    try {
      const answer = await agentRequest<{ request: AgentRequestView }>(`/requests/${encodeURIComponent(request.id)}`, "POST", { decision });
      onChanged(answer.request);
    } catch (failure) {
      if (failure instanceof AgentRequestFailed && (failure.code === "not_waiting" || failure.status === 404)) {
        onChanged(null);
      } else if (failure instanceof AgentRequestFailed && failure.code === "grant_gone") {
        setError(t("requestGrantGone"));
      } else {
        setError(t("requestDecideFailed"));
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex min-w-0 items-start gap-3.5 px-4 py-3">
      <span className="settings-row-icon" aria-hidden="true">{risky ? <ShieldAlert className="size-[18px]" /> : <Bot className="size-[18px]" />}</span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="text-[15px] font-medium">{title(request)}</div>
        {request.state === "waiting" && <RequestBody request={request} />}
        <StateLine request={request} />
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {request.state === "waiting" && (
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" variant={risky ? "destructive" : "default"} className="[@media(pointer:coarse)]:min-h-11" disabled={busy !== null} onClick={() => void decide("allow")}>
              {busy === "allow" && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("requestAllow")}
            </Button>
            <Button size="sm" variant="outline" className="[@media(pointer:coarse)]:min-h-11" disabled={busy !== null} onClick={() => void decide("deny")}>
              {busy === "deny" && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("requestDeny")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Settings → Keys and access → AI agents: "Waiting for you", shown only while something waits. */
export function WaitingRequests() {
  const t = useTranslations("agentAccess");
  const [requests, setRequests] = useState<AgentRequestView[]>([]);
  const load = useCallback(async () => { const next = await readRequests(); if (next) setRequests(next); }, []);
  useEffect(() => {
    let live = true;
    const read = () => void readRequests().then(next => { if (live && next) setRequests(next); });
    read();
    // A request comes while the page is open (the agent asks now): read again now and then.
    const timer = window.setInterval(read, 15_000);
    return () => { live = false; window.clearInterval(timer); };
  }, []);
  const shown = requests.filter(request => request.state === "waiting" || request.state === "running");
  if (!shown.length) return null;
  return (
    <section className="mb-4" aria-labelledby="agent-requests-heading">
      <h3 id="agent-requests-heading" className="mb-2 px-1 text-[13px] font-semibold">{t("requestsTitle")}</h3>
      <ul className="settings-group">
        {shown.map(request => (
          <li key={request.id}>
            <AgentRequestCard request={request} onChanged={() => void load()} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The notification's page: one request. */
export function AgentRequestPage({ id }: { id: string }) {
  const t = useTranslations("agentAccess");
  const [request, setRequest] = useState<AgentRequestView | "missing" | null | undefined>(undefined);
  const load = useCallback(async () => setRequest(await readRequest(id)), [id]);
  useEffect(() => {
    let live = true;
    void readRequest(id).then(next => { if (live) setRequest(next); });
    return () => { live = false; };
  }, [id]);
  useEffect(() => {
    // While it runs, its outcome comes in a moment.
    if (!request || request === "missing" || request.state !== "running") return;
    const timer = window.setTimeout(() => void load(), 3_000);
    return () => window.clearTimeout(timer);
  }, [request, load]);

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">{t("requestPageTitle")}</h1>
      {request === undefined ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />{t("loading")}</div>
      ) : request === null ? (
        <Alert variant="destructive"><AlertDescription>{t("requestLoadFailed")}</AlertDescription></Alert>
      ) : request === "missing" ? (
        <Alert><AlertDescription>{t("requestMissing")}</AlertDescription></Alert>
      ) : (
        <div className="settings-group">
          <AgentRequestCard request={request} onChanged={next => (next ? setRequest(next) : void load())} />
        </div>
      )}
      <p className="text-sm text-muted-foreground">
        <Link href="/settings/keys" className="underline underline-offset-2">{t("requestBack")}</Link>
      </p>
    </div>
  );
}
