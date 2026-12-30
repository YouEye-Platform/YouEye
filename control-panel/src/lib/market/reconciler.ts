import { readFile } from 'fs/promises';
import { getAllInstalledApps, getInstalledApp, removeInstalledApp, upsertInstalledApp } from './installed-apps';
import {
  listInstalledApps,
  scanInstalledApps,
  readInstallMetadata,
  readRetainedInstallMetadata,
  removeInstallMetadata,
  removeInstallMetadataRecord,
  saveInstallMetadata,
  saveRetainedInstallMetadata,
} from './metadata';
import { keptManifest, noteKeptSource } from './kept-source';
import { addRoute, getRoutes, removeRoute, resolveCaddyUpstreamDial } from '@/lib/caddy/client';
import { routeHost, routeHosts, writeAppRoute } from './app-routes';
import { APP_TAG, deleteOwnedInstance, INSTALLATION_TAG } from './instance-ownership';
import { removeCaddyTrustBundle } from './caddy-ca';
import { deleteAllAppSecrets } from '@/lib/infrastructure/secrets';
import { removeRestoreGeneratedSecrets } from './manifest-secrets';
import { getContainerIP } from '@/lib/incus/container-ip';
import { execCommand, incusRequest } from '@/lib/incus/server';
import { stopContainerOrForce, stopTimeoutSec } from '@/lib/incus/snapshot';
import { containerRole, containerTargets, orderContainers } from '@/lib/apps/container-order';
import { observeIssue, resolveIssue, recordTimelineEvent } from '@/lib/health/issues';
import type { ContainerMeta, InstallMetadata } from './types';
import { CONTAINER_DOMAIN } from './constants';
import { readReconfigureJournal } from '@/lib/reconfigure/journal';
import { settingsService } from '@/lib/settings';
import { repairRouteForCurrentDomain } from '@/lib/reconfigure/route-repair';
import { deleteAppStorage, findAppOwnedVolumes } from './storage';
import { AppLifecycleAdmissionError, withAppInventory, withAppLifecycle } from './update-admission';
import { pushConnectionsToUI, refreshConnectionGrants, startRewirePass, UIProjectionDriftError, type AddressRound } from '../bridges/manager';
import { uiRegistrationExtras } from './ui-registration';
import { forgetUIRegistrations, uiRegistrationsFor } from './ui-registrations-cache';
import { requestAppIconsSync } from './app-icons-sync';
import { getIdentityProviderConfig, removeForwardAuth, removeOAuthClient } from '@/lib/identity/provider';
import { appContainerAddress, hasActiveAppNetwork, listAppNetworks, reconcileAppNetworks } from '@/lib/incus/app-network';
import {
  describeErrorChainForLog,
  getAllActiveInstalls,
  finishInterruptedInstallCleanup,
  getTrackedInstall,
  interruptedInstallCleanups,
  isInterruptedInstallCleanupPending,
  pruneCompletedInstallOperations,
  reconcileCompletedInstallOperation,
  recoverInterruptedInstalls,
} from './install-tracker';

export interface ReconcileResult {
  repaired: string[];
  unresolved: string[];
  /** Apps whose lock was held (an install, update or user operation): not checked this pass. */
  skipped?: string[];
}

const ISSUE_ID = 'market.reconcile.divergence';
const UI_CONTAINER = 'youeye-ui';
const POSTGRES_CONTAINER = 'youeye-postgres';
const SAFE_FAILURE = 'operation-or-verification-failed';

/** The public item stays a fixed code; the journal gets the cause chain. */
function failed(item: string, error: unknown): string {
  console.error(`[reconcile] ${item} failed: ${describeErrorChainForLog(error)}`);
  return `${item}:${SAFE_FAILURE}`;
}

function admissionExcluded(error: unknown): boolean {
  return error instanceof AppLifecycleAdmissionError
    || (error instanceof Error && error.message.includes('executor lock is busy'));
}

