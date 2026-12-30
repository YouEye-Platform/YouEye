/**
 * Switching the provider of a want by type. A consumer that wants a capability (`wants: - type: …`) can be
 * connected to any installed app that `provides` it; with two installed, the app page's Connections section shows the
 * one in use and offers the other. The switch is one server request: the new connection first, the old one removed
 * only when the new one is active, so a failure leaves the app with the provider it had.
 */

import { readInstalledAppManifest } from '../market/frozen-manifest';
import { listReadableInstalledApps } from '../market/metadata';
import type { InstallMetadata, WantSpec } from '../market/types';
import { personHasKeys } from '../vault/keys';
import { endConnection } from './disconnect';
import { connectApps, deleteBridge, pushConnectionsToUI } from './manager';
import { loadBridges } from './store';
import { installedProvides, installedWants, forgetBridgeSuggestion, suggestAgainAfterDisconnect, wantResolvesToApp } from './suggestions';

/** One want by type of an app, with every installed app that provides it, and those the app is connected to. */
export interface ProviderChoice {
  type: string;
  /** The want's own label (`wants[].name`). */
  name: string;
  providers: Array<{ appId: string; name: string }>;
  /** The providers the app has a connection to (active or not). */
  connected: string[];
  /** The want takes every provider (`many: true`): each is its own connection, never switched for another. */
  many?: true;
}

/** The display name of an installed app, its id when its frozen manifest cannot be read. */
function displayName(appId: string): Promise<string> {
  return readInstalledAppManifest(appId).then((m) => m.metadata?.name || appId, () => appId);
}

/**
 * A consumer's network wants by type, one per type (a want naming an app is not switched: it has one provider; a
 * link is no network connection).
 */
function wantsByType(wants: WantSpec[]): Array<WantSpec & { type: string }> {
  const seen = new Set<string>();
  return wants.filter((w): w is WantSpec & { type: string } => {
    if (w.appId || !w.type || w.link || seen.has(w.type)) return false;
    seen.add(w.type);
    return true;
  });
}

/** The installed apps, other than `appId`, whose `provides` names `type`. */
async function providersOf(type: string, appId: string, installed: InstallMetadata[]): Promise<string[]> {
  const ids: string[] = [];
  for (const meta of installed) {
    if (meta.appId === appId) continue;
    if ((await installedProvides(meta)).some((p) => p.type === type)) ids.push(meta.appId);
  }
  return ids;
}

/**
 * `appId`'s wants by type and their installed providers (`GET /api/bridges/providers?appId=`). An app that is not
 * installed, or wants nothing by type, has none.
 */
export async function providerChoices(appId: string): Promise<ProviderChoice[]> {
  const installed = await listReadableInstalledApps();
  const consumer = installed.find((m) => m.appId === appId);
  if (!consumer) return [];
  const bridges = (await loadBridges()).filter((b) => b.from === appId);
  const choices: ProviderChoice[] = [];
  for (const want of wantsByType(await installedWants(consumer))) {
    const ids = await providersOf(want.type, appId, installed);
    choices.push({
      type: want.type,
      name: want.name,
      providers: await Promise.all(ids.map(async (id) => ({ appId: id, name: await displayName(id) }))),
      connected: ids.filter((id) => bridges.some((b) => b.to === id)),
      ...(want.many ? { many: true as const } : {}),
    });
  }
  return choices;
}

export type ProviderSwitch =
  /** `from` uses `to` now; `suggested`: the old pair waits in the suggestions again, like after a Disconnect. */
  | { outcome: 'switched'; bridgeId: string; suggested: boolean }
  /** Nothing was changed: the request names no switch this app can make. */
  | { outcome: 'refused'; status: 400 | 404 | 409; error: string }
  /** The new connection could not be made; the old one is untouched. `needsKey`: the person's key for it is missing. */
  | { outcome: 'not-connected'; error: string; cause: unknown; needsKey?: string }
  /** The new connection is made, but the old one could not be removed: both are there now. */
  | { outcome: 'previous-kept'; bridgeId: string; error: string; cause: unknown };

/**
 * Let `from` use `to` instead of `replaces` for one of its wants by type: both must be installed and provide the
 * type, and `from` must be connected to `replaces`. The new connection is made and activated first (`connectApps`,
 * which also runs `from`'s connect file); only then is the old one deleted (its `remove:` steps run). A new
 * connection that fails, its connect file included (the app would not use the new provider, and the old one's
 * `remove:` steps would leave it with none), is deleted again unless it was there before, so the app keeps the
 * provider it had; the answer says why (the file's redacted reason). A file that needs the person's key for the new
 * provider and has none fails the same way (`needsKey`): the old connection stays, and the person adds their key in
 * Settings → Keys and access and switches again.
 */
