"use client";

import { useCallback, useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Bot, KeyRound, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isBoxManageTool } from "@/lib/agents/box-manage-tools";
import { PageHeader } from "./page-header";

interface ActivityLine {
  id: string;
  at: string;
  username: string;
  agent: string;
  kind: string;
  tool: string;
  app: string | null;
  action: string | null;
  outcome: "ok" | "error" | "refused";
  detail: string | null;
}

/**
 * System → Agent activity: every call of everyone's AI agents and personal keys, newest first, with who it acted for.
 * A call that managed the box says so; each person sees their own in Keys and access.
 */
export function AgentActivityClient() {
  const t = useTranslations("agentAccess");
  const format = useFormatter();
  const [lines, setLines] = useState<ActivityLine[] | null>(null);
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const read = useCallback(async (before?: string) => {
    const query = before ? `?before=${encodeURIComponent(before)}` : "";
    const response = await fetch(`/settings/api/agents/all-activity${query}`, { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    return await response.json() as { activity: ActivityLine[]; more: boolean };
  }, []);

  useEffect(() => {
    let live = true;
    read().then(answer => { if (live) { setLines(answer.activity); setMore(answer.more); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [read]);

  async function older() {
    if (!lines?.length) return;
    setLoadingMore(true);
    try {
      const answer = await read(lines[lines.length - 1].at);
      setLines([...lines, ...answer.activity.filter(line => !lines.some(seen => seen.id === line.id))]);
      setMore(answer.more);
    } catch {
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={t("activityTitle")} description={t("activityDescription")} />
      {failed && !lines ? (
        <Alert variant="destructive"><AlertDescription>{t("activityFailed")}</AlertDescription></Alert>
      ) : lines === null ? (
        <div className="flex items-center gap-2 px-1 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />{t("loading")}</div>
      ) : lines.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">{t("activityNone")}</p>
      ) : (
        <>
          <ul className="settings-group">
            {lines.map(line => (
              <li key={line.id} className="flex min-w-0 items-start gap-3.5 px-4 py-2.5">
                <span className="settings-row-icon mt-0.5" aria-hidden="true">
                  {line.kind === "key" ? <KeyRound className="size-[18px]" /> : <Bot className="size-[18px]" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                    <span className="font-medium">{line.agent}</span>
                    <span className="text-muted-foreground">{t("activityFor", { person: line.username })}</span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                    <span className="font-mono text-[13px]">{line.tool}</span>
                    {line.detail ? <span className="min-w-0">{line.detail}</span> : line.app && <span className="text-muted-foreground">{line.app}</span>}
                    {isBoxManageTool(line.tool) && <span className="text-xs text-amber-700 dark:text-amber-400">({t("scopeBoxManage")})</span>}
                  </div>
                </div>
                <div className="shrink-0 text-end text-xs">
                  <div className={line.outcome === "ok" ? "text-muted-foreground" : "text-destructive"}>
                    {line.outcome === "ok" ? t("outcomeOk") : line.outcome === "refused" ? t("outcomeRefused") : t("outcomeError")}
                  </div>
                  <div className="mt-0.5 text-muted-foreground">{format.dateTime(new Date(line.at), { dateStyle: "medium", timeStyle: "short" })}</div>
                </div>
              </li>
            ))}
          </ul>
          {failed && <Alert variant="destructive"><AlertDescription>{t("activityFailed")}</AlertDescription></Alert>}
          {more && (
            <Button variant="outline" size="sm" onClick={() => void older()} disabled={loadingMore}>
              {loadingMore && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("activityOlder")}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
