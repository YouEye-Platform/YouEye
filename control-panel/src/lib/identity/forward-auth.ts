/**
 * Caddy forward-auth decision with short in-process caching (see forward-auth-cache.ts).
 * The route supplies the database-backed lookups; this module decides and caches.
 */
import { createHash } from 'node:crypto';
import type { AdmissionDecision, AdmissionPolicy } from '../../../../shared/admission';
import { forwardAuthCaches, type ForwardAuthCaches } from './forward-auth-cache';
import { bypassablePath, matchGateBypass, type GateBypassRule } from '../admission/gate-bypass';

export interface ForwardAuthIdentity { userId: string; headers: Record<string, string> }

export interface ForwardAuthDeps {
  /**
   * Every admission route on this host, with its app's policy and the paths of that app the gate lets through on the
   * app's own key (manifest `gate_bypass:`).
   */
  hostRoutes(host: string): Promise<Array<{ pathPrefix: string; policy: AdmissionPolicy; gateBypass?: GateBypassRule[] }>>;
  /** Exact machine callbacks for an installation on this host. */
  machineCallbacks(installationId: string, host: string): Promise<Array<{ method: string; path: string }>>;
  /** Whether the app's public-access projection is applied. */
  publicAccessApplied(appId: string): Promise<boolean>;
  /** Verify the identity session cookie; null when it is not a live session. Throws when that could not be looked up. */
  identify(token: string): Promise<ForwardAuthIdentity | null>;
  evaluate(appId: string, userId: string): Promise<AdmissionDecision>;
}

export type ForwardAuthResult =
  | { kind: 'unknown_route' }
  | { kind: 'pass' }
  | { kind: 'login' }
  /** Nobody is asked to sign in: the app's public access is not in force yet, or who asks could not be looked up. */
  | { kind: 'wait' }
  /** The app is turned off, or held while it is installed or updated: its own policy says so, whoever asks. */
  | { kind: 'off'; userId?: string }
  | { kind: 'deny'; pending: boolean; userId?: string }
  | { kind: 'allow'; headers: Record<string, string> };

/** Same rule as the SQL route match: exact, '/' or a whole-segment prefix; longest wins. */
export function matchAdmissionRoute<T extends { pathPrefix: string }>(routes: T[], path: string): T | null {
  let best: T | null = null;
  for (const route of routes) {
    const prefix = route.pathPrefix;
    const matches = path === prefix || prefix === '/' || path.startsWith(`${prefix}/`);
    if (matches && (!best || prefix.length > best.pathPrefix.length)) best = route;
  }
  return best;
}

type SessionDecision = { kind: 'deny'; pending: boolean; userId?: string } | { kind: 'allow'; headers: Record<string, string> };

type HostRoute = { pathPrefix: string; policy: AdmissionPolicy; gateBypass?: GateBypassRule[] };

/**
 * `path` is the request's path as the URL parser reads it (dot segments resolved); `rawPath` the path as the client
 * sent it (before any `?`). The bypass list matches only a request whose two are the same plain path
 * (`bypassablePath`); without `rawPath` it matches nothing.
 */
export async function checkForwardAuth(
  input: { host: string; path: string; rawPath?: string; method: string; sessionToken?: string | null },
  deps: ForwardAuthDeps,
  caches: ForwardAuthCaches = forwardAuthCaches(),
): Promise<ForwardAuthResult> {
  const { host, path, method } = input;
  if (!/^[a-z0-9.-]+$/.test(host) || !path.startsWith('/')) return { kind: 'unknown_route' };

  const routes = await caches.hostRoutes.getOrLoad(host, () => deps.hostRoutes(host)) as HostRoute[];
  const route = matchAdmissionRoute(routes, path);
  const policy = route?.policy;
  if (!route || !policy) return { kind: 'unknown_route' };

  // Exact native signed-logout transport authenticates itself; no identity
  // headers or browser admission are supplied for machine callbacks.
  if (policy.state === 'ready') {
    const callbacks = await caches.callbacks.getOrLoad(`${policy.installationId}|${host}`, async () =>
      new Set((await deps.machineCallbacks(policy.installationId, host)).map(c => `${c.method} ${c.path}`))) as Set<string>;
    if (callbacks.has(`${method} ${path}`)) return { kind: 'pass' };
    // An app that signs in with YouEye only: the paths where it checks its own API key pass without sign-in, and
    // without identity headers (Caddy removes any the client sent and sets none on a pass).
    const plain = route.gateBypass?.length && input.rawPath !== undefined ? bypassablePath(input.rawPath, path) : null;
    if (plain && matchGateBypass(route.gateBypass!, method, plain)) return { kind: 'pass' };
  }
  // An app open to everyone never sends anybody to the sign-in: while its access is not in force yet (the minute after
  // a System update), a visitor without a session waits.
  const off = policy.state !== 'ready';
  const visitor: ForwardAuthResult = { kind: !policy.publicAccess ? 'login' : off ? 'off' : 'wait' };
  if (policy.publicAccess && policy.state === 'ready'
    && await caches.publicApplied.getOrLoad(policy.appId, () => deps.publicAccessApplied(policy.appId))) {
    return { kind: 'pass' };
  }

  const token = input.sessionToken;
  if (!token) return visitor;
  // The raw cookie never becomes a map key; the policy revision keys out stale grants.
  const sessionKey = createHash('sha256').update(token).digest('hex');
  try {
    const decision = await caches.decisions.getOrLoad(
      `${sessionKey}|${host}|${policy.installationId}:${policy.revision}`,
      async (): Promise<SessionDecision> => {
        // Neither "no session" nor a failed lookup is kept: both are shared with the requests waiting for this one only.
        const identity = await deps.identify(token).catch((error: unknown) => { throw new SessionUnknown(error); });
        if (!identity) throw new NoSession();
        const admission = await deps.evaluate(policy.appId, identity.userId);
        if (!admission.allowed) return { kind: 'deny', pending: admission.reason === 'policy_pending', userId: identity.userId };
        return { kind: 'allow', headers: identity.headers };
      },
    ) as SessionDecision;
    return off && decision.kind === 'deny' && decision.pending ? { kind: 'off', userId: decision.userId } : decision;
  } catch (error) {
    if (error instanceof NoSession) return visitor;
    if (error instanceof SessionUnknown) {
      console.warn('[identity] A session could not be looked up; the request waits:', error.cause);
      return { kind: 'wait' };
    }
    throw error;
  }
}

class NoSession extends Error {}
class SessionUnknown extends Error {
  constructor(cause: unknown) { super('The session could not be looked up', { cause }); }
}