export async function reconcileApps(): Promise<ReconcileResult> {
  const repaired: string[] = [];
  const unresolved: string[] = [];
  const skipped: string[] = [];

  // URL migration owns app metadata and routes until its restart recovers.
  // A background repair must not recreate an old hostname from a stale snapshot.
  if (await readReconfigureJournal()) return { repaired, unresolved };

  try {
    const recovered = recoverInterruptedInstalls();
    repaired.push(...recovered.map((appId) => `interrupted-operation:${appId}`));
    pruneCompletedInstallOperations();
    await resolveIssue('market.install-operation.state');
    // Their leftovers go in the background: waiting out a create that runs on can take minutes, and this pass (at
    // Control Panel start, before the routes are repaired) must not wait for it.
    startInterruptedInstallCleanups();
  } catch (error) {
    const message = failed('install-operation-state', error);
    unresolved.push(message);
    await observeIssue({
      id: 'market.install-operation.state',
      severity: 'critical',
      source: 'reconcile',
      title: 'Install recovery state requires attention',
      body: 'Durable install operation state could not be verified. Recovery and new app installs remain blocked.',
      fixable: true,
      repairFn: 'reconcile-apps',
      learnMore: '/settings/system/health',
      debounce: 1,
    });
    return { repaired, unresolved };
  }

  const networkResult = await reconcileAppNetworks();
  repaired.push(...networkResult.repaired);
  unresolved.push(...networkResult.unresolved);
  skipped.push(...(networkResult.skipped ?? []));
  // Pi-hole's host records follow the box's names (an install or removal whose write failed, a restored box); every
  // five minutes, a write only on change. A failure is tried again next pass.
  try {
    const { reconcileBoxHostRecords } = await import('@/lib/apps/box-names-dns');
    if (await reconcileBoxHostRecords()) repaired.push('pihole-host-records');
  } catch (error) {
    console.warn('[reconcile] Pi-hole host records:', error instanceof Error ? error.message : String(error));
  }
  // The platform's OCI containers (PostgreSQL, Caddy, Pi-hole): no DHCPv6 on eth0 once a committed System update on
  // Incus 7.0.2 allows it (the apps' NICs are in the network pass above). A failure is tried again next pass.
  try {
    const { reconcilePlatformNicIpv6 } = await import('@/lib/incus/static-ips');
    repaired.push(...(await reconcilePlatformNicIpv6()).map((name) => `nic-ipv6:${name}`));
  } catch (error) {
    console.warn('[reconcile] platform NICs (ipv6.address):', error instanceof Error ? error.message : String(error));
  }

  let appNetworks: Awaited<ReturnType<typeof listAppNetworks>>;
  try {
    appNetworks = networkResult.observedNetworks ?? await listAppNetworks();
  } catch (error) {
    unresolved.push(failed(`app-network-list`, error));
    return { repaired, unresolved };
  }
  const activeNetworkIds = new Set(
    appNetworks.filter((network) => network.state === 'active').map((network) => network.appId),
  );
  const networkProblemIds = new Set<string>();
  for (const problem of networkResult.unresolved) {
    const match = problem.match(/^app-network(?:-stop)?:([^:]+):/);
    if (match) networkProblemIds.add(match[1]);
  }

  const [{ apps: metadata, damaged }, installedApps, instanceRecords] = await Promise.all([
    scanInstalledApps(),
    getAllInstalledApps(),
    listInstanceRecords(),
  ]);
  const instances = instanceRecords.map((instance) => instance.name);
  // A damaged record's app is left alone: its containers, routes and registration stay (route removal re-reads every
  // record under the inventory lock and refuses while one is damaged).
  for (const appId of damaged) unresolved.push(`install-record:${appId}`);
  const damagedIds = new Set(damaged);

  const metadataById = new Map(metadata.map((m) => [m.appId, m]));
  const reconcilableMetadataById = new Map(
    metadata
      .filter((item) => activeNetworkIds.has(item.appId) && !networkProblemIds.has(item.appId))
      .map((item) => [item.appId, item]),
  );
  const installedById = new Map(installedApps.map((app) => [app.appId, app]));
  const appInstanceNames = new Set(instances.filter((name) => name.startsWith('app-') || name.startsWith('ye-app-')));
  // A read hint only, kept between passes until the Control Panel changes a registration, the dashboard or its
  // database starts again, or 10 minutes (ui-registrations-cache.ts). The audit below trusts it; the repair under
  // admission trusts it only when it was read in this pass, and otherwise checks the registration again before
  // creating anything. A failed read keeps the per-app verification path.
  const startOf = (name: string) => instanceRecords.find((instance) => instance.name === name)?.lastStart ?? '';
  const registrationsKey = `${startOf(UI_CONTAINER)}|${startOf(POSTGRES_CONTAINER)}`;
  const registrations = metadata.length > 0
    ? await uiRegistrationsFor(registrationsKey, listUIRegistrations).catch(() => null)
    : { list: new Map<string, unknown>(), fresh: true };
  const uiRegistrations = registrations?.list ?? null;

  // One instance list for the addresses every audit below lists (bridges/manager.ts AddressRound).
  const addressRound: AddressRound = {};
  for (let meta of metadata) {
    let containers = normalizeContainers(meta.containers, meta.appId);
    for (const name of containers) appInstanceNames.delete(name);

    // Existing visibility needs no mutation admission when the full network
    // audit and fresh persisted UI projection both match. This path cannot
    // register, publish or complete an operation. Any uncertainty falls back to
    // the existing fresh under-lock visibility and repair checks below.
    if (networkResult.observedNetworks && activeNetworkIds.has(meta.appId)
      && !networkProblemIds.has(meta.appId) && installedById.has(meta.appId)
      && meta.lifecycleState === 'active' && uiRegistrations?.has(meta.appId)) {
      // An unreadable operation record (corrupt or insecure) needs admission as well; the repair reports it.
      let operation: ReturnType<typeof getTrackedInstall> | null = null;
      let operationReadable = true;
      try { operation = getTrackedInstall(meta.appId); } catch { operationReadable = false; }
      if (operationReadable && (!operation || (operation.done && !operation.error))) {
        try {
          await pushConnectionsToUI(meta.appId, {
            required: true, observed: uiRegistrations.get(meta.appId), auditOnly: true, round: addressRound,
          });
          continue;
        } catch (error) {
          // No write is possible in the projection audit. Repair reads current
          // metadata/network state after acquiring lifecycle admission. Drift is
          // expected and repaired quietly; anything else is logged with its cause.
          if (!(error instanceof UIProjectionDriftError)) {
            console.warn(`[reconcile] ui-drawer:${meta.appId} audit failed, repairing: ${describeErrorChainForLog(error)}`);
          }
        }
      }
    }

    try {
      await withAppLifecycle(meta.appId, async () => {
        const current = await readInstallMetadata(meta.appId);
        if (!current) return;
        meta = current;
        containers = normalizeContainers(meta.containers, meta.appId);
        const networkActive = await hasActiveAppNetwork(meta.appId);
        if (meta.lifecycleState === 'installing' && getAllActiveInstalls().some(operation => operation.appId === meta.appId)) {
          // The durable operation record and provisional metadata agree that this
          // installer is still live in this process. Network reconciliation applies
          // the same ownership test before touching its reserved lease.
          return;
        }
        // A fresh install that died before finishing (no live installer, checked above).
        const unfinishedFreshInstall = meta.lifecycleState === 'installing'
          && (await import('@/lib/admission/lifecycle')).isUnfinishedFreshInstall(meta);
        // An install a Control Panel restart cut is its own cleanup's (it waits out the create first), whatever its
        // network's state: the network pass leaves its lease alone too, and an installing record is never registered
        // as an installed app below.
        if (unfinishedFreshInstall && isInterruptedInstallCleanupPending(meta.appId)) return;

        if (!networkActive) {
          // A fresh install that died before finishing (no live installer, checked above) holds no user data: clean it
          // up completely (containers, routes, DNS, network, record), with backoff when cleanup itself fails.
          if (unfinishedFreshInstall && unfinishedCleanupDue(meta.appId)) {
            try {
              // A clean cleanup resolves the install's block itself (`cleanupAppByScanUnderLifecycle`).
              const cleaned = await cleanupAppByScan(meta.appId, { keepData: false });
              repaired.push(...cleaned.repaired.map((item) => `failed-install-cleanup:${item}`));
              unresolved.push(...cleaned.unresolved.map((item) => `failed-install-cleanup:${item}`));
              unfinishedCleanupResult(meta.appId, cleaned.unresolved.length === 0);
            } catch (error) {
              unfinishedCleanupResult(meta.appId, false);
              console.error(`[reconcile] Cleanup of the failed install of ${meta.appId}: ${describeErrorChainForLog(error)}`);
              unresolved.push(`failed-install-cleanup:${meta.appId}:${SAFE_FAILURE}`);
            }
            return;
          }
          unresolved.push(`metadata-without-active-network:${meta.appId}`);
          // The app's clients first, its database last; each with its role's timeout.
          const stopOrder = orderContainers(containerTargets(meta.containers), 'stop').map(target => target.name);
          for (const name of [...stopOrder.filter(name => containers.includes(name)),
            ...containers.filter(name => !stopOrder.includes(name))]) {
            if (!instances.includes(name)) continue;
            try {
              // Stopping a stopped container is not a repair.
              if (await instanceRunning(name)) {
                await stopInstance(name, containerRole(meta.containers, name));
                repaired.push(`stopped-unowned-app:${name}`);
              }
            } catch (error) {
              unresolved.push(failed(`stop-unowned-app:${name}`, error));
            }
          }
          if (installedById.has(meta.appId)) {
            try {
              await removeInstalledApp(meta.appId);
              repaired.push(`hidden-incomplete-app:${meta.appId}`);
            } catch (error) {
              unresolved.push(failed(`hidden-incomplete-app:${meta.appId}`, error));
            }
          }
          return;
        }

        if (networkProblemIds.has(meta.appId)) {
          unresolved.push(`app-reconcile-blocked-by-network:${meta.appId}`);
          return;
        }

        if (meta.lifecycleState === 'active' && reconcileCompletedInstallOperation(meta.appId)) {
          repaired.push(`completed-operation:${meta.appId}`);
        }

        const existing = installedById.get(meta.appId);
        if (!existing) {
          try {
            await upsertInstalledApp({
              appId: meta.appId,
              type: meta.integration || 'market',
              installedVersion: meta.installedVersion ?? '',
              catalogVersion: meta.catalogVersion ?? null,
              subdomain: meta.subdomain,
              ssoSlug: meta.ssoSlug,
              forwardAuthEnabled: meta.forwardAuthEnabled,
              catalogKey: meta.catalogKey,
              sourceId: meta.sourceId,
              sourceName: meta.sourceName,
              sourceRepoUrl: meta.sourceRepoUrl,
            });
            repaired.push(`installed-apps:${meta.appId}`);
          } catch (error) {
            unresolved.push(failed(`installed-apps:${meta.appId}`, error));
          }
        }

        try {
          const repairedUi = await reconcileUIRegistration(meta, registrations?.fresh ? uiRegistrations : null);
          if (repairedUi) repaired.push(`ui-drawer:${meta.appId}`);
        } catch (error) {
          unresolved.push(failed(`ui-drawer:${meta.appId}`, error));
        }
      });
    } catch (error) {
      if (admissionExcluded(error)) { skipped.push(meta.appId); continue; }
      unresolved.push(failed(`app-admission:${meta.appId}`, error));
    }
  }

  for (const app of installedApps) {
    if (!metadataById.has(app.appId) && !damagedIds.has(app.appId)) {
      const hasLive = appInstanceNames.has(`app-${app.appId}`) || appInstanceNames.has(`ye-app-${app.appId}`);
      if (!hasLive) {
        try {
          await withAppLifecycle(app.appId, async () => {
            if (await readInstallMetadata(app.appId)) return;
            const live = await listInstances();
            if (live.some(name => name === `app-${app.appId}` || name === `ye-app-${app.appId}`)) return;
            await removeInstalledApp(app.appId);
            repaired.push(`stale-installed-app:${app.appId}`);
          });
        } catch (error) {
          if (admissionExcluded(error)) { skipped.push(app.appId); continue; }
          unresolved.push(failed(`stale-installed-app:${app.appId}`, error));
        }
      }
    }
  }

  // A job's container (app-jobs.ts) lives only while its install or update runs it: one that is there now was left by
  // a Control Panel restart. It is deleted under its app's admission (never while a run holds it), never started.
  // One whose app has no record stays an orphan below.
  const { JOB_TAG, deleteLeftoverJobs } = await import('./app-jobs');
  const jobApps = new Set<string>();
  for (const instance of instanceRecords) {
    const appId = instance.config['user.youeye.app_id'];
    if (!instance.config[JOB_TAG] || !appId || !metadataById.has(appId) || damagedIds.has(appId)) continue;
    appInstanceNames.delete(instance.name);
    jobApps.add(appId);
  }
  for (const appId of jobApps) {
    try {
      await withAppLifecycle(appId, async () => {
        const current = await readInstallMetadata(appId);
        if (!current?.installationId) return;
        if (getAllActiveInstalls().some(operation => operation.appId === appId)) return;
        const deleted = await deleteLeftoverJobs({ appId, installationId: current.installationId });
        repaired.push(...deleted.map((name) => `job-leftover:${name}`));
      });
    } catch (error) {
      if (admissionExcluded(error)) { skipped.push(appId); continue; }
      unresolved.push(failed(`job-leftover:${appId}`, error));
    }
  }

  // Exact names only: an `app-*` instance no install record names is reported, never
  // attributed to an app by parsing its name (`app-foo-bar` is not `foo`'s).
  for (const name of Array.from(appInstanceNames)) {
    unresolved.push(`orphan-container:${name}`);
  }

  await reconcileRoutes(reconcilableMetadataById, repaired, unresolved);

  // A recreated or restored peer has a new address: point connection ACLs at the current ones.
  for (const bridgeId of await refreshConnectionGrants()) unresolved.push(`connection-grant:${bridgeId}`);
  // Connections an uninstall that did not complete had unwired are wired again once both apps run, also when an app
  // came up by Incus autostart or kept running. One still waiting is retried at a later pass, not reported.
  // Started, not awaited: a slow wiring holds its two apps' locks, never this round or the next.
  void startRewirePass();

  if (unresolved.length > 0) {
    await observeIssue({
      id: ISSUE_ID,
      severity: 'error',
      source: 'reconcile',
      title: 'App state is out of sync',
      body: `Reconcile repaired ${repaired.length} item(s) and still has ${unresolved.length} unresolved divergence(s): ${unresolved.slice(0, 5).join(', ')}`,
      fixable: true,
      repairFn: 'reconcile-apps',
      learnMore: '/settings/system/health',
      debounce: 1,
    });
  } else if (skipped.length > 0) {
    // A busy app was not checked: an open divergence stays open until a pass covers every app.
    console.log(`[reconcile] skipped busy apps: ${[...new Set(skipped)].join(', ')}`);
  } else {
    await resolveIssue(ISSUE_ID);
    if (repaired.length > 0) {
      await recordTimelineEvent({
        id: `market.reconcile.self-healed.${Date.now()}`,
        source: 'reconcile',
        title: 'App state self-healed',
        body: `Reconcile repaired ${repaired.length} divergence(s): ${repaired.slice(0, 6).join(', ')}`,
      });
    }
  }

  return { repaired, unresolved, skipped: [...new Set(skipped)] };
}

