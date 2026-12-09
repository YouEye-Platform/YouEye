/**
 * Restart, once, each connected app that started before its connection's network withheld its DNS server.
 *
 * Before 0.6.21 every network an app was connected to handed it its DNS server, and Incus lists an OCI container's DNS
 * servers in random order at each start: about half the time the connected app's server came first, and the app could
 * not find its own containers (Nextcloud's Valkey, a 500 on every page). The fix withholds that server from connected
 * apps, but a running container keeps the file it started with, and the Incus file API cannot rewrite it. So when the
 * refresh pass adds a connection's DNS rule (`refreshBridgeAccess`: the first pass after the update, for connections
 * made before it), the consumer is restarted once, whether its file is wrong now or only would be at a later start:
 * every connected app runs the fixed configuration right after the update.
 *
 * The restart runs outside the caller's operation (the refresh runs under an app's lifecycle lock when an app starts or
 * updates): it waits until nobody holds the app, then restarts it like the owner's Restart. It is skipped when the
 * container is not running, or has restarted since the rule was added (its new start already has the rule).
 *
 * The same one restart serves an app whose default route went through a connection: its lease came from its peer's
 * network before that network gave connection NICs no default route, and its image has no `ip` command for the route
 * guard to put the default back on eth0 (`scheduleAppRouteRestart`). One restart per app at a time serves both.
 * These restarts are YouEye's own (`automatic`): they leave the app's crash-loop count and its connections' back-off.
 */

import { incusRequest } from '../incus/server';
import { describeErrorChainForLog } from '../market/install-tracker';
import { AppLifecycleBusyError, isAppHeld, outsideOperation } from '../market/update-admission';
import { isAppUpdateExecutorLockBusy } from '../market/update-executor-lock';

export interface DnsRepairDeps {
  isHeld(appId: string): boolean;
  /** The running container's init PID (it changes at every start); null when it is not running or can't be read. */
  pid(containerName: string): Promise<number | null>;
  /** `by`: who restarts it, as the app's history says. */
  restart(appId: string, by?: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

const defaultDeps: DnsRepairDeps = {
  isHeld: isAppHeld,
  async pid(containerName) {
    const state = await incusRequest<{ status?: string; pid?: number }>('GET', `/1.0/instances/${containerName}/state`);
    if (state.type === 'error' || state.metadata?.status !== 'Running') return null;
    return typeof state.metadata.pid === 'number' && state.metadata.pid > 0 ? state.metadata.pid : null;
  },
  async restart(appId, by = 'youeye (DNS repair)') {
    const { controlInstalledApp } = await import('../apps/lifecycle');
    await controlInstalledApp(appId, 'restart', by, { automatic: true });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const DNS_REPAIR_TRIES = 40;
export const DNS_REPAIR_RETRY_MS = 15_000;

/** Apps with a repair running, one set per process on `globalThis`: two module copies must not restart one app twice. */
const pendingKey = Symbol.for('youeye.app-dns-repair-pending');
const pendingGlobal = globalThis as typeof globalThis & { [pendingKey]?: Set<string> };
const pending = pendingGlobal[pendingKey] ??= new Set<string>();

function busy(error: unknown): boolean {
  return error instanceof AppLifecycleBusyError || isAppUpdateExecutorLockBusy(error);
}

/** Restart `appId` once its lifecycle is free, unless `containerName` is stopped or has restarted meanwhile. */
export async function repairAppDns(
  appId: string, containerName: string, peerAppId: string, deps: DnsRepairDeps = defaultDeps,
): Promise<'restarted' | 'not-running' | 'restarted-meanwhile' | 'failed' | 'gave-up'> {
  return restartOnce(appId, containerName, {
    done: `${peerAppId}'s network no longer hands it a DNS server`,
    later: "restarting it lists only its own network's DNS server",
    what: 'its DNS',
    by: 'youeye (DNS repair)',
  }, deps);
}

async function restartOnce(
  appId: string, containerName: string, why: { done: string; later: string; what: string; by: string }, deps: DnsRepairDeps,
): Promise<'restarted' | 'not-running' | 'restarted-meanwhile' | 'failed' | 'gave-up'> {
  const pid = await deps.pid(containerName);
  if (pid === null) return 'not-running';
  for (let attempt = 0; attempt < DNS_REPAIR_TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(DNS_REPAIR_RETRY_MS);
    if (deps.isHeld(appId)) continue;
    const now = await deps.pid(containerName);
    if (now === null) return 'not-running';
    if (now !== pid) return 'restarted-meanwhile';
    try {
      await deps.restart(appId, why.by);
      console.log(`[bridges] Restarted ${appId} once: ${why.done}`);
      return 'restarted';
    } catch (error) {
      if (busy(error)) continue;
      console.warn(`[bridges] Could not restart ${appId} for ${why.what} (${describeErrorChainForLog(error)}); ${why.later}`);
      return 'failed';
    }
  }
  console.warn(`[bridges] ${appId} stayed busy; ${why.later}`);
  return 'gave-up';
}

/** Start `repairAppDns` in the background (never awaited), at most one per app at a time. */
export function scheduleAppDnsRepair(
  appId: string, containerName: string, peerAppId: string, deps: DnsRepairDeps = defaultDeps,
): void {
  schedule(appId, () => repairAppDns(appId, containerName, peerAppId, deps), 'DNS repair');
}

/**
 * Restart a connected app once, in the background, as for its DNS: its default route sits on a connection NIC (a
 * lease from before its peer's network gave connection NICs no default route) and its image has no `ip` to repair it
 * in place (`default-route-guard.ts`). The new start's leases keep the default on its own network.
 */
export function scheduleAppRouteRestart(
  appId: string, containerName: string, peerAppId: string, deps: DnsRepairDeps = defaultDeps,
): void {
  schedule(appId, () => restartOnce(appId, containerName, {
    done: `its default route went through its connection to ${peerAppId}`,
    later: 'its next start puts its default route back on its own network',
    what: 'its default route',
    by: 'youeye (route repair)',
  }, deps), 'route repair');
}

function schedule(appId: string, work: () => Promise<unknown>, what: string): void {
  if (pending.has(appId)) return;
  pending.add(appId);
  outsideOperation(() => {
    void work()
      .catch((error) => console.warn(`[bridges] ${what} of ${appId} failed: ${describeErrorChainForLog(error)}`))
      .finally(() => pending.delete(appId));
  });
}
