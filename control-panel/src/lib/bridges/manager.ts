/**
 * Bridge Manager
 *
 * Handles bridge lifecycle: creation, activation, deactivation.
 * Integrates with Incus ACLs for network enforcement and
 * the variable system for env mapping resolution.
 */

import {
  Bridge, EnvMapping, LastWiring,
  addBridge, updateBridge, updateBridgeIf, removeBridge, getBridge,
  getBridgesForApp, getPendingBridgesForTarget, loadBridges,
} from './store';
import {
  appContainerAddress, appContainerAddressIfLeased,
  grantBridgeAccess, refreshBridgeAccess, revokeBridgeAccess, waitForConnectionAddress, type TargetAddressWaits,
  SYSTEM_APP_IDS,
  withAppNetworkOperationLock,
} from '../incus/app-network';
import { isAppHeld, outsideOperation, withAppLifecycle } from '../market/update-admission';
import { getContainerIP as getIncusContainerIP, runningInstanceAddress } from '../incus/container-ip';
import { instanceInRound, INSTANCE_ROUND_FRESH_MS, type InstanceRound } from '../incus/instance-round';
import { incusRequest } from '../incus/server';
import { restartContainer, startContainer } from '../incus/snapshot';
import { CONTAINER_DOMAIN } from '../market/constants';
import { readInstallMetadata, listInstalledApps } from '../market/metadata';
import { readInstalledAppManifest } from '../market/frozen-manifest';
import { ConnectionTargetStoppedError, isConnectionTargetStopped } from './target-stopped';
import { connectionPort } from '../market/connection-port';
import { injectCaddyRootCA } from '../market/caddy-ca';
import { readCaddyRootCertificate } from '../caddy/root-ca';
import { readFile } from 'fs/promises';
import { listInternetGrants } from './internet-store';
import { disconnectedTargets } from './suggestions';
import { readReconfigureJournal } from '../reconfigure/journal';
import {
  addScopedAppGrantRoute, readScopedAppGrantRoute, removeScopedAppGrantRoute, scopedAppGrantRouteMatches, type ScopedAppGrantRoute,
} from '../caddy/client';
import type { AppManifest, InstallMetadata } from '../market/types';
import { managedProxyTransport } from '../../../../shared/managed-proxy';
import { sameConnectionProjection } from './connection-projection';
import { describeErrorChainForLog } from '../market/install-tracker';
import { runConnectionWiring, type WiringResult } from '../market/wire-runner';
import { networkConnectEntry, usesPublicUrl } from '../market/connect-peer';
import { scheduleAppDnsRepair } from './dns-repair';
import { isIntendedRestart } from '../apps/intended-restarts';
import { forgetUIRegistrations } from '../market/ui-registrations-cache';
import {
  activeConnectionEnvironment, prepareConnectionEnvironment, primaryConnectionContainer as primaryContainer, readConnectionAppToken,
} from './environment';

// ─── UI Connection Push ──────────────────────────────────────
// Push bridge/connection state to YE-UI whenever bridges change.
// UI stores this locally so /api/v1/my-connections can serve apps.

const TOKEN_FILE = '/etc/youeye/ui-bridge-token';
const UI_CONTAINER = 'youeye-ui';
let _bridgeToken: string | null = null;
let _uiIP: string | null = null;

function withBridgeLifecycleLock<T>(operation: string, work: () => Promise<T>): Promise<T> {
  return withAppNetworkOperationLock('bridge-lifecycle', operation, work, { waitMs: 30_000 });
}

/** `noWait`: a busy app refuses at once, also inside a person's operation. */
function withBridgeAppLocks<T>(from: string, to: string, work: () => Promise<T>, options: { noWait?: boolean } = {}): Promise<T> {
  const appIds = [...new Set([from, to])].sort();
  const admit = (index: number): Promise<T> => index === appIds.length
    ? work()
    : withAppLifecycle(appIds[index], () => admit(index + 1), options);
  return admit(0);
}

async function withBridgeAdmission<T>(
  bridgeId: string,
  operation: string,
  absent: T,
  work: () => Promise<T>,
  options: { noWait?: boolean } = {},
): Promise<T> {
  const bridge = await getBridge(bridgeId);
  if (!bridge) return absent;
  return withBridgeAppLocks(bridge.from, bridge.to, () => withBridgeLifecycleLock(operation, async () => {
    const current = await getBridge(bridgeId);
    if (!current) return absent;
    if (current.from !== bridge.from || current.to !== bridge.to) {
      throw new Error('Bridge ownership changed during lifecycle admission');
    }
    return work();
  }), options);
}

async function restartInstanceExact(containerName: string): Promise<void> {
  // A clean stop (the consumer's connection NIC may have been hot-plugged a moment ago: its DHCP client is ended
  // first, or it would hold the stop up), then a start. The new NIC's lease carries option 121, so it takes no default
  // route (`connectionRouteOption`), and the start repairs one a lease from before that line may have put there.
  // Never forced: a consumer still stopping after 30 s fails the restart and keeps running, and the caller undoes the
  // connection change (its grant route or environment) instead of the app being killed mid-write.
  await restartContainer(containerName, { timeoutSec: 30, clean: true, reason: 'connection restart' });
  await verifyRestartedInstance(containerName);
}

async function verifyRestartedInstance(containerName: string): Promise<void> {
  const readBack = await incusRequest<{ status?: string }>(
    'GET',
    `/1.0/instances/${encodeURIComponent(containerName)}`,
  );
  if (readBack.type === 'error' || readBack.metadata?.status !== 'Running') {
    throw new Error('Container did not read back as Running after restart');
  }
}

async function restoreRunningInstance(container: string): Promise<void> {
  if (await instanceRunning(container) === false) {
    await startContainer(container, { reason: 'connection rollback' });
    await verifyRestartedInstance(container);
  } else {
    await restartInstanceExact(container);
  }
}

/**
 * The port a connection reaches an installed app on, as the wire runner reaches it: its web page's, or for an app with
 * no web page (only `ports:`) the port of what it provides (`types`: the capability types the consumer wants), read
 * from its installed manifest (its record's `provides` when that cannot be read). Undefined when it serves none;
 * never a guessed default.
 */
async function installedConnectionPort(meta: InstallMetadata | null | undefined, types: readonly string[] = [], round?: AddressRound): Promise<number | undefined> {
  const port = primaryContainer(meta)?.port;
  if (port || !meta) return port;
  try {
    const manifest = await manifestInRound(meta.appId, round);
    const primary = manifest.containers.find((spec) => spec.primary) ?? manifest.containers[0];
    return connectionPort({ port: primary?.port, provides: manifest.provides, ports: primary?.ports }, types);
  } catch {
    return connectionPort({ provides: meta.provides }, types);
  }
}

/** The capability types an app's connections ask for (`connects:` by type). */
function wantedTypes(meta: InstallMetadata | null | undefined): string[] {
  return (meta?.wants ?? []).flatMap((want) => (want.type && !want.link ? [want.type] : []));
}

/**
 * Compute the list of available backends for an app based on its manifest wants.
 * Used by pushConnectionsToUI to populate the `available` field so Canvas
 * NeedsBackend components can show which backends exist.
 */
async function computeAvailableBackends(appId: string, round?: AddressRound): Promise<Array<Record<string, unknown>>> {
  const available: Array<Record<string, unknown>> = [];
  /**
   * An admin disconnected the pair and it is not connected now: the dashboard neither offers nor serves it
   * (`active: false`), whatever permission a person has. A pair nobody ever connected goes by that permission alone.
   */
  let disconnected = new Set<string>();
  const closed = (targetAppId: string) => (disconnected.has(targetAppId) ? { active: false } : {});
  async function installedTarget(meta: InstallMetadata, fallbackPort?: number, type?: string): Promise<{ host?: string; port?: number }> {
    const primary = primaryContainer(meta);
    const containerName = primary?.containerName || (meta?.appId ? `app-${meta.appId}` : undefined);
    const host = containerName ? await containerAddress(containerName, round) : undefined;
    return {
      host: host || containerName,
      port: (await installedConnectionPort(meta, type ? [type] : [], round)) || fallbackPort,
    };
  }
  try {
    const manifest = await manifestInRound(appId, round);
    // A link has no network path: no backend to call. Without another want no app is looked up at all.
    const wants = (manifest.wants ?? []).filter((want) => !want.link);
    if (wants.length === 0) return available;
    const allMeta = await installedInRound(round);
    const installedById = new Map(allMeta.map(m => [m.appId, m]));
    disconnected = await disconnectedTargets(appId);
    if (disconnected.size > 0) {
      for (const bridge of await getBridgesForApp(appId)) if (bridge.from === appId && bridge.active) disconnected.delete(bridge.to);
    }

    for (const want of wants) {
      if (want.appId) {
        const meta = installedById.get(want.appId);
        const installed = !!meta;
        const target = installed ? await installedTarget(meta, want.defaultPort) : {};
        available.push({
          appId: want.appId,
          name: want.name,
          description: want.description,
          installed,
          host: target.host,
          port: target.port,
          accessMode: 'proxy',
          allowedPaths: want.proxy?.paths,
          allowedMethods: want.proxy?.methods,
          ...closed(want.appId),
        });
      } else if (want.type) {
        // Type-based want — find all providers of this type
        for (const meta of allMeta) {
          if (meta.appId === appId) continue;
          let name = meta.appId;
          let providesType = meta.provides?.some(p => p.type === want.type) ?? false;
          if (!providesType) {
            try {
              const m = await manifestInRound(meta.appId, round);
              providesType = m.provides?.some((provider) => provider.type === want.type) ?? false;
              name = m.metadata.name;
            } catch {
              // skip unknown manifests
            }
          }
          if (!providesType) continue;
          const target = await installedTarget(meta, want.defaultPort, want.type);
          available.push({
            appId: meta.appId,
            name,
            description: want.description,
            installed: true,
            host: target.host,
            port: target.port,
            accessMode: 'proxy',
            ...closed(meta.appId),
          });
        }
      }
    }
  } catch {
    // App may not have a manifest — return empty
  }
  return available;
}

async function computeInternetProxyScopes(appId: string, round?: AddressRound): Promise<Array<Record<string, unknown>>> {
  try {
    // `proxy:` scopes are the only per-host internet mechanism (`internet:` is NAT on/off).
    const manifest = await manifestInRound(appId, round);
    return (manifest.internet?.proxy ?? []).map((scope) => ({
      host: scope.host,
      paths: scope.paths,
      methods: scope.methods?.length ? scope.methods : ['GET'],
    }));
  } catch {
    return [];
  }
}

/**
 * The stored UI projection differs from the desired one: a read-only audit cannot repair it, the caller repairs it
 * under the app's lifecycle admission. Expected drift, not a failure.
 */
export class UIProjectionDriftError extends Error {
  constructor(appId: string) {
    super(`UI connection projection for ${appId} requires an admitted repair`);
    this.name = 'UIProjectionDriftError';
  }
}

/**
 * The connections an app's UI row lists: the ones it consumes (it is `from`), plus both-ways network connections
 * where it is the provider (`to`), which let it reach the consumer back. A one-way connection, and any scoped-proxy
 * connection, gives the provider nothing to call. The activate, deactivate and delete paths push the `to` side only
 * for both-ways connections, so this is the same rule.
 */
export function projectedBridgesFor(appId: string, bridges: Bridge[]): Bridge[] {
  return bridges.filter((bridge) => bridge.active && (bridge.from === appId
    || (bridge.to === appId && bridge.direction === 'both-ways' && isNetworkConnection(bridge))));
}

