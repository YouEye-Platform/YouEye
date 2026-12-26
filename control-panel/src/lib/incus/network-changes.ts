/**
 * Changes this process makes to Incus networks (and to instances) through `incusRequest`, for what keeps a read of
 * them: the kept network objects (`kept-networks.ts`), the kept bridges and ACLs (`kept-reads.ts`) and the sign-in peer roles (`lib/auth/client-address.ts`).
 * `incusRequest` tells the listeners once the request has its answer (a network's create, change and delete answer
 * when they are done; an instance change may still run as an operation, so a refresh right after a change to Caddy's
 * NICs can miss a new address: the roles' 5-second look for an unknown peer finds it).
 *
 * Kept on `globalThis`: the instrumentation hook (the app queue's installs and removals) and the routes are separate
 * bundles of these modules in one process, and a change made in one must reach what the other keeps.
 */

/** What a request changed: a network by name (`null`: one, but which is not known), a network ACL or an instance likewise. */
export interface IncusChange {
  network?: string | null;
  acl?: string | null;
  instance?: string | null;
}

type Listener = (change: IncusChange) => void;

const LISTENERS = Symbol.for('youeye.incus-change-listeners');
function listeners(): Map<string, Listener> {
  const holder = globalThis as unknown as Record<symbol, Map<string, Listener> | undefined>;
  return holder[LISTENERS] ??= new Map();
}

/**
 * Call `listener` after each change. Keyed: a module loaded again (another bundle, a rebuild) replaces its own
 * listener instead of adding a second one.
 */
export function onIncusChange(key: string, listener: Listener): void {
  listeners().set(key, listener);
}

export function announceIncusChange(change: IncusChange): void {
  for (const listener of listeners().values()) {
    try { listener(change); } catch { /* a listener's fault never fails the request */ }
  }
}

function decoded(segment: string): string | null {
  try { return decodeURIComponent(segment) || null; } catch { return null; }
}

/**
 * The network a request creates (`POST /1.0/networks`, the name in the body), changes (`PUT`/`PATCH`), renames
 * (`POST` on it) or deletes; `null` for one whose name is not known; `undefined` for none (any read, an ACL, a
 * forward, a zone).
 */
export function networkChangedBy(method: string, path: string, body?: unknown): string | null | undefined {
  return changedIn('networks', method, path, body);
}

/** The network ACL a request creates, changes, renames or deletes, told as `networkChangedBy` tells a network. */
export function aclChangedBy(method: string, path: string, body?: unknown): string | null | undefined {
  return changedIn('network-acls', method, path, body);
}

function changedIn(kind: 'networks' | 'network-acls', method: string, path: string, body?: unknown): string | null | undefined {
  if (method === 'GET' || method === 'HEAD') return undefined;
  const [route] = path.split('?');
  if (method === 'POST' && route === `/1.0/${kind}`) {
    const name = (body as { name?: unknown } | undefined)?.name;
    return typeof name === 'string' && name ? name : null;
  }
  const match = (kind === 'networks' ? /^\/1\.0\/networks\/([^/]+)$/ : /^\/1\.0\/network-acls\/([^/]+)$/).exec(route);
  if (!match || !['DELETE', 'PUT', 'PATCH', 'POST'].includes(method)) return undefined;
  return decoded(match[1]);
}
