"use client";

import { useLocale, useTranslations as useInterfaceTranslations } from "next-intl";
import { useCallback, useEffect, useId, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { AppSection, groupClass, rowClass } from "./app-section";
import {
  type AppConnection, type AppLink, type ConnectionSuggestion, type InternetGrant, type ProviderChoice, connectionState, grantHosts,
  linkState, linkTitle, pendingSuggestionsFor, shownLinks, suggestionNames, switchTargets,
} from "./app-connections-model";
import { connectionSuggestions } from "./connection-suggestions-store";

async function csrfToken(): Promise<string> {
  const res = await fetch("/settings/api/auth/csrf", { cache: "no-store" });
  if (!res.ok) throw new Error("csrf");
  return (await res.json()).csrfToken as string;
}

/**
 * The server's own words when it gave them (they name the cause), else nothing; `partial` when the change was half
 * made (a switch whose new provider is connected but whose old one stayed): then "could not be changed" would be wrong.
 */
async function failureReason(res: Response): Promise<{ detail: string; partial: boolean }> {
  const body = await res.json().catch(() => ({}));
  return { detail: typeof body?.error === "string" ? body.error : "", partial: body?.code === "previous_still_connected" };
}

type ConnectionsRead = {
  connections: AppConnection[];
  suggestions: ConnectionSuggestion[];
  grants: InternetGrant[];
  choices: ProviderChoice[];
  links: AppLink[];
};

/**
 * The app's connections, its internet grants, the suggestions that concern it and its wants by type with their
 * providers; `null` when a list could not be read. The suggestions are read through the page's shared store, so the
 * Apps list's counts follow.
 */
async function readConnections(appId: string): Promise<ConnectionsRead | null> {
  try {
    const [bridgesRes, grantsRes, providersRes, linksRes, all] = await Promise.all([
      fetch(`/api/bridges?appId=${encodeURIComponent(appId)}`, { cache: "no-store" }),
      fetch(`/api/internet-grants?appId=${encodeURIComponent(appId)}`, { cache: "no-store" }),
      fetch(`/api/bridges/providers?appId=${encodeURIComponent(appId)}`, { cache: "no-store" }).catch(() => null),
      fetch(`/api/bridges/links?appId=${encodeURIComponent(appId)}`, { cache: "no-store" }).catch(() => null),
      connectionSuggestions.refresh(),
    ]);
    if (!bridgesRes.ok || !grantsRes.ok || !all) return null;
    const bridges = await bridgesRes.json();
    const grants = await grantsRes.json();
    // The providers only add "Use …", and links have their own rows: a failed read shows the section without them,
    // never "could not be loaded" (the network connections and grants stay).
    const providers = providersRes?.ok ? await providersRes.json().catch(() => null) : null;
    const links = linksRes?.ok ? await linksRes.json().catch(() => null) : null;
    return {
      connections: ((Array.isArray(bridges) ? bridges : bridges.bridges) ?? [])
        .filter((b: AppConnection) => b.from === appId || b.to === appId),
      suggestions: pendingSuggestionsFor(appId, all),
      grants: (Array.isArray(grants) ? grants : []).filter((g: InternetGrant) => g.appId === appId),
      choices: Array.isArray(providers?.choices) ? providers.choices : [],
      links: shownLinks(appId, Array.isArray(links?.links) ? links.links : []),
    };
  } catch {
    return null;
  }
}

type Busy = { id: string; action: "approve" | "dismiss" | "disconnect" | "revoke" | "switch" | "retry" | "turn-off" | "turn-on"; to?: string };
/** What the confirmation asks about: disconnecting a connection, revoking an internet grant, or switching a provider. */
type Confirming =
  | { kind: "disconnect"; connection: AppConnection }
  | { kind: "revoke"; grant: InternetGrant }
  | { kind: "switch"; connection: AppConnection; to: string };

/**
 * The app page's Connections section: the connections the app has, with Disconnect, the suggested ones
 * that wait for a decision, with Approve and Dismiss, and an internet grant the app still holds, with Revoke
 * (grants are no longer made, but one made by hand before needs its undo). A connection that fills a want by
 * type offers each other installed provider ("Use …"): one request switches it, and a failure leaves the app
 * with the provider it had. Approving is the same request as
 * `youeye app connect` (`POST /api/suggestions` with `approve`): it creates the connection, activates it and runs the
 * consumer's connect file. Nothing is shown as done before the server confirms it; a failure stays beside its row with the server's
 * reason. A connection whose connect file failed says so with the cause, and Try again runs it again (the same
 * activation, `PATCH /api/bridges/<id>`): the row then shows the new result.
 *
 * Links (connections that need no network path, made on their own) are listed on both apps, with Turn off / Turn on
 * (`POST /api/bridges/links`): off undoes what the app's file set up, on runs it again; a failed run says why, and
 * Try again repeats the same request.
 */
export function AppConnections({ appId, appName, nameOf }: {
  appId: string;
  appName: string;
  /** An installed app's display name, `undefined` for an app that is not installed. */
  nameOf: (id: string) => string | undefined;
}) {
  const translateInterface = useInterfaceTranslations("interface");
  const locale = useLocale();
  const lastTried = (at: string) => {
    const when = new Date(at);
    return Number.isNaN(when.getTime()) ? "" : when.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  };
  const [connections, setConnections] = useState<AppConnection[]>([]);
  const [suggestions, setSuggestions] = useState<ConnectionSuggestion[]>([]);
  const [grants, setGrants] = useState<InternetGrant[]>([]);
  const [choices, setChoices] = useState<ProviderChoice[]>([]);
  const [links, setLinks] = useState<AppLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<Busy | null>(null);
  // A failed change stays beside its row: our sentence, and the server's own words under it when it gave them.
  const [rowError, setRowError] = useState<{ id: string; detail: string; partial?: boolean } | null>(null);
  // Apps an approval restarted to finish it (an app whose image has no DHCP client), said beside the new connection.
  const [restartNotice, setRestartNotice] = useState<{ id: string; apps: string[] } | null>(null);
  const rowIds = useId();
  const [confirm, setConfirm] = useState<Confirming | null>(null);

  const show = useCallback((read: Awaited<ReturnType<typeof readConnections>>) => {
    if (read) {
      setConnections(read.connections);
      setSuggestions(read.suggestions);
      setGrants(read.grants);
      setChoices(read.choices);
      setLinks(read.links);
    }
    setLoadFailed(!read);
    setLoading(false);
  }, []);
  const load = useCallback(async () => show(await readConnections(appId)), [appId, show]);

  useEffect(() => {
    let live = true;
    void readConnections(appId).then((read) => { if (live) show(read); });
    return () => { live = false; };
  }, [appId, show]);

  const fallback = translateInterface("m5b2cc4b8f41d");
  async function run(target: Busy, request: (csrf: string) => Promise<Response>, done?: (res: Response) => Promise<void>) {
    if (busy) return;
    setBusy(target);
    setRowError(null);
    setRestartNotice(null);
    try {
      const res = await request(await csrfToken());
      if (!res.ok) setRowError({ id: target.id, ...(await failureReason(res)) });
      else await done?.(res);
      // Read the lists again even after a failure: the change may have been made elsewhere (the CLI, another
      // admin), or half made (a connection created whose activation failed).
      await load();
    } catch {
      setRowError({ id: target.id, detail: "" });
    } finally {
      setBusy(null);
    }
  }

  const approve = (s: ConnectionSuggestion) => run({ id: s.id, action: "approve" }, (csrf) => fetch("/api/suggestions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ action: "approve", id: s.id }),
  }), async (res) => {
    const answer = await res.clone().json().catch(() => null) as { bridgeId?: unknown; restarted?: unknown } | null;
    const apps = Array.isArray(answer?.restarted) ? answer.restarted.filter((app): app is string => typeof app === "string") : [];
    if (typeof answer?.bridgeId === "string" && apps.length > 0) setRestartNotice({ id: answer.bridgeId, apps });
  });
  const dismiss = (s: ConnectionSuggestion) => run({ id: s.id, action: "dismiss" }, (csrf) => fetch("/api/suggestions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ action: "dismiss", id: s.id }),
  }));
  const disconnect = (c: AppConnection) => run({ id: c.id, action: "disconnect" }, (csrf) => fetch(`/api/bridges/${encodeURIComponent(c.id)}`, {
    method: "DELETE",
    headers: { "X-CSRF-Token": csrf },
  }));
  const revoke = (g: InternetGrant) => run({ id: g.id, action: "revoke" }, (csrf) => fetch(`/api/internet-grants/${encodeURIComponent(g.id)}`, {
    method: "DELETE",
    headers: { "X-CSRF-Token": csrf },
  }));

  const retry = (c: AppConnection) => run({ id: c.id, action: "retry" }, (csrf) => fetch(`/api/bridges/${encodeURIComponent(c.id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ action: "activate" }),
  }));

  const switchTo = (c: AppConnection, to: string) => run({ id: c.id, action: "switch", to }, (csrf) => fetch("/api/bridges/switch", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ from: c.from, replaces: c.to, to }),
  }));

  const turn = (l: AppLink, on: boolean, action: Busy["action"]) => run({ id: l.id, action }, (csrf) => fetch("/api/bridges/links", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ from: l.from, to: l.to, entry: l.entry, on }),
  }));

  const label = (id: string) => nameOf(id) ?? choices.flatMap((ch) => ch.providers).find((p) => p.appId === id)?.name ?? id;
  const errorFor = (id: string) => rowError?.id === id
    ? (
      <div role="alert" className="mt-1 text-[13px] text-destructive">
        {!(rowError.partial && rowError.detail) && (
          <p className="flex items-center gap-1.5"><AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />{fallback}</p>
        )}
        {rowError.detail && <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">{rowError.detail}</p>}
      </div>
    )
    : null;
  const restartedFor = (id: string) => restartNotice?.id === id
    ? restartNotice.apps.map((app) => (
      <p key={app} role="status" className="mt-1 text-[13px] text-muted-foreground">
        {translateInterface("mf5d85a20829f", { app: label(app) })}
      </p>
    ))
    : null;
  /** The row's title names both apps: each button of the row is described by it ("Approve", "Nextcloud can use …"). */
  const titleId = (id: string) => `${rowIds}-${id}`;
  const spinner = <Loader2 className="animate-spin" aria-hidden />;

  return (
    <AppSection id="connections" title={translateInterface("mdc273117482b")} description={translateInterface("m0c420ea290e0", { app: appName })}>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.kind === "disconnect"
          ? translateInterface("m78148aaa805a", { from: label(confirm.connection.from), to: label(confirm.connection.to) })
          : confirm?.kind === "revoke" ? translateInterface("m1ac70c9589cd", { app: appName })
          : confirm?.kind === "switch" ? translateInterface("m943ebc6ddfae", { app: appName, other: label(confirm.to), current: label(confirm.connection.to) })
          : ""}
        description={confirm?.kind === "disconnect"
          ? translateInterface("m6e6e13ff28bc", { from: label(confirm.connection.from), to: label(confirm.connection.to) })
          : confirm?.kind === "revoke" ? translateInterface("m10c89e1bddf0", { app: appName })
          : confirm?.kind === "switch" ? translateInterface("ma64c35b6c05e", { app: appName, other: label(confirm.to), current: label(confirm.connection.to) })
          : undefined}
        confirmLabel={confirm?.kind === "revoke" ? translateInterface("m87e6d00bbf53")
          : confirm?.kind === "switch" ? translateInterface("m83a040302e4d", { other: label(confirm.to) })
          : translateInterface("macfc5be785a9")}
        destructive={confirm?.kind !== "switch"}
        confirmDisabled={busy !== null}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const c = confirm;
          setConfirm(null);
          if (c?.kind === "disconnect") void disconnect(c.connection);
          else if (c?.kind === "revoke") void revoke(c.grant);
          else if (c?.kind === "switch") void switchTo(c.connection, c.to);
        }}
      />
      {loading ? (
        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">{spinner}{translateInterface("m47d2a515ef2f")}</div>
      ) : loadFailed ? (
        <p role="alert" className="flex items-center gap-2 py-2 text-sm text-muted-foreground"><AlertCircle className="h-4 w-4 shrink-0" aria-hidden />{translateInterface("mb9db095f614a")}</p>
      ) : suggestions.length === 0 && connections.length === 0 && links.length === 0 && grants.length === 0 ? (
        <p className="text-sm text-muted-foreground">{translateInterface("mbc3c7686445c", { app: appName })}</p>
      ) : (
        <ul className={groupClass}>
          {suggestions.map((s) => {
            const { from, to } = suggestionNames(s, nameOf);
            const installed = s.targetInstalled !== false;
            const mine = busy?.id === s.id;
            return (
              <li key={s.id} className={rowClass}>
                <div className="min-w-0">
                  <p id={titleId(s.id)} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{translateInterface("m7b0526da26e5", { from, to })}</p>
                  <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                    {installed ? translateInterface("m8c8eb54074f4", { from }) : translateInterface("me1d37689abed", { to })}
                    {s.scope === "user" ? ` ${translateInterface("m6f90797e1749")}` : s.scope === "service" ? ` ${translateInterface("m287ff2d5346e")}` : ""}
                  </p>
                  {s.failure && installed && (
                    <p className="mt-0.5 flex items-start gap-1.5 text-[13px] leading-relaxed text-destructive [overflow-wrap:anywhere]">
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />{translateInterface(s.failure.code === "busy" ? "connectionFailedAtInstallBusy" : "connectionFailedAtInstallError")}
                    </p>
                  )}
                  {errorFor(s.id)}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {installed && (
                    <Button size="sm" onClick={() => void approve(s)} disabled={busy !== null} aria-describedby={titleId(s.id)} aria-busy={mine && busy?.action === "approve"}>
                      {mine && busy?.action === "approve" && spinner}{translateInterface("m6007acbe30b2")}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => void dismiss(s)} disabled={busy !== null} aria-describedby={titleId(s.id)} aria-busy={mine && busy?.action === "dismiss"}>
                    {mine && busy?.action === "dismiss" && spinner}{translateInterface("m48845bff334a")}
                  </Button>
                </div>
              </li>
            );
          })}
          {connections.map((c) => {
            const mine = busy?.id === c.id;
            const others = switchTargets(appId, c, choices, connections);
            const shown = connectionState(c);
            const state = shown.kind === "waiting-start" ? translateInterface("mfa76f781e48e", { app: label(shown.app) })
              : shown.kind === "setting-up" ? translateInterface("m6691a4df856e")
              : shown.kind === "setup-failed" ? translateInterface("m26b783a2ece1")
              : shown.kind === "rewire" ? translateInterface("ma812e71f3ba9")
              : shown.kind === "waiting-install" ? translateInterface("m5e27a7a74502", { to: label(shown.app) })
              : shown.kind === "both-ways" ? translateInterface("m843f1d33ff4b") : translateInterface("me38352f64711");
            return (
              <li key={c.id} className={rowClass}>
                <div className="min-w-0">
                  <p id={titleId(c.id)} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{translateInterface("m7b02fe45a8ef", { from: label(c.from), to: label(c.to) })}</p>
                  {shown.kind === "setup-failed" ? (
                    <div className="mt-0.5 text-[13px] leading-relaxed">
                      <p className="flex items-center gap-1.5 text-destructive"><AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />{state}</p>
                      {shown.reason && <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">{shown.reason}</p>}
                      <p className="mt-0.5 text-muted-foreground">{translateInterface("m8d4437d19b9e", { from: label(c.from), to: label(c.to) })}</p>
                      {/* When it last ran: a Try again that fails the same way still shows it ran. */}
                      {lastTried(shown.at) && <p className="mt-0.5 text-muted-foreground tabular-nums">{translateInterface("m003250c66ea6", { time: lastTried(shown.at) })}</p>}
                    </div>
                  ) : (
                    <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{state}</p>
                  )}
                  {restartedFor(c.id)}
                  {errorFor(c.id)}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2 self-start sm:self-center">
                  {shown.kind === "setup-failed" && (
                    <Button size="sm" onClick={() => void retry(c)} disabled={busy !== null} aria-describedby={titleId(c.id)} aria-busy={mine && busy?.action === "retry"}>
                      {mine && busy?.action === "retry" && spinner}{translateInterface("md8b8392e2c54")}
                    </Button>
                  )}
                  {others.map((p) => {
                    const switching = mine && busy?.action === "switch" && busy.to === p.appId;
                    return (
                      <Button key={p.appId} size="sm" variant="outline" onClick={() => setConfirm({ kind: "switch", connection: c, to: p.appId })} disabled={busy !== null} aria-describedby={titleId(c.id)} aria-busy={switching}>
                        {switching && spinner}{translateInterface("m83a040302e4d", { other: label(p.appId) })}
                      </Button>
                    );
                  })}
                  <Button size="sm" variant="outline" onClick={() => setConfirm({ kind: "disconnect", connection: c })} disabled={busy !== null} aria-describedby={titleId(c.id)} aria-busy={mine && busy?.action === "disconnect"}>
                    {mine && busy?.action === "disconnect" && spinner}{translateInterface("macfc5be785a9")}
                  </Button>
                </div>
              </li>
            );
          })}
          {links.map((l) => {
            const mine = busy?.id === l.id;
            const title = linkTitle(appId, l);
            const shown = linkState(l);
            const failed = shown.kind === "failed" || shown.kind === "off-failed";
            const state = shown.kind === "ok" ? translateInterface("mb4d3046932d4")
              : shown.kind === "waiting" ? translateInterface("m8ca232ac7a08", { from: label(l.from) })
              : shown.kind === "failed" ? translateInterface("m26b783a2ece1")
              : shown.kind === "off" ? translateInterface("m28078ce25d38")
              : shown.kind === "turning-off" ? translateInterface("md6f73a3d136a", { from: label(l.from) })
              : translateInterface("meaabf74e3210");
            return (
              <li key={l.id} className={rowClass}>
                <div className="min-w-0">
                  <p id={titleId(l.id)} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                    {title.kind === "shows-page" ? translateInterface("m3a1ff6a036c3", { to: label(title.to) })
                      : title.kind === "page-shown-by" ? translateInterface("m0fe8545ad699", { from: label(title.from) })
                      : translateInterface("m7b02fe45a8ef", { from: label(title.from), to: label(title.to) })}
                  </p>
                  {failed ? (
                    <div className="mt-0.5 text-[13px] leading-relaxed">
                      <p className="flex items-center gap-1.5 text-destructive"><AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />{state}</p>
                      {shown.reason && <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">{shown.reason}</p>}
                      <p className="mt-0.5 text-muted-foreground">{translateInterface("m8d4437d19b9e", { from: label(l.from), to: label(l.to) })}</p>
                      {lastTried(shown.at) && <p className="mt-0.5 text-muted-foreground tabular-nums">{translateInterface("m003250c66ea6", { time: lastTried(shown.at) })}</p>}
                    </div>
                  ) : (
                    <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{state}</p>
                  )}
                  {errorFor(l.id)}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2 self-start sm:self-center">
                  {/* Try again repeats what failed: the file (on) or the undo (off). */}
                  {failed && (
                    <Button size="sm" onClick={() => void turn(l, l.on, "retry")} disabled={busy !== null} aria-describedby={titleId(l.id)} aria-busy={mine && busy?.action === "retry"}>
                      {mine && busy?.action === "retry" && spinner}{translateInterface("md8b8392e2c54")}
                    </Button>
                  )}
                  {l.on ? (
                    <Button size="sm" variant="outline" onClick={() => void turn(l, false, "turn-off")} disabled={busy !== null} aria-describedby={titleId(l.id)} aria-busy={mine && busy?.action === "turn-off"}>
                      {mine && busy?.action === "turn-off" && spinner}{translateInterface("m06f0e210b27d")}
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => void turn(l, true, "turn-on")} disabled={busy !== null} aria-describedby={titleId(l.id)} aria-busy={mine && busy?.action === "turn-on"}>
                      {mine && busy?.action === "turn-on" && spinner}{translateInterface("m5a1f096a0d8d")}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
          {grants.map((g) => {
            const mine = busy?.id === g.id;
            const hosts = grantHosts(g);
            return (
              <li key={g.id} className={rowClass}>
                <div className="min-w-0">
                  <p id={titleId(g.id)} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{translateInterface("m5be4df562e52", { app: appName })}</p>
                  <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                    {hosts === null ? translateInterface("m49506b8393d2") : translateInterface("m2ab0161b271b", { hosts })}
                  </p>
                  {errorFor(g.id)}
                </div>
                <Button size="sm" variant="outline" className="shrink-0 self-start sm:self-center" onClick={() => setConfirm({ kind: "revoke", grant: g })} disabled={busy !== null} aria-describedby={titleId(g.id)} aria-busy={mine}>
                  {mine && spinner}{translateInterface("m87e6d00bbf53")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </AppSection>
  );
}