/**
 * One reconcile pass's view of the instances, for the addresses its connection audits list: every instance at once
 * (incus/instance-round.ts) when the first address is asked, and a running container's lease kept for its start (`runningInstanceAddress`). No instance
 * read per connection or per wanted provider: an idle box with many installed apps asks Incus once per pass. A container
 * the list does not show, or a list Incus could not give, is read on its own as before. Only the read-only audit uses
 * it: a projection that differs is repaired with fresh reads.
 * The same for the installed apps' records and manifests, which an app that wants connections goes through to find who
 * provides them: read once per pass (again after INSTANCE_ROUND_FRESH_MS), not once per app that asks.
 */
export interface AddressRound extends InstanceRound {
  readAt?: number;
  installed?: Promise<InstallMetadata[]>;
  manifests?: Map<string, Promise<AppManifest>>;
}

/** The round with what it read, emptied when that is older than INSTANCE_ROUND_FRESH_MS (a slow app in between). */
function freshRound(round: AddressRound): AddressRound & { manifests: Map<string, Promise<AppManifest>> } {
  const age = Date.now() - (round.readAt ?? 0);
  if (!round.manifests || age < 0 || age > INSTANCE_ROUND_FRESH_MS) {
    round.readAt = Date.now();
    round.installed = undefined;
    round.manifests = new Map();
  }
  return round as AddressRound & { manifests: Map<string, Promise<AppManifest>> };
}

function installedInRound(round?: AddressRound): Promise<InstallMetadata[]> {
  if (!round) return listInstalledApps();
  const current = freshRound(round);
  return current.installed ??= listInstalledApps();
}

function manifestInRound(appId: string, round?: AddressRound): Promise<AppManifest> {
  if (!round) return readInstalledAppManifest(appId);
  const { manifests } = freshRound(round);
  let manifest = manifests.get(appId);
  if (!manifest) manifests.set(appId, manifest = readInstalledAppManifest(appId));
  return manifest;
}

async function containerAddress(name: string, round?: AddressRound): Promise<string | null> {
  if (!round) return await getIncusContainerIP(name);
  // No list (Incus could not give it), or a container it does not show: read on its own, as before.
  const record = await instanceInRound(round, name);
  if (!record) return await getIncusContainerIP(name);
  return (await runningInstanceAddress(record)).address;
}

/**
 * One push per app at a time: each reads the state when its turn comes, so the last one asked for is the last to land.
 * Kept on globalThis: a route's module copy and the pass's share one queue.
 */
const pushesKey = Symbol.for('youeye.connection-pushes');
const pushesGlobal = globalThis as typeof globalThis & { [pushesKey]?: Map<string, Promise<void>> };
const pushes = (pushesGlobal[pushesKey] ??= new Map());

export function pushConnectionsToUI(
  appId: string,
  options: { required?: boolean; observed?: unknown; auditOnly?: boolean; round?: AddressRound } = {},
): Promise<void> {
  if (options.auditOnly) return projectConnections(appId, options);
  const push = () => projectConnections(appId, options);
  const run = (pushes.get(appId) ?? Promise.resolve()).then(push, push);
  pushes.set(appId, run);
  const done = () => { if (pushes.get(appId) === run) pushes.delete(appId); };
  void run.then(done, done);
  return run;
}

async function projectConnections(
  appId: string,
  options: { required?: boolean; observed?: unknown; auditOnly?: boolean; round?: AddressRound },
): Promise<void> {
  try {
    if (!_bridgeToken) {
      _bridgeToken = (await readFile(TOKEN_FILE, 'utf-8')).trim();
    }
    if (!_uiIP) {
      _uiIP = await getIncusContainerIP(UI_CONTAINER);
    }
    if (!_uiIP || !_bridgeToken) throw new Error('UI connection projection authority unavailable');

    const activeBridges = projectedBridgesFor(appId, await getBridgesForApp(appId));
    const types = activeBridges.some((b) => b.from === appId) ? wantedTypes(await readInstallMetadata(appId)) : [];

    // Resolve IPs for active bridges
    const resolved = await Promise.all(
      activeBridges.map(async (b) => {
        if (b.from !== appId) {
          // The provider's side of a both-ways network connection: the consumer's address, nothing to proxy.
          return { ...(await peerAddress(b.from, options.round)), appId: b.from, name: b.from, accessMode: 'network',
            direction: b.direction, active: b.active };
        }
        const targetId = b.to;
        const meta = await readInstallMetadata(targetId);
        // For multi-container apps, find the primary container (named "main" or "server"),
        // not just the first one (which may be a sidecar like Redis).
        const primary = primaryContainer(meta);
        const containerName = primary?.containerName || `app-${targetId}`;
        const ip = await containerAddress(containerName, options.round);
        const port = await installedConnectionPort(meta, types, options.round);
        let transport;
        if (b.url && (b.accessMode === 'proxy' || b.accessMode === 'caddy')) {
          const hostname = meta?.subdomain && meta.domain ? `${meta.subdomain}.${meta.domain}` : '';
          if (!hostname || b.url !== `https://${hostname}`) {
            throw new Error(`Scoped proxy hostname of connection ${b.id} differs from the installed target ${targetId}`);
          }
          // Caddy's root, read once per start of Caddy (not on each 30-second pass).
          const [address, ca] = await Promise.all([
            getIncusContainerIP('youeye-caddy'),
            readCaddyRootCertificate(),
          ]);
          if (!ca) throw new Error('Caddy\'s root certificate could not be read');
          transport = managedProxyTransport({ schema: 'youeye.managed-proxy.v1',
            address, hostname, ca }, b.url);
        }
        return {
          appId: targetId,
          name: targetId,
          host: ip || containerName,
          ...(port ? { port } : {}),
          url: b.url,
          transport,
          accessMode: b.accessMode || 'network',
          allowedPaths: b.allowedPaths,
          allowedMethods: b.allowedMethods,
          direction: b.direction,
          active: b.active,
        };
      }),
    );

    // Get internet grants for this app
    const grants = await listInternetGrants();
    const grant = grants.find(g => g.appId === appId);
    const internetScopes = await computeInternetProxyScopes(appId, options.round);

    // Build available backends list from the app's wants
    const available = await computeAvailableBackends(appId, options.round);

    const payload = {
      appId,
      bridges: resolved,
      internet: {
        granted: !!grant,
        hosts: grant?.hosts ?? [],
        proxy: internetScopes,
      },
      available,
    };

    // Only reconciliation supplies `observed`: its read of the dashboard's registrations, kept until a write here or
    // a registration, a start of the dashboard or its database, or 10 minutes (ui-registrations-cache.ts). Missing or
    // changed projections still use the authenticated write below.
    if (sameConnectionProjection(options.observed, { bridges: resolved, internet: payload.internet, available })) return;

    if (options.auditOnly) throw new UIProjectionDriftError(appId);

    const response = await fetch(`http://${_uiIP}:3000/api/ui-bridge/app-connections`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-UI-Bridge-Token': _bridgeToken,
      },
      body: JSON.stringify(payload),
      // A dashboard that hangs must not hold up a Disconnect: the next pass tells it again.
      signal: AbortSignal.timeout(10_000),
    }).finally(forgetUIRegistrations);
    if (!response.ok) throw new Error('UI connection projection was not accepted');
  } catch (error) {
    if (error instanceof UIProjectionDriftError) throw error;
    if (options.required || options.auditOnly) {
      throw new Error('Current UI connection projection could not be verified', { cause: error });
    }
    // Non-fatal — UI might not have the endpoint yet during upgrades
    console.warn(`[bridges] Failed to push connections to UI for ${appId}: ${describeErrorChainForLog(error)}`);
  }
}

/** An app's primary container address and port, as a connection entry lists it (no port when it serves none). */
async function peerAddress(appId: string, round?: AddressRound): Promise<{ host: string; port?: number }> {
  const meta = await readInstallMetadata(appId);
  const primary = primaryContainer(meta);
  const containerName = primary?.containerName || `app-${appId}`;
  const ip = await containerAddress(containerName, round);
  const port = await installedConnectionPort(meta);
  return { host: ip || containerName, ...(port ? { port } : {}) };
}

/**
 * Resolve an app ID to its primary Incus container name.
 * Single-container apps: app-{appId}
 * Multi-container apps: app-{appId}-{primaryName} (from install metadata)
 * Falls back to app-{appId} if metadata is unavailable.
 */
async function resolveContainerName(appId: string): Promise<string> {
  const meta = await readInstallMetadata(appId);
  if (meta?.containers && meta.containers.length > 1) {
    // Multi-container app — find the primary or use first
    const cn = primaryContainer(meta)?.containerName;
    if (cn) return cn;
  }
  return `app-${appId}`;
}

/**
 * Create a bridge record. Does NOT activate it — call activateBridge() separately.
 */
export async function createBridge(params: {
  from: string;
  to: string;
  envMappings: EnvMapping[];
  approvedBy: string;
  /** The person who makes it (`Bridge.person`), when a YouEye ID person does. */
  person?: string;
}): Promise<Bridge> {
  // Reject bridges targeting system containers
  if (SYSTEM_APP_IDS.includes(params.to)) {
    throw new Error(`Cannot create bridge to system container: ${params.to}`);
  }

  const bridge: Bridge = {
    id: `${params.from}-to-${params.to}`,
    from: params.from,
    to: params.to,
    // Every new connection is one-way; a both-ways one a box still holds is served as before.
    direction: 'one-way',
    approved: true,
    active: false,
    envMappings: params.envMappings,
    approvedBy: params.approvedBy,
    approvedAt: new Date().toISOString(),
    ...(params.person ? { person: params.person } : {}),
  };

  return withBridgeAppLocks(params.from, params.to, () => withBridgeLifecycleLock('bridge-create', async () => {
    await addBridge(bridge);
    return bridge;
  }));
}

/**
 * Connect `from` → `to` for `approvedBy` (an approved suggestion: Settings or `youeye app connect`; a bundle): the
 * pair's connection record, reused when it has one, and, when the target is installed, its activation (which also
 * runs the consumer's connect file; a wiring failure is logged and recorded, never fatal). A connection made this way carries no
 * env mappings: the consumer reads its peer from the connection projection (`pushConnectionsToUI`: the target's
 * primary container and its port) and its connect file. Before 0.6.21 the approval also picked a port from the
 * consumer's wants for those mappings; with none to resolve, it reached nothing.
 *
 * `activated` is true once the connection is active and its connect file was not deferred. `waitingFor` names the
 * stopped app whose start wires it: the connection is active, but its connect file runs only then.
 * `setupFailed`: the connection is active, but its connect file failed (the step and the redacted reason);
 * the household fixes the app and tries again. `restarted`: the apps restarted to finish it (an image with no DHCP
 * client takes its connection NIC at its start).
 */
