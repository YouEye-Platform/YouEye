/**
 * App uninstaller for the Market. It decides only from the app's install.json (and acts only
 * on the exact resources recorded there): containers by exact name and only when tagged with
 * the installation id, routes by exact hostname/upstream, the app's own database and role,
 * volumes by ownership tags, the generated CA directory and the app's secrets.
 * A failed deletion keeps install.json with `cleanupPending: true`; the next uninstall retries.
 */

import { describeErrorChainForLog, forgetInstallOperation } from './install-tracker';
import { execCommand } from '../incus/server';
import { containerExists } from '../infrastructure/oci-deployer';
import { getRoutes, removeRoute } from '../caddy/client';
import { readInstallMetadata, saveInstallMetadata, removeInstallMetadata, removeInstallMetadataRecord } from './metadata';
import { getInstalledApp, removeInstalledApp } from './installed-apps';
import { removeForwardAuth, removeOAuthClient } from '@/lib/identity/provider';
import { cleanupAppByScan, clearInstallBlock, isAppRegisteredWithUI, keptDataRefusal } from './reconciler';
import { incompleteDataMessage, type MissingAppData } from './missing-data';
import type { StorageVolumeMeta, UninstallVerification } from './types';
import {
  deleteAppNetwork,
  getAppNetworkLease,
  keepAskedSince,
  keptDuringRemoval,
  markAppNetworkCleanupPending,
  noteKeepRecorded,
  recordRemovalMode,
  removalStage,
  removeCaddyFromAppNetwork,
  removeSystemProxyDevices,
  withAppNetworkOperationLock,
  withRemovalRequest,
} from '../incus/app-network';
import { archivePointerManagedAppIfPresent, readPointerManagedApp } from '@/lib/pointer/managed-apps';
import { deleteAllAppSecrets, readAppSecret } from '@/lib/infrastructure/secrets';
import { removeCaddyTrustBundle } from './caddy-ca';
import { deleteOwnedInstance } from './instance-ownership';
import { routeHosts } from './app-routes';
import { assertRestoredManagedAI, type RestoredManagedAI } from './restored-managed-ai';
import { deleteAppStorage, verifyAppStorageRemoval } from './storage';
import { forgetAppLifecycleLock, withAppInventory, withAppLifecycle } from './update-admission';
import { revokeAppCredential } from '../apps/service-credential-bridge';
import { quiesceAppCredentialRuntime } from '../apps/service-credential-probe';
import { requestImagePrune } from '../incus/image-prune-trigger';
import { forgetUIRegistrations } from './ui-registrations-cache';

const POSTGRES_CONTAINER = 'youeye-postgres';

// ─── Unified Uninstall ────────────────────────────────────

/**
 * Fully uninstall any app (Market-installed or native):
 * 0. Undo its connections while it still runs (the connect files' `remove:` steps, both ways; a failure is
 *    logged and reported in `warnings`, never blocks), then stop its containers (credential revocation comes
 *    before any deletion)
 * 1. Delete its connections (their `remove:` steps already ran), then delete its containers (exact recorded
 *    names, installation-tagged only)
 * 2. Remove Caddy routes (exact hostname / upstream)
 * 3. Clean up SSO (identity provider + application)
 * 4. Remove Pi-Hole DNS entries
 * 5. Remove the generated CA directory
 * 6. Delete data (unless keepData): the app's database and role, its volumes and its secrets
 * 7. Remove install metadata (kept with cleanupPending when anything failed)
 * 8. Post-uninstall verification
 */
/**
 * `errors`: what failed to clean up (the uninstall is not complete). `warnings`: what did not stop it, such as a
 * connection whose `remove:` steps failed. `connectionsLeft`: the apps that may still list this one (one entry per
 * app; no `appId` when the connections could not be read), shown after the uninstall.
 */
export interface UninstallResult {
  success: boolean;
  errors: string[];
  warnings: string[];
  connectionsLeft: { appId?: string; name?: string }[];
  verification: UninstallVerification;
  /** A keep request came in while this delete-data removal ran: it left what it had not deleted yet. */
  keptForKeepRequest?: true;
  missingData?: MissingAppData;
  message?: string;
}

/** A cleanup or verification step failed: the result keeps the fixed message, the journal gets the cause chain. */
function cleanupFailure(appId: string, message: string, error: unknown): string {
  console.error(`[Market] Uninstall of ${appId}: ${message}: ${describeErrorChainForLog(error)}`);
  return message;
}