/**
 * Stop a container of an app whose network is gone. It is kept (with its data), not deleted: a clean stop with its
 * role's timeout, forced (and logged) only after that.
 */
async function stopInstance(name: string, role?: string): Promise<void> {
  const before = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
  if (before.type === 'error' && (before.error_code === 404 || before.status_code === 404)) return;
  if (before.type === 'error') throw new Error(before.error || before.status);
  if (before.metadata?.status === 'Stopped') return;
  await stopContainerOrForce(name, { timeoutSec: stopTimeoutSec(role) });
  const after = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
  if (after.type === 'error' || after.metadata?.status !== 'Stopped') {
    throw new Error(`Container ${name} did not read back as Stopped`);
  }
}

/** Cleanup of failed installs retries with backoff (1, 5, 15 min, then hourly), not on every 30 s pass. */
const failedInstallCleanup = globalThis as typeof globalThis & {
  __youeyeFailedInstallCleanup?: Map<string, { failures: number; nextAt: number }>;
};
function unfinishedCleanupState() {
  failedInstallCleanup.__youeyeFailedInstallCleanup ??= new Map();
  return failedInstallCleanup.__youeyeFailedInstallCleanup;
}
function unfinishedCleanupDue(appId: string): boolean {
  return (unfinishedCleanupState().get(appId)?.nextAt ?? 0) <= Date.now();
}
function unfinishedCleanupResult(appId: string, ok: boolean): void {
  const state = unfinishedCleanupState();
  if (ok) { state.delete(appId); return; }
  const failures = (state.get(appId)?.failures ?? 0) + 1;
  const minutes = [1, 5, 15][failures - 1] ?? 60;
  state.set(appId, { failures, nextAt: Date.now() + minutes * 60_000 });
}
async function instanceRunning(name: string): Promise<boolean> {
  const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
  return state.type !== 'error' && state.metadata?.status === 'Running';
}

/**
 * Clean up an app from its install.json alone: the exact recorded instances (only when tagged
 * with its installation id), routes by exact hostname or recorded upstream, and — with
 * delete-data — its database and role, volumes, secrets and generated CA directory.
 * No name-prefix matching: cleaning up `foo` never touches `foo-bar`.
 */
export async function cleanupAppByScan(
  appId: string,
  /** force: skip the data-ownership check (youeye app remove --force); resources are still matched by this app's id
   * and recorded installation id, and volumes by their ownership tags. cutInstall: a new install that a Control Panel
   * restart cut left it. forRestore: what is cleaned up is a restore's
   * install that was cut, so the access record stays for the same restore again. */
  options: ScanCleanupOptions = {},
  /** When the removal was asked (ms): the reconcile pass gives the time it read the mode; else now, before the
   * lock wait, so a keep asked after this request (even while it waits) stops its container and data steps. */
  requestedAt = Date.now(),
): Promise<ReconcileResult> {
  if (options.force !== true) {
    return withAppLifecycle(appId, () => cleanupAppByScanUnderLifecycle(appId, options, requestedAt));
  }
  // `--force --keep-data` records keep-data before it waits for the lock (a busy app must not leave an earlier
  // delete-data mode for the reconcile pass); a delete-data --force records its mode only once admitted. While it runs
  // or waits, the pass leaves the removal to it (withRemovalRequest).
  const { noteKeepRecorded, recordRemovalMode, withRemovalRequest } = await import('@/lib/incus/app-network');
  return withRemovalRequest(appId, async () => {
    // A keep refused busy tells whether it was recorded.
    const recorded = options.keepData !== false ? await recordRemovalMode(appId, true).catch(() => false) : undefined;
    try {
      return await withAppLifecycle(appId, () => cleanupAppByScanUnderLifecycle(appId, options, requestedAt));
    } catch (error) {
      if (recorded !== undefined) noteKeepRecorded(error, recorded);
      throw error;
    }
  });
}

interface ScanCleanupOptions { keepData?: boolean; force?: boolean; forRestore?: boolean; cutInstall?: boolean }