export async function connectApps(
  from: string, to: string, approvedBy: string, options: { person?: string } = {},
): Promise<{ bridge: Bridge; activated: boolean; waitingFor?: string; setupFailed?: { step?: string; reason: string; needsKey?: string }; restarted?: string[] }> {
  const existing = (await loadBridges()).find((b) => b.from === from && b.to === to);
  // Approved again by a person, a connection that has none (made by the CLI, or before) becomes theirs; one that has
  // a person keeps them (whose key it carries changes only by disconnecting it).
  const bridge = existing
    ? (options.person && !existing.person ? (await updateBridgeIf(existing.id, (current) => current.person ? null : { person: options.person })) ?? existing : existing)
    : await createBridge({ from, to, envMappings: [], approvedBy, ...(options.person ? { person: options.person } : {}) });
  if (!(await readInstallMetadata(to))) return { bridge, activated: false };
  const { bridge: activated, waitingFor, wiring, restarted } = await activateAndWire(bridge.id);
  return {
    bridge: activated ?? bridge,
    activated: !!activated?.active && !waitingFor,
    ...(waitingFor ? { waitingFor } : {}),
    ...(restarted ? { restarted } : {}),
    ...(wiring?.state === 'failed' ? { setupFailed: {
      ...(wiring.step ? { step: wiring.step } : {}), reason: wiring.reason, ...(wiring.needsKey ? { needsKey: wiring.needsKey } : {}),
    } } : {}),
  };
}

/**
 * Resolve bridge env mappings against live container state.
 * Called when the target app is installed and its containers are running.
 *
 * For per-app bridge apps, internal_host/url uses the container IP (DNS
 * doesn't cross bridges). When the container IP is unknown, uses DNS names.
 */
export async function resolveBridgeMappings(
  envMappings: EnvMapping[],
  targetContainerName: string,
  targetPort: number,
  targetSubdomain: string,
  domain: string,
): Promise<EnvMapping[]> {
  // Determine if target is on a per-app bridge — if so, use IP for internal refs
  const targetIP = await getIncusContainerIP(targetContainerName);
  const useIP = targetIP ? true : false;
  const internalHost = useIP ? targetIP! : `${targetContainerName}.${CONTAINER_DOMAIN}`;

  return envMappings.map(m => {
    let resolved = m.template;
    const target = m.template.match(/\$\{containers\.([^.]+)\.([^}]+)\}/);
    if (target) {
      const prop = target[2];
      switch (prop) {
        case 'internal_host':
          resolved = internalHost;
          break;
        case 'internal_url':
          resolved = `http://${internalHost}:${targetPort}`;
          break;
        case 'url':
          resolved = `https://${targetSubdomain}.${domain}`;
          break;
      }
    }
    return { ...m, resolved };
  });
}

function getScopedGrantRouteId(from: string, to: string): string {
  return `app-grant-${from}-to-${to}`;
}

async function removeScopedProxyGrant(bridge: Bridge): Promise<void> {
  try {
    await removeScopedAppGrantRoute(getScopedGrantRouteId(bridge.from, bridge.to));
  } catch {
    // Caddy errors can contain parts of the configuration, including the app token.
    throw new Error(`Could not verify removal of the scoped route for ${bridge.id}`);
  }
}

async function getProxyScopeSpec(from: string, to: string): Promise<{ paths: string[]; methods: string[] } | null> {
  try {
    const manifest = await readInstalledAppManifest(from);
    const want = manifest.wants?.find((w) => w.appId === to && w.proxy?.paths?.length);
    if (want?.proxy?.paths?.length) {
      return {
        paths: want.proxy.paths,
        methods: want.proxy.methods?.length ? want.proxy.methods : ['GET'],
      };
    }
  } catch {
    console.warn(`[bridges] Could not resolve manifest scoped grant for ${from}->${to}`);
  }

  return null;
}

/** What a scoped connection may reach: the target's web address, and the paths and methods of the consumer's manifest. */
interface ScopedGrant { hostname: string; url: string; paths: string[]; methods: string[] }

/** Null when the consumer's manifest declares no proxy for the target. */
async function scopedProxyGrant(bridge: Bridge): Promise<ScopedGrant | null> {
  const grantSpec = await getProxyScopeSpec(bridge.from, bridge.to);
  if (!grantSpec) return null;
  const targetMeta = await readInstallMetadata(bridge.to);
  if (!targetMeta?.subdomain || !targetMeta.domain) {
    throw new Error(`Could not resolve target hostname for ${bridge.to}`);
  }
  const hostname = `${targetMeta.subdomain}.${targetMeta.domain}`;
  return { hostname, url: `https://${hostname}`, ...grantSpec };
}

/**
 * The tokens the checks of the scoped connections read from a file inside a container, by consumer app, each for one
 * start of its container: a pass every 30 s must not fetch the file again and again. In memory only, never on disk or
 * in a log, and on globalThis: a key renewed through a route's module copy is forgotten by the pass's too.
 */
interface KeptAppToken { start: string; token: Promise<string> }
const keptTokensKey = Symbol.for('youeye.scoped-connection-tokens');
const keptTokensGlobal = globalThis as typeof globalThis & { [keptTokensKey]?: Map<string, KeptAppToken> };
const keptTokens = (keptTokensGlobal[keptTokensKey] ??= new Map());

/** The app's key, container or files changed (every app's without `appId`): the next check reads the token itself. */
function forgetAppToken(appId?: string): void {
  if (appId) keptTokens.delete(appId);
  else keptTokens.clear();
}

/** The consumer's token, read once per `start` of its container; a read that `forgetAppToken` overtook is not kept. */
function keptAppToken(appId: string, start: string, read: () => Promise<string>): Promise<string> {
  const kept = keptTokens.get(appId);
  if (kept?.start === start) return kept.token;
  const entry: KeptAppToken = { start, token: read() };
  keptTokens.set(appId, entry);
  entry.token.catch(() => { if (keptTokens.get(appId) === entry) keptTokens.delete(appId); });
  return entry.token;
}

/**
 * The Caddy route of a scoped connection as its two apps stand now: the consumer's token, the target's address. A check
 * gives the start of the consumer's container (`consumerStart`) and may use the token it read since then.
 */
async function scopedProxyRoute(bridge: Bridge, grant: ScopedGrant, fromContainer: string, toContainer: string, consumerStart?: string): Promise<ScopedAppGrantRoute> {
  const oci = primaryContainer(await readInstallMetadata(bridge.from))?.type === 'oci';
  const readToken = () => readConnectionAppToken(fromContainer, oci);
  const appToken = await (consumerStart ? keptAppToken(bridge.from, `${fromContainer} ${consumerStart}`, readToken) : readToken());

  const targetPrimary = primaryContainer(await readInstallMetadata(bridge.to));
  const targetContainer = targetPrimary?.containerName || toContainer;
  // The route goes to the app's address now: a stopped app has none to give (409, never a 500).
  if ((await instanceRunning(targetContainer)) === false) {
    throw new ConnectionTargetStoppedError(
      await readInstalledAppManifest(bridge.to).then((m) => m.metadata.name || bridge.to, () => bridge.to));
  }
  const targetIp = await appContainerAddress(targetContainer, bridge.to);

  // A scoped connection reaches the app's web page: an app without one has nothing to proxy.
  const targetPort = targetPrimary?.port;
  if (!targetPort) throw new Error(`${bridge.to} has no web page for a scoped connection`);
  return {
    id: getScopedGrantRouteId(bridge.from, bridge.to),
    hostname: grant.hostname,
    upstreamDial: `${targetIp}:${targetPort}`,
    paths: grant.paths,
    methods: grant.methods,
    appToken,
  };
}

async function createScopedProxyGrant(bridge: Bridge, fromContainer: string, toContainer: string): Promise<ScopedGrant | null> {
  const grant = await scopedProxyGrant(bridge);
  if (!grant) return null;
  const route = await scopedProxyRoute(bridge, grant, fromContainer, toContainer);

  try {
    await addScopedAppGrantRoute(route);
  } catch {
    try {
      await removeScopedProxyGrant(bridge);
    } catch {
      throw new Error('Scoped proxy activation failed and route rollback could not be verified');
    }
    throw new Error('Scoped proxy activation failed; route rollback verified');
  }

  return grant;
}

/**
 * Whether the app's service token is revoked. Its record says so once a revocation is complete; while the record is
 * `pending` (a revocation or a removal that stopped halfway), the credential store does.
 */
async function appTokenRevoked(appId: string): Promise<boolean> {
  const state = (await readInstallMetadata(appId))?.serviceCredentialState;
  if (state !== 'pending') return state === 'revoked';
  const { appServiceCredentials } = await import('../apps/service-credential-store');
  return (await appServiceCredentials.projection(appId))?.status === 'revoked';
}

/** What a scoped connection's route and record lack now: a route to write, or to remove (null), and the new record. */
interface ScopedRepair { route?: ScopedAppGrantRoute | null; record?: Partial<Bridge> }

/** `addressChange`: asked by the change of the box's address itself, which holds its journal. */
interface ScopedRefreshOptions { addressChange?: boolean }

/** Null when nothing has to change, or nothing can be known yet. */
async function scopedRepair(bridge: Bridge): Promise<ScopedRepair | null> {
  let live: Awaited<ReturnType<typeof readScopedAppGrantRoute>>;
  try {
    live = await readScopedAppGrantRoute(getScopedGrantRouteId(bridge.from, bridge.to));
  } catch {
    // Caddy errors can contain parts of the configuration, including the app token.
    throw new Error(`Could not read the scoped route for ${bridge.id}`);
  }
  // A revoked token gets no route; the connection stays, and a new token brings its route back.
  const revoked = await appTokenRevoked(bridge.from);
  const grant = await scopedProxyGrant(bridge);
  const repair: ScopedRepair = {};
  if (grant && (bridge.url !== grant.url || JSON.stringify(bridge.allowedPaths) !== JSON.stringify(grant.paths)
    || JSON.stringify(bridge.allowedMethods) !== JSON.stringify(grant.methods))) {
    repair.record = { url: grant.url, allowedPaths: grant.paths, allowedMethods: grant.methods };
  }
  if (revoked) {
    if (live) repair.route = null;
  } else if (grant) {
    const route = await currentScopedRoute(bridge, grant);
    if (route && !scopedAppGrantRouteMatches(live, route)) repair.route = route;
  }
  return Object.keys(repair).length > 0 ? repair : null;
}

/** The route as it should be now, or null while an app of it has to start first: that start brings it up to date. */
async function currentScopedRoute(bridge: Bridge, grant: ScopedGrant): Promise<ScopedAppGrantRoute | null> {
  const [from, to] = await Promise.all([resolveContainerName(bridge.from), resolveContainerName(bridge.to)]);
  // A stopped system container's token is in a file inside it: not worth mounting it at every pass.
  let consumerStart: string | undefined;
  if (primaryContainer(await readInstallMetadata(bridge.from))?.type !== 'oci') {
    const state = await instanceState(from);
    if (state?.running === false) return null;
    consumerStart = state?.start;
  }
  try {
    return await scopedProxyRoute(bridge, grant, from, to, consumerStart);
  } catch (error) {
    // A target that is stopped, or has just started and has no address yet.
    if (isConnectionTargetStopped(error)
      || (await appContainerAddressIfLeased(to, bridge.to).catch(() => undefined)) === null) return null;
    // An app without its container has nothing to send: that is the app's own problem, not one of its connection.
    if (await instanceMissing(from)) return null;
    throw error;
  }
}

/**
 * `refreshScopedGrant` with the connection's admission held: read again (the token too: a kept one may be why the route
 * did not match), then written. While the box's address changes, what was read a moment ago may be the old address:
 * only the change itself (`addressChange`) writes then, and the next pass does the rest. A revoked token still loses
 * its route at once.
 */
