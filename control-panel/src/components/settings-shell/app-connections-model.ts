/** What the app page's Connections section shows, without React: the list's count and the section use it. */

/** A suggested connection, as `GET /api/suggestions` lists it (lib/bridges/suggestions.ts). */
export interface ConnectionSuggestion {
  id: string;
  type: "bridge" | "internet";
  fromAppId: string;
  fromAppName?: string;
  targetAppId?: string;
  targetAppName?: string;
  targetInstalled?: boolean;
  scope?: "user" | "service";
  dismissed: boolean;
  /** Ticked in the install dialog but not made then: why (lib/bridges/suggestions.ts). */
  failure?: { code: 'busy' | 'error'; at: string };
}

/** A connection, as `GET /api/bridges?appId=` lists it (lib/bridges/store.ts). */
export interface AppConnection {
  id: string;
  from: string;
  to: string;
  direction: "one-way" | "both-ways";
  active: boolean;
  rewirePending?: boolean;
  /** With `rewirePending`: the stopped app it waits for, as the server saw it at this read. */
  waitingFor?: string;
  /** With `rewirePending`: its deferred wiring runs now (both apps run). */
  settingUp?: boolean;
  /** How its connect file went the last time it ran; absent when not known. */
  lastWiring?: { state: "ok" | "failed"; at: string; step?: string; reason?: string };
  /**
   * Its connect file needed its person's own key for this app and had none that works (`GET /api/bridges`):
   * `mine` when the person reading may add it (Add your key).
   */
  keyNeeded?: { app: string; name: string; hint?: string; mine: boolean; anyone?: boolean };
}

/**
 * What a connection's row says under its title: it waits for a stopped app to start (approved while that app was
 * stopped, or unwired by an uninstall that did not complete), it is being set up now, it is connected but its
 * setup failed (with the reason, and Try again), its setup runs again once both apps run, it waits for its
 * target to be installed, or which way it goes.
 */
export type ConnectionState =
  | { kind: "waiting-start"; app: string }
  | { kind: "setting-up" }
  | { kind: "setup-failed"; reason: string; at: string }
  | { kind: "rewire" }
  | { kind: "waiting-install"; app: string }
  | { kind: "one-way" | "both-ways" };

export function connectionState(connection: AppConnection): ConnectionState {
  const failed = connection.active && connection.lastWiring?.state === "failed"
    ? { kind: "setup-failed" as const, reason: connection.lastWiring.reason ?? "", at: connection.lastWiring.at }
    : null;
  if (connection.rewirePending) {
    if (connection.settingUp) return { kind: "setting-up" };
    if (connection.waitingFor) return { kind: "waiting-start", app: connection.waitingFor };
    // Both apps run and its last try failed: the cause says more than "runs again" (the pass keeps trying).
    return failed ?? { kind: "rewire" };
  }
  if (!connection.active) return { kind: "waiting-install", app: connection.to };
  if (failed) return failed;
  return { kind: connection.direction === "both-ways" ? "both-ways" : "one-way" };
}

/** Both apps run and the box sets it up by itself: what the row says is no longer so in a moment. */
export function setUpSoon(connection: AppConnection): boolean {
  return Boolean(connection.rewirePending && !connection.waitingFor);
}

/** An internet grant, as `GET /api/internet-grants?appId=` lists it (lib/bridges/internet-store.ts). */
export interface InternetGrant {
  id: string;
  appId: string;
  hosts: string[];
  blanket: boolean;
}

/** The hosts a grant names, or `null` for one that lets the app reach any host (blanket, or no hosts named). */
export function grantHosts(grant: InternetGrant): string | null {
  const hosts = (grant.hosts ?? []).filter((host) => typeof host === "string" && host.length > 0);
  return grant.blanket || hosts.length === 0 ? null : hosts.join(", ");
}

/** The suggestions that concern `appId` and still wait for a decision. */
export function pendingSuggestionsFor(appId: string, suggestions: ConnectionSuggestion[]): ConnectionSuggestion[] {
  return suggestions.filter((s) => s.type === "bridge" && !s.dismissed && !!s.targetAppId
    && (s.fromAppId === appId || s.targetAppId === appId));
}

/** How many suggestions an app's row in the list should mention: those that can be approved now. */
export function approvableCount(appId: string, suggestions: ConnectionSuggestion[]): number {
  return pendingSuggestionsFor(appId, suggestions).filter((s) => s.targetInstalled !== false).length;
}

/**
 * The names a suggestion row shows. An installed app's own name comes first (`installedName`): the store keeps the
 * app id for the consumer of a reverse suggestion and the want's label for the target of a type-based one. A target
 * that is not installed has only the stored name.
 */
