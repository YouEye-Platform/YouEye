/**
 * The client's address for attempt limits: taken from the TCP peer, never from a header a client wrote.
 *
 * Requests reach youeye-control's two processes (3000 the Control Panel, 3001 YouEye ID) these ways:
 * - through Caddy, from one of youeye-caddy's own addresses. Caddy's `reverse_proxy` has no trusted proxies, so it
 *   replaces any `X-Forwarded-For` a client sent with the peer it saw; since 0.6.17 that is the real client (PROXY
 *   protocol, `lib/caddy/client-address.ts`), before it 127.0.0.1;
 * - through an app's doorway to YouEye ID (gateway:3002 → :3001, an Incus NAT proxy device): the peer is the app's
 *   own address while its bridge does not NAT; when it does (the app has internet access), the bridge masquerades it
 *   to the host's address on incusbr0, which every such app shares. The app writes every header;
 * - through the UI's identity proxy (a forkproxy from the host): the host's incusbr0 address too;
 * - over loopback: the Control Panel itself, Spine's `port3000` device, commands run inside the container.
 *
 * The launcher (`scripts/bundle-node-runtime.mjs`) sets `x-youeye-peer` to the socket's remote address on every
 * request, replacing whatever the client sent. Then:
 * - a peer that is Caddy (its addresses read from Incus, `youeye-caddy`'s live state): the last `X-Forwarded-For`
 *   entry, the one Caddy wrote;
 * - a peer that is one of the host's own bridge addresses (shared by every app whose bridge NATs, and by the UI): no
 *   client address, so one app cannot use up a count that every other app shares;
 * - any other peer (an app whose bridge does not NAT): that peer, whatever headers it sent; while the roles lack a
 *   network's read (partial), none;
 * - loopback, no peer, no launcher (`YOUEYE_PEER_HEADER` unset: `next dev`; the header would be a client's) or roles that cannot be read from Incus: no client address.
 * YouEye ID in its own container (youeye-id) is reached the same ways, from the same addresses, and reads the roles
 * through Spine's door instead of Incus.
 *   Keying an unknown peer on itself would put every browser behind Caddy into one count.
 *
 * No client address (null) means no per-address limit; the per-username limits still hold. Nothing here can lock
 * everyone out.
 */

import { incusRequest } from '@/lib/incus/server';
import { spineClient } from '@/lib/spine/client';
import { identityStandalone } from '@/lib/identity/standalone';
import { readKeptNetworks } from '@/lib/incus/kept-networks';
import { onIncusChange } from '@/lib/incus/network-changes';

export { PEER_HEADER, PEER_HEADER_FLAG, normalizeAddress, isLoopbackAddress } from './peer';
import { PEER_HEADER, PEER_HEADER_FLAG, normalizeAddress, isLoopbackAddress } from './peer';

/** Who a peer address is, as far as the limits care. */
export interface PeerRoles {
  /** youeye-caddy's addresses: its X-Forwarded-For is the client. */
  caddy: ReadonlySet<string>;
  /** The host's own bridge addresses: shared by every NATing app and the UI, never one client. */
  shared: ReadonlySet<string>;
  /** A network could not be read: `shared` may lack its addresses (the kept roles add their own, briefly). */
  partial?: boolean;
}

/** The client's address, given the request's headers and the peer roles (null: unknown); null for no client. */
export function clientAddressFrom(headers: Headers, roles: PeerRoles | null): string | null {
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  if (!peer || isLoopbackAddress(peer) || !roles) return null;
  if (roles.caddy.has(peer)) {
    const client = normalizeAddress(headers.get('x-forwarded-for')?.split(',').pop());
    return client && !isLoopbackAddress(client) ? client : null;
  }
  if (roles.shared.has(peer)) return null;
  // Roles without a network's read may lack a shared address (the host's on a bridge not read yet): an unknown peer
  // could be every NATing app at once, so it gets no address of its own until the roles are whole.
  if (roles.partial) return null;
  return peer;
}