async function refreshScopedGrantLocked(bridgeId: string, options: ScopedRefreshOptions): Promise<void> {
  const bridge = await getBridge(bridgeId);
  if (!bridge?.active || isNetworkConnection(bridge)) return;
  forgetAppToken(bridge.from);
  const repair = await scopedRepair(bridge);
  if (!repair) return;
  if (repair.route !== null && !options.addressChange && await readReconfigureJournal()) return;
  if (repair.route === null) {
    await removeScopedProxyGrant(bridge);
    console.log(`[bridges] Connection ${bridgeId}: its route is removed, the service token of ${bridge.from} is revoked`);
  } else if (repair.route) {
    try {
      await addScopedAppGrantRoute(repair.route);
    } catch {
      throw new Error(`Could not update the scoped route for ${bridgeId}`);
    }
    console.log(`[bridges] Connection ${bridgeId}: its route follows ${bridge.from} and ${bridge.to} as they are now`);
  }
  if (repair.record) {
    await updateBridge(bridgeId, repair.record);
    console.log(`[bridges] Connection ${bridgeId} now reaches ${repair.record.url}`);
    pushConnectionsToUI(bridge.from).catch(() => {});
  }
}

/**
 * An active scoped connection (through Caddy) follows its two apps: the target's host name, address and port, the
 * paths and methods of the consumer's manifest, and the consumer's current token, in Caddy's route and in the record.
 * Compared without a lock, and written only on a difference, under the connection's admission. An app that is busy is
 * left to the next pass, quietly, and the route of a stopped target to its start.
 */
async function refreshScopedGrant(bridge: Bridge, options: ScopedRefreshOptions = {}): Promise<void> {
  try {
    if (!(await scopedRepair(bridge))) return;
    await withBridgeAdmission(bridge.id, 'bridge-scoped-refresh', undefined, () => refreshScopedGrantLocked(bridge.id, options), { noWait: true });
  } catch (error) {
    if (!appBusy(error)) throw error;
  }
}

/**
 * Bring the scoped connections (those `appId` makes, or all of them) up to date now, without waiting for the next
 * pass: after a change of the app's service token and after an address change. Never throws; the pass retries.
 */
export async function refreshScopedConnections(appId?: string, options: ScopedRefreshOptions = {}): Promise<void> {
  forgetAppToken(appId);
  let bridges: Bridge[];
  try {
    bridges = await loadBridges();
  } catch (error) {
    console.error(`[bridges] The connections could not be read to refresh their routes: ${describeErrorChainForLog(error)}`);
    return;
  }
  for (const bridge of bridges) {
    if (!bridge.active || isNetworkConnection(bridge) || (appId && bridge.from !== appId)) continue;
    try {
      await refreshScopedGrant(bridge, options);
    } catch (error) {
      console.error(`[bridges] Refreshing connection ${bridge.id} failed: ${describeErrorChainForLog(error)}`);
    }
  }
}

/** A connection through a NIC on the peer's network (not a scoped UI-gateway grant). */
function isNetworkConnection(bridge: Bridge): boolean {
  return bridge.accessMode !== 'proxy' && bridge.accessMode !== 'caddy';
}

/**
 * How the connect file went in one activation: `ok` (it ran, or there is none), `failed` (the connection
 * stays active; the step and the redacted reason say why), or `waiting-start` (an app of it is stopped: it runs when
 * `waitingFor` starts).
 */
export type WiringOutcome =
  | { state: 'ok' }
  | { state: 'failed'; step?: string; reason: string; needsKey?: string }
  | { state: 'waiting-start'; waitingFor: string };

/**
 * Activate a bridge: grant network access + inject env vars + restart source container, then run
 * the consumer's connect setup file (every activation path; idempotent, so an already active
 * connection is wired again: Settings' Try again). A wiring failure never undoes the activation: it is logged,
 * recorded on the connection (`lastWiring`) and returned (`wiring`); one that failed because an app of it is stopped
 * is deferred to that app's start (`activateAndWire`). `wiring` is absent when nothing was activated.
 */
export async function activateBridge(bridgeId: string): Promise<{ bridge: Bridge | null; wiring?: WiringOutcome; restarted?: string[] }> {
  const { bridge, wiring, restarted } = await activateAndWire(bridgeId);
  return { bridge, ...(wiring ? { wiring } : {}), ...(restarted ? { restarted } : {}) };
}

/**
 * Record how a run of the connect file went (`lastWiring`): a failure with its step and reason, a success
 * when a file ran or an earlier result is there to replace. A connection without a connect file gets none, and a run
 * that could not read the consumer's manifest (`unread`) says nothing. Never throws (the record is what Settings
 * shows; the wiring itself is done): returns the record as stored, or null.
 *
 * `run` is the record the run started from, `startedAt` when it started. Written under the store's lock only while
 * the result still applies: the connection is active and the same one (a disconnect and a new approval while the file
 * ran make another, with its own `approvedAt`/`activatedAt`), no run that started later has recorded meanwhile (the
 * stored `startedAt`, not its end: of two overlapping runs the later-started one is kept, whichever ends first), and no
 * uninstall marked it since (its wiring was undone: "runs again" is what applies).
 */
async function recordWiring(run: Bridge, result: WiringResult, startedAt: string): Promise<Bridge | null> {
  if (result.unread) return null;
  const at = new Date().toISOString();
  const failed: LastWiring | undefined = result.error
    ? {
      state: 'failed', at, startedAt, ...(result.step ? { step: result.step } : {}), reason: result.reason || result.error,
      ...(result.needsKey ? { needsKey: result.needsKey } : {}),
    }
    : undefined;
  try {
    return await updateBridgeIf(run.id, (current) => {
      if (!current.active || current.approvedAt !== run.approvedAt || current.activatedAt !== run.activatedAt) return null;
      const recordedStart = current.lastWiring?.startedAt;
      if (recordedStart && recordedStart > startedAt) return null;
      const uninstallMark = (bridge: Bridge) => bridge.rewirePending === true && !bridge.wiringDeferred;
      if (uninstallMark(current) && !uninstallMark(run)) return null;
      const lastWiring = failed ?? (result.ran || current.lastWiring ? { state: 'ok' as const, at, startedAt } : undefined);
      return lastWiring ? { lastWiring } : null;
    });
  } catch (error) {
    console.error(`[bridges] How connection ${run.id}'s setup went could not be recorded: ${describeErrorChainForLog(error)}`);
    return null;
  }
}

/**
 * `activateBridge`, and which app a deferred wiring waits for. A connect file needs both apps' addresses, so with
 * one app stopped it fails before any step runs (approved with ONLYOFFICE stopped, nothing ever wired
 * Nextcloud). Then the connection is marked `rewirePending` + `wiringDeferred` and the app's start (or the periodic
 * pass, for an Incus autostart) runs the file whole (`rewirePendingConnections`). A wiring that fails with both apps
 * running is logged, not retried, and recorded on the connection (`lastWiring`, with the step and the redacted reason)
 * and in the answer (`wiring`). A connection an uninstall marked already keeps its mark.
 */
async function activateAndWire(bridgeId: string): Promise<{ bridge: Bridge | null; waitingFor?: string; wiring?: WiringOutcome; restarted?: string[] }> {
  const activated = await withBridgeAdmission(bridgeId, 'bridge-activate', { bridge: null, restarted: [] as string[] },
    () => activateBridgeLocked(bridgeId));
  // The apps restarted to finish the connection (`activateBridgeLocked`), on every answer below.
  const restarted = activated.restarted.length > 0 ? { restarted: activated.restarted } : {};
  const answer = await wireActivated(activated.bridge);
  return { ...answer, ...restarted };
}

async function wireActivated(bridge: Bridge | null): Promise<{ bridge: Bridge | null; waitingFor?: string; wiring?: WiringOutcome }> {
  if (!bridge?.active) return { bridge };
  if (!isNetworkConnection(bridge)) return { bridge, wiring: { state: 'ok' } };
  const startedAt = new Date().toISOString();
  const result = await runConnectionWiring(bridge.from, bridge.to);
  if (!result.error) {
    // Approved again (or Try again) with both apps running: the file ran whole, so a deferred wiring is done, and so
    // is the re-wiring an uninstall's mark asked for; the pass need not run the file again. A mark set while the file
    // ran stays.
    const marked = bridge.rewirePending === true;
    const cleared = marked ? await clearDeferredMarks(bridge.id, !bridge.wiringDeferred) : null;
    if (marked) rewireState.backoff.delete(bridge.id);
    const recorded = await recordWiring(bridge, result, startedAt);
    return { bridge: recorded ?? cleared ?? bridge, wiring: { state: 'ok' } };
  }
  const waitingFor = await stoppedAppOf(bridge);
  if (!waitingFor) {
    // Both apps run and the file failed: the connection stays active, and says so with the cause.
    const recorded = await recordWiring(bridge, result, startedAt);
    const reason = result.reason || result.error;
    return { bridge: recorded ?? bridge, wiring: {
      state: 'failed', ...(result.step ? { step: result.step } : {}), reason, ...(result.needsKey ? { needsKey: result.needsKey } : {}),
    } };
  }
  try {
    const marked = await markForStart(bridge.id);
    if (!marked?.active) return { bridge, wiring: { state: 'waiting-start', waitingFor } };
    console.warn(`[bridges] Connection ${bridge.id} is approved; ${waitingFor} is stopped, so it is wired when ${waitingFor} starts`);
    return { bridge: marked, waitingFor, wiring: { state: 'waiting-start', waitingFor } };
  } catch (error) {
    console.error(`[bridges] Connection ${bridge.id} could not be marked for wiring when ${waitingFor} starts: ${describeErrorChainForLog(error)}`);
    return { bridge, wiring: { state: 'waiting-start', waitingFor } };
  }
}

/**
 * Mark an active connection to be wired when its stopped app starts (`rewirePendingConnections`). Waiting for a start is
 * not a failure: an earlier result no longer applies. One an uninstall marked keeps that mark. Returns the record as it
 * is now, null when it is gone.
 */
async function markForStart(bridgeId: string): Promise<Bridge | null> {
  const marked = await updateBridgeIf(bridgeId, (current) => {
    if (!current.active) return null;
    if (current.rewirePending) return current.lastWiring ? { lastWiring: undefined } : null;
    return { rewirePending: true, wiringDeferred: true, lastWiring: undefined };
  });
  return marked ?? getBridge(bridgeId);
}

/**
 * A connection whose file has to run again, for a caller with nothing else to change on it (a person's new key): with
 * an app of it stopped the file cannot run, so it is only marked for that app's start, without either app's lifecycle
 * lock. An activation takes both apps' locks first, so the running one would answer busy for a run that cannot happen.
 * Returns the app it waits for; undefined when both run, or Incus could not say: activate it.
 */
export async function deferWhileStopped(bridgeId: string): Promise<string | undefined> {
  const bridge = await getBridge(bridgeId);
  if (!bridge?.active || !isNetworkConnection(bridge)) return undefined;
  const waitingFor = await stoppedAppOf(bridge);
  if (!waitingFor || !(await markForStart(bridgeId))?.rewirePending) return undefined;
  console.log(`[bridges] Connection ${bridgeId}: ${waitingFor} is stopped, so its setup runs again when ${waitingFor} starts`);
  return waitingFor;
}

/** The app of a connection whose primary container is stopped (the target first), if Incus says one is. */
async function stoppedAppOf(bridge: Pick<Bridge, 'from' | 'to'>): Promise<string | undefined> {
  const [from, to] = await Promise.all([resolveContainerName(bridge.from), resolveContainerName(bridge.to)]);
  if ((await instanceRunning(to)) === false) return bridge.to;
  if ((await instanceRunning(from)) === false) return bridge.from;
  return undefined;
}

