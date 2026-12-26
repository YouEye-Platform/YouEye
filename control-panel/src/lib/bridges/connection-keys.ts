/**
 * Connections that carry a person's key (docs/app-manifest.md, "Connections that carry a person's key"): what one
 * whose file had no working key of its person says, the person adding their key for it (the install's progress and
 * Settings → Apps → Connections), and running the file again once the person has a key.
 *
 * A connection's key is always its person's own key for the connection's target (`to`), kept in their vault. Only
 * that person adds it: their vault is theirs. A connection nobody signed in made (the CLI, or one from before), or one
 * whose person has no keys any more (removed or turned off), becomes the person's who adds their key for it.
 *
 * Whenever the person's key for an app changes (made new, replaced, removed, or gone with the person), each of their
 * connections to that app whose file sends it runs again (`rewireAfterKey`): the consumer still holds the old key.
 */

import { readInstalledAppManifest } from '../market/frozen-manifest';
import { addPersonKey, personHasKeys, personKeyAuthOf } from '../vault/keys';
import { activateBridge, deferWhileStopped, type WiringOutcome } from './manager';
import { getBridge, loadBridges, updateBridgeIf, type Bridge } from './store';

/** What a connection whose file needed its person's key, and had none that works, shows. */
export interface ConnectionKeyNeed {
  /** The app the key is for (the connection's target). */
  app: string;
  name: string;
  /** Where the person finds or makes their key in that app (`api.auth[].hint`). */
  hint?: string;
  /** The person asking is the connection's person (or it has none): they can add the key here. */
  mine: boolean;
  /**
   * The connection has no person yet, or its person has no keys any more (removed or turned off): whoever signs in with
   * YouEye and adds their key makes it theirs.
   */
  anyone?: true;
}

/** The key a connection's last run needed (`lastWiring.needsKey`): only its own target's, while the run is the last word. */
function neededApp(bridge: Bridge): string | null {
  const wiring = bridge.lastWiring;
  if (!bridge.active || wiring?.state !== 'failed' || !wiring.needsKey || wiring.needsKey !== bridge.to) return null;
  return wiring.needsKey;
}

/**
 * Whether the connection's person is gone for its key (YouEye ID no longer has them, or has them removed or turned off):
 * then it is anyone's to take over, as one with no person. Not known (YouEye ID did not answer): not gone.
 */
async function personGone(personId: string): Promise<boolean> {
  return !(await personHasKeys(personId).catch(() => true));
}

/** `bridges` with `keyNeeded` on each connection whose last run needed its person's key, for `person` (who asks). */
export async function withKeyNeeds<T extends Bridge>(bridges: T[], person: string | null): Promise<Array<T & { keyNeeded?: ConnectionKeyNeed }>> {
  const names = new Map<string, Promise<{ name: string; hint?: string }>>();
  const about = (appId: string) => {
    let known = names.get(appId);
    if (!known) {
      known = readInstalledAppManifest(appId).then((manifest) => {
        const hint = personKeyAuthOf(manifest.api)?.hint;
        return { name: manifest.metadata?.name || appId, ...(hint ? { hint } : {}) };
      }, () => ({ name: appId }));
      names.set(appId, known);
    }
    return known;
  };
  return Promise.all(bridges.map(async (bridge) => {
    const app = neededApp(bridge);
    if (!app) return bridge;
    const free = !bridge.person || (bridge.person !== person && await personGone(bridge.person));
    const mine = !!person && (free || bridge.person === person);
    return { ...bridge, keyNeeded: { app, ...(await about(app)), mine, ...(free ? { anyone: true as const } : {}) } };
  }));
}

export type ConnectionKeyResult =
  | { outcome: 'added'; unchecked?: string; wiring?: WiringOutcome; bridge: Bridge }
  | { outcome: 'refused'; status: 403 | 404 | 409; error: string; code: string };

/**
 * The person (`person`, signed in with YouEye ID) adds their key for the connection `bridgeId`: kept in their vault
 * for its target as Settings → Keys and access keeps it (tried on the app's check first; a key the app refuses is not
 * kept: `addPersonKey` throws), the connection becomes theirs when it had no person or its person has no keys any more
 * (removed or turned off), and its file runs again (as Try again does), and so do the person's other connections to
 * that app that use their key. Only for a connection whose last run failed, and only its own person: anyone else is
 * refused while that person still has keys.
 */