export function suggestionNames(s: ConnectionSuggestion, installedName: (id: string) => string | undefined): { from: string; to: string } {
  const to = s.targetAppId ?? "";
  return {
    from: installedName(s.fromAppId) ?? (s.fromAppName || s.fromAppId),
    to: installedName(to) ?? (s.targetAppName || to),
  };
}

/** One of the app's wants by type, as `GET /api/bridges/providers?appId=` lists it (lib/bridges/providers.ts). */
export interface ProviderChoice {
  type: string;
  name: string;
  providers: Array<{ appId: string; name: string }>;
  connected: string[];
  /** The want takes every provider (`many: true`): one connection each, never a "Use …" switch. */
  many?: true;
}

/**
 * The providers a connection of `appId` can be switched to: for a connection from `appId` to a provider of
 * its wants by type, the other installed providers of every want it fills that `appId` is not connected to. None for
 * a connection to `appId` (the consumer's page switches it), or one that fills no want by type. (A want naming the
 * provider is not listed here: the server refuses a switch that would leave it empty.)
 */
export function switchTargets(
  appId: string,
  connection: AppConnection,
  choices: ProviderChoice[],
  connections: AppConnection[],
): Array<{ appId: string; name: string }> {
  if (connection.from !== appId) return [];
  const connected = new Set(connections.filter((c) => c.from === appId).map((c) => c.to));
  // Every want the connection fills must be filled by the other provider too, or a switch would leave one empty.
  const filled = choices.filter((choice) => choice.providers.some((p) => p.appId === connection.to));
  // A want that takes every provider (`many`) connects each on its own: none is switched for another.
  if (filled.length === 0 || filled.some((choice) => choice.many)) return [];
  return filled[0].providers.filter((p) => p.appId !== connection.to && !connected.has(p.appId)
    && filled.every((choice) => choice.providers.some((q) => q.appId === p.appId)));
}

/**
 * A link, as `GET /api/bridges/links?appId=` lists it (lib/bridges/links.ts): a connection that needs no network path
 * (`connects: - link: true`), made on its own when both apps are installed. Its file runs inside `from` only.
 */
export interface AppLink {
  id: string;
  from: string;
  to: string;
  /** The consumer's entry it was made for: `type:page` shows `to`'s page inside `from`. */
  entry: string;
  /** Off: the owner turned it off; it stays off across updates and restarts. */
  on: boolean;
  pending?: "wire" | "remove";
  /** The provider is gone; the record goes once `from` has undone the setup. Not shown. */
  gone?: true;
  lastWiring?: { state: "ok" | "failed"; at: string; step?: string; reason?: string };
}

/** The links a row is shown for: a link whose provider is gone is being undone and goes by itself. */
export function shownLinks(appId: string, links: AppLink[]): AppLink[] {
  return links.filter((link) => !link.gone && (link.from === appId || link.to === appId));
}

/**
 * A link row's title, from the app page it is shown on: a page link says whose page is shown ("Shows Zigbee2MQTT's
 * page" on the app that shows it, "Home Assistant shows this page" on the app whose page it is); any other link says
 * which app uses which.
 */
export type LinkTitle =
  | { kind: "shows-page"; to: string }
  | { kind: "page-shown-by"; from: string }
  | { kind: "uses"; from: string; to: string };

export function linkTitle(appId: string, link: AppLink): LinkTitle {
  if (link.entry === "type:page") return link.from === appId ? { kind: "shows-page", to: link.to } : { kind: "page-shown-by", from: link.from };
  return { kind: "uses", from: link.from, to: link.to };
}

/**
 * What a link's row says under its title: set up (on its own, with no network path between the apps), set up once
 * `from` runs, its setup failed (with the reason, and Try again), turned off, turned off but its setup is undone once
 * `from` runs, or turned off but undoing it failed. Turn off / Turn on (and Try again) are the row's actions.
 */
export type LinkState =
  | { kind: "ok" }
  | { kind: "waiting" }
  | { kind: "failed"; reason: string; at: string }
  | { kind: "off" }
  | { kind: "turning-off" }
  | { kind: "off-failed"; reason: string; at: string };

export function linkState(link: AppLink): LinkState {
  const failed = link.lastWiring?.state === "failed" ? { reason: link.lastWiring.reason ?? "", at: link.lastWiring.at } : null;
  if (!link.on) {
    if (link.pending === "remove") return { kind: "turning-off" };
    return failed ? { kind: "off-failed", ...failed } : { kind: "off" };
  }
  if (link.pending === "wire") return { kind: "waiting" };
  return failed ? { kind: "failed", ...failed } : { kind: "ok" };
}
