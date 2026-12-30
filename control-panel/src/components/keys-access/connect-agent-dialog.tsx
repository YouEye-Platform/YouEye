"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CheckCircle2, ChevronDown, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton, CopyLine, readAgentAccess, type AgentAccessData, type AgentGrantView } from "./agent-access-shared";
import { DialogTabs } from "./dialog-tabs";
import { CertificateHint, NODE_SYSTEM_CERTIFICATES, TrustBox } from "./trust-box";

/**
 * Settings → Keys and access → Connect an agent: one prompt to paste into the agent. The agent reads this box's
 * /agents.md (youeye-api), sets itself up and gives its person the sign-in link; the prompt alone is enough when it
 * can't read that page. On a box with its own certificate the agent's computer has to trust that first, which only its
 * person can do: that step comes before the prompt (trust-box.tsx). Below the prompt the dialog waits and says when the
 * agent is connected. The steps per agent, for setting it up by hand, are folded under it: the same commands as in
 * api/internal/server/agents.md.
 */

/** How long after an answer the list is read again while the dialog waits. */
export const CONNECT_POLL_MS = 3_000;
/** A read without an answer by then counts as failed, so the next one can go. */
const CONNECT_READ_MS = 20_000;

/**
 * Claude's desktop app: its own connectors are reached from Anthropic's cloud, which cannot reach a box on a home
 * network, so it runs a local bridge (mcp-remote, pinned; the sign-in opens the browser) from its config file. The
 * bridge runs on Node.js, which reads the computer's own certificate list only when told to: `systemCertificates`, for
 * a box whose certificate a computer has to be told to trust.
 */
export const MCP_REMOTE_PACKAGE = "mcp-remote@0.19.0";
export function claudeDesktopConfig(address: string, systemCertificates = false): string {
  const env = systemCertificates ? { env: { [NODE_SYSTEM_CERTIFICATES.name]: NODE_SYSTEM_CERTIFICATES.value } } : {};
  return JSON.stringify({ mcpServers: { youeye: { command: "npx", args: ["-y", MCP_REMOTE_PACKAGE, address], ...env } } }, null, 2);
}

/** Claude Code's command: for every project of this person (user scope), not only the folder it is run in. */
export function claudeCodeCommand(address: string): string {
  return `claude mcp add --transport http --scope user youeye ${address}`;
}
export const CLAUDE_CODE_SIGN_IN = "claude mcp login youeye";

/** Codex's command: it starts the sign-in itself. */
export function codexCommand(address: string): string {
  return `codex mcp add youeye --url ${address}`;
}

export function cursorConfig(address: string): string {
  return JSON.stringify({ mcpServers: { youeye: { url: address } } }, null, 2);
}

/** Where this box tells an agent how to connect. */
export function agentInstructions(address: string): string {
  return new URL("/agents.md", address).href;
}

/**
 * The agent that signed in since `before` was read (the newest, when there are several): a new one, or one allowed
 * again. YouEye ID says when an agent last finished a sign-in, so an edit in another tab is none, and neither is an
 * Allow whose answer never reached the agent.
 */
export function newlyConnected(before: AgentGrantView[], now: AgentGrantView[]): AgentGrantView | null {
  const known = new Map(before.map(agent => [agent.id, agent.signedInAt ? Date.parse(agent.signedInAt) : 0]));
  let newest: AgentGrantView | null = null;
  for (const agent of now) {
    if (!agent.signedInAt || Date.parse(agent.signedInAt) <= (known.get(agent.id) ?? 0)) continue;
    if (!newest || Date.parse(agent.signedInAt) > Date.parse(newest.signedInAt!)) newest = agent;
  }
  return newest;
}

/** Whether the agent called the box since it signed in: until then a session open in it may not see YouEye yet. */
export function calledSinceSignIn(agent: AgentGrantView): boolean {
  return Boolean(agent.lastUsedAt && agent.signedInAt && Date.parse(agent.lastUsedAt) > Date.parse(agent.signedInAt));
}