export async function uninstallApp(
  appId: string,
  options: UninstallOptions = {}
): Promise<UninstallResult> {
  // A keep-data request records its mode before it waits for the locks: even when it is refused (the app is busy),
  // the reconcile pass must not finish an earlier attempt as delete-data. A delete-data request records its mode only
  // once admitted, under the lock (uninstallAppLocked). While the request runs or waits, the pass leaves the removal
  // to it (withRemovalRequest). A keep refused busy tells whether it was recorded.
  // The request's time is taken before it waits for the locks (up to 30 s): a keep asked after this request, even while
  // it still waits, is newer than it and stops its data steps.
  const requestedAt = Date.now();
  return withRemovalRequest(appId, async () => {
    const keep = (options.keepData ?? true) && !options.preserveAdmission;
    const recorded = keep ? await recordRemovalMode(appId, true).catch(() => false) : undefined;
    try {
      const run = (options: UninstallOptions) =>
        withAppNetworkOperationLock(appId, 'remove', () => uninstallAppLocked(appId, options, requestedAt));
      // Record the keep above, before even the recovery executor waits for the inventory.
      const result = options.recoveryId
        ? await (await import('./update-removal')).removeAfterFailedRecovery(appId, options.recoveryId,
          recovery => run({ ...options, recovery }))
        : await withAppInventory(() => withAppLifecycle(appId, () => run(options)));
      if (result.success && result.verification.dataRemoved === true && !options.preserveAdmission) {
        forgetRemovedAppState(appId);
      }
      // "Off" under Open with was a choice about this install: installing the app again offers it again. A restore, which
      // removes the app to put its backup in place, keeps the choice.
      if (result.success && !options.keepVault && !options.preserveAdmission) {
        await import('@/lib/drive/service').then(({ forgetOpenWith }) => forgetOpenWith(appId))
          .catch((error: Error) => console.warn(`[Market] Removal of ${appId}: Drive's setting for it stays: ${error.message}`));
      }
      // Drive's Apps page and the folders it mounts follow at once, not at its next pass.
      void import('@/lib/drive/keeper').then(({ requestDriveReconcile }) => requestDriveReconcile()).catch(() => undefined);
      return result;
    } catch (error) {
      if (recorded !== undefined) noteKeepRecorded(error, recorded);
      throw error;
    }
  });
}

/**
 * A removal with its data, verified, leaves nothing of the app in the Control Panel's state: its finished install
 * record (`networks/operations/<id>.json`) and its lifecycle lock file (`executors/app-<id>.lock`, deleted only once
 * the removal released it). Neither is needed by a reinstall, which makes them again; a failure is only logged.
 *
 * The service credential record (`state/app-service-credentials/<id>/`) stays on purpose: the removal revoked it (no
 * secret is left in it), and it carries the revision the dashboard's verifier holds for this app. A reinstall
 * continues from it (`prepareReinstall`); without it the reinstall's first publication would be refused, and a core
 * restore relies on it to fence the dashboard's copy (`fenceAbsentAppCredential`).
 */
function forgetRemovedAppState(appId: string): void {
  try { forgetInstallOperation(appId); } catch (error) {
    console.warn(`[Market] Removal of ${appId}: its install record stays: ${describeErrorChainForLog(error)}`);
  }
  try { forgetAppLifecycleLock(appId); } catch (error) {
    console.warn(`[Market] Removal of ${appId}: its lifecycle lock file stays: ${describeErrorChainForLog(error)}`);
  }
}

type UninstallOptions = {
  recoveryId?: string;
  recovery?: import('./update-removal').RemovalRecovery;
  keepData?: boolean;
  preserveAdmission?: boolean;
  /** Internal paired restore only, validated before any runtime deletion. */
  preserveManagedAI?: RestoredManagedAI;
  /** An app restore clears the app and puts it back: each person's key for it (the vault) stays. */
  keepVault?: boolean;
};

/**
 * Once the connections' `remove:` steps ran, an uninstall that does not complete (it throws, e.g. the credential
 * revocation fails, or it returns with errors) leaves the app installed with connections recorded active whose
 * wiring was undone: mark them for re-wiring, so the app's next start wires them again.
 */
async function uninstallAppLocked(appId: string, options: UninstallOptions, requestedAt: number): Promise<UninstallResult> {
  const progress = { unwired: false };
  let result: UninstallResult;
  try {
    result = await uninstallAppSteps(appId, options, progress, requestedAt);
  } catch (error) {
    if (progress.unwired) await markForRewire(appId);
    throw error;
  }
  if (progress.unwired && !result.success) await markForRewire(appId);
  // Its image may have no user now (a copy kept with the data still uses it). The pruning runs once the removal has
  // let go of the app.
  if (result.success && !options.preserveAdmission) requestImagePrune(`the removal of ${appId}`);
  // Nothing of the app is left: an earlier failed or interrupted install no longer blocks the next one.
  if (result.success && !options.preserveAdmission) await clearInstallBlock(appId);
  // Pi-hole's host records lose the app's names (box-names-dns.ts): best effort, the health pass does it too.
  if (result.success) {
    await import('../apps/box-names-dns').then((dns) => dns.refreshBoxHostRecords(`the removal of ${appId}`)).catch(() => undefined);
  }
  return result;
}

async function markForRewire(appId: string): Promise<void> {
  try {
    const { markConnectionsForRewire } = await import('../bridges/manager');
    await markConnectionsForRewire(appId);
  } catch (error) {
    console.error(`[Market] Uninstall of ${appId}: its connections could not be marked for re-wiring: ${describeErrorChainForLog(error)}`);
  }
}