async function cleanupAppByScanUnderLifecycle(
  appId: string,
  options: ScanCleanupOptions,
  requestedAt: number,
): Promise<ReconcileResult> {
  if (!/^[a-z0-9-]+$/.test(appId)) {
    throw new Error(`Invalid app ID for cleanup: ${appId}`);
  }
  // A keep asked after this request was made (lock-free, while it waited or runs) stops the steps below that delete
  // data.
  const startedAt = requestedAt;
  // Every forced and every delete-data cleanup refuses on kept data first, with or without a record.
  if (options.force === true || options.keepData === false) {
    const kept = await keptDataRefusal(appId);
    if (kept) return { repaired: [], unresolved: [kept] };
  }
  // --force: its mode goes on a lease an earlier attempt left pending before anything else can fail, and whether
  // --force applies at all is decided here, under the app's lifecycle lock (an install, update or adoption cannot land
  // in between).
  if (options.force === true) {
    // Both modes record here, once admitted: keep-data again (the record before the lock finds nothing when a first
    // attempt was still running, and that attempt's failure wrote delete-data), delete-data only now.
    // An unreadable IPAM store does not stop a keep-data --force (nothing it does deletes data); a delete-data one
    // stops on it. A keep asked after this request started stays (`since`).
    const { recordRemovalMode } = await import('@/lib/incus/app-network');
    if (options.keepData !== false) {
      await recordRemovalMode(appId, true).catch((error) => {
        console.error(`[cleanup] ${appId}: its keep-data mode could not be recorded on its network lease: ${describeErrorChainForLog(error)}`);
      });
    } else {
      await recordRemovalMode(appId, false, { since: startedAt });
    }
    const intact = await forceRefusedForIntactApp(appId);
    if (intact) return { repaired: [], unresolved: [intact] };
  }
  const repaired: string[] = [];
  const unresolved: string[] = [];
  let recoveryMetadata = await readInstallMetadata(appId);
  /** --force without an install record, and nothing in Incus carries the app's tags. */
  let nothingLeft = false;
  let unrecorded = false;
  if (!recoveryMetadata) {
    if (!options.force) {
      return { repaired: [], unresolved: [`ownership:${appId}:install metadata is required before cleanup`] };
    }
    // --force finishes a removal whose record is already gone: the map is rebuilt from what carries this
    // app's tags in Incus (its instances and its own volumes, never shared ones), all of one installation. Never for
    // data an owner chose to keep, nor for an app that is still listed as installed (it may run).
    const refusal = await forceWithoutRecordRefusal(appId);
    if (refusal) return { repaired: [], unresolved: [refusal] };
    const rebuilt = await leftoverRecoveryMap(appId);
    if ('refused' in rebuilt) return { repaired: [], unresolved: [rebuilt.refused] };
    recoveryMetadata = rebuilt.metadata;
    unrecorded = true;
    nothingLeft = !recoveryMetadata.containers.length && !recoveryMetadata.storageVolumes?.length;
    console.warn(`[cleanup] Forced removal of ${appId} without an install record: ${recoveryMetadata.containers.length} `
      + `instance(s) and ${recoveryMetadata.storageVolumes?.length ?? 0} volume(s) carry its tags`);
  }
  const { verifyAdmissionCleanup } = await import('@/lib/admission/lifecycle');
  if (options.force) {
    try {
      await verifyAdmissionCleanup(recoveryMetadata, options.keepData !== false);
    } catch (error) {
      console.warn(`[cleanup] Forced removal of ${appId} without the data-ownership check: ${describeErrorChainForLog(error)}`);
    }
  } else {
    await verifyAdmissionCleanup(recoveryMetadata, options.keepData !== false);
  }
  const interruptedInstall = recoveryMetadata?.lifecycleState === 'installing';
  const instances = await listInstances();
  const owner = recoveryMetadata.installationId
    ? { appId, installationId: recoveryMetadata.installationId }
    : undefined;
  // A job's container (app-jobs.ts) left by a run that was cut goes with the app's own.
  const matchingInstances = [...new Set([...(recoveryMetadata.containers ?? [])
    .map((container) => container.containerName), ...(recoveryMetadata.jobContainers ?? [])]
    .filter((name): name is string => Boolean(name) && instances.includes(name)))];
  const matchingIPs = new Set<string>();
  for (const name of matchingInstances) {
    const ip = await getContainerIP(name);
    if (ip) matchingIPs.add(ip);
  }
  const hostname = recoveryMetadata.subdomain && recoveryMetadata.domain
    ? `${recoveryMetadata.subdomain}.${recoveryMetadata.domain}` : null;
  // The app's own host and its other web addresses (`routes:`).
  const appHostnames = new Set([...(hostname ? [hostname] : []), ...routeHosts(recoveryMetadata)]);

  // The app's Docker API stand-in (manifest `exec:`) goes first: Spine stops listening on the gateway this
  // cleanup frees, and forgets the registration, before another app can get that network. An app without one is not
  // an error. Spine not answering leaves it unresolved only for a record with `exec:` (the pass retries the cleanup);
  // for any other app it is logged.
  try {
    const { removeAppExec } = await import('./app-exec');
    if (await removeAppExec(appId)) repaired.push(`app-exec:${appId}`);
  } catch (error) {
    if (recoveryMetadata.execSidecars?.length) unresolved.push(failed(`app-exec:${appId}`, error));
    else console.warn(`[cleanup] ${appId}: could not check Spine for a Docker API stand-in: ${describeErrorChainForLog(error)}`);
  }

  // Revoke every cross-app grant before attempting to remove the target's
  // primary bridge. A failed revocation retains its bridge record for retry.
  // This runs before the instances go, so the connect files' `remove:` steps
  // (run by deleteBridge, non-fatal) can still reach a container that runs.
  try {
    const { getBridgesForApp, deleteBridge } = await import('../bridges/manager');
    const bridges = await getBridgesForApp(appId);
    for (const bridge of bridges) {
      await deleteBridge(bridge.id);
    }
    if ((await getBridgesForApp(appId)).length > 0) throw new Error('integration records remain');
    repaired.push(`bridges:${appId}`);
  } catch (error) {
    unresolved.push(failed(`bridges:${appId}`, error));
  }

  // A keep asked while this run was going (`youeye app remove --keep-data`, answered busy) is the user's latest: the
  // instance step of a removal that deletes data and each data step check it right before they start and leave what
  // they would delete (the instances hold the app's root data, which a keep-data removal copies). The lease stays
  // pending with keep-data; `youeye app remove <id> --keep-data` finishes it.
  const { keepAskedSince, keptDuringRemoval } = await import('@/lib/incus/app-network');
  let keptMidway = false;
  const keepCameIn = async (): Promise<boolean> => {
    if (keptMidway) return true;
    if (!await keepAskedSince(appId, startedAt)) return false;
    keptMidway = true;
    unresolved.push(keptDuringRemoval(appId));
    return true;
  };

  let instancesGone = true;
  const deletesData = options.keepData === false || (interruptedInstall && !recoveryMetadata.recoveryPreserveData);
  if (deletesData && matchingInstances.length > 0 && await keepCameIn()) instancesGone = false;
  // Keep-data removal of an installed app (not an interrupted install): an instance goes only when its kept copy is
  // verified now (retained.json ready, the ye-retained copy present, tagged, stopped and isolated). Otherwise the root
  // is kept and the cleanup says so (a keep-data removal whose copy was never made lost its root here).
  const keepDataRemoval = options.keepData !== false && !interruptedInstall;
  for (const name of keptMidway ? [] : matchingInstances) {
    if (keepDataRemoval) {
      const refusal = await retainedCopyRefusal(recoveryMetadata, name);
      if (refusal) {
        instancesGone = false;
        unresolved.push(refusal);
        continue;
      }
    }
    try {
      await deleteOwnedInstance(name, owner);
      repaired.push(`instance:${name}`);
    } catch (error) {
      instancesGone = false;
      unresolved.push(failed(`instance:${name}`, error));
    }
  }

  // Routes no longer have a workload target after the instances are gone.
  try {
    const routes = await getRoutes();
    for (const route of routes) {
      if ((route.hostname !== undefined && appHostnames.has(route.hostname))
        || matchingInstances.includes(route.upstream)
        || matchingIPs.has(route.upstream)) {
        await removeRoute(route.id);
      }
    }
    repaired.push(`routes:${appId}`);
  } catch (error) {
    unresolved.push(failed(`routes:${appId}`, error));
  }

  // Remove the Control-owned holders on the primary bridge. The IPAM lease is
  // deliberately retained until every cleanup step below succeeds. Not when a keep came in before the instances: they
  // stay attached, and the keep-data finish does this.
  if (!keptMidway) {
    try {
      const { removeSystemProxyDevices, removeCaddyFromAppNetwork } = await import('@/lib/incus/app-network');
      await removeSystemProxyDevices(appId);
      await removeCaddyFromAppNetwork(appId);
      repaired.push(`network-attachments:${appId}`);
    } catch (error) {
      unresolved.push(failed(`network-attachments:${appId}`, error));
    }
  }

  // The sign-in client, forward-auth and the DNS records, as in a normal removal: one that failed at a step of its own
  // is finished here, and leaves none of them. A map rebuilt without an install record names none: the client every app
  // has by its id goes when the rest of the app does, or it would refuse the next install. Never a restore's.
  const recordedClient = recoveryMetadata.ssoClientId || recoveryMetadata.ssoSlug;
  if (recordedClient || (unrecorded && !options.forRestore && (deletesData || nothingLeft))) {
    try {
      const clientId = recordedClient || signInClientId(appId);
      const { getClient } = await import('@/lib/identity/store');
      if (recordedClient || await getClient(clientId)) {
        await removeOAuthClient(clientId);
        if (await getClient(clientId)) throw new Error('identity client remains');
        repaired.push(`identity-client:${appId}`);
      }
    } catch (error) {
      unresolved.push(failed(`identity-client:${appId}`, error));
    }
  }

  if (hostname && recoveryMetadata.forwardAuthEnabled) {
    try {
      await removeForwardAuth({ hostname });
      repaired.push(`forward-auth:${appId}`);
    } catch (error) {
      unresolved.push(failed(`forward-auth:${appId}`, error));
    }
  }

  if (hostname) {
    try {
      const { removeAppDNSRecords } = await import('../apps/app-dns');
      await removeAppDNSRecords(hostname);
      repaired.push(`dns:${appId}`);
    } catch (error) {
      unresolved.push(failed(`dns:${appId}`, error));
    }
  }

  // The shared database and role this installation created go with delete-data (and with an
  // interrupted install); one the record does not mark as created here is never dropped.
  // Like the volumes, only once every instance of the app is confirmed gone.
  const shouldDropDatabase = recoveryMetadata.databaseMode === 'shared' && recoveryMetadata.sharedDatabaseCreated === true
    && (options.keepData === false || (interruptedInstall && !recoveryMetadata.recoveryPreserveData));
  if (shouldDropDatabase && !instancesGone && !keptMidway) {
    unresolved.push(`database:${appId}:its database is kept until its instances are gone`);
  } else if (shouldDropDatabase && !await keepCameIn()) {
    try {
      await dropAppDatabase(
        recoveryMetadata.databaseName || appId,
        recoveryMetadata.databaseUser || appId,
      );
      repaired.push(`database:${appId}`);
    } catch (error) {
      unresolved.push(failed(`database:${appId}`, error));
    }
  }

  // What a restore removed or was installing: everyone's keys for the app and its places in the dashboard stay, as in
  // the restore's own removal. No app backup has them, and the same restore can run again.
  const forRestore = recoveryMetadata.removalForRestore === true || options.forRestore === true;
  if (deletesData && !await keepCameIn()) {
    try {
      // Never a shared folder: a failed install never bound its ownership (that happens at finalize), and other apps
      // may use it. The normal uninstaller decides shared folders; cleanup by scan leaves them.
      const own = (recoveryMetadata?.storageVolumes ?? []).filter(volume => !volume.sharedGroup);
      // Data goes strictly after every instance of the app is confirmed gone; deleteAppStorage also refuses
      // a volume any instance still uses.
      // Also with no volumes of its own (a shared database only): the secrets wait for the instances too.
      if (!instancesGone) throw new Error('its data is kept until its instances are gone');
      if (own.length) await deleteAppStorage(own);
      repaired.push(`storage:${appId}`);
      // The secrets go with the data, never before it.
      try {
        await deleteAllAppSecrets(appId, { keepVault: forRestore });
        repaired.push(`secrets:${appId}`);
      } catch (error) {
        unresolved.push(failed(`secrets:${appId}`, error));
      }
    } catch (error) {
      unresolved.push(failed(`storage:${appId}`, error));
    }
  }
  // A delete-data removal also clears the stale copies of an earlier adoption before the app directory (with their
  // record) goes. One that cannot be deleted is left on disk and named in a warning;
  // it never blocks the removal.
  if (options.keepData === false && !await keepCameIn()) {
    try {
      const { cleanupAdoptedRetainedCopies } = await import('@/lib/admission/retained-data');
      if (await cleanupAdoptedRetainedCopies(appId)) repaired.push(`retained-copies:${appId}`);
    } catch (error) {
      unresolved.push(failed(`retained-copies:${appId}`, error));
    }
  }

  try {
    await removeCaddyTrustBundle(appId);
    repaired.push(`ca:${appId}`);
  } catch (error) {
    unresolved.push(failed(`ca:${appId}`, error));
  }

  try {
    await removeInstalledApp(appId);
    repaired.push(`installed-apps:${appId}`);
  } catch (error) {
    unresolved.push(failed(`installed-apps:${appId}`, error));
  }

  if (!unrecorded && !recoveryMetadata.removalForRestore) await keepAppSource(recoveryMetadata);
  try {
    // Keep-data keeps the app's dashboard data too, as the uninstaller does (X-YouEye-Keep-Data).
    // A keep that came in midway keeps the dashboard data too, and so does a restore.
    await deregisterAppFromUI(appId, options.keepData !== false || keptMidway || forRestore);
    repaired.push(`ui-drawer:${appId}`);
  } catch (error) {
    unresolved.push(failed(`ui-drawer:${appId}`, error));
  }

  // Prove every dependent resource absent before the network lease can be
  // released. Post-release discovery is too late because metadata is the only
  // exact recovery map for interrupted installs.
  const dependenciesAfterCleanup = await listInstances();
  for (const name of matchingInstances) {
    if (dependenciesAfterCleanup.includes(name)) unresolved.push(`verify-instance:${name}`);
  }
  const routesAfterCleanup = await getRoutes();
  if (routesAfterCleanup.some((route) => (route.hostname !== undefined && appHostnames.has(route.hostname))
    || matchingInstances.includes(route.upstream)
    || matchingIPs.has(route.upstream))) {
    unresolved.push(`verify-routes:${appId}`);
  }
  if (await getInstalledApp(appId)) unresolved.push(`verify-installed-apps:${appId}`);
  try {
    if (await isAppRegisteredWithUI(appId)) unresolved.push(`verify-ui-drawer:${appId}`);
  } catch (error) {
    unresolved.push(failed(`verify-ui-drawer:${appId}`, error));
  }

  // Who may use the app: its record is closed once everything else is gone and before the network lease, which the pass
  // that tries again follows.
  if (unresolved.length === 0) {
    try {
      const closed = await closeAccessRecord({ ...recoveryMetadata,
        removalForRestore: recoveryMetadata.removalForRestore || options.forRestore }, deletesData || nothingLeft,
        interruptedInstall ? !recoveryMetadata.recoveryPreserveData : options.cutInstall === true);
      if (closed) repaired.push(`access:${appId}:${closed}`);
    } catch (error) {
      unresolved.push(failed(`access:${appId}`, error));
    }
  }

  const { deleteAppNetwork, getAppNetworkLease, markAppNetworkCleanupPending, removalStage } = await import('@/lib/incus/app-network');
  if (unresolved.length === 0) {
    try {
      await deleteAppNetwork(appId);
      repaired.push(`network:${appId}`);
    } catch (error) {
      unresolved.push(failed(`network:${appId}`, error));
      // A failed network delete leaves the lease pending under its own stage: put the requested mode back.
      await markAppNetworkCleanupPending(appId, removalStage('scan-cleanup', options.keepData !== false), String(error))
        .catch(() => undefined);
    }
  } else {
    try {
      await markAppNetworkCleanupPending(appId, removalStage('scan-cleanup', options.keepData !== false), unresolved.join('; '));
    } catch (error) {
      unresolved.push(failed(`network-state:${appId}`, error));
    }
  }

  const remainingInstances = await listInstances();
  for (const name of matchingInstances) {
    if (remainingInstances.includes(name)) unresolved.push(`verify-instance:${name}`);
  }
  const remainingRoutes = await getRoutes();
  if (remainingRoutes.some((route) => (route.hostname !== undefined && appHostnames.has(route.hostname))
    || matchingInstances.includes(route.upstream)
    || matchingIPs.has(route.upstream))) {
    unresolved.push(`verify-routes:${appId}`);
  }
  if (await getInstalledApp(appId)) unresolved.push(`verify-installed-apps:${appId}`);
  try {
    if (await isAppRegisteredWithUI(appId)) unresolved.push(`verify-ui-drawer:${appId}`);
  } catch (error) {
    unresolved.push(failed(`verify-ui-drawer:${appId}`, error));
  }

  let leasePresent = true;
  try {
    const lease = await getAppNetworkLease(appId);
    leasePresent = lease !== null;
    if (lease) unresolved.push(`verify-network:${appId}:${lease.bridgeName}:${lease.state}`);
  } catch (error) {
    unresolved.push(failed(`verify-network:${appId}`, error));
  }

  // Install metadata is the final recovery map. Remove it only after all
  // resources are verified absent and the lease is safely released.
  if (unresolved.length === 0 && !leasePresent) {
    try {
      // A fresh install that never finished holds no user data: its record and directory go whoever asked
      // (the network reconcile cleans with keep-data by default).
      const freshFailedInstall = interruptedInstall && !recoveryMetadata.recoveryPreserveData;
      const preserveData = !freshFailedInstall && (options.keepData !== false
        || (interruptedInstall && recoveryMetadata.recoveryPreserveData));
      // Kept data with a secret the unfinished restore generated: it goes, so the next restore generates it again
      // and marks its account not set up, instead of reading it as a restored value.
      if (preserveData && interruptedInstall) await removeRestoreGeneratedSecrets(appId, recoveryMetadata.restoreGeneratedSecrets);
      if (preserveData) await removeInstallMetadataRecord(appId);
      else await removeInstallMetadata(appId);
      repaired.push(`metadata:${appId}`);
      // The app is gone now (a removal finished here, by --force or the network pass, or an interrupted install):
      // another app's link to it runs its remove: steps. In the background; nothing here waits for a link file.
      void import('@/lib/bridges/link-manager')
        .then(({ requestLinkReconcile }) => requestLinkReconcile())
        .catch((error) => console.warn(`[links] Links could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`));
      // Apps that serve AI models: their provider in YouEye AI follows (in the background; never waits for Pointer).
      void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(appId)).catch(() => undefined);
    } catch (error) {
      unresolved.push(failed(`metadata:${appId}`, error));
    }
  }
  if (unresolved.length === 0 && await readInstallMetadata(appId)) {
    unresolved.push(`verify-metadata:${appId}`);
  }
  if (unresolved.length === 0) await clearInstallBlock(appId);

  return { repaired, unresolved };
}