/**
 * Reads again and again until stopped: one read at a time, the next `CONNECT_POLL_MS` after an answer, and none while
 * the tab is hidden (at once when it is seen again). Returns what stops it; no answer is given after that.
 */
export function pollWhileVisible<T>(read: () => Promise<T>, onAnswer: (answer: T) => void): () => void {
  let stopped = false;
  let reading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = async () => {
    clearTimeout(timer);
    if (stopped || reading || document.hidden) return;
    reading = true;
    const answer = await read();
    reading = false;
    if (stopped) return;
    onAnswer(answer);
    timer = setTimeout(() => void next(), CONNECT_POLL_MS);
  };
  const seen = () => { if (!document.hidden) void next(); };
  document.addEventListener("visibilitychange", seen);
  void next();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", seen);
  };
}

/** The agent connected since the dialog opened, or null while it waits. */
function useConnectedAgent(listed: AgentGrantView[], onConnected: (data: AgentAccessData) => void): AgentGrantView | null {
  const [connected, setConnected] = useState<AgentGrantView | null>(null);
  // Compared with the page's list as the dialog opened: an agent that signed in while the dialog was closed (the person
  // came back to look) counts too.
  const [before] = useState(listed);
  const latest = useRef(onConnected);
  useEffect(() => { latest.current = onConnected; });
  useEffect(() => {
    let told = "";
    return pollWhileVisible(() => readAgentAccess(AbortSignal.timeout(CONNECT_READ_MS)), answer => {
      const agent = answer && newlyConnected(before, answer.agents);
      if (!answer || !agent) return;
      setConnected(agent);
      const signIn = `${agent.id} ${agent.signedInAt}`;
      if (told === signIn) return;
      told = signIn;
      latest.current(answer);
    });
  }, [before]);
  return connected;
}

export function ConnectDialog({ data, onConnected, onDetails, onClose }: {
  data: AgentAccessData;
  /** An agent connected: the page shows this newer data. */
  onConnected: (data: AgentAccessData) => void;
  /** Closes the dialog and opens that agent's Details. */
  onDetails: (id: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("agentAccess");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onKeyDown={event => { if (event.key === "Escape") onClose(); }}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} aria-hidden="true" />
      <div role="dialog" aria-modal="true" aria-labelledby="connect-agent-title" className="relative z-10 max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-xl border bg-card p-5 shadow-lg">
        <div className="flex items-start justify-between gap-3">
          <h2 id="connect-agent-title" className="text-[15px] font-semibold">{t("connectTitle")}</h2>
          <Button variant="ghost" size="icon" className="-me-2 -mt-2 shrink-0" onClick={onClose} autoFocus>
            <X className="size-4" aria-hidden="true" /><span className="sr-only">{t("close")}</span>
          </Button>
        </div>
        <ConnectSteps data={data} onConnected={onConnected} onDetails={onDetails} />
      </div>
    </div>
  );
}

/**
 * The prompt: with the box's own certificate (or one its admin uploaded) it also says what to do when the certificate
 * is refused. The agent can't read /agents.md then, so the prompt has to say it.
 */
function usePrompt({ siteName: site, address, certificate }: AgentAccessData): string {
  const t = useTranslations("agentAccess");
  const prompt = t("prompt", { site, address, instructions: agentInstructions(address) });
  if (certificate.kind === "public") return prompt;
  const refused = certificate.kind === "own" ? t("promptOwnCertificate", { site, setting: NODE_SYSTEM_CERTIFICATES.line }) : t("promptCertificate");
  return `${prompt}\n\n${refused}`;
}