async function uninstallAppSteps(
  appId: string,
  options: UninstallOptions,
  progress: { unwired: boolean },
  requestedAt: number,
): Promise<UninstallResult> {
  // Revocation must be acknowledged before deleting runtime/registration.
  // Failure keeps the operation recoverable under the app lifecycle lock.
  // A keep asked after this request was made (lock-free, while it waited or runs) stops the container and data steps
  // below.
  const startedAt = requestedAt;
  const warnings: string[] = [];
  const connectionsLeft: UninstallResult['connectionsLeft'] = [];
  const outcome = (missingData?: MissingAppData) => missingData
    ? { missingData, message: `${appId} removed. ${incompleteDataMessage(appId, missingData)}` } : {};
  const proof = options.recovery?.verified;
  if (proof) {
    // All effects except retiring the record were already checked. Never
    // substitute the retry's mode for the one that actually completed.
    return { success: true, ...outcome(proof.missingData),
      ...(!proof.keepData && options.keepData !== false ? { message: `${appId} removed. Deletion was already confirmed. Restore an earlier backup to recover its data.` } : {}),
      errors: [], warnings, connectionsLeft, verification: {
      containerRemoved: true, networkRemoved: true, leaseReleased: true, caddyRouteRemoved: true,
      identityClientRemoved: true, dnsRemoved: true, databaseDropped: proof.droppedDb ? true : null,
      dataRemoved: proof.keepData ? null : true, warnings: [],
    } };
  }
  let missingData: MissingAppData | undefined;
  let databaseExists = false;
  let roleExists = false;
  let missingRoots: Map<string, string> | undefined;
  const metadata = await readInstallMetadata(appId);
  if (options.recovery && !metadata) throw new Error('Cannot verify the interrupted removal without its installation record');
  const aiExternalInstallationId = metadata?.aiConnection?.externalInstallationId
    || metadata?.aiConnectionPending?.externalInstallationId;
  if (options.preserveManagedAI && aiExternalInstallationId) {
    if (!options.preserveAdmission || options.keepData !== false
      || aiExternalInstallationId !== options.preserveManagedAI.externalInstallationId) {
      throw new Error('Cannot replace a different managed AI installation during restore');
    }
    assertRestoredManagedAI(appId, options.preserveManagedAI,
      await readPointerManagedApp(aiExternalInstallationId), await readAppSecret(appId, 'pointer_api_key'));
  }
  const keepData = options.keepData ?? true;
  // A keep request records keep again first thing once admitted: the one before the locks found nothing to record on
  // when a first attempt was still running (its lease active), and that attempt's failure wrote delete-data.
  // A delete-data request records only after the kept-data refusal below.
  // An unreadable IPAM store does not stop a keep-data removal: nothing below deletes data.
  if (keepData && !options.preserveAdmission) {
    await recordRemovalMode(appId, true).catch((error) => {
      console.error(`[Market] Uninstall of ${appId}: its keep-data mode could not be recorded on its network lease: `
        + describeErrorChainForLog(error));
    });
  }
  // Delete-data removes the shared-Postgres database and role only when this installation
  // created them (a database it found, or one another installation made, is never dropped).
  const dropDb = !keepData && metadata?.databaseMode === 'shared' && metadata.sharedDatabaseCreated === true;
  if (metadata) {
    // Every check that can refuse runs before anything changes: a refused uninstall leaves the app running, enabled
    // and with a valid credential.
    // Delete-data never runs on kept data: a keep-data removal that started (a retained policy, retained.json)
    // is finished with --keep-data. A restore replacing the app owns its data and is not refused here. First, so a
    // refused delete-data request changes nothing, not even the recorded mode.
    if (!keepData && !options.preserveAdmission) {
      const kept = await keptDataRefusal(appId);
      if (kept) throw new Error(kept.replace(/^ownership:[^:]+:/, `${appId}: `));
    }
    // This attempt's mode goes on a lease an earlier attempt left pending, before the other checks: even a request
    // refused below (a keep-data retry whose containers are gone) is the user's latest, so the reconcile pass never
    // finishes the removal in an earlier attempt's mode (seen live). An active lease is not touched.
    // A keep asked after this request started stays (`since`): the data steps then skip.
    if (!keepData || options.preserveAdmission) await recordRemovalMode(appId, keepData, { since: startedAt });
    const { verifyAdmissionCleanup } = await import('@/lib/admission/lifecycle');
    if (metadata.removalRoots && metadata.removalRoots.operationId !== options.recovery?.id) {
      throw new Error('Removal roots belong to another update');
    }
    if (options.recovery) {
      if (!metadata.installationId) throw new Error('Missing recovery installation identity');
      missingRoots = await options.recovery.missingRoots(metadata.installationId);
    }
    await verifyAdmissionCleanup(metadata, keepData, options.preserveAdmission === true, missingRoots);
    if (options.recovery || keepData) {
      const { inspectRemovalInventory } = await import('./removal-inventory');
      const missing = await inspectRemovalInventory(metadata);
      databaseExists = !missing?.database;
      roleExists = !missing?.role;
      if (keepData) missingData = missing;
    }
    if (keepData && dropDb) throw new Error('Keep-data uninstall cannot drop the app database');
    // A refusal above leaves recovery available. Once unwiring or revocation starts
    // a later executor may only finish removal, never restart the app.
    options.recovery?.begin(metadata.databaseMode);
    // The connect files' `remove:` steps call the other app with both apps' secrets and addresses: they run now,
    // while this app still runs and before anything is deleted (both ways: this app as the consumer, and as the app
    // another one connects to). A failure never blocks the uninstall; it is logged and reported in `warnings`.
    // A restore replacing the app (preserveAdmission) runs none: it puts the same connections back once the app is
    // reinstalled, and the other app's settings stay as they are (its integration of this app is not
    // deleted and made again).
    const { unwireAppConnections } = await import('../bridges/manager');
    progress.unwired = !options.preserveAdmission;
    for (const leftover of options.preserveAdmission ? [] : await unwireAppConnections(appId)) {
      warnings.push(leftover.message);
      if (!connectionsLeft.some((left) => left.appId === leftover.appId)) {
        connectionsLeft.push(leftover.appId ? { appId: leftover.appId, name: leftover.name } : {});
      }
    }
    if (options.recovery) metadata.cleanupPending = true;
    metadata.serviceCredentialState = 'pending';
    metadata.enabled = false;
    metadata.desiredState = 'stopped';
    await saveInstallMetadata(metadata);
    const existing: string[] = [];
    for (const container of metadata.containers) {
      if (await containerExists(container.containerName)) existing.push(container.containerName);
    }
    if (existing.length > 0) await quiesceAppCredentialRuntime(existing, metadata.containers);
  }
  await revokeAppCredential(appId);
  if (!metadata) {
    const scanned = await cleanupAppByScan(appId, {
      keepData: options.keepData ?? true,
    });
    const verification = await verifyUninstall(
      appId,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      false,
      options.keepData ?? true,
    );
    const success = scanned.unresolved.length === 0
      && verification.networkRemoved
      && verification.leaseReleased;
    return {
      success,
      // What an install left without its record goes with --force (it removes what carries the app's tags).
      errors: success ? [] : [`No install record for ${appId}; remove what is left of it with: youeye app remove ${appId} --force`,
        ...scanned.unresolved],
      warnings,
      connectionsLeft,
      verification,
    };
  }

  const errors: string[] = [];
  if (options.recovery) {
    if (metadata.databaseMode === 'own' || metadata.databaseMode === 'shared') {
      if (metadata.jobContainers?.length) {
        const { deleteLeftoverJobs } = await import('./app-jobs');
        await deleteLeftoverJobs({ appId, installationId: metadata.installationId! });
      }
      // Both checks run under the lifecycle lock, with the app now stopped.
      // A failed rollback may have left an empty database or none at all.
      if (metadata.databaseMode === 'shared') {
        await options.recovery.prepareDatabase(keepData || !dropDb, databaseExists, roleExists);
      } else {
        await options.recovery.prepareMove(metadata, keepData, missingRoots!);
      }
      if (keepData) {
        const { inspectRemovalInventory } = await import('./removal-inventory');
        missingData = await inspectRemovalInventory(metadata);
      }
    }
    // No copied root may carry failed update maintenance tags into a reinstall.
    const { clearRecoveryLabels } = await import('./update-provider');
    await clearRecoveryLabels(options.recovery.id, metadata.containers.map(c => c.containerName));
    if (!keepData) {
      const { stageRemovalRoots } = await import('@/lib/admission/retained-data');
      await stageRemovalRoots(metadata, options.recovery.id, missingRoots);
    }
  }
  if (keepData) {
    const { retainAdmissionOnUninstall } = await import('@/lib/admission/lifecycle');
    const { retainAppRoots } = await import('@/lib/admission/retained-data');
    // Close authoritative admission before stopping/copying. The durable map
    // and isolated copy readback must succeed before any original is deleted.
    await retainAdmissionOnUninstall(appId, true);
    // Preserve the full pending declaration for retries. The retained record
    // names only survivors, including aliases only when their source survived.
    await retainAppRoots(missingData ? { ...metadata, missingData,
      storageVolumes: metadata.storageVolumes?.filter(volume => !missingData.volumes.includes(volume.name)),
    } : metadata, missingRoots);
  }

  if (aiExternalInstallationId && !options.preserveManagedAI) {
    try {
      const archived = await archivePointerManagedAppIfPresent(aiExternalInstallationId);
      if (!archived.archived || !archived.credentialsRevoked) {
        throw new Error('Pointer did not confirm credential revocation');
      }
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Pointer AI connection cleanup or verification failed', error));
    }
  }

  const containers = metadata.containers;
  const containerNames = containers.map((c) => c.containerName);
  const owner = metadata.installationId ? { appId, installationId: metadata.installationId } : undefined;

  // 0. Stop the app's Docker API stand-in (manifest `exec:`) and the commands it runs, before the containers go.
  if (metadata.execSidecars?.length) {
    try {
      const { removeAppExec } = await import('./app-exec');
      await removeAppExec(appId);
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Docker API stand-in cleanup failed', error));
    }
  }

  // 1. Delete the app's connections before its containers: this removes the scoped secondary NIC
  // grants, which must go before the target primary bridge can be deleted. Their `remove:` steps
  // already ran at the start, before the app was stopped, so they are not run again.
  try {
    const { getBridgesForApp, deleteBridge } = await import('../bridges/manager');
    const bridges = await getBridgesForApp(appId);
    for (const bridge of bridges) {
      await deleteBridge(bridge.id, { unwired: true });
    }
    if ((await getBridgesForApp(appId)).length > 0) throw new Error('integration records remain');
  } catch (error) {
    errors.push(cleanupFailure(appId, 'Explicit integration cleanup or verification failed', error));
  }
  try {
    const { forgetSuggestionsForApp } = await import('../bridges/suggestions');
    await forgetSuggestionsForApp(appId);
  } catch (error) {
    console.warn(`[Market] Connection suggestions for ${appId} could not be cleared: ${describeErrorChainForLog(error)}`);
  }

  // A keep asked while this removal ran (`youeye app remove --keep-data`, answered busy) is the user's latest: the
  // container step and each data step check it right before they start and leave what they would delete (the
  // containers hold the app's root data, which a keep-data removal copies). The removal stays pending with keep-data;
  // `youeye app remove <id> --keep-data` finishes it. A restore replacing the app owns its data and is not
  // stopped.
  let keptMidway = false;
  const keepCameIn = async (): Promise<boolean> => {
    if (keptMidway) return true;
    if (keepData || options.preserveAdmission || !await keepAskedSince(appId, startedAt)) return false;
    keptMidway = true;
    errors.push(cleanupFailure(appId, 'A keep request stopped further deletion. Retry removal to keep what remains.',
      new Error(keptDuringRemoval(appId))));
    return true;
  };

  // 1b. Stop and delete the recorded containers, only when tagged with this installation. deleteOwnedInstance waits
  // for each delete's real outcome; the data below goes only once every container is confirmed gone.
  let containersGone = true;
  if (await keepCameIn()) containersGone = false;
  // Keep the update's checkpoints until the isolated retained copies have been verified.
  if (containersGone) {
    await options.recovery?.releaseCheckpoints(!keepData
      ? { roots: missingRoots!, keep: keepCameIn } : undefined);
  }
  for (const c of containersGone ? containers : []) {
    if (options.recovery && await keepCameIn()) { containersGone = false; break; }
    try {
      await deleteOwnedInstance(c.containerName, owner);
    } catch (error) {
      containersGone = false;
      errors.push(cleanupFailure(appId, `Container ${c.containerName} cleanup or verification failed`, error));
    }
  }
  // A job's container left by a run a Control Panel restart cut (app-jobs.ts): found by its tag, like the app's own.
  if (containersGone && metadata.jobContainers?.length && owner) {
    try {
      const { deleteLeftoverJobs } = await import('./app-jobs');
      await deleteLeftoverJobs(owner);
    } catch (error) {
      containersGone = false;
      errors.push(cleanupFailure(appId, 'Job container cleanup or verification failed', error));
    }
  }

  // 1c. Remove Control-owned proxy and Caddy attachments. Retain the bridge
  // and lease as the durable cleanup owner until every later step succeeds. Not when a keep came in before the
  // containers: they stay attached (their ACLs are in use), and the keep-data finish does this.
  if (!keptMidway) {
    try {
      await removeSystemProxyDevices(appId);
      await removeCaddyFromAppNetwork(appId);
    } catch (error) {
      errors.push(cleanupFailure(appId, 'App network attachment cleanup or verification failed', error));
    }
  }

  // 2. Remove Caddy routes (the app's own host and its other web addresses, `routes:`)
  let caddyRemoved = false;
  if (metadata.subdomain && metadata.domain) {
    try {
      const hostname = `${metadata.subdomain}.${metadata.domain}`;
      const hostnames = new Set([hostname, ...routeHosts(metadata)]);
      const routes = await getRoutes();
      for (const route of routes) {
        if (route.hostname && hostnames.has(route.hostname)) {
          await removeRoute(route.id);
          caddyRemoved = true;
        }
      }
      if (!caddyRemoved) {
        // Also check by upstream container name
        for (const c of containers) {
          for (const route of routes) {
            if (route.upstream === c.containerName) {
              await removeRoute(route.id);
              caddyRemoved = true;
            }
          }
        }
      }
      if (!caddyRemoved) caddyRemoved = true; // No route found = already clean

      const remaining = await getRoutes();
      if (remaining.some((route) => (route.hostname && hostnames.has(route.hostname))
        || containers.some((container) => route.upstream === container.containerName))) {
        throw new Error('one or more app routes remain');
      }
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Caddy route cleanup or verification failed', error));
    }
  }

  // 3. Remove identity SSO app (OAuth2 + forward-auth proxy)
  const ssoClientId = metadata.ssoClientId || metadata.ssoSlug;
  if (ssoClientId) {
    try {
      await removeOAuthClient(ssoClientId);
      const { getClient } = await import('@/lib/identity/store');
      if (await getClient(ssoClientId)) throw new Error('identity client remains');
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Identity OAuth client cleanup or verification failed', error));
    }
  }

  if (metadata.forwardAuthEnabled && metadata.subdomain && metadata.domain) {
    try {
      await removeForwardAuth({ hostname: `${metadata.subdomain}.${metadata.domain}` });
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Identity forward-auth cleanup failed', error));
    }
  }

  // 4. Remove Pi-Hole DNS entries for app subdomain
  if (metadata.subdomain && metadata.domain) {
    try {
      await removePiholeDNSForApp(metadata.subdomain, metadata.domain);
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Pi-Hole DNS cleanup or verification failed', error));
    }
  }

  // 5. The generated CA directory holds no app data and is regenerated on install; a leftover
  // copy would block the next install's preflight.
  try {
    await removeCaddyTrustBundle(appId);
  } catch (error) {
    errors.push(cleanupFailure(appId, 'Generated CA directory cleanup failed', error));
  }

  // 5b. Drop the app's own shared database and role (delete-data only), like the volumes only once every container
  // is confirmed gone.
  if (dropDb && !containersGone && !keptMidway) {
    errors.push(cleanupFailure(appId, 'Shared database cleanup or verification failed',
      new Error('its database is kept until its containers are gone; remove it again to finish')));
  } else if (dropDb && !await keepCameIn()) {
    try {
      await dropSharedPostgresDatabase(
        metadata.databaseName || appId,
        metadata.databaseUser || appId, keepCameIn,
        options.recovery && { exists: databaseExists, beforeDrop: options.recovery.beforeDrop },
      );
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Shared database cleanup or verification failed', error));
    }
  }

  // 6. Remove volume data and secrets if not keeping
  if (!keepData && !await keepCameIn()) {
    try {
      if (!containersGone) throw new Error('its data is kept until its containers are gone; remove it again to finish');
      await deleteAppStorage(metadata.storageVolumes ?? [], { keep: keepCameIn });
      // The secrets go with the data, never before it: kept data with new secrets would not match.
      try {
        // For a journalled delete the final directory removal takes secrets
        // and inputs only after the outcome is durable. A retry can still keep them.
        if (!await keepCameIn() && !options.recovery) await deleteAllAppSecrets(appId, { keepVault: options.keepVault === true });
      } catch (error) {
        errors.push(cleanupFailure(appId, 'App secrets cleanup failed', error));
      }
    } catch (error) {
      errors.push(cleanupFailure(appId, 'App data cleanup or verification failed', error));
    }
    // Stale copies of an earlier adoption go too, before the app directory (with their record) is removed. One that
    // cannot be deleted is left on disk and named in a warning; it never blocks the removal.
    try {
      const { cleanupAdoptedRetainedCopies } = await import('@/lib/admission/retained-data');
      const left: string[] = [];
      if (!await keepCameIn()) await cleanupAdoptedRetainedCopies(appId, { left });
      for (const name of left) warnings.push(`A stale copy of kept data (${name}) could not be removed; delete it by hand`);
    } catch (error) {
      errors.push(cleanupFailure(appId, 'Stale kept-data copy cleanup failed', error));
    }
  }

  await keepCameIn();
  // 7. Remove from installed_apps so cleanup_pending is never presented as a
  // successful install. Install metadata remains the exact recovery map until
  // all cleanup postconditions pass.
  try {
    await removeInstalledApp(appId);
    if (await getInstalledApp(appId)) throw new Error('installed-app record remains');
  } catch (error) {
    errors.push(cleanupFailure(appId, 'Installed-app state cleanup or verification failed', error));
  }

  // 7b. Deregister from YE-UI dashboard (remove from app drawer)
  try {
    // A keep that came in midway keeps the dashboard data too.
    await deregisterAppFromUI(appId, keepData || options.preserveAdmission === true || keptMidway);
    if (await isAppRegisteredWithUI(appId)) throw new Error('UI registration remains');
  } catch (error) {
    errors.push(cleanupFailure(appId, 'Dashboard registration cleanup or verification failed', error));
  }

  await keepCameIn();
  // 8. Delete and release the primary network only after every dependency is
  // absent. Any earlier failure deliberately retains cleanup_pending ownership.
  if (errors.length === 0) {
    try {
      await deleteAppNetwork(appId);
    } catch (error) {
      errors.push(cleanupFailure(appId, 'App network cleanup or verification failed', error));
      // A failed network delete leaves the lease pending under its own stage: put the requested mode back.
      await markAppNetworkCleanupPending(appId, removalStage('uninstall', keepData), error).catch(() => undefined);
    }
  } else {
    // The requested mode goes with the lease, so the reconcile pass (or Health's Fix) finishes it as asked.
    await markAppNetworkCleanupPending(appId, removalStage('uninstall', keepData), errors.join('; ')).catch((error) => {
      errors.push(cleanupFailure(appId, 'Failed to persist cleanup_pending lease', error));
    });
  }

  if (options.recovery) await keepCameIn();
  // 9. Metadata is removed only after the network lease has been released.
  if (errors.length === 0) {
    try {
      // Keep the ownership fence until deletion is committed in the receipt.
      if (!options.preserveAdmission && !options.recovery) {
        const { retainAdmissionOnUninstall } = await import('@/lib/admission/lifecycle');
        await retainAdmissionOnUninstall(appId, keepData);
      }
      if (!options.recovery) {
        if (keepData) await removeInstallMetadataRecord(appId);
        else await removeInstallMetadata(appId);
      }
    } catch (error) {
      errors.push('Install metadata cleanup or verification failed');
      await markAppNetworkCleanupPending(appId, removalStage('uninstall-metadata', keepData), error).catch(() => undefined);
    }
  }
  // Links: the app's own go without running anything; another app's link to it runs its remove: steps (stored values).
  void import('@/lib/bridges/link-manager')
    .then(({ requestLinkReconcile }) => requestLinkReconcile())
    .catch((error) => console.warn(`[links] Links could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`));
  // Apps that serve AI models: their provider in YouEye AI follows (in the background; never waits for Pointer).
  void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(appId)).catch(() => undefined);

  // 10. Post-uninstall verification
  const verification = await verifyUninstall(
    appId,
    containerNames,
    metadata.subdomain,
    metadata.domain,
    ssoClientId,
    metadata.databaseName || appId,
    metadata.storageVolumes ?? [],
    dropDb,
    keepData
  );

  if (!verification.containerRemoved
    || !verification.networkRemoved
    || !verification.leaseReleased
    || !verification.caddyRouteRemoved
    || !verification.identityClientRemoved
    || !verification.dnsRemoved
    || verification.databaseDropped === false
    || verification.dataRemoved === false
    || verification.warnings.length > 0) {
    errors.push(`Post-uninstall verification failed: ${verification.warnings.join('; ') || 'one or more cleanup postconditions are false'}`);
  }
  // The proof commits deletion of staged roots and secrets on restart.
  // Do not cross this boundary on a superseded request.
  if (options.recovery) await keepCameIn();
  if (errors.length > 0) await markCleanupPending(appId, errors);
  else options.recovery?.verify({ installationId: metadata.installationId!, keepData, droppedDb: dropDb, ...(missingData ? { missingData } : {}) });

  return {
    success: errors.length === 0,
    errors,
    warnings,
    connectionsLeft,
    verification,
    ...(errors.length ? {} : outcome(missingData)),
    ...(keptMidway ? { keptForKeepRequest: true as const } : {}),
  };
}