/**
 * Before the dashboard's row goes: the app's description it holds, into the install record (a removal cut before it did
 * so, or begun by an earlier YouEye), and into the kept record when that one has none. A failure never stops the clean-up.
 */
async function keepAppSource(metadata: InstallMetadata): Promise<void> {
  try {
    if (metadata.lifecycleState !== 'installing' && await noteKeptSource(metadata)) await saveInstallMetadata(metadata);
    if (!keptManifest(metadata)) return;
    const retained = await readRetainedInstallMetadata(metadata.appId);
    if (!retained?.retainedRoots || retained.retainedRoots.state === 'adopted' || retained.installationId !== metadata.installationId
      || keptManifest(retained)) return;
    retained.keptSource = metadata.keptSource;
    if (keptManifest(retained)) await saveRetainedInstallMetadata(retained);
  } catch (error) {
    console.warn(`[cleanup] ${metadata.appId}: its description could not be kept: ${describeErrorChainForLog(error)}`);
  }
}

/**
 * Close the access record (admission) of an app whose removal or failed install was cleaned up, so its next install is
 * not refused: `retained` when its kept data can be taken back (retained.json, not one an adoption already used),
 * `deleted` when its data is gone (`dataGone`). Anything else stays as it is: volumes kept without a record of them, an
 * unfinished restore. So does a record of another installation, one that is set aside, and one closed already.
 * Never what a restore from a backup removed or was installing (`removalForRestore`): the same restore needs the record
 * again, and a new install closes it first (`closeAbandonedAccessRecord`). A new install that was cut (`failedInstall`)
 * gives back the record it closed, as one that failed does (`putBackEarlierRecord`).
 * Returns the state it was given.
 */
async function closeAccessRecord(metadata: Pick<InstallMetadata, 'appId' | 'installationId' | 'removalForRestore'>,
  dataGone: boolean, failedInstall = false): Promise<'retained' | 'deleted' | 'put back' | null> {
  if (metadata.removalForRestore) return null;
  const { appId, installationId } = metadata;
  const { getAdmissionPolicy } = await import('@/lib/admission/store');
  const policy = await getAdmissionPolicy(appId);
  if (!policy || (installationId && installationId !== policy.installationId)) return null;
  if (failedInstall && await putBackEarlierRecord(appId, policy.state)) return 'put back';
  if (!['ready', 'pending'].includes(policy.state)) return null;
  const kept = await readRetainedInstallMetadata(appId);
  const state = kept && kept.retainedRoots?.state !== 'adopted' ? 'retained' : dataGone ? 'deleted' : null;
  if (!state) return null;
  const { retainAdmissionOnUninstall } = await import('@/lib/admission/lifecycle');
  await retainAdmissionOnUninstall(appId, state === 'retained');
  return state;
}

/**
 * A new install closed the access record an earlier installation left (`closeAbandonedAccessRecord`), failed, and left
 * nothing: the record is again what it was, or a restore that failed before could never run again. False when that
 * install closed none.
 */
async function putBackEarlierRecord(appId: string, state: string): Promise<boolean> {
  if (!['ready', 'pending', 'deleted'].includes(state)) return false;
  const { putBackAbandonedAdmission } = await import('@/lib/admission/lifecycle');
  try {
    if (!await putBackAbandonedAdmission(appId)) return false;
  } catch (error) {
    // An older YouEye ID beside this Control Panel, in the middle of a System update, keeps no earlier record.
    if ((error as Error | undefined)?.name === 'IdentityOperationMissingError') return false;
    throw error;
  }
  console.log(`[cleanup] ${appId}: the access record is as it was before the install that failed`);
  return true;
}

/**
 * An install that failed and was rolled back (or failed before it made anything) leaves no access record: a new app's is
 * closed as deleted, or is again what an earlier installation left (`putBackEarlierRecord`); one that was taking kept
 * data back goes back to retained. Never fails: the next install closes what is left (`closeAbandonedAccessRecord`).
 */
export async function closeFailedInstallRecord(appId: string, options: { adopting: boolean }): Promise<void> {
  try {
    const { getAdmissionPolicy } = await import('@/lib/admission/store');
    const state = (await getAdmissionPolicy(appId))?.state ?? '';
    if (!options.adopting && await putBackEarlierRecord(appId, state)) return;
    // Never one that is set aside, nor one that is closed already (a refused install left it as it was).
    if (!['ready', 'pending'].includes(state)) return;
    const { retainAdmissionOnUninstall } = await import('@/lib/admission/lifecycle');
    await retainAdmissionOnUninstall(appId, options.adopting);
  } catch (error) {
    console.warn(`[cleanup] ${appId}: the access record of its failed install could not be closed: ${describeErrorChainForLog(error)}`);
  }
}

/**
 * Before a new install (never a restore, nor one that takes kept data back; under the app's lifecycle lock): an earlier
 * installation's access record, left `pending` or `ready` by a removal or an install that ended half-way, is closed as
 * deleted when nothing else of that installation is on the box, so the new install starts its own. Something left, or
 * an Incus that cannot be read, refuses the install and changes nothing.
 */
