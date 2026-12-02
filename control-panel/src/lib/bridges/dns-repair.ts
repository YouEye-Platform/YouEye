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
 */

import { incusRequest } from '../incus/server';
import { describeErrorChainForLog } from '../market/install-tracker';
import { AppLifecycleBusyError, isAppHeld, outsideOperation } from '../market/update-admission';
import { isAppUpdateExecutorLockBusy } from '../market/update-executor-lock';

export interface DnsRepairDeps {
  isHeld(appId: string): boolean;
  /** The running container's init PID (it changes at every start); null when it is not running or can't be read. */
  pid(containerName: string): Promise<number | null>;
  restart(appId: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

const defaultDeps: DnsRepairDeps = {
  isHeld: isAppHeld,
  async pid(containerName) {
    const state = await incusRequest<{ status?: string; pid?: number }>('GET', `/1.0/instances/${containerName}/state`);
    if (state.type === 'error' || state.metadata?.status !== 'Running') return null;
    return typeof state.metadata.pid === 'number' && state.metadata.pid > 0 ? state.metadata.pid : null;
  },
  async restart(appId) {
    const { controlInstalledApp } = await import('../apps/lifecycle');
    await controlInstalledApp(appId, 'restart', 'youeye (DNS repair)');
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
  const pid = await deps.pid(containerName);
  if (pid === null) return 'not-running';
  for (let attempt = 0; attempt < DNS_REPAIR_TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(DNS_REPAIR_RETRY_MS);
    if (deps.isHeld(appId)) continue;
    const now = await deps.pid(containerName);
    if (now === null) return 'not-running';
    if (now !== pid) return 'restarted-meanwhile';
    try {
      await deps.restart(appId);
      console.log(`[bridges] Restarted ${appId} once: ${peerAppId}'s network no longer hands it a DNS server`);
      return 'restarted';
    } catch (error) {
      if (busy(error)) continue;
      console.warn(`[bridges] Could not restart ${appId} for its DNS (${describeErrorChainForLog(error)}); `
        + `restarting it lists only its own network's DNS server`);
      return 'failed';
    }
  }
  console.warn(`[bridges] ${appId} stayed busy; restarting it lists only its own network's DNS server`);
  return 'gave-up';
}

/** Start `repairAppDns` in the background (never awaited), at most one per app at a time. */
export function scheduleAppDnsRepair(
  appId: string, containerName: string, peerAppId: string, deps: DnsRepairDeps = defaultDeps,
): void {
  if (pending.has(appId)) return;
  pending.add(appId);
  outsideOperation(() => {
    void repairAppDns(appId, containerName, peerAppId, deps)
      .catch((error) => console.warn(`[bridges] DNS repair of ${appId} failed: ${describeErrorChainForLog(error)}`))
      .finally(() => pending.delete(appId));
  });
}
