import type { InstallMetadata } from './types';
import { isDeepStrictEqual } from 'node:util';
import { resolveIssue } from '../health/issues';
import { AppLifecycleAdmissionError, appUpdateJournalStore, withAppInventory, withAppLifecycle } from './update-admission';
import type { AppUpdateJournalLease, AppUpdateJournalStore, AppUpdateRecord } from './update-journal';
import { IncusAppUpdateProvider } from './update-provider';
import { ReleaseMetadataUpdateProvider } from './update-release-metadata';
import { PointerReleaseMetadataProvider } from '../pointer/release-metadata';

async function cleanup(record: AppUpdateRecord, store: AppUpdateJournalStore,
  remaining?: { roots: ReadonlyMap<string, string>; keep: () => Promise<boolean> }) {
  const provider = record.operationKind === 'release-metadata'
    ? new ReleaseMetadataUpdateProvider(store.directory) : record.operationKind === 'pointer-release-metadata'
      ? new PointerReleaseMetadataProvider(store.directory) : new IncusAppUpdateProvider(undefined, store.directory);
  if (provider instanceof IncusAppUpdateProvider) await provider.cleanup(record, remaining);
  else await provider.cleanup(record);
}

export function pendingRemovalUpdate(appId: string, store = appUpdateJournalStore()) {
  return store.list(appId).find(record => record.appId === appId && !record.cleanupComplete);
}

export interface RemovalRecovery {
  id: string;
  verified?: AppUpdateRecord['verifiedRemoval'];
  verify(proof: NonNullable<AppUpdateRecord['verifiedRemoval']>): void;
  missingRoots(installationId: string): Promise<Map<string, string>>;
  begin(databaseMode?: InstallMetadata['databaseMode']): void;
  prepareDatabase(keep: boolean, database: boolean, role: boolean): Promise<void>;
  prepareMove(metadata: InstallMetadata, keep: boolean, roots: Map<string, string>): Promise<void>;
  beforeDrop(resource: 'database' | 'role'): void;
  releaseCheckpoints(remaining?: { roots: ReadonlyMap<string, string>; keep: () => Promise<boolean> }): Promise<void>;
}

async function removeAppVault(appId: string): Promise<void> {
  const { vaultStoreAt, VAULT_BASE_DIR } = await import('../vault/store');
  await vaultStoreAt(VAULT_BASE_DIR).removeApp(appId);
}

/** The receipt holds the verified outcome before install.json goes away. A
 * restart can finish just the record deletion under the same admission lock. */
export async function finishVerifiedRemoval(lease: AppUpdateJournalLease, io = () => import('./metadata'),
  forgetKeys = removeAppVault) {
  const { id, appId, verifiedRemoval: proof } = lease.snapshot();
  if (!proof) throw new Error('No verified removal to finish');
  const receipt = lease.snapshot();
  if (receipt.steps.some(s => s.id === 'detach-move-staging' && s.state === 'completed')
    && !receipt.steps.some(s => s.id === 'remove-move-ingress' && s.state === 'completed')) {
    if (!receipt.steps.some(s => s.id === 'remove-move-ingress')) lease.intent('remove-move-ingress');
    await new IncusAppUpdateProvider(undefined, lease.directory).finishMoveIngress(lease.snapshot());
    lease.complete('remove-move-ingress');
  }
  const metadata = await io();
  const current = await metadata.readInstallMetadata(appId);
  const retained = await metadata.readRetainedInstallMetadata(appId);
  if (current && current.installationId !== proof.installationId) throw new Error('Installation changed during removal');
  if (proof.keepData) {
    if (retained?.installationId !== proof.installationId || retained.retainedRoots?.state !== (proof.missingData ? 'incomplete' : 'ready')
      || !isDeepStrictEqual(retained.missingData, proof.missingData)) {
      throw new Error('Verified retained installation is unavailable');
    }
    await metadata.removeInstallMetadataRecord(appId);
  } else {
    if (retained && (retained.installationId !== proof.installationId || retained.retainedRoots?.state !== 'adopted')) {
      throw new Error('Refusing to remove retained data');
    }
    if (current?.removalRoots) {
      const { retainAdmissionOnUninstall } = await import('../admission/lifecycle');
      await retainAdmissionOnUninstall(appId, false);
      const { discardRemovalRoots } = await import('../admission/retained-data');
      await discardRemovalRoots(current, id);
    }
    await metadata.removeInstallMetadata(appId);
    // Each person's key for the app goes with its data (an uninstall with delete-data does the same).
    await forgetKeys(appId);
  }
  const record = lease.snapshot();
  if (record.resources.some(r => r.kind === 'database') || record.steps.some(s => s.id === 'detach-move-staging')) {
    new IncusAppUpdateProvider(undefined, lease.directory).finishRemovalPayload(record);
  }
  lease.finishRemoval();
  if (proof.missingData) {
    const { reportIncompleteData } = await import('../health/incomplete-data');
    await reportIncompleteData(appId, proof.missingData).catch(() =>
      console.warn('[app-update] Health will check the incomplete data on its next pass.'));
  }
}