export async function closeAbandonedAccessRecord(appId: string): Promise<void> {
  const { getAdmissionPolicy } = await import('@/lib/admission/store');
  const policy = await getAdmissionPolicy(appId);
  if (!policy || !['ready', 'pending'].includes(policy.state)) return;
  const kept = await readRetainedInstallMetadata(appId);
  if (await readInstallMetadata(appId) || (kept && kept.retainedRoots?.state !== 'adopted')) return;
  await assertNothingLeft(appId);
  const lifecycle = await import('@/lib/admission/lifecycle');
  try {
    await lifecycle.closeAbandonedAdmission(appId);
  } catch (error) {
    // As above: an older YouEye ID only closes it.
    if ((error as Error | undefined)?.name !== 'IdentityOperationMissingError') throw error;
    await lifecycle.retainAdmissionOnUninstall(appId, false);
  }
  console.log(`[cleanup] ${appId}: closed the access record an earlier installation left`);
}

/** The name of the sign-in client an app has in YouEye ID. */
const signInClientId = (appId: string) => `youeye-app-${appId}`;

/**
 * A new install found the app's sign-in client in YouEye ID: a removal on an older release left it. It goes when
 * nothing else of an earlier installation is on the box, and the install goes on (true). False, and nothing changes,
 * for an app with an install record, kept data or data set aside, and for a restore that has not finished; something
 * else left, or an Incus or YouEye ID that cannot be read, refuses the install.
 */
export async function clearLeftoverSignInClient(appId: string): Promise<boolean> {
  if (await readInstallMetadata(appId) || await keptDataRefusal(appId)
    || interruptedInstallCleanups().some((cleanup) => cleanup.appId === appId)) return false;
  await assertNothingLeft(appId);
  const clientId = signInClientId(appId);
  await removeOAuthClient(clientId);
  const { getClient } = await import('@/lib/identity/store');
  if (await getClient(clientId)) return false;
  console.log(`[cleanup] ${appId}: removed the sign-in client an earlier installation left`);
  return true;
}

/** Refuses an install while a container, a volume or the network of an earlier installation is here, or can't be read. */
async function assertNothingLeft(appId: string): Promise<void> {
  const { appLeftoversMessage } = await import('@/lib/admission/store');
  const { getAppNetworkLease } = await import('@/lib/incus/app-network');
  const map = await leftoverRecoveryMap(appId);
  if ('refused' in map) throw new Error(`An earlier installation's leftovers are unknown: ${map.refused}`);
  const left = [...map.metadata.containers.map((container) => container.containerName),
    ...(map.metadata.storageVolumes ?? []).map((volume) => volume.name)];
  if (left.length || await getAppNetworkLease(appId)) {
    console.warn(`[cleanup] ${appId}: an earlier installation left ${left.join(', ') || 'its network'}; nothing is installed over it`);
    throw Object.assign(new Error(appLeftoversMessage(appId)), { name: 'AppLeftoversError' });
  }
}

/**
 * Nothing of the app is left (a clean removal or cleanup): the issues that block its next install go
 * (`market.install.rollback.<app>`, the 423 of the install route, and `market.app-network.<app>`), and so does an
 * interrupted install's pending cleanup. Best effort: a failure is logged.
 */
export async function clearInstallBlock(appId: string): Promise<void> {
  for (const id of [`market.install.rollback.${appId}`, `market.app-network.${appId}`]) {
    try {
      await resolveIssue(id);
    } catch (error) {
      console.warn(`[cleanup] ${appId}: ${id} could not be resolved: ${describeErrorChainForLog(error)}`);
    }
  }
  try {
    finishInterruptedInstallCleanup(appId);
  } catch (error) {
    console.warn(`[cleanup] ${appId}: its interrupted install could not be marked clean: ${describeErrorChainForLog(error)}`);
  }
}

/**
 * The interrupted-install cleanups under way and their backoff (in memory; a Control Panel restart tries again at once).
 * Process-wide: the start-up pass and the install routes load this module apart, and must join one run.
 */
const INTERRUPTED_CLEANUPS = Symbol.for('youeye.interrupted-install-cleanups');
interface InterruptedCleanups { backoff: Map<string, { failures: number; nextAt: number }>; running?: Promise<void> }
function interruptedCleanups(): InterruptedCleanups {
  const shared = globalThis as typeof globalThis & { [INTERRUPTED_CLEANUPS]?: InterruptedCleanups };
  return (shared[INTERRUPTED_CLEANUPS] ??= { backoff: new Map() });
}

/**
 * Clean up after every install a Control Panel restart cut (`recoverInterruptedInstalls`), one at a time, in the
 * background; a pass while one runs starts nothing. Returns the run (for tests).
 */
export function startInterruptedInstallCleanups(): Promise<void> {
  const state = interruptedCleanups();
  if (state.running) return state.running;
  const run = (async () => {
    try {
      for (const { appId, containers, forRestore } of interruptedInstallCleanups()) {
        const backoff = state.backoff.get(appId);
        if (backoff && backoff.nextAt > Date.now()) continue;
        let outcome: 'clean' | 'kept' | 'unclean';
        try {
          outcome = await cleanupInterruptedInstall(appId, containers, undefined, forRestore);
        } catch (error) {
          console.error(`[reconcile] cleanup of the interrupted install of ${appId}: ${describeErrorChainForLog(error)}`);
          outcome = 'unclean';
        }
        if (outcome !== 'unclean') { state.backoff.delete(appId); continue; }
        const failures = (backoff?.failures ?? 0) + 1;
        state.backoff.set(appId, { failures, nextAt: Date.now() + ([1, 5, 15][failures - 1] ?? 60) * 60_000 });
      }
    } catch (error) {
      console.error(`[reconcile] interrupted install cleanups: ${describeErrorChainForLog(error)}`);
    }
  })();
  state.running = run;
  // Not in the run itself: one that finds nothing due ends before it is stored, and would be joined for ever.
  void run.then(() => { if (state.running === run) state.running = undefined; });
  return run;
}

/**
 * Before a new install: the cleanups of interrupted installs that are due (of `appId`, or of any app when the request
 * does not name one yet) are run, or the run under way is joined, and waited for, `timeoutMs` at most, so an install
 * asked for right after the Control Panel came back starts once the leftovers are gone instead of being refused.
 * Called before the install takes the platform lifecycle hold, which the cleanup's removal needs. A cleanup in its
 * backoff is not started here: an install of that app is refused with how to remove the leftovers now (`startTracking`).
 */
export async function waitForInterruptedInstallCleanup(appId?: string, timeoutMs = 60_000): Promise<void> {
  const state = interruptedCleanups();
  const due = () => interruptedInstallCleanups().some((cleanup) => (!appId || cleanup.appId === appId)
    && !((state.backoff.get(cleanup.appId)?.nextAt ?? 0) > Date.now()));
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A run that started before a cleanup was due may not include it: a second run picks it up.
  for (let pass = 0; pass < 2 && due(); pass++) {
    const ended = await Promise.race([
      startInterruptedInstallCleanups().then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
    ]);
    clearTimeout(timer);
    if (!ended) return;
  }
}

/**
 * One install a Control Panel restart cut: what still runs in Incus on its instances is waited out (bounded, then
 * cancelled), then everything of it is removed with the forced cleanup, which works from its install record or, when
 * the install died before writing one, from what carries the app's tags. A clean result clears the install's block.
 * An install that got as far as an installed app, or one that takes kept data back, is left to the usual reconcile.
 */
export async function cleanupInterruptedInstall(
  appId: string,
  recorded: string[],
  /** The forced cleanup (a spec gives its own). */
  cleanup: typeof cleanupAppByScan = cleanupAppByScan,
  /** A restore from a backup ran it. */
  forRestore = false,
): Promise<'clean' | 'kept' | 'unclean'> {
  const meta = await readInstallMetadata(appId);
  const { isUnfinishedFreshInstall } = await import('@/lib/admission/lifecycle');
  // A restore's unfinished install goes too: all it holds came from the backup. Its containers have no owner yet, so
  // left alone the app could be neither removed nor restored again.
  const unfinishedRestore = forRestore && meta?.lifecycleState === 'installing';
  if (meta && !isUnfinishedFreshInstall(meta) && !unfinishedRestore) {
    finishInterruptedInstallCleanup(appId);
    console.log(`[reconcile] ${appId}: its interrupted install left an installed app (${meta.lifecycleState ?? 'active'}); nothing to clean up`);
    return 'kept';
  }
  // Its jobs' containers too: a job's create cut the same way lands later with the old installation's tags.
  const names = [...new Set([...recorded, ...(meta?.containers ?? []).map((container) => container.containerName),
    ...(meta?.jobContainers ?? [])])];
  const { waitOutInstanceOperations } = await import('@/lib/incus/operations');
  const waited = await waitOutInstanceOperations(names);
  if (waited.remaining.length) {
    console.warn(`[reconcile] ${appId}: Incus operations still run on its instances (${waited.remaining.join(', ')}); its cleanup waits`);
    return 'unclean';
  }
  if (waited.ended.length || waited.cancelled.length) {
    console.log(`[reconcile] ${appId}: waited out ${waited.ended.length} Incus operation(s) of its interrupted install`
      + (waited.cancelled.length ? `, cancelled ${waited.cancelled.length}` : ''));
  }
  // Data the owner kept from an earlier removal is never deleted here (the forced cleanup refuses it too): the
  // install that would have taken it back is left as before, and the next install is not held up.
  if (!meta) {
    const kept = await keptDataRefusal(appId);
    // Not readable yet (the database still starting with the Control Panel): tried again later.
    if (kept && / could not be read; /.test(kept)) return 'unclean';
    if (kept) {
      finishInterruptedInstallCleanup(appId);
      console.warn(`[reconcile] ${appId}: its interrupted install had kept data; nothing was removed (${kept})`);
      return 'kept';
    }
  }
  const cleaned = await cleanup(appId, { keepData: false, force: true, ...(forRestore ? { forRestore } : { cutInstall: true }) });
  if (cleaned.unresolved.length) {
    console.warn(`[reconcile] ${appId}: the cleanup of its interrupted install left: ${cleaned.unresolved.join('; ')}`);
    return 'unclean';
  }
  console.log(`[reconcile] ${appId}: its interrupted install was cleaned up (${cleaned.repaired.length} item(s))`);
  return 'clean';
}