/**
 * Keep install.json as the recovery map with `cleanupPending: true` so the next uninstall or
 * cleanup retries exactly the recorded resources.
 */
async function markCleanupPending(appId: string, errors: string[]): Promise<void> {
  try {
    const current = await readInstallMetadata(appId);
    if (!current || current.cleanupPending) return;
    current.cleanupPending = true;
    await saveInstallMetadata(current);
  } catch (error) {
    errors.push(cleanupFailure(appId, 'Failed to persist cleanup_pending on install metadata', error));
  }
}

// ─── Dashboard Deregistration ────────────────────────────

export async function deregisterAppFromUI(appId: string, keepData = false): Promise<void> {
  const { getContainerIP } = await import('../incus/container-ip');
  const uiIP = await getContainerIP('youeye-ui');
  if (!uiIP) throw new Error('YE-UI container IP is unavailable');

  let bridgeToken: string | null = null;
  try {
    const { readFileSync } = await import('fs');
    bridgeToken = readFileSync('/etc/youeye/ui-bridge-token', 'utf-8').trim();
  } catch {
    bridgeToken = process.env.UI_BRIDGE_TOKEN?.trim() ?? null;
  }

  if (!bridgeToken) throw new Error('UI bridge token is unavailable');

  const response = await fetch(`http://${uiIP}:3000/api/v1/apps/${appId}/unregister`, {
    method: 'DELETE',
    headers: { 'X-UI-Bridge-Token': bridgeToken, 'X-YouEye-Keep-Data': keepData ? 'true' : 'false' },
  }).finally(forgetUIRegistrations);
  if (!response.ok && response.status !== 404) {
    throw new Error(`YE-UI unregister failed with HTTP ${response.status}`);
  }
}