/**
 * The connections as `GET /api/bridges` lists them: a marked one (`rewirePending`) also names the app it waits for
 * (`waitingFor`, the stopped one), so Settings can say "Waiting for ONLYOFFICE Docs to start", or says that
 * its deferred wiring runs now (`settingUp`).
 */
export async function withWaitingFor(bridges: Bridge[]): Promise<Array<Bridge & { waitingFor?: string; settingUp?: boolean }>> {
  return Promise.all(bridges.map(async (bridge) => {
    if (!bridge.rewirePending) return bridge;
    if (rewireState.deferred.has(bridge.id)) return { ...bridge, settingUp: true };
    const waitingFor = await stoppedAppOf(bridge).catch(() => undefined);
    return waitingFor ? { ...bridge, waitingFor } : bridge;
  }));
}

/**
 * Before a connection goes away: run the `remove:` steps of the consumer's connect file. Non-fatal: the wire runner
 * logs a failure, and its fixed message (no values) is returned.
 */
async function unwireBridge(bridgeId: string, leaving?: string): Promise<string | undefined> {
  const bridge = await getBridge(bridgeId);
  if (bridge?.active && isNetworkConnection(bridge)) {
    return (await runConnectionWiring(bridge.from, bridge.to, undefined, { remove: true, leaving })).error;
  }
  return undefined;
}

/** A connection whose `remove:` steps did not run: the other app may still list the uninstalled one. */
export interface ConnectionLeftover {
  /** The other app (absent when the connections could not even be read). */
  appId?: string;
  /** Its name from its installed manifest, else its id. */
  name?: string;
  /** Fixed text for the API result and the journal (no values). */
  message: string;
}

/**
 * For an uninstall, before the app is stopped: run the `remove:` steps of every active connection of `appId`, both
 * ways (the app as the consumer, and as the app another one connects to). The steps call the other app with both
 * apps' secrets and addresses, so they can run only while both apps are up; once the app is stopped, its address is
 * gone. Never throws: returns one leftover per connection whose steps failed (the uninstall carries on and reports
 * them). The connections stay until `deleteBridge(id, { unwired: true })`, which does not run the steps again.
 */
export async function unwireAppConnections(appId: string): Promise<ConnectionLeftover[]> {
  const failed: ConnectionLeftover[] = [];
  let bridges: Bridge[];
  try {
    bridges = await getBridgesForApp(appId);
  } catch (error) {
    console.error(`[bridges] The connections of ${appId} could not be read to undo them: ${describeErrorChainForLog(error)}`);
    return [{ message: `The connections of ${appId} could not be read, so their remove steps did not run` }];
  }
  for (const bridge of bridges) {
    const other = bridge.from === appId ? bridge.to : bridge.from;
    let error: string | undefined;
    try {
      error = await afterDeferredWiring(bridge.id, () =>
        withBridgeAdmission(bridge.id, 'bridge-unwire', undefined, () => unwireBridge(bridge.id, appId)));
    } catch (cause) {
      console.error(`[bridges] Undoing connection ${bridge.id} failed: ${describeErrorChainForLog(cause)}`);
      error = `Could not unwire ${bridge.from} → ${bridge.to}`;
    }
    if (!error) continue;
    const name = await readInstalledAppManifest(other).then((manifest) => manifest.metadata?.name || other, () => other);
    failed.push({
      appId: other,
      name,
      message: `${error}: the remove steps of this connection did not all run; ${other} may still list ${appId}`,
    });
  }
  return failed;
}

/**
 * An uninstall that ran the connections' `remove:` steps (`unwireAppConnections`) and then did not complete leaves
 * them recorded and active, but unwired: mark the remaining active network connections of `appId`
 * `rewirePending`, so the next start wires them again (`rewirePendingConnections`). Never throws: a connection
 * that cannot be read or marked is logged. Returns the marked connections.
 */
export async function markConnectionsForRewire(appId: string): Promise<string[]> {
  let bridges: Bridge[];
  try {
    bridges = await getBridgesForApp(appId);
  } catch (error) {
    console.error(`[bridges] The connections of ${appId} could not be read to mark them for re-wiring: ${describeErrorChainForLog(error)}`);
    return [];
  }
  const marked: string[] = [];
  for (const bridge of bridges) {
    if (!bridge.active || !isNetworkConnection(bridge)) continue;
    try {
      // A connection whose wiring was deferred becomes an uninstall's mark: wired again under the locks.
      // Its wiring was undone: an earlier result no longer applies.
      if (!bridge.rewirePending || bridge.wiringDeferred || bridge.lastWiring) {
        await updateBridge(bridge.id, { rewirePending: true, wiringDeferred: undefined, lastWiring: undefined });
      }
      marked.push(bridge.id);
    } catch (error) {
      console.error(`[bridges] Connection ${bridge.id} could not be marked for re-wiring: ${describeErrorChainForLog(error)}`);
    }
  }
  if (marked.length > 0) {
    console.warn(`[bridges] The uninstall of ${appId} did not complete after its connections were unwired: `
      + `${marked.join(', ')} will be wired again when ${appId} starts`);
  }
  return marked;
}

/**
 * The re-wiring runs under both apps' lifecycle locks and the bridge lock, so the connect file it runs (its `wait:`
 * steps included) is bounded: an app that runs but does not answer holds the locks for this long at most, not for
 * the file's own limit. A connection whose wiring fails is tried again after a growing pause.
 */
export const REWIRE_LIMIT_MS = 20_000;
const REWIRE_BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000];
/** How often the re-wire watch looks for an app start that asked for its connections. */
export const REWIRE_WATCH_MS = 5_000;
/**
 * How often a deferred wiring looks whether its consumer still runs the start it began on (`watchConsumer`): one
 * that stopped or started again (the prober's or a crash loop's restart) ends it.
 */
export const DEFERRED_WATCH_MS = 5_000;

/**
 * The re-wiring's state, one per process: Next bundles this module more than once (the instrumentation and
 * health code, each route), and a user's start in a route bundle must reach the back-off the pass in another bundle
 * reads. Kept on globalThis like update-admission.ts and health/service.ts.
 */
interface RewireState {
  backoff: Map<string, { from: string; to: string; failures: number; nextAt: number }>;
  pass: Promise<string[]> | null;
  /** Apps whose start or restart asked for their connections, and when (the watch starts a pass for them). */
  requested: Map<string, number>;
  watch?: ReturnType<typeof setInterval>;
  /** Deferred wirings running now, one per connection: a pass starts one and does not wait for it. */
  deferred: Map<string, Promise<void>>;
  /** How to cancel each of them (`afterDeferredWiring`, `watchConsumer`). */
  deferredAbort: Map<string, AbortController>;
  /** Connections being unwired, deactivated or deleted now (how many such calls): no deferred wiring starts. */
  unwiring: Map<string, number>;
  /** When the owner last started or restarted each app (`requestRewire`): a try that failed meanwhile is not backed off. */
  ownerStarts: Map<string, number>;
}
const rewireStateKey = Symbol.for('youeye.bridge-rewire');
const rewireGlobal = globalThis as typeof globalThis & { [rewireStateKey]?: RewireState };
const rewireState: RewireState = rewireGlobal[rewireStateKey] ??= {
  backoff: new Map(), pass: null, requested: new Map(), deferred: new Map(), deferredAbort: new Map(), unwiring: new Map(),
  ownerStarts: new Map(),
};
rewireState.deferred ??= new Map();
rewireState.deferredAbort ??= new Map();
rewireState.unwiring ??= new Map();
rewireState.ownerStarts ??= new Map();

/**
 * Unwiring, deactivating or deleting a connection (Disconnect, a provider switch, an uninstall) cancels that
 * connection's deferred wiring, if one runs now, and runs `work` once it has ended: that wiring holds no lock and
 * would otherwise write the consumer's settings after the `remove:` steps ran, for a connection that is gone. The
 * wiring ends before its next step, or at once while it only reads (a `wait:` step can take minutes against an app
 * that does not answer); a command, a request that writes, a file write or a restart under way finishes first, within
 * its own limit, so the `remove:` steps see everything the wiring wrote. While `work` waits and runs, no new deferred
 * wiring starts for the connection.
 */
async function afterDeferredWiring<T>(bridgeId: string, work: () => Promise<T>): Promise<T> {
  rewireState.unwiring.set(bridgeId, (rewireState.unwiring.get(bridgeId) ?? 0) + 1);
  try {
    const running = rewireState.deferred.get(bridgeId);
    if (running) {
      console.log(`[bridges] Connection ${bridgeId} is being wired; that wiring is cancelled for its removal`);
      rewireState.deferredAbort.get(bridgeId)?.abort('removed');
      await running;
    }
    return await work();
  } finally {
    const left = (rewireState.unwiring.get(bridgeId) ?? 1) - 1;
    if (left > 0) rewireState.unwiring.set(bridgeId, left); else rewireState.unwiring.delete(bridgeId);
  }
}

/**
 * Start a re-wiring pass over every app unless one is still running (the reconcile pass and the re-wire watch call
 * this and do not wait: a slow wiring never holds up the reconcile round, health checks or the route repair at
 * Control Panel start). Never rejects; resolves with the connections still waiting.
 */
export function startRewirePass(): Promise<string[]> {
  if (!rewireState.pass) {
    rewireState.pass = rewirePendingConnections().catch(() => []).finally(() => { rewireState.pass = null; });
  }
  startLinkPassIfWaiting();
  return rewireState.pass;
}

/**
 * The box's address changed (`reconfigure`, after every app's record holds the new domain): each active network
 * connection whose consumer's connect file uses `${peer.public_url}` runs it again with the new address. Marked as a
 * deferred wiring, so it runs whole once both apps run (a stopped one's start runs it); one an uninstall marked
 * already keeps its own mark (its re-wiring runs the file anyway). Files without the address are not run again.
 * Returns the connections marked.
 */
export async function markConnectionsForAddressChange(): Promise<string[]> {
  const marked: string[] = [];
  for (const bridge of await loadBridges()) {
    if (!bridge.active || !isNetworkConnection(bridge) || bridge.rewirePending) continue;
    try {
      const consumer = await readInstalledAppManifest(bridge.from);
      if (!consumer.wants.some((want) => !want.link && want.setup)) continue;
      const byType = consumer.wants.some((want) => !want.link && want.setup && !want.appId);
      const provides = byType ? (await readInstalledAppManifest(bridge.to).catch(() => null))?.provides ?? [] : [];
      const entry = networkConnectEntry(consumer.wants, bridge.to, provides);
      if (!entry || !usesPublicUrl(consumer, entry.want, entry.purpose)) continue;
      const updated = await updateBridgeIf(bridge.id, (current) => (current.active && !current.rewirePending
        ? { rewirePending: true, wiringDeferred: true } : null));
      if (updated) marked.push(bridge.id);
    } catch (error) {
      console.warn(`[bridges] Connection ${bridge.id} could not be checked after the address change: ${describeErrorChainForLog(error)}`);
    }
  }
  // Nobody's operation: the address change holds its locks, and the pass must not borrow them.
  if (marked.length > 0) outsideOperation(() => { void startRewirePass(); });
  return marked;
}

/**
 * The app's API key changed (its password is its `api_key:` and the owner changed it, `app-sign-in-settings.ts`): every
 * active network connection of the app, either side, runs its connect file again, so a consumer that signs in to it
 * with `${peer.api_key}` (or the app itself with `${self.api_key}`) takes the new key. Marked as a deferred wiring like
 * an address change: it runs whole once both apps run. One marked already keeps its own mark (its wiring runs the file
 * anyway). Returns the connections marked, or throws if the store could not be read or any mark could not be saved.
 */
