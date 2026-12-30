/**
 * Suggestions Engine
 *
 * Scans app `wants` declarations against installed apps to generate
 * connection suggestions. Internet access is NAT on/off (`internet:`), so there are no
 * per-host internet suggestions; `proxy:` scopes are granted per user in the dashboard.
 */

import { readFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { listReadableInstalledApps, readInstallMetadata } from '../market/metadata';
import { readInstalledAppManifest } from '../market/frozen-manifest';
import { sendNotificationToUI } from '../health/notification-bridge';
import { loadBridges } from './store';
import { writeJsonAtomically } from './atomic-json-store';
import type { AppManifest, InstallMetadata, ProvidesSpec, WantSpec } from '../market/types';

const STORE_DIR = '/var/lib/youeye/bridges';
const STORE_FILE = join(STORE_DIR, 'suggestions.json');

export interface Suggestion {
  id: string;
  type: 'bridge' | 'internet';
  fromAppId: string;
  fromAppName: string;
  /** For bridge: target app ID. For internet: null */
  targetAppId?: string;
  targetAppName?: string;
  /** For internet: hosts requested */
  hosts?: string[];
  /** Whether the target app is installed */
  targetInstalled?: boolean;
  /**
   * Connection scope for routing the grant (from the consumer's `want.scope`):
   * `user` = each user grants individually; `service` = one server-wide (owner) grant.
   */
  scope?: 'user' | 'service';
  dismissed: boolean;
  createdAt: string;
  /**
   * The owner ticked it in the install dialog and it could not be made then (`code` why, `at` when):
   * it waits here for a new approval, and Settings says why. A later approval removes the suggestion.
   */
  failure?: { code: InstallConnectionFailure; at: string };
  /**
   * An admin disconnected this pair (Disconnect, or a switch to another provider) and has not connected it since: the
   * dashboard lets the app use the target no more, whatever permission a person gave (`disconnectedTargets`). An
   * approval removes it with the suggestion, a removal of either app too; an update or a cleanup keeps it.
   */
  disconnectedAt?: string;
  /** Kept for `disconnectedAt` alone: the app does not ask for the target now, so it is not listed. */
  unasked?: true;
}

/** No file, or a damaged one, holds no suggestions. One that can't be read is an error: it says what is disconnected. */
async function readStore(): Promise<Suggestion[]> {
  let raw: string;
  try {
    raw = await readFile(STORE_FILE, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return [];
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error('[bridges] The suggestions file is damaged and starts empty:', error);
    return [];
  }
}

async function writeStore(suggestions: Suggestion[]): Promise<void> {
  await mkdir(STORE_DIR, { recursive: true });
  await writeJsonAtomically(STORE_FILE, suggestions);
}

/**
 * One writer at a time. Every change of the store reads it, edits the list and writes it back; two of those at
 * once (an install's suggestions, the cleanup at start, a dismissal) each wrote their own copy and the later one
 * undid the earlier. The queue is kept on `globalThis`: the instrumentation hook and the routes are separate
 * bundles of this module in one process.
 */
const STORE_QUEUE = Symbol.for('youeye.suggestion-store-queue');
function withSuggestionStore<T>(work: () => Promise<T>): Promise<T> {
  const holder = globalThis as unknown as Record<symbol, Promise<unknown> | undefined>;
  const run = (holder[STORE_QUEUE] ?? Promise.resolve()).then(work, work);
  holder[STORE_QUEUE] = run.catch(() => undefined);
  return run;
}

export async function listSuggestions(includesDismissed = false): Promise<Suggestion[]> {
  const suggestions = (await readStore()).filter(s => !s.unasked);
  if (includesDismissed) return suggestions;
  return suggestions.filter(s => !s.dismissed);
}

export function dismissSuggestion(id: string): Promise<void> {
  return withSuggestionStore(async () => {
    const suggestions = await readStore();
    const s = suggestions.find(s => s.id === id);
    if (s) {
      s.dismissed = true;
      delete s.failure; // the owner has decided: why an install did not make it no longer matters
      await writeStore(suggestions);
    }
  });
}

/** The owner drops a suggestion without approving it: a pair they disconnected stays so, its suggestion only goes. */
export function discardSuggestion(id: string): Promise<void> {
  return withSuggestionStore(async () => {
    const suggestions = await readStore();
    const kept = suggestions.filter(s => s.id !== id || s.disconnectedAt);
    for (const s of kept) if (s.id === id) s.dismissed = true;
    await writeStore(kept);
  });
}

/** The apps an admin disconnected `fromAppId` from (`disconnectedAt`). */
export async function disconnectedTargets(fromAppId: string): Promise<Set<string>> {
  return new Set((await readStore()).flatMap((s) =>
    (s.type === 'bridge' && s.fromAppId === fromAppId && s.disconnectedAt && s.targetAppId ? [s.targetAppId] : [])));
}

/**
 * Before an admin's Disconnect ends the connection `from` → `target`: the pair is remembered as disconnected
 * (`disconnectedAt`; it counts once the connection is not active). Throws when it can't be, and nothing is
 * disconnected then. Nothing is remembered for an app that is not installed. The answer takes it back, for a
 * connection that could not be ended.
 */
export function rememberDisconnect(fromAppId: string, targetAppId: string): Promise<() => Promise<void>> {
  const ofPair = (s: Suggestion) => s.type === 'bridge' && s.fromAppId === fromAppId && s.targetAppId === targetAppId;
  return withSuggestionStore(async () => {
    // A record that can't be read is an installed app's.
    for (const appId of [fromAppId, targetAppId]) {
      if (await readInstallMetadata(appId).catch(() => undefined) === null) return async () => undefined;
    }
    const suggestions = await readStore();
    const at = new Date().toISOString();
    const prior = suggestions.find(ofPair);
    const before = prior?.disconnectedAt;
    if (prior) prior.disconnectedAt = at;
    else {
      suggestions.push({
        id: `bridge-${fromAppId}-${targetAppId}`,
        type: 'bridge',
        fromAppId,
        fromAppName: await nameOf(fromAppId),
        targetAppId,
        targetAppName: await nameOf(targetAppId),
        targetInstalled: true,
        scope: 'user',
        dismissed: false,
        createdAt: at,
        disconnectedAt: at,
        unasked: true,
      });
    }
    await writeStore(suggestions);
    return () => withSuggestionStore(async () => {
      const now = await readStore();
      const noted = now.find((s) => ofPair(s) && s.disconnectedAt === at);
      if (!noted) return;
      if (before) noted.disconnectedAt = before;
      else delete noted.disconnectedAt;
      await writeStore(now.filter((s) => s !== noted || prior));
    });
  });
}

const nameOf = (appId: string) => readInstalledAppManifest(appId).then((m) => m.metadata.name || appId, () => appId);

/**
 * An admin disconnected `from` → `target` (Settings → Apps → Connections): the approval removed its
 * suggestion, and suggestions are otherwise made only at an install or an update, so it comes back here, waiting for
 * a new approval, while the consumer still asks for the target and both are installed. A suggestion the admin
 * dismissed is not brought back. No notification: the admin has just chosen this. Returns whether a
 * suggestion is waiting now. In each case the pair is remembered as disconnected (`disconnectedAt`).
 */
export function suggestAgainAfterDisconnect(fromAppId: string, targetAppId: string): Promise<boolean> {
  return withSuggestionStore(async () => {
    const installed = await listReadableInstalledApps();
    const consumer = installed.find((m) => m.appId === fromAppId);
    const target = installed.find((m) => m.appId === targetAppId);
    if (!consumer || !target) return false;
    if ((await loadBridges()).some((b) => b.from === fromAppId && b.to === targetAppId)) return false;
    const targetProvides = await installedProvides(target);
    const want = (await installedWants(consumer)).find((w) => wantResolvesToApp(w, targetAppId, targetProvides));
    const suggestions = await readStore();
    const disconnectedAt = new Date().toISOString();
    const prior = suggestions.find((s) => s.type === 'bridge' && s.fromAppId === fromAppId && s.targetAppId === targetAppId);
    // A suggestion the admin dismissed stays dismissed: the pair was connected without approving it (a bundle
    // wires its members without touching their suggestions), and undoing that is no reason to ask again.
    const waiting = !!want && !prior?.dismissed;
    if (prior) {
      prior.disconnectedAt = disconnectedAt;
      if (want) {
        if (prior.unasked) prior.scope = want.scope ?? 'user';
        delete prior.unasked;
        prior.targetInstalled = true;
      } else prior.unasked = true;
    } else {
      suggestions.push({
        id: `bridge-${fromAppId}-${targetAppId}`,
        type: 'bridge',
        fromAppId,
        fromAppName: await nameOf(fromAppId),
        targetAppId,
        targetAppName: await nameOf(targetAppId),
        targetInstalled: true,
        scope: want?.scope ?? 'user',
        dismissed: false,
        createdAt: disconnectedAt,
        disconnectedAt,
        ...(want ? {} : { unasked: true as const }),
      });
    }
    await writeStore(suggestions);
    return waiting;
  });
}

/**
 * The connection `from` → `target` to approve, named by its two apps (the Market's Connect on an app's page). Both
 * apps are installed and `from`'s installed `connects:` reaches `target` (names it, or a type it provides): the
 * stored suggestion of the pair, a dismissed one included, else the suggestion the install would have made. Null
 * when the installed apps do not declare it, and when it would be a second provider of a type `from` already takes
 * from another installed app: switching providers is Settings' ("Use …"), never a second connection.
 */
export async function suggestionForPair(fromAppId: string, targetAppId: string): Promise<Suggestion | null> {
  if (fromAppId === targetAppId) return null;
  const installed = await listReadableInstalledApps();
  const consumer = installed.find((m) => m.appId === fromAppId);
  const target = installed.find((m) => m.appId === targetAppId);
  if (!consumer || !target) return null;
  const targetProvides = await installedProvides(target);
  const wants = await installedWants(consumer);
  // The entry that names the target first (Search names SearXNG and wants any search engine).
  const want = wants.find((w) => w.appId === targetAppId && !w.link) ?? wants.find((w) => wantResolvesToApp(w, targetAppId, targetProvides));
  if (!want) return null;
  // `many: true` takes every provider of its type, one approval each.
  if (!want.appId && want.type && !want.many) {
    for (const bridge of await loadBridges()) {
      if (bridge.from !== fromAppId || bridge.to === targetAppId) continue;
      const other = installed.find((m) => m.appId === bridge.to);
      if (other && (await installedProvides(other)).some((p) => p.type === want.type)) return null;
    }
  }
  const stored = (await readStore()).find((s) => s.type === 'bridge' && s.fromAppId === fromAppId && s.targetAppId === targetAppId);
  if (stored) return stored;
  return {
    id: `bridge-${fromAppId}-${targetAppId}`,
    type: 'bridge',
    fromAppId,
    fromAppName: fromAppId,
    targetAppId,
    targetAppName: targetAppId,
    targetInstalled: true,
    scope: want.scope ?? 'user',
    dismissed: false,
    createdAt: new Date().toISOString(),
  };
}

/** Why a connection ticked in the install dialog was not made: another operation held one of the apps, or an error. */
export type InstallConnectionFailure = 'busy' | 'error';

/**
 * A connection ticked in the install dialog could not be made: its suggestion keeps why (a code, worded in each
 * language by Settings → Apps → Connections), shown again if it was dismissed before, and stored if the install's
 * suggestions did not store it (`suggestion` is then the one `suggestionForPair` made for the pair).
 */
export function noteSuggestionFailure(suggestion: Suggestion, code: InstallConnectionFailure): Promise<void> {
  return withSuggestionStore(async () => {
    const suggestions = await readStore();
    let s = suggestions.find((c) => c.type === 'bridge' && c.fromAppId === suggestion.fromAppId && c.targetAppId === suggestion.targetAppId);
    if (!s) {
      s = { ...suggestion };
      suggestions.push(s);
    }
    // The owner turned it on in the install dialog: it is shown again, even if it was dismissed before.
    s.dismissed = false;
    s.failure = { code, at: new Date().toISOString() };
    await writeStore(suggestions);
  });
}

/** One connection the install dialog offers: `from` takes `to` (one of them is the app being installed). */
export interface InstallConnectionOffer {
  from: string;
  to: string;
  fromName: string;
  toName: string;
  /** The consumer's words for it (`connects:` `description`), when it has them. */
  description?: string;
  /** The owner dismissed this pair's suggestion before (an earlier install of the app): offered, but not ticked. */
  dismissed?: true;
  /** The consumer's entry says `off_at_install: true`: offered, but not ticked. */
  offAtInstall?: true;
}

/**
 * The connections an install of `manifest` can make right away, both ways: its `connects:` whose target is installed,
 * and the installed apps whose `connects:` reach it (by name, or by a type it provides). Each pair is one
 * `suggestionForPair` approves once the app is installed, every offered pair approved: a type entry without
 * `many: true` takes one provider (the first installed one, unless the consumer is connected to a provider of that
 * type already), and a pair already connected (or approved and waiting for this app) is not offered. Links are never
 * offered (they need no approval). Names are the installed apps' own; the new app's is its manifest's.
 */
export async function connectionsToOfferAtInstall(manifest: AppManifest): Promise<InstallConnectionOffer[]> {
  const appId = manifest.metadata.id;
  const installed = (await listReadableInstalledApps()).filter((m) => m.appId !== appId);
  if (installed.length === 0) return [];
  const bridges = await loadBridges();
  const stored = await readStore();
  const providesByApp = await installedProvidesByApp(installed);
  const names = new Map<string, string>([[appId, manifest.metadata.name || appId]]);
  for (const meta of installed) {
    names.set(meta.appId, await readInstalledAppManifest(meta.appId).then((m) => m.metadata.name || meta.appId, () => meta.appId));
  }
  const offers: InstallConnectionOffer[] = [];
  const offer = (from: string, to: string, want: WantSpec) => {
    const dismissed = stored.some((s) => s.type === 'bridge' && s.fromAppId === from && s.targetAppId === to && s.dismissed);
    offers.push({
      from, to, fromName: names.get(from) ?? from, toName: names.get(to) ?? to,
      ...(want.description ? { description: want.description } : {}),
      ...(dismissed ? { dismissed: true as const } : {}),
      ...(want.offAtInstall ? { offAtInstall: true as const } : {}),
    });
  };
  /** The entry of `wants` that governs `from` → `target` (as `suggestionForPair` picks it). */
  const governing = (wants: WantSpec[], target: string, targetProvides: ProvidesSpec[] | undefined) =>
    wants.find((w) => w.appId === target && !w.link) ?? wants.find((w) => wantResolvesToApp(w, target, targetProvides));
  /** `from` already takes `type` from an installed app other than `except` (a connection, or one offered here). */
  const takesTypeElsewhere = (from: string, type: string, except: string) =>
    [...bridges.filter((b) => b.from === from).map((b) => b.to), ...offers.filter((o) => o.from === from).map((o) => o.to)]
      .some((to) => to !== except && (providesByApp.get(to) ?? []).some((p) => p.type === type));
  const connected = (from: string, to: string) => bridges.some((b) => b.from === from && b.to === to);

  // This app's connections. Named apps first: a type entry's single provider never displaces one named outright.
  const wants = (manifest.wants ?? []).filter((w) => !w.link);
  const forward: Array<{ to: string; want: WantSpec }> = [];
  for (const meta of installed) {
    const want = governing(wants, meta.appId, providesByApp.get(meta.appId));
    if (want && !connected(appId, meta.appId)) forward.push({ to: meta.appId, want });
  }
  for (const { to, want } of forward.filter((f) => f.want.appId)) offer(appId, to, want);
  for (const { to, want } of forward.filter((f) => !f.want.appId)) {
    if (!want.many && want.type && takesTypeElsewhere(appId, want.type, to)) continue;
    offer(appId, to, want);
  }

  // Installed apps that connect to this one.
  for (const consumer of installed) {
    if (connected(consumer.appId, appId)) continue;
    const want = governing(await installedWants(consumer), appId, manifest.provides);
    if (!want) continue;
    if (!want.appId && want.type && !want.many && takesTypeElsewhere(consumer.appId, want.type, appId)) continue;
    offer(consumer.appId, appId, want);
  }
  return offers;
}

/**
 * A connection `from` → `target` was approved without its suggestion (a bundle, a restore putting it back):
 * drop that pair's bridge suggestion, as approving it in Settings does, so it is not listed as waiting for approval.
 */
export function forgetBridgeSuggestion(fromAppId: string, targetAppId: string): Promise<void> {
  return withSuggestionStore(async () => {
    const suggestions = await readStore();
    const kept = suggestions.filter((s) => !(s.type === 'bridge' && s.fromAppId === fromAppId && s.targetAppId === targetAppId));
    if (kept.length !== suggestions.length) await writeStore(kept);
  });
}

/**
 * Forget an uninstalled app: drop the suggestions it made, and mark suggestions that point at it
 * as waiting for their target again (without why an install of it did not make them: that install is gone).
 * `restoring`: a restore from a backup removes the app to put it back, so what an admin disconnected stays so.
 */
export function forgetSuggestionsForApp(appId: string, options: { restoring?: boolean } = {}): Promise<void> {
  return withSuggestionStore(async () => {
    const suggestions = await readStore();
    const kept = suggestions.filter((s) => s.fromAppId !== appId || (options.restoring && s.disconnectedAt));
    let changed = kept.length !== suggestions.length;
    for (const s of kept) {
      if (s.targetAppId === appId && s.disconnectedAt && !options.restoring) {
        delete s.disconnectedAt;
        changed = true;
      }
      if (s.targetAppId === appId && (s.targetInstalled !== false || s.failure)) {
        s.targetInstalled = false;
        delete s.failure;
        changed = true;
      }
    }
    // A pair kept only for its disconnect has nothing left to say.
    const settled = kept.filter((s) => !s.unasked || s.disconnectedAt);
    if (changed) await writeStore(settled);
  });
}

/**
 * Generate suggestions for a newly installed app.
 * Scans its `wants` list against installed apps.
 * Also checks all OTHER installed apps' `wants` to see if any want this new app.
 *
 * @param skipTargetIds - target app IDs to skip (already approved at install time)
 */
/** Does a consumer's `want` resolve to a given provider app — by explicit appId,
 *  or by capability type matching one of the provider's `provides` entries? A link (`link: true`) never does: it is
 *  made on its own, never suggested or approved (`links.ts`). */
export function wantResolvesToApp(
  want: WantSpec,
  targetAppId: string,
  targetProvides: ProvidesSpec[] | undefined,
): boolean {
  if (want.link) return false;
  if (want.appId) return want.appId === targetAppId;
  if (want.type) return (targetProvides ?? []).some((p) => p.type === want.type);
  return false;
}

/**
 * Read an installed app's declared `wants`: from its frozen copy (what is installed now), else from the install
 * metadata. The metadata of an app updated before 0.6.15 still names what the release it was installed from wanted.
 */
export async function installedWants(meta: InstallMetadata): Promise<WantSpec[]> {
  try {
    const m = await readInstalledAppManifest(meta.appId);
    return m.wants ?? [];
  } catch {
    return meta.wants ?? [];
  }
}

/**
 * What an installed app provides: from its frozen copy (what is installed now), else from the install metadata,
 * like `installedWants`. The metadata of an app updated before 0.6.15 still names what the release it was
 * installed from provided.
 */
export async function installedProvides(meta: InstallMetadata): Promise<ProvidesSpec[]> {
  try {
    const m = await readInstalledAppManifest(meta.appId);
    return m.provides ?? [];
  } catch {
    return meta.provides ?? [];
  }
}

/** `installedProvides` of every installed app, by app ID. */
async function installedProvidesByApp(installed: InstallMetadata[]): Promise<Map<string, ProvidesSpec[]>> {
  const provides = new Map<string, ProvidesSpec[]>();
  for (const meta of installed) provides.set(meta.appId, await installedProvides(meta));
  return provides;
}

/**
 * The stored suggestions without those an app no longer asks for: suggestions made by `appId` whose target none
 * of its current `wants` resolves to. Suggestions of other apps, and approved connections, are not touched.
 * `providesOf` answers `null` for a target whose `provides` cannot be told: a suggestion made for a wanted
 * capability then stays (nothing says the target stopped providing it).
 */
export function withoutDroppedWants(
  suggestions: Suggestion[],
  appId: string,
  wants: WantSpec[],
  providesOf: (targetAppId: string) => ProvidesSpec[] | null | undefined,
): Suggestion[] {
  return suggestions.filter((s) => {
    if (s.type !== 'bridge' || s.fromAppId !== appId || !s.targetAppId) return true;
    const target = s.targetAppId;
    const provides = providesOf(target);
    return wants.some((want) => (provides === null && !want.appId && want.type && !want.link ? true : wantResolvesToApp(want, target, provides ?? undefined)));
  });
}

/**
 * The stored suggestions once `appId` asks for `wants`: as `withoutDroppedWants`, except that a pair an admin
 * disconnected is kept, unlisted (`unasked`), so that a later release asking for the target again finds it so.
 */
function settleDroppedWants(
  suggestions: Suggestion[],
  appId: string,
  wants: WantSpec[],
  providesOf: (targetAppId: string) => ProvidesSpec[] | null | undefined,
): { kept: Suggestion[]; dropped: number } {
  const asked = new Set(withoutDroppedWants(suggestions, appId, wants, providesOf));
  let dropped = 0;
  const kept = suggestions.flatMap((s): Suggestion[] => {
    if (asked.has(s) || s.unasked) return [s];
    dropped += 1;
    return s.disconnectedAt ? [{ ...s, unasked: true }] : [];
  });
  return { kept, dropped };
}

/**
 * After an app update: its new release may want other apps than the installed one did. Drop the suggestions it
 * no longer asks for (Translate 0.6.5 dropped LibreTranslate and kept "waiting for libretranslate" for ever), then
 * add the ones it asks for now.
 */
export async function refreshSuggestionsForUpdatedApp(manifest: AppManifest): Promise<void> {
  const actionable = await withSuggestionStore(async () => {
    const existing = await readStore();
    const provides = await installedProvidesByApp(await listReadableInstalledApps());
    const { kept, dropped } = settleDroppedWants(existing, manifest.metadata.id, manifest.wants ?? [], (id) => provides.get(id));
    if (dropped > 0) await writeStore(kept);
    return (await generateSuggestionsInStore(manifest)).actionable;
  });
  await notifyNewConnections(actionable);
}

/**
 * At Control Panel start: drop the suggestions installed apps no longer ask for. An app updated by a Control Panel
 * before 0.6.15 kept the suggestions of the release it was installed from. An app whose installed copy cannot be
 * read keeps its suggestions. Returns how many were dropped.
 *
 * What a target provides is read from its installed copy too, never from its install metadata: that still names
 * what the release it was installed from provided, and a suggestion for a capability the target has gained since
 * was dropped by mistake. A target whose installed copy cannot be read keeps the suggestions made for a capability.
 */
export function dropSuggestionsOfDroppedWants(): Promise<number> {
  return withSuggestionStore(async () => {
    const existing = await readStore();
    if (existing.length === 0) return 0;
    const installed = await listReadableInstalledApps();
    const provides = new Map<string, ProvidesSpec[] | null>();
    const providesOf = (id: string) => provides.get(id);
    let kept = existing;
    let gone = 0;
    for (const meta of installed) {
      if (!kept.some((s) => s.fromAppId === meta.appId)) continue;
      let wants: WantSpec[];
      try {
        wants = (await readInstalledAppManifest(meta.appId)).wants ?? [];
      } catch {
        continue;
      }
      for (const s of kept) {
        const target = s.targetAppId;
        if (s.fromAppId !== meta.appId || !target || provides.has(target) || !installed.some((m) => m.appId === target)) continue;
        provides.set(target, await readInstalledAppManifest(target).then((m) => m.provides ?? [], () => null));
      }
      const settled = settleDroppedWants(kept, meta.appId, wants, providesOf);
      kept = settled.kept;
      gone += settled.dropped;
    }
    if (gone > 0) await writeStore(kept);
    return gone;
  });
}

/** Notify the owner/admins that new app connections are available. Per-user discovery
 *  (including users who join later) is handled by the always-on Connections panel count;
 *  this push is the proactive heads-up for whoever manages installs. Non-fatal — a UI that
 *  is unreachable must not break suggestion generation, but the failure is logged. */
async function notifyNewConnections(newBridges: Suggestion[]): Promise<void> {
  if (newBridges.length === 0) return;
  const lines = newBridges.map(
    (s) => `${s.fromAppName} → ${s.targetAppName}${s.scope === 'service' ? ' (server-wide)' : ''}`,
  );
  try {
    await sendNotificationToUI({
      title:
        newBridges.length === 1
          ? 'New app connection available'
          : `${newBridges.length} new app connections available`,
      message: `${lines.join(', ')}. Review each app's Connections panel to approve.`,
      type: 'info',
      source: 'system',
      userId: null, // owner/admins
    });
  } catch (err) {
    console.error('[suggestions] Failed to push connection notification:', err);
  }
}

/**
 * Generate connection suggestions when an app is installed.
 *
 * Three passes, all `scope`-aware:
 *  1. Forward — this app's `wants` (appId-based → the named target; type-based → every
 *     installed app whose `provides` matches the wanted capability type).
 *  2. Reverse — every OTHER installed app whose `wants` resolve to THIS newly installed app
 *     (so installing a provider lights up the pending-connection count for existing consumers).
 *
 * Then pushes one heads-up notification covering the connections that can be approved now
 * (target installed) — whether created this pass or flipped to approvable by the reverse-scan —
 * unless the install dialog has just shown them.
 *
 * @param skipTargetIds - target app IDs to skip (already approved at install time)
 * @param install - set by the app's install: `shown` when its dialog showed the connections (the request carried
 *   `connections`, an empty list too). The app's pairs start afresh (an earlier install's failure note is dropped).
 */
export async function generateSuggestionsForApp(
  manifest: AppManifest,
  skipTargetIds?: Set<string>,
  install?: { shown: boolean },
): Promise<Suggestion[]> {
  const { created, actionable } = await withSuggestionStore(() => generateSuggestionsInStore(manifest, skipTargetIds, !!install));
  // Heads-up notification for connections that can be approved right now (outside the store's queue: it waits
  // for the dashboard). Not for an install whose dialog showed them: the ones ticked there are approved next, the
  // others were left off a moment ago, and the install's last line counts what is left (also a further provider of a
  // type, which the dialog does not offer). Their suggestions are made all the same.
  if (!install?.shown) await notifyNewConnections(actionable);
  return created;
}

/**
 * `generateSuggestionsForApp` without the queue and the notification, for callers that hold the queue. `installing`:
 * an install of the app, whose pairs start afresh, without why an earlier install did not make them (the install
 * notes its own failures after this).
 */
async function generateSuggestionsInStore(
  manifest: AppManifest,
  skipTargetIds?: Set<string>,
  installing = false,
): Promise<{ created: Suggestion[]; actionable: Suggestion[] }> {
  const existing = await readStore();
  const bridges = await loadBridges();
  const installedMetas = await listReadableInstalledApps();
  const providesByApp = await installedProvidesByApp(installedMetas);

  const newSuggestions: Suggestion[] = [];
  // Bridge suggestions whose target is installed and can therefore be approved right now —
  // either created fresh this pass, or flipped from "pending, target not installed" by the
  // reverse-scan. These (not the not-yet-actionable ones) drive the heads-up notification.
  const actionable: Suggestion[] = [];
  let storeChanged = false;
  const appId = manifest.metadata.id;
  const appName = manifest.metadata.name;
  const isInstalled = (id: string) => installedMetas.some((m) => m.appId === id);
  const hasBridge = (from: string, to: string) => bridges.some((b) => b.from === from && b.to === to);

  /** Create a from→to bridge suggestion, or refresh an existing one's installed/scope state.
   *  Returns the suggestion only when it is newly created. */
  const upsertBridgeSuggestion = (args: {
    fromAppId: string;
    fromAppName: string;
    targetAppId: string;
    targetAppName: string;
    scope: 'user' | 'service';
    targetInstalled: boolean;
  }): void => {
    const { fromAppId, fromAppName, targetAppId, targetAppName, scope, targetInstalled } = args;
    const prior = existing.find(
      (s) => s.type === 'bridge' && s.fromAppId === fromAppId && s.targetAppId === targetAppId,
    );
    // An install starts the pair afresh, connected or not (an approval that connected it and then failed to remove
    // its suggestion left a note beside the connection).
    if (installing && prior?.failure) { delete prior.failure; storeChanged = true; }
    if (hasBridge(fromAppId, targetAppId)) return; // already connected
    if (prior) {
      // The target may have just become installed, or its scope may have changed — refresh.
      let changed = false;
      if (prior.unasked) { delete prior.unasked; changed = true; }
      if (targetInstalled && prior.targetInstalled === false) {
        prior.targetInstalled = true;
        changed = true;
        actionable.push(prior); // pending connection just became approvable
      }
      if (prior.scope !== scope) { prior.scope = scope; changed = true; }
      if (changed) storeChanged = true;
      return;
    }
    const created: Suggestion = {
      id: `bridge-${fromAppId}-${targetAppId}`,
      type: 'bridge',
      fromAppId,
      fromAppName,
      targetAppId,
      targetAppName,
      targetInstalled,
      scope,
      dismissed: false,
      createdAt: new Date().toISOString(),
    };
    newSuggestions.push(created);
    if (targetInstalled) actionable.push(created);
  };

  // 1. Forward — this app's wants
  const wants = manifest.wants ?? [];
  for (const want of wants) {
    const scope = want.scope ?? 'user';
    if (want.link) continue;
    if (want.appId) {
      if (skipTargetIds?.has(want.appId)) continue;
      upsertBridgeSuggestion({
        fromAppId: appId,
        fromAppName: appName,
        targetAppId: want.appId,
        targetAppName: want.name,
        scope,
        targetInstalled: isInstalled(want.appId),
      });
    } else if (want.type) {
      // Type-based: suggest every installed app that provides this capability type.
      for (const provider of installedMetas) {
        if (provider.appId === appId) continue;
        if (!(providesByApp.get(provider.appId) ?? []).some((p) => p.type === want.type)) continue;
        if (skipTargetIds?.has(provider.appId)) continue;
        upsertBridgeSuggestion({
          fromAppId: appId,
          fromAppName: appName,
          targetAppId: provider.appId,
          targetAppName: want.name,
          scope,
          targetInstalled: true,
        });
      }
    }
  }

  // 2. Reverse — other installed apps that want THIS newly installed app.
  for (const consumer of installedMetas) {
    if (consumer.appId === appId) continue;
    const consumerWants = await installedWants(consumer);
    for (const want of consumerWants) {
      if (!wantResolvesToApp(want, appId, manifest.provides)) continue;
      upsertBridgeSuggestion({
        fromAppId: consumer.appId,
        // install metadata does not persist the display name; appId is the stable label
        fromAppName: consumer.appId,
        targetAppId: appId,
        targetAppName: appName,
        scope: want.scope ?? 'user',
        targetInstalled: true,
      });
    }
  }

  if (newSuggestions.length > 0 || storeChanged) {
    await writeStore([...existing, ...newSuggestions]);
  }

  return { created: newSuggestions, actionable };
}