/** Only the user's removal can supersede recovery. Nested uninstall reuses both locks.
 * Once the first checkpoint goes, recovery must never run again, even after a crash. */
export async function removeAfterFailedRecovery<T extends { success: boolean }>(
  appId: string, id: string, remove: (recovery: RemovalRecovery) => Promise<T>,
  store = appUpdateJournalStore(), release = cleanup, resolve = resolveIssue, finish = finishVerifiedRemoval,
): Promise<T> {
  return withAppInventory(() => withAppLifecycle(appId, () => store.withExecutor(id, async lease => {
    const record = lease.snapshot();
    if (record.appId !== appId || record.cleanupComplete) throw new AppLifecycleAdmissionError('The update changed. Check the app and try again.');
    if (!record.recoveryFailures?.length) {
      throw new AppLifecycleAdmissionError(`Run youeye app recover ${appId} first, then try removing it again.`);
    }
    const database = record.resources.some(r => r.kind === 'database');
    function intent(step: string) {
      if (!lease.snapshot().steps.some(s => s.id === step)) lease.intent(step);
    }
    const moving = record.steps.some(s => s.id.startsWith('database-move-'));
    let deleteMove = false;
    async function verificationFailed(error: unknown): Promise<never> {
      console.error('[app-update] Database removal verification failed', error);
      const { reportRecoveryFailure, recoveryMessage } = await import('./update-operations');
      const failed = lease.snapshot();
      await reportRecoveryFailure(failed).catch(() => console.warn('[app-update] Health will retry at startup.'));
      throw new AppLifecycleAdmissionError(recoveryMessage(failed));
    }
    const result = await remove({
      id, verified: record.verifiedRemoval,
      begin(databaseMode) {
        if (moving && databaseMode !== 'own') throw new Error('Installation no longer matches the database move');
        lease.requestRemoval();
      },
      verify: proof => lease.verifyRemoval(proof),
      async prepareDatabase(keep, exists, role) {
        if (!database) return;
        const step = keep ? 'keep-postgres' : 'delete-postgres';
        // A surviving database disproves an earlier uncertain DROP. A
        // subsequent missing target can then only be a new restore failure.
        if (keep && exists && record.steps.some(s => s.id === 'drop-owned-postgres' && s.state === 'intent')) {
          lease.complete('drop-owned-postgres');
        }
        intent(step);
        try {
          await new IncusAppUpdateProvider(undefined, store.directory).prepareRemovalDatabase(lease.snapshot(), keep, exists, role);
          lease.complete(step);
        } catch (error) {
          return verificationFailed(error);
        }
      },
      async prepareMove(metadata, keep, roots) {
        if (!moving) return;
        intent('detach-move-staging');
        if (keep) intent('keep-own-postgres');
        try {
          const provider = new IncusAppUpdateProvider(undefined, store.directory);
          const move = await provider.prepareMoveRemoval(lease.snapshot(), metadata, keep, roots, step => lease.complete(step));
          if (move && keep) lease.complete('keep-own-postgres');
          deleteMove = !!move && !keep;
        } catch (error) {
          return verificationFailed(error);
        }
      },
      beforeDrop(resource) {
        if (database) intent(resource === 'database' ? 'drop-owned-postgres' : 'drop-postgres-role');
      },
      async missingRoots(installationId) {
        if (record.operationKind === 'release-metadata' || record.operationKind === 'pointer-release-metadata'
          || record.steps.some(s => s.id === 'remove-checkpoints' && s.state === 'completed')) return new Map();
        return new IncusAppUpdateProvider(undefined, store.directory).missingRemovalRoots(record, installationId);
      },
      async releaseCheckpoints(remaining) {
        const step = record.steps.find(s => s.id === 'remove-checkpoints');
        if (step?.state === 'completed') return;
        if (deleteMove && remaining) {
          try {
            const provider = new IncusAppUpdateProvider(undefined, store.directory);
            const deleted = await provider.deleteMoveVolume(lease.snapshot(), remaining.keep, () => intent('delete-own-postgres'));
            if (deleted) lease.complete('delete-own-postgres');
            if (await remaining.keep()) return;
            if (!deleted) throw new Error('Database volume deletion did not finish');
          } catch (error) {
            return verificationFailed(error);
          }
        }
        if (!step) lease.intent('remove-checkpoints');
        try {
          await release(lease.snapshot(), store, remaining);
        } catch (error) {
          if (moving) return verificationFailed(error);
          throw error;
        }
        if (remaining && await remaining.keep()) return;
        lease.complete('remove-checkpoints');
      },
    });
    if (result.success) {
      await finish(lease);
      await resolve(`app.${appId}.update-recovery`).catch(() =>
        console.warn('[app-update] Removal finished. Health will be updated at the next start.'));
    }
    return result;
  }), { store, recoveryOperationId: id }), { store });
}