interface InstanceState {
  network?: Record<string, { addresses?: Array<{ family?: string; address?: string }> }> | null;
}

const CADDY_INSTANCE = 'youeye-caddy';

interface NetworkInfo {
  managed?: boolean;
  config?: Record<string, string>;
}

/** Peer roles from youeye-caddy's live state and the host's managed networks (their `ipv4/6.address`). */
export function peerRolesFrom(caddy: InstanceState | null | undefined, networks: NetworkInfo[] | null | undefined): PeerRoles {
  const caddyAddresses = new Set<string>();
  for (const [name, nic] of Object.entries(caddy?.network ?? {})) {
    if (name === 'lo') continue;
    for (const entry of nic.addresses ?? []) {
      const address = normalizeAddress(entry.address);
      if (address && !isLoopbackAddress(address)) caddyAddresses.add(address);
    }
  }
  const shared = new Set<string>();
  for (const network of Array.isArray(networks) ? networks : []) {
    if (network.managed === false) continue;
    for (const key of ['ipv4.address', 'ipv6.address']) {
      const address = normalizeAddress(network.config?.[key]?.split('/')[0]);
      if (address && !caddyAddresses.has(address)) shared.add(address);
    }
  }
  return { caddy: caddyAddresses, shared };
}

/** How long the roles are used before a refresh, which runs in the background while they are used on. */
const ROLES_TTL_MS = 60_000;
/** A peer no role knows may be Caddy after a restart with a new address: look again, at most this often. */
const ROLES_MISS_REFRESH_MS = 5_000;
/** Roles older than this (the box was quiet) are not used before a refresh; a refresh reads little (see loadPeerRoles). */
const ROLES_MAX_AGE_MS = 5 * 60_000;
/** How long a load waits for the networks it has not read before (see loadPeerRoles), and a sign-in for Spine (peerRoles). */
const NETWORKS_WAIT_MS = 3_000;

type IncusGet = <T>(path: string) => Promise<{ type?: string; error?: string; status_code?: number; metadata?: T }>;
const incusGet: IncusGet = (path) => incusRequest('GET', path, undefined, { timeout: 5_000 }) as never;

/** The peer roles as Spine's door to YouEye ID reads them (identity in its own container has no Incus client). */
export async function loadPeerRolesThroughSpine(
  read: () => Promise<{ caddy?: unknown; shared?: unknown; partial?: unknown }> = () => spineClient.identityPeers(),
): Promise<PeerRoles | null> {
  const answer = await read().catch(() => null);
  const addresses = (value: unknown) => new Set((Array.isArray(value) ? value : [])
    .map((entry) => normalizeAddress(typeof entry === 'string' ? entry : null))
    .filter((entry): entry is string => Boolean(entry) && !isLoopbackAddress(entry!)));
  const caddy = addresses(answer?.caddy);
  if (caddy.size === 0) return null;
  // Spine says when a network could not be read (`partial`); an older Spine never does.
  return { caddy, shared: addresses(answer?.shared), ...(answer?.partial === true ? { partial: true } : {}) };
}

/**
 * Read the peer roles from Incus; null when Caddy's addresses cannot be read. Caddy's live state each time (one
 * instance); the networks from the kept reads (`lib/incus/kept-networks.ts`), never Incus's whole recursive list.
 */
export async function loadPeerRoles(get: IncusGet = incusGet): Promise<PeerRoles | null> {
  if (identityStandalone() && get === incusGet) return loadPeerRolesThroughSpine();
  // The networks not read before (all of them after a start) may take a while on a busy box: past
  // NETWORKS_WAIT_MS the roles go without them (partial) and the reads go on into the kept store.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [caddy, networks] = await Promise.all([
    get<InstanceState>('/1.0/instances/youeye-caddy/state').catch(() => null),
    Promise.race([
      readKeptNetworks(get, { expired: 'background' }).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), NETWORKS_WAIT_MS); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer)),
  ]);
  if (!caddy || caddy.type === 'error' || !caddy.metadata) return null;
  const roles = peerRolesFrom(caddy.metadata, networks?.networks ?? null);
  if (roles.caddy.size === 0) return null;
  return networks?.complete ? roles : { ...roles, partial: true };
}