function ConnectSteps({ data, onConnected, onDetails }: {
  data: AgentAccessData;
  onConnected: (data: AgentAccessData) => void;
  onDetails: (id: string) => void;
}) {
  const t = useTranslations("agentAccess");
  const connected = useConnectedAgent(data.agents, onConnected);
  const prompt = usePrompt(data);
  return (
    <>
      {data.certificate.kind === "own" && (
        <div className="mt-3 border-b pb-1">
          <TrustBox certificate={data.certificate} siteName={data.siteName} address={data.address} startOpen={data.agents.length === 0} />
        </div>
      )}
      <div className="mt-3 flex items-center justify-between gap-3">
        <h3 className="text-[13px] font-semibold">{t("promptTitle")}</h3>
        <CopyButton value={prompt} label={t("promptLabel")} />
      </div>
      <p className="mt-2 whitespace-pre-wrap rounded-md border bg-muted/40 px-3 py-2.5 text-[13px] leading-relaxed [overflow-wrap:anywhere]">{prompt}</p>
      <p className="mt-3 text-sm text-muted-foreground">{t("promptNext")}</p>
      <CertificateHint certificate={data.certificate} siteName={data.siteName} />
      <div role="status" className="mt-3 rounded-md border px-3 py-2.5 text-sm">
        {connected ? (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="flex min-w-0 flex-1 items-center gap-2 font-medium">
                <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{t("connected", { name: connected.name })}</span>
              </span>
              <Button size="sm" variant="outline" className="[@media(pointer:coarse)]:min-h-11" onClick={() => onDetails(connected.id)}>{t("details")}</Button>
            </div>
            {!calledSinceSignIn(connected) && <p className="mt-1.5 text-muted-foreground">{t("newSession")}</p>}
          </>
        ) : (
          <span className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />{t("waiting")}
          </span>
        )}
      </div>
      <details className="group mt-4 border-t pt-1">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-sm font-medium [&::-webkit-details-marker]:hidden">
          {t("byHand")}<ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <ByHand address={data.address} systemCertificates={data.certificate.kind !== "public"} />
      </details>
    </>
  );
}

type AgentTab = "claude" | "codex" | "desktop" | "cursor" | "other";

/** The address, and per agent the line to paste. */
function ByHand({ address, systemCertificates }: { address: string; systemCertificates: boolean }) {
  const t = useTranslations("agentAccess");
  const [tab, setTab] = useState<AgentTab>("claude");
  // The agents' own names, the same in every language.
  const tabs: { id: AgentTab; name: string }[] = [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
    { id: "desktop", name: "Claude Desktop" },
    { id: "cursor", name: "Cursor" },
    { id: "other", name: t("tabOther") },
  ];
  return (
    <>
      <h3 className="mt-1 text-[13px] font-semibold">{t("address")}</h3>
      <div className="mt-1.5"><CopyLine value={address} label={t("address")} /></div>
      <DialogTabs id="connect" label={t("connectTabs")} tabs={tabs} chosen={tab} onChoose={setTab}>
        {tab === "claude" && (
          <>
            <p className="text-sm text-muted-foreground">{t("claudeSteps")}</p>
            <CopyLine value={claudeCodeCommand(address)} label={t("command")} multiline />
            <CopyLine value={CLAUDE_CODE_SIGN_IN} label={t("command")} multiline />
          </>
        )}
        {tab === "codex" && (
          <>
            <p className="text-sm text-muted-foreground">{t("codexSteps")}</p>
            <CopyLine value={codexCommand(address)} label={t("command")} multiline />
          </>
        )}
        {tab === "desktop" && (
          <>
            <p className="text-sm text-muted-foreground">{t("desktopSteps")}</p>
            <CopyLine value={claudeDesktopConfig(address, systemCertificates)} label={t("settingsText")} multiline />
          </>
        )}
        {tab === "cursor" && (
          <>
            <p className="text-sm text-muted-foreground">{t("cursorSteps")}</p>
            <CopyLine value={cursorConfig(address)} label={t("settingsText")} multiline />
          </>
        )}
        {tab === "other" && <p className="text-sm text-muted-foreground">{t("otherSteps")}</p>}
        <p className="text-sm text-muted-foreground">{t("browserSignIn")}</p>
      </DialogTabs>
      <p className="mt-4 text-sm text-muted-foreground">{t("keyInstead")}</p>
    </>
  );
}