export async function markConnectionsForKeyChange(appId: string): Promise<string[]> {
  const marked: string[] = [];
  const bridges = await getBridgesForApp(appId);
  let failed = false;
  for (const bridge of bridges) {
    if (!bridge.active || !isNetworkConnection(bridge) || bridge.rewirePending) continue;
    try {
      const updated = await updateBridgeIf(bridge.id, (current) => (current.active && !current.rewirePending
        ? { rewirePending: true, wiringDeferred: true } : null));
      if (updated) marked.push(bridge.id);
    } catch (error) {
      failed = true;
      console.error(`[bridges] Connection ${bridge.id} could not be marked after the API key of ${appId} changed: ${describeErrorChainForLog(error)}`);
    }
  }
  // Nobody's operation: the change holds the app's locks, and the pass must not borrow them.
  if (marked.length > 0) outsideOperation(() => { void startRewirePass(); });
  if (failed) throw new Error('Some connections could not be marked for the new API key');
  return marked;
}

/**
 * Links (`link-manager.ts`) that wait for a consumer's start run with the same passes: the watch's after a start, the
 * reconcile round's. Read from the link state on globalThis, so nothing is loaded or read while no link waits.
 */
function startLinkPassIfWaiting(): void {
  const state = (globalThis as Record<symbol, { armed?: boolean; reconcile?: boolean } | undefined>)[Symbol.for('youeye.link-connections')];
  if (!state?.armed && !state?.reconcile) return;
  void import('./link-manager').then(({ startLinkPass }) => startLinkPass()).catch((error) => {
    console.error(`[links] Link pass could not start: ${describeErrorChainForLog(error)}`);
  });
}

/**
 * An app started or restarted: its marked connections are tried by a pass the re-wire watch starts within
 * `REWIRE_WATCH_MS`, whether or not the reconcile round runs. The owner's start or restart (`owner`, the default) also
 * clears their back-off, so they are tried at once; an automatic one (YouEye's own restart, `owner: false`) leaves it:
 * an app the prober restarts again and again does not start its wiring again each time. Takes no lock and waits for
 * nothing, so a user's start is never held up by a peer.
 */
export function requestRewire(appId: string, now: () => number = Date.now, options: { owner?: boolean } = {}): void {
  if (options.owner !== false) {
    for (const [bridgeId, entry] of rewireState.backoff) {
      if (entry.from === appId || entry.to === appId) rewireState.backoff.delete(bridgeId);
    }
    rewireState.ownerStarts.set(appId, now());
  }
  rewireState.requested.set(appId, now());
  retryFailedLinksOf(appId);
}

/**
 * The app's links whose last run failed run again at its start (`retryFailedLinks`). Read from the link state on
 * globalThis, so nothing is loaded or read unless one of its links failed.
 */
function retryFailedLinksOf(appId: string): void {
  const state = (globalThis as Record<symbol, { failed?: Set<string> } | undefined>)[Symbol.for('youeye.link-connections')];
  if (!state?.failed?.has(appId)) return;
  void import('./link-manager').then(({ retryFailedLinks }) => retryFailedLinks(appId)).catch((error) => {
    console.error(`[links] The failed links of ${appId} could not be marked to run again: ${describeErrorChainForLog(error)}`);
  });
}

/**
 * One look of the re-wire watch: when an app asked for its connections and no pass is running, start one. A request
 * made while a pass runs waits for the next look, so that pass (which may have passed its connections already)
 * never swallows it.
 */
export function rewireWatchTick(isHeld: (appId: string) => boolean = isAppHeld): void {
  if (rewireState.requested.size === 0 || rewireState.pass) return;
  // A start asks from inside its own lifecycle hold (lifecycle.ts): a pass now would skip that app as busy, quietly,
  // and the request would be lost. A held app's request waits for a look after the hold ends (alpha.7 review).
  let served = 0;
  for (const appId of [...rewireState.requested.keys()]) {
    if (isHeld(appId)) continue;
    rewireState.requested.delete(appId);
    served++;
  }
  if (served > 0) void startRewirePass();
}

/**
 * The re-wire watch, started once per process from instrumentation (background context, outside any user's
 * lifecycle hold): it serves app starts without depending on the reconcile round, which returns early while a
 * reconfigure journal, the install-operation state or the app networks need attention.
 */
export function startRewireWatch(): void {
  if (rewireState.watch) return;
  rewireState.watch = setInterval(rewireWatchTick, REWIRE_WATCH_MS);
  rewireState.watch.unref?.();
}

/**
 * Wire again the connections marked `rewirePending` (of `appId`, or of every app): the consumer's connect file runs
 * as on activation (its steps are idempotent), within `REWIRE_LIMIT_MS`. Run by the periodic reconcile pass
 * (`startRewirePass`), which also covers an app that came up by Incus autostart or kept running after an uninstall
 * that did not complete; an app's start or restart only brings its connections forward (`requestRewire`).
 * A connection is wired only while both its apps run, checked before and again inside its admission.
 *
 * Each connection is wired under its admission (both apps' lifecycle locks and the bridge lock), like
 * activation and the uninstall's unwiring: a peer's retried uninstall or its update's rollback cannot run meanwhile,
 * and the mark is read again inside and cleared only while it is still set. A busy app is skipped quietly (the next
 * pass retries). The mark stays when the wiring fails, and the connection waits out its back-off (30 s doubling to
 * 30 min) before the next try. A connection whose wiring was deferred at its approval (`wiringDeferred`)
 * is wired by `wireDeferred` instead, which the pass starts and does not wait for. Never throws; returns the
 * connections still waiting (a deferred wiring that is running among them).
 */
export async function rewirePendingConnections(appId?: string, now: () => number = Date.now): Promise<string[]> {
  let bridges: Bridge[];
  try {
    bridges = (appId ? await getBridgesForApp(appId) : await loadBridges()).filter((bridge) => bridge.rewirePending);
  } catch (error) {
    console.error(`[bridges] The connections${appId ? ` of ${appId}` : ''} could not be read to wire them again: ${describeErrorChainForLog(error)}`);
    return [];
  }
  const marked = new Set(bridges.map((bridge) => bridge.id));
  if (!appId) for (const bridgeId of rewireState.backoff.keys()) if (!marked.has(bridgeId)) rewireState.backoff.delete(bridgeId);
  if (bridges.length === 0) return [];
  // A connection with a stopped side stays marked: that app's start brings it forward.
  const running = await runningInstances();
  const waiting: string[] = [];
  for (const bridge of bridges) {
    // A deferred wiring still running (it can take minutes) is not started twice, nor one being removed.
    if (rewireState.deferred.has(bridge.id) || rewireState.unwiring.has(bridge.id)) { waiting.push(bridge.id); continue; }
    const pause = rewireState.backoff.get(bridge.id);
    if (pause && now() < pause.nextAt) { waiting.push(bridge.id); continue; }
    const attemptAt = now();
    try {
      if (running && bridge.active && isNetworkConnection(bridge)) {
        const [from, to] = await Promise.all([resolveContainerName(bridge.from), resolveContainerName(bridge.to)]);
        if (!running.has(from) || !running.has(to)) { waiting.push(bridge.id); continue; }
      }
      if (bridge.wiringDeferred && bridge.active && isNetworkConnection(bridge)) {
        const controller = new AbortController();
        const run = wireDeferred(bridge, attemptAt, now, controller)
          .catch((error) => { console.error(`[bridges] Connection ${bridge.id} could not be wired: ${describeErrorChainForLog(error)}`); })
          .finally(() => {
            rewireState.deferred.delete(bridge.id);
            if (rewireState.deferredAbort.get(bridge.id) === controller) rewireState.deferredAbort.delete(bridge.id);
          });
        rewireState.deferred.set(bridge.id, run);
        rewireState.deferredAbort.set(bridge.id, controller);
        waiting.push(bridge.id);
        continue;
      }
      const outcome = await withBridgeAdmission(bridge.id, 'bridge-rewire', 'gone' as const, () => rewireBridgeLocked(bridge.id));
      if (outcome === 'failed') noteRewireFailure(bridge, attemptAt, now);
      else if (outcome !== 'stopped') rewireState.backoff.delete(bridge.id);
      if (outcome === 'failed' || outcome === 'stopped') waiting.push(bridge.id);
    } catch (error) {
      waiting.push(bridge.id);
      if (appBusy(error)) continue;
      console.error(`[bridges] Connection ${bridge.id} could not be wired again: ${describeErrorChainForLog(error)}`);
    }
  }
  return waiting;
}

/**
 * A try that failed: the connection waits out its back-off, unless the owner started an app of it while the try ran.
 * `stopped`: the try ended because its consumer stopped or started again (`watchConsumer`), said as such.
 */
function noteRewireFailure(bridge: Pick<Bridge, 'id' | 'from' | 'to'>, attemptAt: number, now: () => number, stopped?: string): void {
  // The owner started an app of it while this try ran: that start wins over this try's back-off.
  const startedSince = [bridge.from, bridge.to].some((id) => (rewireState.ownerStarts.get(id) ?? -Infinity) >= attemptAt);
  // Counted from the entry as it is now: a start during the try has cleared it.
  const failures = (rewireState.backoff.get(bridge.id)?.failures ?? 0) + 1;
  if (startedSince) {
    rewireState.backoff.delete(bridge.id);
    console.warn(`[bridges] Connection ${bridge.id} is still not wired again; an app of it started meanwhile, tried again soon`);
  } else {
    const delay = REWIRE_BACKOFF_MS[Math.min(failures, REWIRE_BACKOFF_MS.length) - 1];
    rewireState.backoff.set(bridge.id, { from: bridge.from, to: bridge.to, failures, nextAt: now() + delay });
    console.warn(stopped
      ? `[bridges] Connection ${bridge.id}'s wiring stopped: ${stopped} stopped or started again (try ${failures}); next try in ${delay / 1000} s or when you start an app of it`
      : `[bridges] Connection ${bridge.id} is still not wired again (try ${failures}); next try in ${delay / 1000} s or when you start an app of it`);
  }
}

/**
 * A connection whose connect file never ran because an app of it was stopped at the approval (`wiringDeferred`):
 * with both apps running, run the file whole, as activation does: outside the apps' locks and within the
 * file's own limits (Nextcloud's ONLYOFFICE file waits minutes for the suite's first health check, far past the
 * locked re-wiring's 20 s). Then clear the marks under the connection's admission, only while they are still set
 * (an uninstall's mark, set meanwhile, stays for the locked re-wiring). A failure keeps them and backs off.
 *
 * It never holds the app up: a removal of the connection cancels it (`afterDeferredWiring`), and it ends when its
 * consumer stops or starts again (`watchConsumer`): a file that waits for an app that does not answer would otherwise
 * run its 20 minutes against every start of it. Ended that way it records nothing and backs off as a failure does,
 * so an app the prober keeps restarting starts it once per back-off, not at each restart.
 */