async function reconcileRoutes(
  metadataById: Map<string, Awaited<ReturnType<typeof readInstallMetadata>> & { appId: string }>,
  repaired: string[],
  unresolved: string[],
): Promise<void> {
  let routes: Awaited<ReturnType<typeof getRoutes>>;
  try {
    routes = await getRoutes();
  } catch (error) {
    unresolved.push(failed(`routes:list`, error));
    return;
  }

  // A route whose upstream is an `app-*` container no install record names is stale. Only that
  // exact route is removed; the app is never inferred from a name prefix.
  const recordedNames = (records: Iterable<InstallMetadata>) => new Set([...records].flatMap((record) =>
    normalizeContainers(record.containers, record.appId)));
  const recorded = recordedNames(metadataById.values());
  for (const route of routes) {
    const upstream = String((route as { upstream?: string }).upstream ?? '');
    const containerName = upstream.split('.')[0];
    if (!/^(app|ye-app)-[a-z0-9-]+$/.test(containerName) || recorded.has(containerName)) continue;
    try {
      await withAppInventory(async () => {
        if (recordedNames(await listInstalledApps()).has(containerName)) return;
        await removeRoute(route.id);
        repaired.push(`stale-route:${route.id}`);
      });
    } catch (error) {
      if (admissionExcluded(error)) continue;
      unresolved.push(failed(`stale-route:${route.id}`, error));
    }
  }

  for (let meta of metadataById.values()) {
    // An app with no web page has no route to repair.
    if (meta.noWebAddress || routesPresent(meta, routes)) continue;
    try {
      await withAppLifecycle(meta.appId, async () => {
        const current = await readInstallMetadata(meta.appId);
        if (!current) return;
        meta = current;
        // Recheck at the write boundary: migration may start after enumeration.
        if (!await repairRouteForCurrentDomain(meta.domain, {
          pending: readReconfigureJournal,
          domain: async () => (await settingsService.getRaw()).domain,
          repair: () => recreateRoutes(meta),
        })) return;
        const verifiedRoutes = await getRoutes();
        if (!routesPresent(meta, verifiedRoutes)) {
          throw new Error('Caddy route did not persist after reconcile');
        }
        repaired.push(`caddy-route:${meta.appId}`);
      });
    } catch (error) {
      if (admissionExcluded(error)) continue;
      unresolved.push(failed(`caddy-route:${meta.appId}`, error));
    }
  }
}

/** Every web address of the app has its route: its own and its other ones (`routes:`). */
function routesPresent(meta: InstallMetadata, routes: Awaited<ReturnType<typeof getRoutes>>): boolean {
  const hostname = `${meta.subdomain}.${meta.domain}`;
  const present = new Set(routes.map((route) => route.hostname));
  return present.has(hostname) && routeHosts(meta).every((host) => present.has(host));
}

/** Write the missing routes of the app (its own, its other web addresses), each with the app's gate. */
async function recreateRoutes(meta: InstallMetadata): Promise<void> {
  if (!meta.subdomain || !meta.domain) throw new Error('install metadata lacks subdomain or domain');
  const primary = pickPrimaryContainer(meta.containers, meta.appId);
  const hostname = `${meta.subdomain}.${meta.domain}`;
  const { bindInstalledAdmission, admissionForwardAuth } = await import('@/lib/admission/lifecycle');
  await bindInstalledAdmission(meta);
  const forwardAuth = await admissionForwardAuth();
  const present = new Set((await getRoutes()).map((route) => route.hostname));

  if (!present.has(hostname)) {
    let upstream = primary.containerName;
    if (meta.usePerAppBridge) {
      upstream = await appContainerAddress(primary.containerName, meta.appId);
    }
    await addRoute({
      hostname, path: '/*', upstream, port: primary.port || 3000, forwardAuth, appId: meta.appId,
      ...(meta.provides?.some((provided) => provided.type === 'page') ? { pageFrame: { domain: meta.domain } } : {}),
    });
  }
  for (const route of meta.routes ?? []) {
    const host = routeHost(meta.subdomain, route.name, meta.domain);
    if (present.has(host)) continue;
    // Its hold on the address first (a rolled-back update may have let go of it): the gate admits by these rows.
    const { ensureAppAdmission } = await import('@/lib/admission/store');
    await ensureAppAdmission({ appId: meta.appId, routes: [{ host }], installed: true });
    await writeAppRoute({ appId: meta.appId, host, route, usePerAppBridge: meta.usePerAppBridge === true, forwardAuth },
      { addRoute, address: appContainerAddress });
  }
}

async function forwardAuthConfig(): Promise<{ upstreamDial: string; uri: string; copyHeaders: string[] }> {
  const identity = await getIdentityProviderConfig();
  return {
    upstreamDial: await resolveCaddyUpstreamDial(identity.containerName, identity.port),
    uri: '/forward-auth/caddy',
    copyHeaders: ['X-YouEye-Username', 'X-YouEye-Groups', 'X-YouEye-Email', 'X-YouEye-Name', 'X-YouEye-Uid'],
  };
}

/** The tag a retained (keep-data) root copy carries (admission/retained-runtime.ts). */
const RETAINED_SOURCE_TAG = 'user.youeye.retained_source';

/**
 * Kept data: the one check every forced and every delete-data removal refuses on, whatever its install record
 * says. An app whose data is kept (a keep-data removal started or finished: `retained.json`, or an admission policy
 * `retained`) or quarantined is never deleted this way; if either cannot be read, it refuses too. A keep-data removal
 * that stopped partway is finished with `--keep-data`; the data comes back by installing the app again (the owner's
 * adoption). Returns the refusal (`ownership:<id>:…`), or null.
 */
export async function keptDataRefusal(appId: string): Promise<string | null> {
  const kept = `ownership:${appId}:its data is kept (a removal with keep-data started or finished), and kept data is `
    + `never deleted this way. Finish that removal with youeye app remove ${appId} --keep-data, or install ${appId} `
    + 'again to take the data back';
  try {
    // An `adopted` record is a leftover of an adoption whose copy cleanup failed: its data now lives in the installed
    // app, so it is not kept data (the stale copies are left alone).
    const retained = await readRetainedInstallMetadata(appId);
    if (retained?.missingData) {
      const { incompleteDataMessage } = await import('./missing-data');
      return `ownership:${appId}:${incompleteDataMessage(appId, retained.missingData)}`;
    }
    if (retained && retained.retainedRoots?.state !== 'adopted') return kept;
  } catch {
    return `ownership:${appId}:its kept-data record could not be read; nothing was removed`;
  }
  try {
    const { getAdmissionPolicy } = await import('@/lib/admission/store');
    const policy = await getAdmissionPolicy(appId);
    if (policy?.state === 'retained') return kept;
    if (policy?.state === 'quarantined') return `ownership:${appId}:its data is quarantined; it is never deleted this way`;
  } catch {
    return `ownership:${appId}:its data ownership could not be read; nothing was removed`;
  }
  return null;
}

/**
 * Keep-data removal: why instance `name` must not be deleted now (null when its kept copy is verified: retained.json
 * ready, the ye-retained copy present, tagged, stopped and isolated). Anything that cannot be verified keeps it.
 */
export async function retainedCopyRefusal(metadata: InstallMetadata, name: string): Promise<string | null> {
  try {
    const { verifyPreviouslyRetainedRoot } = await import('@/lib/admission/retained-data');
    await verifyPreviouslyRetainedRoot(metadata, name);
    return null;
  } catch (error) {
    return `instance:${name}:kept: its retained copy is not verified (${describeErrorChainForLog(error)})`;
  }
}

/**
 * `--force` is for a broken or unfinished install only: still installing, a removal left pending, a recorded container
 * gone, or no install record (that case has its own refusals). Decided under the lifecycle lock (it used to
 * run in the route, before the lock). Returns the refusal for an intact app, or null.
 */
async function forceRefusedForIntactApp(appId: string): Promise<string | null> {
  const meta = await readInstallMetadata(appId).catch(() => null);
  if (!meta || meta.lifecycleState === 'installing' || meta.cleanupPending) return null;
  const listed = await incusRequest<string[]>('GET', '/1.0/instances');
  if (listed.type === 'error' || !Array.isArray(listed.metadata)) {
    return `ownership:${appId}:its instances could not be listed; nothing was removed`;
  }
  const present = new Set(listed.metadata.map((url) => url.split('/').pop()));
  if (meta.containers.some((container) => !present.has(container.containerName))) return null;
  return `ownership:${appId}:it is installed and intact; remove it without --force (youeye app remove ${appId})`;
}

/**
 * Why `--force` must not rebuild a map for `appId` (null when it may): kept data (`keptDataRefusal`), or an app that
 * is still listed as installed (it may be running).
 */