export async function addConnectionKey(
  bridgeId: string, person: string, key: string,
  deps: {
    addKey?: typeof addPersonKey;
    activate?: (bridgeId: string) => Promise<{ bridge: Bridge | null; wiring?: WiringOutcome }>;
    /** The person's other connections to the app that use their key, run again in the background (`rewireAfterKey`). */
    rewire?: (appId: string, person: string, except: string) => Promise<unknown>;
  } = {},
): Promise<ConnectionKeyResult> {
  const bridge = await getBridge(bridgeId);
  if (!bridge) return { outcome: 'refused', status: 404, error: 'This connection is gone', code: 'not_found' };
  // Someone else's connection; one whose person is gone (removed, turned off) is taken over by whoever adds their key.
  const takeOver = bridge.person && bridge.person !== person && await personGone(bridge.person) ? bridge.person : null;
  if (bridge.person && bridge.person !== person && !takeOver) {
    return { outcome: 'refused', status: 403, error: 'This connection uses the key of the person who made it: only they can add it', code: 'not_yours' };
  }
  if (!bridge.active) return { outcome: 'refused', status: 409, error: 'This connection is not active yet', code: 'not_active' };
  // Only a connection whose last run failed: one that works is not anyone's to claim. Not only one that asked for the
  // key: a later run may have failed for something else (the app stopped) while the key is still missing.
  if (bridge.lastWiring?.state !== 'failed') return { outcome: 'refused', status: 409, error: 'This connection does not wait for a key', code: 'not_needed' };
  const added = await (deps.addKey ?? addPersonKey)(bridge.to, person, key);
  // Compare and set: a connection with no person (or the gone person it had) becomes theirs; one whose person was set
  // meanwhile (another approval, someone else's key) stays, and this one is refused. Their key stays in their own
  // vault, for their own use.
  const claimed = await updateBridgeIf(bridgeId, (current) => (!current.person || (takeOver && current.person === takeOver) ? { person } : null));
  if (!claimed) {
    const now = await getBridge(bridgeId);
    if (!now) return { outcome: 'refused', status: 404, error: 'This connection is gone', code: 'not_found' };
    if (now.person !== person) {
      return { outcome: 'refused', status: 403, error: 'This connection uses the key of the person who made it: only they can add it', code: 'not_yours' };
    }
  }
  const { bridge: activated, wiring } = await (deps.activate ?? activateBridge)(bridgeId);
  // The person's other connections to the app that use this key: after this one, one after the other.
  void (deps.rewire ?? ((appId, who, except) => rewireAfterKey(appId, who, { except })))(bridge.to, person, bridgeId)
    .catch((error) => console.warn(`[bridges] Other connections to ${bridge.to} could not be set up again: ${error instanceof Error ? error.message : String(error)}`));
  return {
    outcome: 'added', bridge: activated ?? bridge,
    ...(added.unchecked ? { unchecked: added.unchecked } : {}), ...(wiring ? { wiring } : {}),
  };
}

/**
 * After the person's key for `appId` changed (made, made new, added, replaced or removed in Settings → Keys and access,
 * or added for a connection), or all their keys went with them (`appId` null: a person removed for good): each of
 * their active connections to it that waited for the key, or whose file sends it (`connectionCarriesPersonKey`), runs
 * its file again, one after the other, as Try again does: with the new key, or, without one, to say the key is needed.
 * One with a stopped app is only marked, and its file runs once when that app starts, with the key as it is then
 * (`deferWhileStopped`): the app whose key changed stays free for the person's next change.
 * Best effort: failures are logged and recorded on the connection as any run is. Returns the connections it ran.
 */
export async function rewireAfterKey(
  appId: string | null, person: string,
  options: {
    activate?: (bridgeId: string) => Promise<unknown>;
    /** A connection that has run already (the one a key was just added for). */
    except?: string;
    carriesKey?: (fromAppId: string, toAppId: string) => Promise<boolean>;
    /** The stopped app a connection now waits for, if one is (`deferWhileStopped`). */
    defer?: (bridgeId: string) => Promise<string | undefined>;
  } = {},
): Promise<string[]> {
  const activate = options.activate ?? activateAsUserOperation;
  const defer = options.defer ?? deferWhileStopped;
  const carriesKey = options.carriesKey ?? (async (from: string, to: string) => {
    const { connectionCarriesPersonKey } = await import('../market/wire-runner');
    return connectionCarriesPersonKey(from, to);
  });
  const theirs = (await loadBridges()).filter((bridge) => bridge.id !== options.except && bridge.person === person
    && bridge.active && (appId === null || bridge.to === appId));
  const affected: Bridge[] = [];
  for (const bridge of theirs) {
    if (neededApp(bridge) !== null || await carriesKey(bridge.from, bridge.to).catch(() => false)) affected.push(bridge);
  }
  const ran: string[] = [];
  for (const bridge of affected) {
    try {
      if (await defer(bridge.id).catch(() => undefined)) continue;
      await activate(bridge.id);
      ran.push(bridge.id);
    } catch (error) {
      console.warn(`[bridges] Connection ${bridge.id} could not be set up again with the new key: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return ran;
}

/** `activateBridge` as a user operation (as Try again runs it): busy locks are waited for, not failed at once. */
async function activateAsUserOperation(bridgeId: string): Promise<unknown> {
  const { withUserOperationLockWait } = await import('../market/update-admission');
  return withUserOperationLockWait(() => activateBridge(bridgeId));
}