/**
 * The kept roles. On `globalThis`: the routes and the instrumentation hook (which loads them at start and hears the
 * app queue's network changes) are separate bundles of this module in one process.
 */
interface RolesState {
  /** `generation`: the change generation the load started at; older than `RolesState.generation` means stale. */
  cache: { roles: PeerRoles; at: number; generation: number } | null;
  loading: { promise: Promise<PeerRoles | null>; generation: number; bounded?: Promise<void> } | null;
  /** A change came while a load ran: one more load follows it. */
  again: boolean;
  /** Bumped by a change to a network or Caddy: roles read before it are refreshed. */
  generation: number;
  /** Bumped by a reset (tests): a load started before it keeps nothing. */
  epoch: number;
  lastUnknownWarning: number;
}
const ROLES_STATE = Symbol.for('youeye.auth-peer-roles');
function rolesState(): RolesState {
  const holder = globalThis as unknown as Record<symbol, RolesState | undefined>;
  return holder[ROLES_STATE] ??= { cache: null, loading: null, again: false, generation: 0, epoch: 0, lastUnknownWarning: 0 };
}

/**
 * Load the roles, one load at a time. What it reads is kept (tagged with the generation it started at, so a change
 * that came meanwhile makes it stale); a change during a load queues one more load after it.
 */
function refreshPeerRoles(load: () => Promise<PeerRoles | null>, state = rolesState()): Promise<PeerRoles | null> {
  if (state.loading) {
    if (state.loading.generation !== state.generation) state.again = true;
    return state.loading.promise;
  }
  const { generation, epoch } = state;
  const promise = load()
    .catch(() => null)
    .then((loaded) => {
      if (!loaded || epoch !== state.epoch) return loaded;
      // A partial read keeps the addresses the last roles had (a network that failed once stays shared) and is
      // looked at again after ROLES_MISS_REFRESH_MS, not after a minute.
      const previous = state.cache?.roles;
      const roles: PeerRoles = loaded.partial && previous
        ? { caddy: loaded.caddy, shared: new Set([...loaded.shared, ...[...previous.shared].filter((address) => !loaded.caddy.has(address))]), partial: true }
        : loaded;
      state.cache = { roles, at: Date.now() - (roles.partial ? ROLES_TTL_MS - ROLES_MISS_REFRESH_MS : 0), generation };
      return roles;
    })
    .finally(() => {
      if (state.loading?.promise !== promise) return;
      state.loading = null;
      if (state.again) {
        state.again = false;
        void refreshPeerRoles(load, state);
      }
    });
  state.loading = { promise, generation };
  return promise;
}

/**
 * Wait for the roles to be refreshed, at most NETWORKS_WAIT_MS from the first request that waits for that load: every
 * later one shares its wait, so a Spine that does not answer holds each request once and briefly.
 */
function refreshedSoon(load: () => Promise<PeerRoles | null>, state: RolesState): Promise<void> {
  const refreshed = refreshPeerRoles(load, state);
  const loading = state.loading;
  if (!loading) return refreshed.then(() => undefined);
  return loading.bounded ??= new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, NETWORKS_WAIT_MS);
    timer.unref?.();
    void refreshed.finally(() => { clearTimeout(timer); resolve(); });
  });
}

/**
 * The roles for a request from `peer`. Kept roles answer at once, and a refresh runs in the background when they
 * are older than ROLES_TTL_MS. A request waits for a load only when there are no roles yet (the first after a
 * start, or after Incus could not be read), when a network or Caddy changed since the roles were read (an app
 * install or removal: the load reads Caddy, the list of names and the changed network), when the roles are older
 * than ROLES_MAX_AGE_MS (a quiet box), or for a peer no role knows while they are older than ROLES_MISS_REFRESH_MS.
 * None of these loads reads every network: kept networks past their time are read again behind it.
 *
 * YouEye ID in its own container hears of no change, so there a peer kept as Caddy may be an app that got Caddy's old
 * address since: past ROLES_TTL_MS such a request waits for the refresh too, briefly (refreshedSoon), and uses the
 * kept roles when Spine does not answer.
 */