// ─── Pi-Hole DNS Cleanup ──────────────────────────────────

/**
 * Remove Pi-Hole CNAME records that point to an app subdomain.
 * Apps typically have a CNAME: subdomain.domain → control-panel container IP.
 */
async function removePiholeDNSForApp(subdomain: string, domain: string): Promise<void> {
  const { getCNAMERecords, removeCNAMERecord, getDNSRecords, removeDNSRecord } = await import('../apps/pihole-api');

    // Remove CNAME records matching the app subdomain
    const hostname = `${subdomain}.${domain}`;
    const cnameRecords = await getCNAMERecords();
    for (const record of cnameRecords) {
      if (record.domain === hostname) {
        await removeCNAMERecord(record.domain, record.target);
      }
    }

    // Remove A records matching the app subdomain
    const dnsRecords = await getDNSRecords();
    for (const record of dnsRecords) {
      if (record.domain === hostname) {
        await removeDNSRecord(record.ip, record.domain);
      }
    }
    const [remainingCNAMEs, remainingRecords] = await Promise.all([getCNAMERecords(), getDNSRecords()]);
    if (remainingCNAMEs.some((record) => record.domain === hostname)
      || remainingRecords.some((record) => record.domain === hostname)) {
      throw new Error('app DNS records remain after cleanup');
    }
}