async function wireDeferred(bridge: Bridge, attemptAt: number, now: () => number, controller = new AbortController()): Promise<void> {
  // An app another operation holds here (its uninstall, update or rollback) is not wired now: the next pass retries.
  if (isAppHeld(bridge.from) || isAppHeld(bridge.to)) return;
  const [from, to] = await Promise.all([resolveContainerName(bridge.from), resolveContainerName(bridge.to)]);
  const consumer = await instanceStart(from);
  if (consumer.running === false || (await instanceRunning(to)) === false) return;
  // A removal that began before this wiring was registered (while the pass or the lines above awaited) stays in
  // `unwiring` until its work ends: its remove: steps must not be followed by this file. Checked
  // with no await before the file starts; a removal that begins later cancels this wiring and waits for it to end
  // (`afterDeferredWiring`), and one that ended left the record gone or inactive, which the wire runner refuses.
  if (rewireState.unwiring.has(bridge.id)) return;
  const startedAt = new Date().toISOString();
  const stopWatching = watchConsumer(bridge.from, from, consumer.pid, controller);
  let result: WiringResult;
  try {
    result = await runConnectionWiring(bridge.from, bridge.to, undefined, { signal: controller.signal });
  } finally {
    stopWatching();
  }
  if (result.aborted) {
    // Removed: nothing to record or retry. Its consumer stopped or started again: tried again after a back-off.
    if (controller.signal.reason === 'stopped') noteRewireFailure(bridge, attemptAt, now, bridge.from);
    else console.log(`[bridges] Connection ${bridge.id}'s wiring was cancelled`);
    return;
  }
  await recordWiring(bridge, result, startedAt);
  if (result.error) {
    noteRewireFailure(bridge, attemptAt, now);
    return;
  }
  rewireState.backoff.delete(bridge.id);
  if (await clearDeferredMarks(bridge.id)) console.log(`[bridges] Connection ${bridge.id} wired now that both apps run`);
}

/**
 * After a deferred wiring ran: clear its marks under the connection's admission, only while they are still a
 * deferred wiring's (an uninstall's mark, set meanwhile, stays). `uninstallMark`: the run started on an uninstall's
 * mark and ran the file whole (an activation: Try again), so that mark is cleared too. Returns the cleared record, or
 * null when nothing was cleared; a busy app leaves the marks for the next pass, which runs the (idempotent) file again.
 */
async function clearDeferredMarks(bridgeId: string, uninstallMark = false): Promise<Bridge | null> {
  try {
    return await withBridgeAdmission<Bridge | null>(bridgeId, 'bridge-rewire', null, async () => {
      const current = await getBridge(bridgeId);
      if (!current?.rewirePending || !(current.wiringDeferred || uninstallMark)) return null;
      return updateBridge(bridgeId, { rewirePending: undefined, wiringDeferred: undefined });
    });
  } catch (error) {
    if (!appBusy(error)) console.error(`[bridges] Connection ${bridgeId} was wired, but its mark could not be cleared: ${describeErrorChainForLog(error)}`);
    return null;
  }
}

/** An app of the connection is busy (another operation holds its lock) or not admitted now: retried later, quietly. */
function appBusy(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  return /executor lock is busy|AppLifecycleBusyError|AppLifecycleAdmissionError|AppNetworkLockBusyError/.test(`${name} ${message}`);
}

/**
 * While a deferred wiring runs: every `DEFERRED_WATCH_MS`, whether its consumer still runs the start it began on (its
 * init pid). Stopped, or started again (the prober's restart, a crash loop's), the wiring is cancelled (`stopped`).
 * The file's own `restart:` steps (`isIntendedRestart`) are no such start: the pid they lead to is the one watched
 * from then on. Returns the function that ends the watch.
 */