export async function peerRoles(
  peer: string,
  load: () => Promise<PeerRoles | null> = () => loadPeerRoles(),
  now = Date.now(),
): Promise<PeerRoles | null> {
  const state = rolesState();
  const cached = state.cache;
  const age = cached ? now - cached.at : 0;
  const known = cached ? cached.roles.caddy.has(peer) || cached.roles.shared.has(peer) : false;
  const changed = cached ? cached.generation !== state.generation : false;
  if (!cached || changed || age < 0 || age >= ROLES_MAX_AGE_MS || (!known && age >= ROLES_MISS_REFRESH_MS)) {
    const generation = state.generation;
    let roles = await refreshPeerRoles(load, state);
    // The load waited for began before a change: wait for the one that follows it too.
    if (state.loading && state.loading.generation === state.generation && state.cache?.generation !== generation) {
      roles = await state.loading.promise;
    }
    return roles ?? state.cache?.roles ?? cached?.roles ?? null;
  }
  if (age >= ROLES_TTL_MS) {
    if (identityStandalone() && cached.roles.caddy.has(peer)) {
      await refreshedSoon(load, state);
      return state.cache?.roles ?? cached.roles;
    }
    void refreshPeerRoles(load, state);
  }
  return cached.roles;
}

/** Tries of the load at start, WARM_PAUSE_MS apart (two minutes in all). */
const WARM_TRIES = 24;
const WARM_PAUSE_MS = 5_000;

/**
 * Load the roles now, so the first sign-in after a start does not wait for them (instrumentation). Tried again until
 * a load gives roles: in youeye-id, Spine's door is a proxy device that Incus adds only after the process has
 * started, so the first try can find nothing there.
 */
export async function warmPeerRoles(
  load: () => Promise<PeerRoles | null> = () => loadPeerRoles(),
  pause = WARM_PAUSE_MS,
  tries = WARM_TRIES,
): Promise<PeerRoles | null> {
  const state = rolesState();
  for (let attempt = 1; ; attempt += 1) {
    const roles = await refreshPeerRoles(load, state);
    if (roles || state.cache || attempt >= tries) return roles;
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, pause); timer.unref?.(); });
  }
}

// A change to a network or to Caddy: the next request waits for roles loaded after it. The load reads kept networks
// expired in the background, so after a change to a network whose name is not known (`network: null`; Incus
// refuses a create without a name, so hardly ever) the roles keep its older read for one more refresh.
onIncusChange('auth-peer-roles', (change) => {
  if (change.network === undefined && change.instance !== null && change.instance !== CADDY_INSTANCE) return;
  rolesState().generation += 1;
});

/** Forget the cached roles (tests). */
export function resetPeerRoles(): void {
  const state = rolesState();
  state.cache = null;
  state.loading = null;
  state.again = false;
  state.generation += 1;
  state.epoch += 1;
  state.lastUnknownWarning = 0;
}

/**
 * The request's client address for attempt limits, or null (loopback, shared, unknown): see the file comment.
 */
export async function requestClientAddress(headers: Headers): Promise<string | null> {
  if (process.env[PEER_HEADER_FLAG] !== '1') return null;
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  if (!peer || isLoopbackAddress(peer)) return null;
  const roles = await peerRoles(peer);
  if (!roles) {
    const now = Date.now();
    const state = rolesState();
    if (now - state.lastUnknownWarning >= ROLES_TTL_MS) {
      state.lastUnknownWarning = now;
      console.warn('[auth] Caddy\'s addresses could not be read from Incus: no per-address attempt limits for now');
    }
    return null;
  }
  return clientAddressFrom(headers, roles);
}