// ─── Shared PostgreSQL ────────────────────────────────────

async function dropSharedPostgresDatabase(databaseName: string, databaseUser: string, keep: () => Promise<boolean>,
  recovery?: { exists: boolean; beforeDrop: NonNullable<UninstallOptions['recovery']>['beforeDrop'] }): Promise<void> {
  const { execCommand } = await import('../incus/server');
  const identifierPattern = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
  if (!identifierPattern.test(databaseName) || !identifierPattern.test(databaseUser)) {
    throw new Error('Invalid shared database cleanup identifiers');
  }

  // Check if postgres is reachable first
  const check = await execCommand(POSTGRES_CONTAINER, ['/usr/local/bin/pg_isready', '-U', 'youeye'], { timeout: 5_000 });
  if (check.exitCode !== 0) throw new Error('PostgreSQL is unreachable');

  const database = `"${databaseName}"`;
  const role = `"${databaseUser}"`;

  // Each statement commits independently. A newer keep can save the role
  // even when the database deletion was already in flight.
  for (const statement of [`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, `DROP ROLE IF EXISTS ${role}`]) {
    const droppingDatabase = statement.startsWith('DROP DATABASE');
    // An absent target after rollback is still recoverable. Do not record
    // an explicit DROP for it unless this attempt saw an owned database.
    if (droppingDatabase && recovery && !recovery.exists) continue;
    if (await keep()) return;
    recovery?.beforeDrop(droppingDatabase ? 'database' : 'role');
    const cleanup = await execCommand(POSTGRES_CONTAINER,
      ['/usr/local/bin/psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'postgres', '-c', statement],
      { timeout: 15_000 });
    if (cleanup.exitCode !== 0) throw new Error('database cleanup failed');
  }
  const verify = await execCommand(
    POSTGRES_CONTAINER,
    [
      '/usr/local/bin/psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'postgres', '-tAc',
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_database WHERE datname='${databaseName}') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${databaseUser}') THEN 1 ELSE 0 END`,
    ],
    { timeout: 10_000 },
  );
  if (verify.exitCode !== 0 || verify.stdout.trim() !== '0') throw new Error('database resources remain after cleanup');
}

