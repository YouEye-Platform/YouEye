/**
 * What an app's page in the Market says it works with, and the bundles that add to it, worked out on the box from the
 * manifests and bundles of its markets (nothing in the market formats is only for this).
 *
 * - **Works with:** the apps this app connects to (`connects[].app`, or `connects[].type` matched against another
 *   app's `provides:`) and the apps that connect to it, the same way round. A peer that is in no market of the box
 *   is left out (a `connects:` entry may name an app no market has).
 * - **Add to this app:** every bundle the app is a member of, with the members this box does not have. A pack for an
 *   app is a bundle that contains the app: its install skips the members already there and wires the connections.
 *
 * Pure: the caller passes the listing, the installed apps and the connections (`/api/market/app/<id>`).
 */

import type { MarketApp, MarketAppPack, MarketAppPeer, MarketBundle } from './types';

type Listed = Pick<MarketApp, 'id' | 'sourceId' | 'connects' | 'provides' | 'installBlocked'>;

/** One entry per app id: the official Market's first, then the others in listing order (the Market's own choice). */
function onePerApp<T extends Pick<MarketApp, 'id' | 'sourceId'>>(apps: T[]): Map<string, T> {
  const byId = new Map<string, T>();
  for (const app of [...apps].sort((a, b) => Number(a.sourceId !== 'official') - Number(b.sourceId !== 'official'))) {
    if (!app.sourceId?.startsWith('direct:') && !app.sourceId?.startsWith('file:') && !byId.has(app.id)) byId.set(app.id, app);
  }
  return byId;
}

/** The `connects:` entry of `consumer` that reaches `target`, by its id first, else by a type `target` provides. */
function connectionTo(consumer: Listed, target: Listed): { description?: string } | null {
  const wants = consumer.connects ?? [];
  return wants.find((want) => want.app === target.id)
    ?? wants.find((want) => !want.app && !!want.type && (target.provides ?? []).includes(want.type))
    ?? null;
}

/**
 * The apps `app` works with, without their state: first those it connects to (in the order of its `connects:`),
 * then those that connect to it (by id). `app` is the entry the page shows; every other app is taken once, from the
 * official Market when it lists it.
 */
export function appPeers(app: Listed, listing: Listed[]): Array<Omit<MarketAppPeer, 'state'>> {
  const others = [...onePerApp(listing).values()].filter((other) => other.id !== app.id);
  const peers = new Map<string, Omit<MarketAppPeer, 'state'>>();
  const add = (other: Listed, from: Listed, to: Listed, description?: string) => {
    const peer = peers.get(other.id) ?? { appId: other.id, ...(other.sourceId ? { sourceId: other.sourceId } : {}), connections: [] };
    peer.connections.push({ from: from.id, to: to.id, ...(description ? { description } : {}) });
    peers.set(other.id, peer);
  };
  // Those it connects to, in the order its manifest names them.
  for (const want of app.connects ?? []) {
    for (const other of others) {
      if (peers.get(other.id)?.connections.some((c) => c.from === app.id)) continue;
      if (want.app ? want.app === other.id : !!want.type && (other.provides ?? []).includes(want.type)) {
        // The entry that names the peer wins over a type it also matches (Search names SearXNG and wants any search
        // engine): its description is about that app.
        add(other, app, other, connectionTo(app, other)?.description);
      }
    }
  }
  // Those that connect to it.
  for (const other of [...others].sort((a, b) => a.id.localeCompare(b.id))) {
    const connection = connectionTo(other, app);
    if (connection) add(other, other, app, connection.description);
  }
  return [...peers.values()];
}

/** A connection recorded on this box (approved): its id, and why its connect file failed when it last ran. */
export interface MadeConnection {
  bridgeId: string;
  setupFailed?: { reason: string };
}

/**
 * Each peer's state on this box: `installed` names the installed apps, `made` gives the connection `from` → `to`
 * when it is recorded (approved), `connectable` whether Connect may make it here (the installed apps declare it,
 * and it adds no second provider of a type the consumer already takes from another app). With both apps installed,
 * each connection made is marked `connected`, and each one Connect may make `connectable`. A connection that is
 * neither (the installed release does not declare it yet) leaves the peer `installed`: nothing to do here.
 */
export function withPeerState(
  appId: string,
  peers: Array<Omit<MarketAppPeer, 'state'>>,
  installed: ReadonlySet<string>,
  made: (from: string, to: string) => MadeConnection | undefined,
  connectable: (from: string, to: string) => boolean,
): MarketAppPeer[] {
  return peers.map((peer) => {
    const both = installed.has(peer.appId) && installed.has(appId);
    const connections: MarketAppPeer['connections'] = peer.connections.map((c) => {
      if (!both) return c;
      const connection = made(c.from, c.to);
      if (connection) return { ...c, connected: true as const, ...connection };
      return connectable(c.from, c.to) ? { ...c, connectable: true as const } : c;
    });
    const state: MarketAppPeer['state'] = !installed.has(peer.appId) ? 'get'
      : !installed.has(appId) ? 'installed'
      : connections.some((c) => c.connectable) ? 'connect'
      : connections.some((c) => c.setupFailed) ? 'setup-failed'
      : connections.some((c) => c.connected) ? 'connected' : 'installed';
    return { ...peer, connections, state };
  });
}

/** The bundles `appId` is a member of, each with its members this box does not have; none when nothing is missing. */
export function appPacks(appId: string, bundles: MarketBundle[], installed: ReadonlySet<string>): MarketAppPack[] {
  return bundles
    .filter((bundle) => bundle.members.includes(appId))
    .map((bundle) => ({ bundle, missing: bundle.members.filter((member) => !installed.has(member)) }))
    .filter((pack) => pack.missing.length > 0);
}