export async function switchProvider(
  from: string, replaces: string, to: string, options: { person?: string } = {},
): Promise<ProviderSwitch> {
  if (to === replaces) return { outcome: 'refused', status: 400, error: `${from} already uses ${to}.` };
  const installed = await listReadableInstalledApps();
  const meta = (id: string) => installed.find((m) => m.appId === id);
  const consumer = meta(from);
  if (!consumer) return { outcome: 'refused', status: 404, error: `${from} is not installed.` };
  if (!meta(to)) return { outcome: 'refused', status: 404, error: `${to} is not installed.` };
  const bridges = await loadBridges();
  const previous = bridges.find((b) => b.from === from && b.to === replaces);
  if (!previous) return { outcome: 'refused', status: 409, error: `${from} is not connected to ${replaces}.` };
  const wants = await installedWants(consumer);
  const replacesProvides = meta(replaces) ? await installedProvides(meta(replaces)!) : [];
  const toProvides = await installedProvides(meta(to)!);
  // What the old connection is for: every want it fills. The new provider must fill each, and one of them by type.
  const filled = wants.filter((w) => wantResolvesToApp(w, replaces, replacesProvides));
  if (!filled.some((w) => !w.appId && w.type) || !filled.every((w) => wantResolvesToApp(w, to, toProvides))) {
    return { outcome: 'refused', status: 400, error: `${to} does not provide everything ${from} uses ${replaces} for.` };
  }
  // A want that takes every provider connects each on its own: nothing to switch.
  if (filled.some((w) => w.many)) {
    return { outcome: 'refused', status: 400, error: `${from} uses every app that provides this: connect ${to} as well instead.` };
  }

  const [fromName, toName, replacesName] = await Promise.all([displayName(from), displayName(to), displayName(replaces)]);
  const existed = bridges.some((b) => b.from === from && b.to === to);
  let bridgeId = `${from}-to-${to}`;
  let setupReason: string | undefined;
  let needsKey: string | undefined;
  try {
    // The new connection is the old one's person's (whose key it carries does not change with the provider); a
    // connection that had none, or whose person has no keys any more (removed or turned off), becomes the switching
    // person's.
    const kept = previous.person && (!options.person || await personHasKeys(previous.person).catch(() => true)) ? previous.person : undefined;
    const person = kept ?? options.person;
    const { bridge, activated, waitingFor, setupFailed } = await connectApps(from, to, 'settings', person ? { person } : {});
    bridgeId = bridge.id;
    // A stopped provider is still the owner's choice: the connection is active and wired when it starts.
    if (!activated && !waitingFor) throw new Error(`Connection ${bridge.id} did not become active`);
    if (setupFailed) {
      setupReason = setupFailed.reason;
      needsKey = setupFailed.needsKey;
      throw new Error(`Connection ${bridge.id}'s setup failed${setupFailed.step ? ` at ${setupFailed.step}` : ''}: ${setupFailed.reason}`);
    }
  } catch (cause) {
    let leftover = false;
    if (!existed) {
      try {
        await deleteBridge(bridgeId);
      } catch (cleanup) {
        leftover = true;
        console.error(`[bridges] Could not delete the failed connection ${bridgeId}:`, cleanup);
      }
    }
    return {
      outcome: 'not-connected',
      error: `${fromName} could not be connected to ${toName}, so it still uses ${replacesName}.`
        + (leftover ? ` The unfinished connection to ${toName} is still listed: disconnect it here.` : '')
        + (setupReason ? ` Its setup failed: ${setupReason}` : ' The cause is in the Control Panel log.'),
      cause,
      ...(needsKey ? { needsKey } : {}),
    };
  }
  // The pair is connected now: its suggestion, if one waited, is decided.
  await forgetBridgeSuggestion(from, to).catch((err) => console.error(`[bridges] Could not drop the suggestion ${from} → ${to}:`, err));

  try {
    await endConnection(previous, deleteBridge);
  } catch (cause) {
    return {
      outcome: 'previous-kept',
      bridgeId,
      error: `${fromName} uses ${toName} now, but ${replacesName} could not be disconnected: disconnect it here. The cause is in the Control Panel log.`,
      cause,
    };
  }
  let suggested = false;
  try {
    suggested = await suggestAgainAfterDisconnect(from, replaces);
  } catch (err) {
    console.error(`[bridges] Could not suggest ${from} → ${replaces} again:`, err);
  }
  // Before the answer: the deletion told the dashboard in the background.
  await pushConnectionsToUI(from);
  return { outcome: 'switched', bridgeId, suggested };
}