// ─── Post-Uninstall Verification ──────────────────────────

async function verifyUninstall(
  appId: string,
  containerNames: string[],
  subdomain?: string,
  domain?: string,
  ssoClientId?: string,
  databaseName?: string,
  storageVolumes: StorageVolumeMeta[] = [],
  droppedDb?: boolean,
  keptData?: boolean
): Promise<UninstallVerification> {
  const warnings: string[] = [];

  // Verify containers are gone
  let containerRemoved = true;
  for (const name of containerNames) {
    if (await containerExists(name)) {
      containerRemoved = false;
      warnings.push(`Container ${name} still exists after uninstall`);
    }
  }

  // Verify Caddy route is gone
  let caddyRouteRemoved = true;
  if (subdomain && domain) {
    try {
      const hostname = `${subdomain}.${domain}`;
      const routes = await getRoutes();
      const found = routes.some((r) => r.hostname === hostname);
      if (found) {
        caddyRouteRemoved = false;
        warnings.push(`Caddy route for ${hostname} still exists`);
      }
    } catch (error) {
      caddyRouteRemoved = false;
      warnings.push(cleanupFailure(appId, 'Unable to verify Caddy route removal', error));
    }
  }

  // Verify the YouEye ID client is absent rather than trusting a
  // successful delete response.
  let identityClientRemoved = true;
  if (ssoClientId) {
    try {
      const { getClient } = await import('@/lib/identity/store');
      identityClientRemoved = await getClient(ssoClientId) === null;
      if (!identityClientRemoved) warnings.push(`Identity OAuth client ${ssoClientId} still exists`);
    } catch (error) {
      identityClientRemoved = false;
      warnings.push(cleanupFailure(appId, 'Unable to verify identity OAuth client removal', error));
    }
  }

  let dnsRemoved = true;
  if (subdomain && domain) {
    try {
      const { getCNAMERecords, getDNSRecords } = await import('../apps/pihole-api');
      const hostname = `${subdomain}.${domain}`;
      const [cnames, records] = await Promise.all([getCNAMERecords(), getDNSRecords()]);
      dnsRemoved = !cnames.some((record) => record.domain === hostname)
        && !records.some((record) => record.domain === hostname);
      if (!dnsRemoved) warnings.push(`Pi-Hole records for ${hostname} still exist`);
    } catch (error) {
      dnsRemoved = false;
      warnings.push(cleanupFailure(appId, 'Unable to verify Pi-Hole cleanup', error));
    }
  }

  // `false` means database cleanup was not requested, not that cleanup failed.
  // Keep that inapplicable postcondition null so non-database apps do not
  // report a false failed uninstall after every owned resource is gone.
  let databaseDropped: boolean | null = droppedDb ? false : null;
  if (droppedDb) {
    try {
      const result = await execCommand(
        POSTGRES_CONTAINER,
        ['psql', '-v', 'ON_ERROR_STOP=1', '-U', 'youeye', '-d', 'postgres', '-tAc', `SELECT 1 FROM pg_database WHERE datname='${(databaseName || appId).replace(/'/g, "''")}'`],
        { timeout: 10_000 },
      );
      databaseDropped = result.exitCode === 0 && result.stdout.trim() !== '1';
      if (!databaseDropped) warnings.push(`Shared database for ${appId} still exists or could not be queried`);
    } catch (error) {
      databaseDropped = false;
      warnings.push(cleanupFailure(appId, 'Unable to verify shared database cleanup', error));
    }
  }

  let dataRemoved = keptData === false ? true : null;
  if (keptData === false) {
    try {
      dataRemoved = await verifyAppStorageRemoval(storageVolumes);
      if (!dataRemoved) warnings.push(`One or more Incus app volumes still exist for ${appId}`);
    } catch (error) {
      dataRemoved = false;
      warnings.push(cleanupFailure(appId, `Unable to verify Incus app storage removal for ${appId}`, error));
    }
  }

  // The allocator is the source of truth for network ownership. It releases a
  // lease only after Incus confirms that the managed bridge is absent.
  let networkRemoved = false;
  let leaseReleased = false;
  try {
    const lease = await getAppNetworkLease(appId);
    networkRemoved = lease === null;
    leaseReleased = lease === null;
    if (lease) {
      warnings.push(`App network ${lease.bridgeName} remains in ${lease.state} state`);
    }
  } catch (error) {
    warnings.push(cleanupFailure(appId, 'Unable to verify app network cleanup', error));
  }

  return {
    containerRemoved,
    networkRemoved,
    leaseReleased,
    caddyRouteRemoved,
    identityClientRemoved,
    dnsRemoved,
    databaseDropped,
    dataRemoved,
    warnings,
  };
}