function watchConsumer(appId: string, container: string, startPid: number | undefined, controller: AbortController): () => void {
  let pid = startPid;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = async () => {
    if (ended) return;
    const now = await instanceStart(container);
    if (ended) return;
    if (isIntendedRestart(appId)) {
      pid = now.running ? now.pid : undefined;
    } else if (now.running === false || (pid !== undefined && now.pid !== undefined && now.pid !== pid)) {
      console.log(`[bridges] ${appId} ${now.running === false ? 'stopped' : 'started again'} while a connection of it was being wired: that wiring ends`);
      controller.abort('stopped');
      return;
    } else if (now.running) {
      pid ??= now.pid;
    }
    timer = setTimeout(() => { void look(); }, DEFERRED_WATCH_MS);
  };
  timer = setTimeout(() => { void look(); }, DEFERRED_WATCH_MS);
  return () => {
    ended = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Whether an instance runs now, and its init pid (`running` null when Incus could not say). */
async function instanceStart(name: string): Promise<{ running: boolean | null; pid?: number }> {
  try {
    const state = await incusRequest<{ status?: string; pid?: number }>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
    if (state.type === 'error') return { running: state.error_code === 404 ? false : null };
    const running = state.metadata?.status === 'Running';
    const pid = state.metadata?.pid;
    return { running, ...(running && typeof pid === 'number' && pid > 0 ? { pid } : {}) };
  } catch {
    return { running: null };
  }
}

/** Whether Incus says there is no such instance (false when it could not say). */
async function instanceMissing(name: string): Promise<boolean> {
  const answer = await incusRequest('GET', `/1.0/instances/${encodeURIComponent(name)}`).catch(() => null);
  return answer?.type === 'error' && (answer.error_code === 404 || answer.status_code === 404);
}

/** Whether an instance runs now, and which start of it that is; null when Incus could not say. */
async function instanceState(name: string): Promise<{ running: boolean; start?: string } | null> {
  try {
    const state = await incusRequest<{ status?: string; pid?: number; started_at?: string }>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
    if (state.type === 'error') return state.error_code === 404 ? { running: false } : null;
    const { status, pid, started_at: startedAt } = state.metadata ?? {};
    return { running: status === 'Running', ...(pid ? { start: `${pid} ${startedAt ?? ''}` } : {}) };
  } catch {
    return null;
  }
}

/** Whether an instance runs now (null when Incus could not say). */
async function instanceRunning(name: string): Promise<boolean | null> {
  return (await instanceState(name))?.running ?? null;
}

/**
 * One marked connection, under its admission: check again that both apps run (one may have stopped while the pass
 * waited for its locks), wire it within `REWIRE_LIMIT_MS`, then clear the mark only if it is still set.
 */
async function rewireBridgeLocked(bridgeId: string): Promise<'wired' | 'failed' | 'stopped' | 'gone'> {
  const marked = await getBridge(bridgeId);
  if (!marked?.rewirePending) return 'gone';
  if (marked.active && isNetworkConnection(marked)) {
    const [from, to] = await Promise.all([resolveContainerName(marked.from), resolveContainerName(marked.to)]);
    if ((await instanceRunning(from)) === false || (await instanceRunning(to)) === false) return 'stopped';
    const startedAt = new Date().toISOString();
    const result = await runConnectionWiring(marked.from, marked.to, undefined, { deadlineMs: REWIRE_LIMIT_MS });
    await recordWiring(marked, result, startedAt);
    if (result.error) return 'failed';
    console.log(`[bridges] Connection ${bridgeId} wired again after an uninstall that did not complete`);
  }
  // Compare and clear: the mark the wiring answered, and the same two apps (admission checked them on entry).
  const current = await getBridge(bridgeId);
  if (!current?.rewirePending || current.from !== marked.from || current.to !== marked.to) return 'gone';
  await updateBridge(bridgeId, { rewirePending: undefined, wiringDeferred: undefined });
  return 'wired';
}

/**
 * Point an active network connection's ACLs (both ways if it has two) at the peers' current addresses. A consumer whose
 * DNS rule this adds (it started before 0.6.21) is restarted once, in the background (`dns-repair.ts`). A scoped
 * connection's route and record follow its apps instead (`refreshScopedGrant`).
 */
async function refreshBridgeGrants(bridge: Bridge, addressWaits?: TargetAddressWaits): Promise<void> {
  if (!bridge.active) return;
  if (!isNetworkConnection(bridge)) return refreshScopedGrant(bridge);
  const fromContainer = await resolveContainerName(bridge.from);
  const toContainer = await resolveContainerName(bridge.to);
  if ((await refreshBridgeAccess(fromContainer, bridge.to, toContainer, addressWaits)).dnsRuleAdded) {
    scheduleAppDnsRepair(bridge.from, fromContainer, bridge.to);
  }
  if (bridge.direction === 'both-ways'
    && (await refreshBridgeAccess(toContainer, bridge.from, fromContainer, addressWaits)).dnsRuleAdded) {
    scheduleAppDnsRepair(bridge.to, toContainer, bridge.from);
  }
}

/**
 * Refresh the ACLs of every active network connection, and the route and record of every scoped one (of `appId` only,
 * when given). Run after an app starts and on every reconcile pass, so a recreated peer's new address is picked up.
 * Takes no locks for an ACL (`refreshBridgeAccess` only replaces ones that exist); a scoped connection that has to
 * change takes its admission (`refreshScopedGrant`). Returns the bridges it could not check.
 */
export async function refreshConnectionGrants(appId?: string): Promise<string[]> {
  // The app started, or was updated or restored: its container may hold another token now.
  if (appId) forgetAppToken(appId);
  const failed: string[] = [];
  // The periodic pass skips network connections with a stopped side: nothing flows, and starting an app refreshes its
  // own connections (apps/lifecycle.ts). A scoped one is always looked at: its record names an address the dashboard's
  // connection list is checked against, and a revoked consumer (stopped) must lose its route. One instance listing per
  // pass; if it fails, every connection is checked.
  const running = appId ? null : await runningInstances();
  // A started target with no lease yet is waited for once in this pass, however many connections wait for it.
  const addressWaits: TargetAddressWaits = new Map();
  for (const bridge of await loadBridges()) {
    if (appId && bridge.from !== appId && bridge.to !== appId) continue;
    try {
      if (running && bridge.active && isNetworkConnection(bridge)) {
        const [from, to] = await Promise.all([resolveContainerName(bridge.from), resolveContainerName(bridge.to)]);
        if (!running.has(from) || !running.has(to)) continue;
      }
      await refreshBridgeGrants(bridge, addressWaits);
    } catch (error) {
      failed.push(bridge.id);
      console.error(`[bridges] Refreshing connection ${bridge.id} failed: ${describeErrorChainForLog(error)}`);
    }
  }
  return failed;
}

/** How long a consumer restarted to finish its connection may take to bring the connection NIC up (`activateBridgeLocked`). */
const RESTARTED_NIC_ADDRESS_WAIT_MS = 60_000;

/**
 * The activation of a connection, under its admission: the grant (or a scoped route), the env mappings of an old
 * connection, and the restarts these need, one per container. `restarted` names the apps restarted for it: a running
 * consumer whose image has no DHCP client takes its connection NIC at its next start (`grantBridgeAccess` answers
 * `needs-restart`), so it restarts once and its connection is active only once the NIC holds its address.
 */
async function activateBridgeLocked(bridgeId: string): Promise<{ bridge: Bridge | null; restarted: string[] }> {
  const bridge = await getBridge(bridgeId);
  if (!bridge) return { bridge, restarted: [] };
  if (bridge.active) {
    // Re-activation: the peer may have a new address since the grant (a scoped connection: a new name or token too).
    if (isNetworkConnection(bridge)) {
      await refreshBridgeGrants(bridge);
      return { bridge, restarted: [] };
    }
    await refreshScopedGrantLocked(bridgeId, {});
    return { bridge: await getBridge(bridgeId), restarted: [] };
  }

  // Resolve actual container names (handles multi-container apps)
  const fromContainer = await resolveContainerName(bridge.from);
  const toContainer = await resolveContainerName(bridge.to);
  let scopedGrant: Awaited<ReturnType<typeof createScopedProxyGrant>> = null;
  let forwardGranted = false;
  let reverseGranted = false;
  let environment: Awaited<ReturnType<typeof prepareConnectionEnvironment>>;
  let sourceRestartAttempted = false;
  // Container → app, for each restart this activation needs; and the connection NICs that come up only with it.
  const restarts = new Map<string, string>();
  const nicsAfterRestart: Array<{ container: string; target: string }> = [];

  try {
    scopedGrant = await createScopedProxyGrant(bridge, fromContainer, toContainer);

    if (scopedGrant) {
      await injectCaddyRootCA(fromContainer);
      restarts.set(fromContainer, bridge.from);
    } else {
      if (await grantBridgeAccess(fromContainer, bridge.to, toContainer) === 'needs-restart') {
        restarts.set(fromContainer, bridge.from);
        nicsAfterRestart.push({ container: fromContainer, target: bridge.to });
      }
      forwardGranted = true;
      if (bridge.direction === 'both-ways') {
        if (await grantBridgeAccess(toContainer, bridge.from, fromContainer) === 'needs-restart') {
          restarts.set(toContainer, bridge.to);
          nicsAfterRestart.push({ container: toContainer, target: bridge.from });
        }
        reverseGranted = true;
      }
    }

    if (bridge.envMappings.some(mapping => mapping.resolved)) {
      const oci = primaryContainer(await readInstallMetadata(bridge.from))?.type === 'oci';
      environment = await prepareConnectionEnvironment(fromContainer, oci, bridge.envMappings);
      if (environment) {
        await environment.apply();
        if (!oci || await instanceRunning(fromContainer) !== false) restarts.set(fromContainer, bridge.from);
      }
    }

    // One restart per container applies its new environment and brings up any new connection NIC.
    for (const [container, appId] of restarts) {
      if (nicsAfterRestart.some((nic) => nic.container === container)) {
        console.log(`[bridges] Restarting ${appId} to finish connection ${bridgeId}: its image has no DHCP client`);
      }
      if (container === fromContainer) sourceRestartAttempted = true;
      await restartInstanceExact(container);
    }
    for (const { container, target } of nicsAfterRestart) {
      if (!(await waitForConnectionAddress(container, target, RESTARTED_NIC_ADDRESS_WAIT_MS))) {
        throw new Error(`${container}'s connection NIC to ${target} got no address within ${RESTARTED_NIC_ADDRESS_WAIT_MS / 1000} s of its restart`);
      }
    }

    const updated = await updateBridge(bridgeId, {
      active: true,
      activatedAt: new Date().toISOString(),
      accessMode: scopedGrant ? 'proxy' : 'network',
      url: scopedGrant?.url,
      allowedPaths: scopedGrant?.paths,
      allowedMethods: scopedGrant?.methods,
    });
    if (!updated?.active) throw new Error('Bridge record did not become active');

    // Push updated connection state to UI (non-blocking)
    pushConnectionsToUI(bridge.from).catch(() => {});
    if (bridge.direction === 'both-ways') {
      pushConnectionsToUI(bridge.to).catch(() => {});
    }

    return { bridge: updated, restarted: [...restarts.values()] };
  } catch (error) {
    console.error(`[bridges] Activation of ${bridgeId} failed: ${describeErrorChainForLog(error)}`);
    const rollbackErrors: string[] = [];
    if (environment) {
      try {
        await environment.restore();
        if (sourceRestartAttempted) await restoreRunningInstance(fromContainer);
      } catch {
        rollbackErrors.push('environment');
      }
    }
    if (scopedGrant) {
      try {
        await removeScopedProxyGrant(bridge);
      } catch {
        rollbackErrors.push('scoped route');
      }
    }
    if (reverseGranted) {
      try {
        await revokeBridgeAccess(toContainer, bridge.from);
      } catch {
        rollbackErrors.push('reverse grant');
      }
    }
    if (forwardGranted) {
      try {
        await revokeBridgeAccess(fromContainer, bridge.to);
      } catch {
        rollbackErrors.push('forward grant');
      }
    }
    const suffix = rollbackErrors.length > 0 ? `; rollback failed: ${rollbackErrors.join(', ')}` : '';
    // Nothing was made yet for a stopped target's scoped connection: the person's answer is to start it.
    if (isConnectionTargetStopped(error) && rollbackErrors.length === 0) throw error;
    throw new Error(`Bridge activation ${bridgeId} failed${suffix}`);
  }
}

/**
 * Whether another active network connection than `exceptBridgeId` needs app `appId` to reach app `targetAppId`:
 * one from `appId` to `targetAppId`, or a both-ways one from `targetAppId` to `appId`. Both use the same NIC and ACL.
 */
async function networkGrantNeededElsewhere(appId: string, targetAppId: string, exceptBridgeId: string): Promise<boolean> {
  return (await loadBridges()).some((other) => other.id !== exceptBridgeId && other.active && isNetworkConnection(other)
    && ((other.from === appId && other.to === targetAppId)
      || (other.direction === 'both-ways' && other.from === targetAppId && other.to === appId)));
}

/**
 * Deactivate a bridge: revoke network access.
 */
export async function deactivateBridge(bridgeId: string): Promise<Bridge | null> {
  // Unwire under the same admission: a busy lock must leave the connection fully wired and recorded active, never
  // unwired but still recorded active.
  return afterDeferredWiring(bridgeId, () => withBridgeAdmission<Bridge | null>(bridgeId, 'bridge-deactivate', null, async () => {
    await unwireBridge(bridgeId);
    return deactivateBridgeLocked(bridgeId);
  }));
}

async function deactivateBridgeLocked(bridgeId: string): Promise<Bridge | null> {
  const bridge = await getBridge(bridgeId);
  if (!bridge) return null;

  const fromContainer = await resolveContainerName(bridge.from);
  const toContainer = await resolveContainerName(bridge.to);

  // Settle an OCI environment change before taking away access. If the write or restart fails, the
  // existing connection remains active and usable when the environment is restored.
  const hasMappings = bridge.envMappings.some(mapping => mapping.resolved);
  const oci = hasMappings && primaryContainer(await readInstallMetadata(bridge.from))?.type === 'oci';
  const environment = oci ? await prepareConnectionEnvironment(fromContainer, true, bridge.envMappings,
    activeConnectionEnvironment(await getBridgesForApp(bridge.from), bridge.from, bridge.id)) : undefined;
  let sourceRestartAttempted = false;
  const restarts = new Set<string>();
  try {
    if (environment) {
      await environment.apply();
      if (await instanceRunning(fromContainer) !== false) {
        sourceRestartAttempted = true;
        await restartInstanceExact(fromContainer);
      }
    }
    if (bridge.accessMode === 'proxy' || bridge.accessMode === 'caddy') {
      await removeScopedProxyGrant(bridge);
    } else {
      // A grant another active connection still uses (a connection the other way) stays.
      if (!(await networkGrantNeededElsewhere(bridge.from, bridge.to, bridgeId))
        && await revokeBridgeAccess(fromContainer, bridge.to) === 'needs-restart') restarts.add(fromContainer);
      if (bridge.direction === 'both-ways' && !(await networkGrantNeededElsewhere(bridge.to, bridge.from, bridgeId))
        && await revokeBridgeAccess(toContainer, bridge.from) === 'needs-restart') restarts.add(toContainer);
    }
  } catch (error) {
    if (environment) {
      try {
        await environment.restore();
        if (sourceRestartAttempted) await restoreRunningInstance(fromContainer);
      } catch {
        throw new Error(`Disconnecting ${bridgeId} failed and its environment could not be restored`);
      }
    }
    throw error;
  }

  // A system container still reads its env file at start, together with any NIC change.
  let envRestart: string | undefined;
  if (hasMappings && !oci) {
    const file = await prepareConnectionEnvironment(fromContainer, false, bridge.envMappings, new Map());
    if (file) {
      await file.apply();
      envRestart = fromContainer;
      restarts.add(fromContainer);
    }
  }
  for (const container of restarts) {
    if (container === envRestart) {
      await restartInstanceExact(container);
      continue;
    }
    console.log(`[bridges] Restarting ${container} once after connection ${bridgeId} was removed: its default route went with it`);
    await restartInstanceExact(container).catch((error) => {
      console.error(`[bridges] ${container} could not be restarted after connection ${bridgeId} was removed: ${describeErrorChainForLog(error)}`);
    });
  }

  // An inactive connection runs no connect file: its last result says nothing any more.
  const updated = await updateBridge(bridgeId, { active: false, lastWiring: undefined });
  if (!updated || updated.active) throw new Error('Bridge record did not become inactive');

  // Push updated connection state to UI (non-blocking)
  if (bridge) {
    pushConnectionsToUI(bridge.from).catch(() => {});
    if (bridge.direction === 'both-ways') {
      pushConnectionsToUI(bridge.to).catch(() => {});
    }
  }

  return updated;
}

/**
 * Delete a bridge entirely, running its `remove:` steps first. `unwired`: they already ran (an uninstall runs them
 * with `unwireAppConnections` before it stops the app), so they are not run again.
 */
export async function deleteBridge(bridgeId: string, options: { unwired?: boolean } = {}): Promise<boolean> {
  return afterDeferredWiring(bridgeId, () => withBridgeAdmission(bridgeId, 'bridge-delete', false, async () => {
    if (!options.unwired) await unwireBridge(bridgeId);
    return deleteBridgeLocked(bridgeId);
  }));
}

async function deleteBridgeLocked(bridgeId: string): Promise<boolean> {
  const bridge = await getBridge(bridgeId);
  if (!bridge) return false;

  if (bridge.active) {
    await deactivateBridgeLocked(bridgeId);
  }

  const removed = await removeBridge(bridgeId);
  if (await getBridge(bridgeId)) throw new Error('Bridge record remains after deletion');

  // Push updated connection state to UI (non-blocking)
  if (bridge) {
    pushConnectionsToUI(bridge.from).catch(() => {});
    if (bridge.direction === 'both-ways') {
      pushConnectionsToUI(bridge.to).catch(() => {});
    }
  }

  return removed;
}

/**
 * Called when a new app is installed (after its network lease is active). Activates the pending
 * bridges targeting this app and wires them; one failing bridge is logged and does not stop the
 * others.
 */
export async function activatePendingBridges(
  targetAppId: string,
  targetContainerName: string,
  targetPort: number,
  targetSubdomain: string,
  domain: string,
): Promise<Bridge[]> {
  const pending = await getPendingBridgesForTarget(targetAppId);
  const activated: Bridge[] = [];

  for (const bridge of pending) {
    try {
      const resolvedMappings = await resolveBridgeMappings(
        bridge.envMappings,
        targetContainerName,
        targetPort,
        targetSubdomain,
        domain,
      );

      await updateBridge(bridge.id, { envMappings: resolvedMappings });

      // A connect file that fails here is recorded on the connection (`lastWiring`): Settings shows it.
      const { bridge: result } = await activateBridge(bridge.id);
      if (result?.active) {
        activated.push(result);
      }
    } catch (error) {
      console.error(`[bridges] Waiting connection ${bridge.id} could not be activated: ${describeErrorChainForLog(error)}`);
    }
  }

  return activated;
}

export { getBridgesForApp, loadBridges };

async function runningInstances(): Promise<Set<string> | null> {
  try {
    const listed = await incusRequest<Array<{ name: string; status: string }>>('GET', '/1.0/instances?recursion=1');
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) return null;
    return new Set(listed.metadata.filter(instance => instance.status === 'Running').map(instance => instance.name));
  } catch {
    return null;
  }
}