export async function forceWithoutRecordRefusal(appId: string): Promise<string | null> {
  const kept = await keptDataRefusal(appId);
  if (kept) return kept;
  if (await getInstalledApp(appId)) {
    return `ownership:${appId}:it is still listed as installed but has no install record; --force does not remove an `
      + 'app that may be running. Run youeye doctor';
  }
  return null;
}

/**
 * The recovery map of an app whose install record is gone, from Incus: the instances tagged with its app id and its
 * own volumes (`findAppOwnedVolumes`). Refused when they carry more than one installation id. The cleanup then
 * deletes instances only when tagged with that installation and volumes only after every instance is gone and none
 * is attached (`deleteAppStorage`).
 */
export async function leftoverRecoveryMap(appId: string): Promise<{ metadata: InstallMetadata } | { refused: string }> {
  const listed = await incusRequest<Array<{ name?: string; config?: Record<string, string> }>>('GET', '/1.0/instances?recursion=1');
  if (listed.type === 'error' || !Array.isArray(listed.metadata)) {
    return { refused: `ownership:${appId}:instances could not be listed to find its leftovers` };
  }
  // A retained (keep-data) root copy is never part of it: it carries the app's tags plus `retained_source`.
  const instances = listed.metadata.filter((instance) => instance.name && instance.config?.[APP_TAG] === appId
    && !instance.config?.[RETAINED_SOURCE_TAG]);
  let volumes: Awaited<ReturnType<typeof findAppOwnedVolumes>>;
  try {
    volumes = await findAppOwnedVolumes(appId);
  } catch (error) {
    return { refused: `ownership:${appId}:${describeErrorChainForLog(error)}` };
  }
  const installations = new Set([
    ...instances.map((instance) => instance.config?.[INSTALLATION_TAG]),
    ...volumes.map((volume) => volume.installationId),
  ].filter((id): id is string => Boolean(id)));
  if (installations.size > 1) {
    return { refused: `ownership:${appId}:its leftovers belong to different installations; nothing was removed` };
  }
  const metadata = {
    schema: 'youeye.install.v1',
    appId,
    installationId: [...installations][0],
    containers: instances.map((instance) => ({ name: instance.name!, containerName: instance.name!, type: 'oci' })),
    storageVolumes: volumes,
  } as unknown as InstallMetadata;
  return { metadata };
}

async function listInstances(): Promise<string[]> {
  return (await listInstanceRecords()).map((instance) => instance.name);
}

async function listInstanceRecords(): Promise<Array<{ name: string; config: Record<string, string>; lastStart: string }>> {
  const resp = await incusRequest<Array<{ name?: unknown; config?: Record<string, string> | null; last_used_at?: unknown }>>('GET', '/1.0/instances?recursion=1');
  return (resp.metadata ?? []).map((instance) => ({ name: String(instance.name ?? ''), config: instance.config ?? {},
    lastStart: typeof instance.last_used_at === 'string' ? instance.last_used_at : '' }))
    .filter((instance) => instance.name);
}

function normalizeContainers(containers: ContainerMeta[] | undefined, appId: string): string[] {
  if (!containers || containers.length === 0) return [`app-${appId}`];
  return containers
    .map((c) => c?.containerName || c?.name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
}

async function reconcileUIRegistration(meta: InstallMetadata, observed: ReadonlyMap<string, unknown> | null): Promise<boolean> {
  const alreadyRegistered = observed?.has(meta.appId) || await isAppRegisteredWithUI(meta.appId);
  if (alreadyRegistered) {
    // Refresh current gateway addressing/trust after CP/UI updates or recovery.
    // Existing registration does not prove that its connection projection is current.
    await pushConnectionsToUI(meta.appId, { required: true, observed: observed?.get(meta.appId) });
    return false;
  }

  await registerAppWithUI(meta);
  await pushConnectionsToUI(meta.appId, { required: true });

  const verified = await isAppRegisteredWithUI(meta.appId);
  if (!verified) {
    throw new Error('UI registration did not persist after reconcile');
  }
  return true;
}

async function listUIRegistrations(): Promise<Map<string, unknown>> {
  const result = await execCommand(
    POSTGRES_CONTAINER,
    ['/usr/local/bin/psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'youeye_ui', '-tAc',
      "SELECT COALESCE(json_agg(json_build_object('id', id, 'connections', connections)), '[]'::json)::text FROM apps"],
    { timeout: 10_000, wholeStdout: true },
  );
  if (result.exitCode !== 0) throw new Error('Failed to list YE-UI registrations');
  const rows: unknown = JSON.parse(result.stdout.trim());
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string')) throw new Error('Invalid YE-UI registration inventory');
  return new Map(rows.map(row => [row.id, row.connections]));
}

export async function isAppRegisteredWithUI(appId: string): Promise<boolean> {
  const escapedAppId = escapeSqlLiteral(appId);
  const result = await execCommand(
    POSTGRES_CONTAINER,
    ['/usr/local/bin/psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'youeye_ui', '-tAc', `SELECT 1 FROM apps WHERE id = '${escapedAppId}' LIMIT 1`],
    { timeout: 10_000 },
  );

  if (result.exitCode !== 0) {
    throw new Error('Failed to query YE-UI registration state');
  }

  return result.stdout.trim() === '1';
}

async function registerAppWithUI(meta: InstallMetadata): Promise<void> {
  const primary = pickPrimaryContainer(meta.containers, meta.appId);
  const uiIP = await getContainerIP(UI_CONTAINER);
  if (!uiIP) {
    throw new Error('YE-UI container IP is unavailable');
  }

  const bridgeToken = await readBridgeToken();
  const port = primary.port || 3000;
  const containerUrl = port
    ? `http://${primary.containerName}.${CONTAINER_DOMAIN}:${port}`
    : `http://${primary.containerName}.${CONTAINER_DOMAIN}`;

  const response = await fetch(`http://${uiIP}:3000/api/v1/apps/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-UI-Bridge-Token': bridgeToken,
    },
    body: JSON.stringify({
      id: meta.appId,
      name: meta.appId,
      container_url: containerUrl,
      subdomain: meta.subdomain,
      sso_entry_url: meta.ssoEntryUrl,
      manifest: { integration: meta.integration },
      // The bundle that installed it; never `new_install`: registering again never places the app anew.
      ...uiRegistrationExtras(meta),
    }),
  }).finally(forgetUIRegistrations);

  if (!response.ok) {
    throw new Error(`YE-UI register failed with HTTP ${response.status}`);
  }
  requestAppIconsSync({ registered: true });
}

async function deregisterAppFromUI(appId: string, keepData = false): Promise<void> {
  const uiIP = await getContainerIP(UI_CONTAINER);
  if (!uiIP) {
    throw new Error('YE-UI container IP is unavailable');
  }

  const bridgeToken = await readBridgeToken();
  const response = await fetch(`http://${uiIP}:3000/api/v1/apps/${appId}/unregister`, {
    method: 'DELETE',
    // Keep-data keeps the app's dashboard data, as the uninstaller's deregistration does.
    headers: { 'X-UI-Bridge-Token': bridgeToken, 'X-YouEye-Keep-Data': keepData ? 'true' : 'false' },
  }).finally(forgetUIRegistrations);

  if (!response.ok && response.status !== 404) {
    throw new Error(`YE-UI unregister failed with HTTP ${response.status}`);
  }
}

function pickPrimaryContainer(containers: ContainerMeta[] | undefined, appId: string): ContainerMeta {
  if (!containers || containers.length === 0) {
    return {
      name: `app-${appId}`,
      containerName: `app-${appId}`,
      type: 'oci',
      primary: true,
      port: 3000,
    };
  }

  return containers.find((container) => container.primary)
    ?? containers.find((container) => container.role === 'app')
    ?? containers[0];
}

async function readBridgeToken(): Promise<string> {
  for (const candidate of ['/etc/youeye/ui-bridge-token', '/var/lib/youeye/control/.bridge_token']) {
    try {
      const token = await readFile(candidate, 'utf-8');
      const trimmed = token.trim();
      if (trimmed.length > 0) return trimmed;
    } catch {
      // try next location
    }
  }

  const envToken = process.env.UI_BRIDGE_TOKEN?.trim();
  if (envToken) return envToken;
  throw new Error('UI bridge token is unavailable; refusing an unauthenticated UI request');
}

async function dropAppDatabase(databaseName: string, databaseUser: string): Promise<void> {
  const identifierPattern = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
  if (!identifierPattern.test(databaseName) || !identifierPattern.test(databaseUser)) {
    throw new Error('Invalid shared database recovery identifiers');
  }
  const database = `"${databaseName}"`;
  const role = `"${databaseUser}"`;
  // FORCE ends open sessions under the drop's lock; no reconnect can slip in between.
  const drop = await execCommand(
    POSTGRES_CONTAINER,
    ['/usr/local/bin/psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, '-c', `DROP ROLE IF EXISTS ${role}`],
    { timeout: 15_000 },
  );
  if (drop.exitCode !== 0) throw new Error('could not drop app database and role');
  const verify = await execCommand(
    POSTGRES_CONTAINER,
    [
      '/usr/local/bin/psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'postgres', '-tAc',
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_database WHERE datname='${escapeSqlLiteral(databaseName)}') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${escapeSqlLiteral(databaseUser)}') THEN 1 ELSE 0 END`,
    ],
    { timeout: 10_000 },
  );
  if (verify.exitCode !== 0 || verify.stdout.trim() === '1') {
    throw new Error('shared database recovery resources remain after cleanup');
  }
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}
