/**
 * Market deployment engine.
 * Unified YAML-driven installer — no more native/Market-installed branching.
 *
 * Flow for ANY app:
 * 1. Parse & validate manifest
 * 2. Generate secrets
 * 3. Setup shared PostgreSQL (if database.mode === 'shared')
 * 4. Write config files
 * 5. Create identity-provider SSO client (if sso section exists)
 * 6. Generate app token
 * 7. Build canonical context + resolve env_mapping
 * 8. Deploy containers (universal loop: lxd or oci per container)
 * 9. SSO configure steps (api or cli)
 * 10. Add Caddy route
 * 11. Save metadata
 * 12. Register with UI dashboard
 */

import { withAppInventory, withAppLifecycle, withUserOperationLockWait } from './update-admission';
import { sourceTakesPublicAccess } from './source';
import type { OCIManifest } from '../infrastructure/types';
import { SYSTEM_BASE_IMAGE_ALIAS as NATIVE_BASE_IMAGE } from '../infrastructure/base-image';
import type {
  AppManifest,
  ContainerSpec,
  ContainerMeta,
  InstallConfig,
  InstallEvent,
  InstallEventCallback,
  InstallMetadata,
  RestoreOptions,
  StorageVolumeMeta,
  VariableContext,
} from './types';
import { installAccessMode, installReach } from './app-reach';
import { existsSync } from 'fs';
import { createHash, randomUUID } from 'crypto';
import path from 'path';
import { resolveVariables, resolveEnvironment } from './variables';
import { resolveCommand } from './app-format/command';
import { usesInput } from './app-format/inputs';
import { unprotectedConfigPath } from './app-format/oci';
import { deepestConfigStorageMount, enforceAllConfigFilePermissions, writeAllConfigFiles } from './config-writer';
import {
  listInstalledApps,
  listRetainedApps,
  saveInstallMetadata,
  removeInstallMetadata,
  removeInstallMetadataRecord,
  readInstallMetadata,
} from './metadata';
import { getInstalledApp, upsertInstalledApp, removeInstalledApp, updateForwardAuthEnabled } from './installed-apps';
import { explicitInstallPublicAccess, gateOnlyReason, installYouEyeSignIn, recordedGateBypass } from './public-access';
import { deployOCIContainer, startOCIContainer } from '../infrastructure/oci-deployer';
import { deployError, inDeployPhase } from '../infrastructure/deploy-error';
import type { AppDevicePlan } from './app-devices';
import { joinHomeNetworkAndWait } from './home-network-join';
import type { InstallInputPlan } from './app-inputs';
import { appSignInStore, assertKeptSignIn, planInstallSignIn, settleKeptSignIn, type InstallSignInPlan } from './app-sign-in';
import { usesRestartSignIn } from './app-format/sign-in';
import { APP_NETWORK_VARIABLES, usesNotify, usesProxyAddress, usesVariable } from './app-format/variables';
import { usbDevicesFor } from './usb-devices';
import { containerImage, gpuDevicesFor, gpuPlacementRecord, gpuVariables, recordedGpuPlacement } from './gpu';
import { adoptRestoredLXDContainer, deployMarketLXDContainer } from '../infrastructure/lxd-deployer';
import { execCommand, incusRequest, incusUploadFile, incusDownloadFile } from '../incus/server';
import { applyResourcePolicy } from '../infrastructure/resource-policy';
import { execShell } from '../incus/server';
import {
  getOrCreateAppSecret,
  generatePassword,
  readAppSecret,
  writeAppSecret,
  deleteAppSecret,
  deleteAllAppSecrets,
} from '../infrastructure/secrets';
import {
  credentialRecords, lateSecretRecords, recordRestoreGeneratedSecret, removeRestoreGeneratedSecrets, restoredSecrets,
  secretGenerator,
} from './manifest-secrets';
import { addRoute, getRoutes, removeRoute, migrateSystemUpstreamsToIPv4, resolveCaddyUpstreamDial } from '../caddy/client';
import { waitForHealthCheck } from './health';
import { applyAppPorts, keptPortsOf, planAppPorts, withConnect, withPortReservation, type PortPlan } from './app-ports';
import { installBundleField, uiRegistrationExtras, type UIRegistrationExtras } from './ui-registration';
import { installSetupPlan, runSetup, setupFor, SetupStepError } from './setup-runner';
import type { SsoClient } from './setup-context';
import {
  createOAuthClient,
  getIdentityProviderConfig,
  removeForwardAuth,
  removeOAuthClient,
} from '@/lib/identity/provider';
import { getContainerIP as getIncusContainerIP } from '../incus/container-ip';
import {
  buildCanonicalContext,
  resolveEnvMapping,
  generateAppToken,
  envToString,
  getPlatformContext,
  assertYouEyeRequirement,
  platformVariables,
  withPlatformVariables,
} from './platform-env';
import { getContainerName, healthCheckMeta, leftoverAppPaths } from './engine-helpers';
import { routeRecords as routeRecordsOf } from './app-routes';
import { assertContainerNamesAvailable, assertInstancesAbsent, deleteOwnedInstance, InstanceOwnershipError, type InstanceOwner } from './instance-ownership';
import { resolveSharedDatabasePasswordFile } from '@/lib/backup/manifest-values';
import { CONTAINER_DOMAIN } from './constants';
import {
  createAppNetwork,
  addCaddyToAppNetwork,
  reserveAppProxyAddress,
  AppProxyAddressError,
  getSystemServices,
  addSystemProxyDevices,
  removeSystemProxyDevices,
  applyAppEgressAcl,
  buildAppNIC,
  getAppNetworkLease,
  markAppNetworkCleanupPending,
  markAppNetworkActive,
  preflightAppNetwork,
  prepareAppEgressAcl,
  setAppNetworkNAT,
  withAppNetworkOperationLock,
  AppNetworkOperationConflictError,
  appContainerAddress,
} from '../incus/app-network';
import { injectCaddyRootCA, removeCaddyTrustBundle, stageCaddyTrustBundle } from './caddy-ca';
import { activatePendingBridges, pushConnectionsToUI } from '../bridges/manager';
import { generateSuggestionsForApp } from '../bridges/suggestions';
import { describeErrorChainForLog, logOperationFailure, recordInstallContainers } from './install-tracker';
import { getUserById } from '@/lib/identity/store';
import { keptManagedAI, restoredManagedAILives, type RestoredManagedAI } from './restored-managed-ai';
import {
  recoveredNativeArtifacts,
  stageMarketNativeArtifacts,
  type StagedMarketNativeArtifacts,
} from './native-artifact';
import {
  acknowledgePointerCredential,
  archivePointerManagedApp,
  ensurePointerManagedApp,
  listPointerActorGroups,
  readPointerManagedApp,
  setPointerManagedAppEnabled,
  type PointerManagedInstallation,
} from '@/lib/pointer/managed-apps';
import { deleteAppStorage, ensureAppStorage, findAppOwnedVolumes, volumesForContainer } from './storage';
import { requestSharedFolderAccess } from './shared-folder-access';
import { spineClient } from '../spine/client';
import { fileImageOf, stageFileImage } from './app-image-file';
import { appServiceCredentials } from '../apps/service-credential-store';
import { prepareCredentialForAppInstall } from '../apps/service-credential-lifecycle';
import { activateProvisionedCredential, revokeAppCredential, AppServiceIntegrationPending } from '../apps/service-credential-bridge';
import { probeNativeAppCredential, quiesceAppCredentialRuntime } from '../apps/service-credential-probe';
import { containerRole, containerTargets, orderContainers } from '../apps/container-order';
import { appAutostartPriority } from '../apps/autostart-order';
import { assertPrivateCredentialMapping, assertPrivateCredentialConfig } from '../apps/service-credential-runtime';
import { ManagedAIRefusalError } from './managed-ai-refusal';
import { aiModelsField, aiModelsFromGroup, readAIModels } from './ai-jobs';
import { groupHasChatModel } from '../pointer/model-jobs';
import { forgetUIRegistrations } from './ui-registrations-cache';
import { requestAppIconsSync } from './app-icons-sync';
import { chosenAppIcon, resolveAppIcon } from './app-icon';

// ─── Install Rollback ─────────────────────────────────────

interface RollbackContext {
  containerNames: string[];
  appId: string;
  /** Rollback deletes only instances tagged with this installation. */
  installationId?: string;
  ssoSlug?: string;
  forwardAuthSlug?: string;
  subdomain?: string;
  domain?: string;
  /** The hosts of the app's other web addresses (`routes:`): their Caddy routes go with the app's own. */
  routeHosts?: string[];
  dbName?: string;
  dbUser?: string;
  databaseCreated?: boolean;
  databaseUserCreated?: boolean;
  dataPaths?: string[];
  storageVolumes?: StorageVolumeMeta[];
  createdStorageVolumes?: Set<string>;
  preserveData?: boolean;
  aiExternalInstallationId?: string;
  aiProvisioned?: boolean;
  rollbackResult?: RollbackResult;
  credentialProvisioned?: boolean;
  /** The manifest has `exec:`: its Docker API stand-in may be registered with Spine. */
  appExec?: boolean;
  /**
   * The inputs this install wrote over kept ones (a restore or a reinstall from kept data), with the value each had
   * before (null: none). A rollback that keeps the data puts these back; one that does not deletes every input.
   */
  inputsBefore?: Record<string, string | null>;
  /**
   * The chosen sign-in this install wrote over kept values (a restore or a reinstall from kept data): each user name
   * and password secret with the value it had before (null: none). A rollback that keeps the data puts these back.
   */
  signInBefore?: { usernames: Record<string, string | null>; passwords: Record<string, string | null> };
  /**
   * The secrets a restore generated because no YouEye ever wrote them (see the restore's secrets step). A rollback that
   * keeps the data deletes them, so a retry finds them missing again and marks them late again.
   */
  restoreGeneratedSecrets?: string[];
  /** Takes the household folders this install recorded out of the box's record again (household-folders.ts). */
  forgetHouseholdFolders?: () => Promise<void>;
}

interface RollbackResult {
  clean: boolean;
  cleanupPending: boolean;
  errors: string[];
}

async function rollbackInstall(
  ctx: RollbackContext,
  onEvent: InstallEventCallback,
  totalSteps: number
): Promise<RollbackResult> {
  if (ctx.rollbackResult) return ctx.rollbackResult;
  onEvent({ step: 0, totalSteps, status: 'running', message: 'Rolling back failed install...' });
  const errors: string[] = [];

  const recordFailure = (resource: string, error: unknown): void => {
    // Cleanup errors can embed dependency responses or generated credentials: the result names only the resource,
    // and the journal gets the sanitised cause chain.
    const message = `${resource}: cleanup or verification failed`;
    errors.push(message);
    console.error(`[engine] Rollback failed for ${message}: ${describeErrorChainForLog(error)}`);
  };

  // A folder is recorded for an app that is installed: one only this install declared is forgotten.
  if (ctx.forgetHouseholdFolders) {
    try { await ctx.forgetHouseholdFolders(); } catch (error) { recordFailure('household folders record', error); }
  }

  // Deny the installation generation before removing its runtime/registration.
  // A failed bridge delivery retains a tombstone/outbox for later repair.
  if (ctx.credentialProvisioned) {
    try { await revokeAppCredential(ctx.appId); } catch (error) { recordFailure('service credential', error); }
  }

  // 0. Stop the app's Docker API stand-in (and the commands it runs) before its containers go.
  if (ctx.appExec) {
    try {
      const { removeAppExec } = await import('./app-exec');
      await removeAppExec(ctx.appId);
    } catch (err) {
      recordFailure('Docker API stand-in', err);
    }
  }

  // 1. Remove the connections first (a waiting one may have been activated and wired), while the
  // containers and secrets still exist: deleting one runs its connect file's `remove:` steps
  // (non-fatal) and removes its secondary NIC grants, which must go before the primary bridge.
  try {
    const { getBridgesForApp, deleteBridge } = await import('../bridges/manager');
    for (const bridge of await getBridgesForApp(ctx.appId)) await deleteBridge(bridge.id);
    if ((await getBridgesForApp(ctx.appId)).length > 0) throw new Error('integration records remain');
  } catch (err) {
    recordFailure('integration grants', err);
  }

  // 1b. Remove containers: the exact names this install created, and only when they carry
  // this installation's tag. A same-name instance owned by anything else stays untouched.
  for (const name of ctx.containerNames) {
    try {
      await deleteOwnedInstance(name, ctx.installationId ? { appId: ctx.appId, installationId: ctx.installationId } : undefined);
    } catch (err) {
      recordFailure(`container ${name}`, err);
    }
  }

  // 2. Remove Caddy routes (exact hostnames only: the app's own and its other web addresses)
  if (ctx.subdomain && ctx.domain) {
    try {
      const hostnames = [`${ctx.subdomain}.${ctx.domain}`, ...(ctx.routeHosts ?? [])];
      const routes = await getRoutes();
      for (const route of routes) {
        if (route.hostname && hostnames.includes(route.hostname)) {
          await removeRoute(route.id);
        }
      }
      const remainingRoutes = await getRoutes();
      if (remainingRoutes.some((route) => route.hostname && hostnames.includes(route.hostname))) {
        throw new Error('Caddy routes still exist after rollback removal');
      }
    } catch (err) {
      recordFailure('Caddy route', err);
    }
  }

  // 3. Remove identity SSO client
  if (ctx.ssoSlug) {
    try {
      await removeOAuthClient(ctx.ssoSlug);
      const { getClient } = await import('@/lib/identity/store');
      if (await getClient(ctx.ssoSlug)) throw new Error('identity client remains');
    } catch (err) {
      recordFailure('identity client', err);
    }
  }

  // 3c. Remove exact app DNS records. Missing records are already clean.
  if (ctx.subdomain && ctx.domain) {
    try {
      const { removeAppDNSRecords } = await import('../apps/app-dns');
      await removeAppDNSRecords(`${ctx.subdomain}.${ctx.domain}`);
    } catch (err) {
      recordFailure('app DNS records', err);
    }
  }

  // 3b. Remove identity forward-auth route
  if (ctx.forwardAuthSlug) {
    try {
      if (ctx.subdomain && ctx.domain) {
        await removeForwardAuth({ hostname: `${ctx.subdomain}.${ctx.domain}` });
      }
    } catch (err) {
      recordFailure('forward-auth route', err);
    }
  }

  // 4. Drop shared database
  if (ctx.dbName && ctx.dbUser && (ctx.databaseCreated || ctx.databaseUserCreated)) {
    try {
      const safeIdentifier = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
      if (!safeIdentifier.test(ctx.dbName) || !safeIdentifier.test(ctx.dbUser)) {
        throw new Error('Invalid shared database identifier in rollback context');
      }
      const commands = [
        ...(ctx.databaseCreated ? [`DROP DATABASE IF EXISTS "${ctx.dbName}" WITH (FORCE)`] : []),
        ...(ctx.databaseUserCreated ? [`DROP ROLE IF EXISTS "${ctx.dbUser}"`] : []),
      ];
      for (const sql of commands) {
        const result = await execCommand(
          'youeye-postgres',
          ['psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-c', sql],
          { timeout: 10_000 },
        );
        if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || 'database rollback failed');
      }
      const verify = await execCommand(
        'youeye-postgres',
        [
          'psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-tAc',
          `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_database WHERE datname='${ctx.dbName}') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${ctx.dbUser}') THEN 1 ELSE 0 END`,
        ],
        { timeout: 10_000 },
      );
      if (verify.exitCode !== 0 || verify.stdout.trim() === '1') {
        throw new Error('shared database resources remain');
      }
    } catch (err) {
      recordFailure('shared database', err);
    }
  }

  // Revoke the per-installation Pointer credential before deleting the local
  // protected copy or releasing the app network.
  if (ctx.aiProvisioned && ctx.aiExternalInstallationId) {
    try {
      const archived = await archivePointerManagedApp(ctx.aiExternalInstallationId);
      if (!archived.archived || !archived.credentialsRevoked) {
        throw new Error('Pointer did not confirm credential revocation');
      }
    } catch (err) {
      recordFailure('Pointer AI connection', err);
    }
  }

  // 5. Remove the generated CA directory (always: it is regenerated on install), and the
  // generated secrets and new-app data. Install metadata remains the durable recovery map
  // until every other resource is verified absent.
  try {
    await removeCaddyTrustBundle(ctx.appId);
  } catch (err) {
    recordFailure('generated CA directory', err);
  }
  if (ctx.preserveData && ctx.inputsBefore) {
    try {
      const { appInputStore } = await import('./app-inputs');
      for (const [name, value] of Object.entries(ctx.inputsBefore)) {
        if (value === null) await appInputStore.remove(ctx.appId, name);
        else await appInputStore.write(ctx.appId, name, value);
      }
    } catch (err) {
      recordFailure('app inputs', err);
    }
  }
  if (ctx.preserveData && ctx.signInBefore) {
    try {
      const { appSignInStore } = await import('./app-sign-in');
      for (const [id, value] of Object.entries(ctx.signInBefore.usernames)) {
        if (value === null) await appSignInStore.remove(ctx.appId, id);
        else await appSignInStore.write(ctx.appId, id, value);
      }
      for (const [name, value] of Object.entries(ctx.signInBefore.passwords)) {
        if (value === null) await deleteAppSecret(ctx.appId, name);
        else await writeAppSecret(ctx.appId, name, value);
      }
    } catch (err) {
      recordFailure('chosen sign-in', err);
    }
  }
  if (ctx.preserveData && ctx.restoreGeneratedSecrets?.length) {
    try {
      await removeRestoreGeneratedSecrets(ctx.appId, ctx.restoreGeneratedSecrets);
    } catch (err) {
      recordFailure('secrets the restore generated', err);
    }
  }
  if (!ctx.preserveData) {
    try {
      await deleteAllAppSecrets(ctx.appId);
      const { rm } = await import('fs/promises');
      await Promise.all((ctx.dataPaths ?? []).map((target) => rm(target, { recursive: true, force: true })));
      if ((ctx.dataPaths ?? []).some((target) => existsSync(target))) {
        throw new Error('one or more app data paths remain');
      }
    } catch (err) {
      recordFailure('generated app data', err);
    }
  }

  if (!ctx.preserveData && ctx.storageVolumes?.length) {
    try {
      await deleteAppStorage(ctx.storageVolumes, { onlyCreated: ctx.createdStorageVolumes });
    } catch (err) {
      recordFailure('Incus app storage', err);
    }
  }

  // 6b. Remove any late dashboard registration before releasing recovery
  // ownership. A missing record is already clean. A restore or a kept-data
  // reinstall keeps each person's place, pins and folders for the app, as the
  // keep-data removal before it did.
  try {
    await unregisterAppWithUI(ctx.appId, Boolean(ctx.preserveData));
    const { isAppRegisteredWithUI } = await import('./reconciler');
    if (await isAppRegisteredWithUI(ctx.appId)) throw new Error('UI registration remains');
  } catch (err) {
    recordFailure('UI registration', err);
  }

  // Hide incomplete state before releasing the only durable network owner.
  // Install metadata remains available to reconciliation until final cleanup.
  try {
    await removeInstalledApp(ctx.appId);
    if (await getInstalledApp(ctx.appId)) throw new Error('installed-app record remains');
  } catch (err) {
    recordFailure('installed-app record', err);
  }

  // 7. Clean up per-app bridge network. deleteAppNetwork retains an explicit
  // cleanup_pending lease when absence cannot be proved.
  if (errors.length === 0) {
    try {
      const { removeCaddyFromAppNetwork, deleteAppNetwork } = await import('../incus/app-network');
      await removeSystemProxyDevices(ctx.appId);
      await removeCaddyFromAppNetwork(ctx.appId);
      await deleteAppNetwork(ctx.appId);
    } catch (err) {
      recordFailure('app network', err);
    }
  } else {
    try {
      await markAppNetworkCleanupPending(ctx.appId, 'install-rollback', errors.join('; '));
    } catch (err) {
      recordFailure('cleanup_pending state', err);
    }
  }

  let lease = await getAppNetworkLease(ctx.appId).catch((error) => {
    recordFailure('lease verification', error);
    return null;
  });

  // Install metadata is the final postcondition.
  if (errors.length === 0 && !lease) {
    try {
      if (ctx.preserveData) await removeInstallMetadataRecord(ctx.appId);
      else await removeInstallMetadata(ctx.appId);
    } catch (err) {
      recordFailure('install metadata', err);
    }
  }
  // Re-read after final metadata work so a failed observation can never be
  // mistaken for a released lease.
  lease = await getAppNetworkLease(ctx.appId).catch((error) => {
    recordFailure('final lease verification', error);
    return null;
  });
  const cleanupPending = lease?.state === 'cleanup_pending';
  const clean = errors.length === 0 && !lease;
  const result = { clean, cleanupPending, errors };
  ctx.rollbackResult = result;
  // A link made in the moment the record was already active (another app's reconcile) undoes itself: its provider is
  // gone. An install still 'installing' never took part in links (`settledApp`), so usually nothing changes.
  void import('@/lib/bridges/link-manager')
    .then(({ requestLinkReconcile }) => requestLinkReconcile())
    .catch((error) => console.warn(`[links] Links could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`));
  // Apps that serve AI models: their provider in YouEye AI follows (in the background; never waits for Pointer).
  void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile()).catch(() => undefined);

  if (clean) {
    const { resolveIssue } = await import('@/lib/health/issues');
    await resolveIssue(`market.install.rollback.${ctx.appId}`);
    onEvent({ step: 0, totalSteps, status: 'success', message: 'Rollback verified clean — all created resources are absent' });
  } else {
    const retained = cleanupPending && lease
      ? ` Lease ${lease.bridgeName} (${lease.cidr}) remains cleanup_pending and is not reusable.`
      : '';
    onEvent({
      step: 0,
      totalSteps,
      status: 'error',
      message: 'Rollback incomplete — supported recovery is required',
      detail: `${errors.join('; ')}${retained}`.trim(),
    });
    const { observeIssue } = await import('@/lib/health/issues');
    await observeIssue({
      id: `market.install.rollback.${ctx.appId}`,
      severity: 'critical',
      source: 'market-install',
      title: `Install cleanup required for ${ctx.appId}`,
      body: `Failed install cleanup retained ${errors.length} unresolved item(s).${retained}`,
      fixable: true,
      repairFn: 'reconcile-apps',
      learnMore: '/settings/system/health',
      debounce: 1,
    });
  }
  return result;
}

// ─── Helpers ──────────────────────────────────────────────

/** The install-time toggle for YouEye ID sign-in of an app whose SSO needs a setup file. */
const IDENTITY_SIGN_IN = 'youeye-id';

function hasSSOSetup(manifest: AppManifest): boolean {
  return Boolean(manifest.sso && setupFor(manifest, 'sso'));
}

function getDefaultSelectedIntegrations(manifest: AppManifest): string[] {
  return hasSSOSetup(manifest) ? [IDENTITY_SIGN_IN] : [];
}

function getSelectedIntegrations(manifest: AppManifest, config: InstallConfig): string[] {
  return config.selectedIntegrations ?? getDefaultSelectedIntegrations(manifest);
}

function usesManagedAI(manifest: AppManifest, config: InstallConfig): boolean {
  return manifest.capabilities?.ai_api === true && config.aiSettings?.enabled === true;
}

function managedAIIconUrl(manifest: AppManifest): string | undefined {
  const value = manifest.metadata.iconUrl;
  if (!value) return undefined;
  return /^https:\/\//.test(value) || value.startsWith('/api/market/image?')
    ? value
    : undefined;
}

async function managedAIActor(config: InstallConfig) {
  const ownerUserId = config.aiSettings?.ownerUserId;
  if (!ownerUserId) throw new Error('AI Settings owner identity is unavailable');
  const user = await getUserById(ownerUserId);
  if (!user || !user.is_admin) {
    throw new Error('AI Settings require an active YouEye administrator account');
  }
  return {
    id: user.id,
    name: user.name || user.username,
    isAdmin: true,
  };
}

async function preflightManagedAISelection(
  manifest: AppManifest,
  config: InstallConfig,
  options: { restoring?: boolean; keptAIModels?: unknown } = {},
): Promise<void> {
  // What the app gets besides chat is decided here, never by the request. A restore puts back what the app had; over
  // kept data the embedding model stays, also while AI is off (its search index is in that data).
  config.aiModels = options.restoring ? readAIModels(options.keptAIModels) : aiModelsFromGroup(manifest, null, options.keptAIModels);
  // A restore takes over the connection YouEye AI has: nothing to pick, and nothing to refuse.
  if (!usesManagedAI(manifest, config) || options.restoring) return;
  const actor = await managedAIActor(config);
  const groups = await listPointerActorGroups(actor);
  const picked = config.aiSettings?.modelGroupId;
  const selected = picked
    ? groups.find((group) => group.id === picked)
    : groups.find((group) => group.isDefault);
  // A picked group that is gone; no default group yet, or a group with no model turned on, is "no model yet".
  if (!selected) throw new ManagedAIRefusalError(picked ? 'ai-group-unavailable' : 'ai-no-model');
  if (selected.status === 'empty' || selected.enabledModelCount === 0) throw new ManagedAIRefusalError('ai-no-model');
  // Every app needs a chat model.
  if (!groupHasChatModel(selected)) throw new ManagedAIRefusalError('ai-no-model');
  config.aiModels = aiModelsFromGroup(manifest, selected, options.keptAIModels);
  config.aiSettings = {
    ...config.aiSettings!,
    modelGroupId: selected.id,
    groupName: selected.name,
    externalInstallationId:
      config.aiSettings?.externalInstallationId
      || `market:${manifest.metadata.id}:${randomUUID()}`,
  };
}

/**
 * The managed AI refusals of an install (Pointer not answering, the model group gone or empty, the owner no longer
 * an administrator), asked without installing.
 */
export async function assertManagedAISelectable(
  manifest: AppManifest,
  aiSettings: InstallConfig['aiSettings'],
): Promise<void> {
  if (!aiSettings) return;
  await preflightManagedAISelection(manifest, { aiSettings: { ...aiSettings } } as InstallConfig);
}

function managedAIConnection(
  config: InstallConfig,
  installation: PointerManagedInstallation
): NonNullable<InstallMetadata['aiConnection']> {
  if (
    !config.aiSettings?.ownerUserId
    || !installation.routingOwner
    || !installation.selectedGroup
    || !installation.credential
  ) {
    throw new Error('Pointer returned an incomplete managed application lifecycle record');
  }
  return {
    externalInstallationId: installation.externalInstallationId,
    pointerInstallationId: installation.pointer.installationId,
    pointerInstanceId: installation.pointer.instanceId,
    ownerUserId: config.aiSettings.ownerUserId,
    pointerOwnerId: installation.routingOwner.id,
    modelGroupId: installation.selectedGroup.id,
    groupName: installation.selectedGroup.name,
    keyPreview: installation.credential.preview,
    credentialSecret: 'pointer_api_key',
    defaultModel: 'default',
    state: installation.state === 'active' ? 'active' : 'needs_attention',
  };
}

async function provisionManagedAI(
  manifest: AppManifest,
  config: InstallConfig,
  rollbackCtx: RollbackContext,
  restored?: RestoredManagedAI,
): Promise<NonNullable<InstallMetadata['aiConnection']> | null> {
  if (!usesManagedAI(manifest, config)) return null;
  if (restored) {
    // The restore left this connection and its acknowledged key in YouEye AI (backup/app-restore-ai.ts): never made
    // again, rotated or archived here, nor marked for the rollback.
    const current = await readPointerManagedApp(restored.externalInstallationId);
    const credential = await readAppSecret(manifest.metadata.id, 'pointer_api_key');
    if (!credential || !restoredManagedAILives(manifest.metadata.id, restored, current)) {
      throw new Error(`The AI connection of this backup of ${manifest.metadata.id} changed in YouEye AI during the restore`);
    }
    const on = restored.turnedOff !== true;
    const connection = keptManagedAI(restored, current, on);
    // YouEye AI turns nothing on for an owner who is away.
    if ((current.state === 'active') !== on && !(on && connection.state === 'needs_attention')) {
      await setPointerManagedAppEnabled(restored.externalInstallationId, on);
    }
    config.aiSettings = { ...config.aiSettings!, runtimeCredential: credential };
    return connection;
  }
  const actor = await managedAIActor(config);
  const externalInstallationId = config.aiSettings?.externalInstallationId;
  const groupId = config.aiSettings?.modelGroupId;
  if (!externalInstallationId || !groupId) {
    throw new Error('AI Settings preflight did not produce an exact installation and group');
  }
  const ensured = await ensurePointerManagedApp({
    actor,
    externalInstallationId,
    appId: manifest.metadata.id,
    displayName: config.customName || manifest.metadata.name,
    appVersion: manifest.version,
    groupId,
    iconUrl: managedAIIconUrl(manifest),
  });
  const delivery = ensured.credentialDelivery;
  if (!delivery?.credential) {
    throw new Error('Pointer did not provide the new application credential');
  }
  rollbackCtx.aiProvisioned = true;
  await writeAppSecret(manifest.metadata.id, 'pointer_api_key', delivery.credential);
  const protectedReadBack = await readAppSecret(manifest.metadata.id, 'pointer_api_key');
  if (protectedReadBack !== delivery.credential) {
    throw new Error('The protected application credential did not read back exactly');
  }
  await acknowledgePointerCredential({
    actor,
    externalInstallationId,
    deliveryId: delivery.id,
  });
  const activated = await readPointerManagedApp(externalInstallationId, actor);
  config.aiSettings = {
    ...config.aiSettings!,
    runtimeCredential: delivery.credential,
    pointerInstallationId: activated.pointer.installationId,
    pointerInstanceId: activated.pointer.instanceId,
    pointerOwnerId: activated.routingOwner?.id,
    groupName: activated.selectedGroup?.name,
    keyPreview: activated.credential?.preview,
  };
  return managedAIConnection(config, activated);
}

function shouldEnableSSO(manifest: AppManifest, selectedIntegrations: string[]): boolean {
  if (!manifest.sso) return false;
  if (!hasSSOSetup(manifest)) return true;
  return selectedIntegrations.includes(IDENTITY_SIGN_IN);
}

function oauthScopesForManifest(manifest: AppManifest): string[] {
  const scopes = new Set(['openid', 'profile', 'email', 'groups']);
  if (manifest.sso?.role_claim) scopes.add(manifest.sso.role_claim.claim);
  return [...scopes];
}

function countSteps(manifest: AppManifest, ssoEnabled: boolean, managedAI = false): number {
  let steps = 1; // Generate secrets

  if (managedAI) steps++;

  // Database setup
  const dbMode = manifest.database?.mode ?? 'none';
  if (dbMode === 'shared') steps++;

  if (ssoEnabled) steps++; // Create YouEye ID client

  // Containers
  steps += manifest.containers.length; // Deploy each
  steps += manifest.containers.filter((c) => c.healthCheck).length; // Health checks
  steps += manifest.jobs?.length ?? 0; // Jobs (each runs or is skipped)

  steps++; // Add Caddy route

  // SSO setup file
  if (ssoEnabled && hasSSOSetup(manifest)) steps++;
  // Install setup file
  if (setupFor(manifest, 'install')) steps++;
  // The GPU setup file
  if (setupFor(manifest, 'gpu')) steps++;
  if (setupFor(manifest, 'notify')) steps++;

  steps += 2; // Save metadata + register with UI
  return steps;
}

function emit(
  cb: InstallEventCallback,
  step: number,
  totalSteps: number,
  status: InstallEvent['status'],
  message: string,
  detail?: string
) {
  cb({ step, totalSteps, status, message, detail });
}

/**
 * Determine whether the forward-auth proxy gate should be applied for an app.
 * Precedence (highest first):
 * - manifest.forwardAuth === 'disabled' → never (hard off).
 * - An explicit install-time choice → honored, EVEN for apps that have their own YouEye ID
 *   login. This is what makes the gate operable on an OIDC app: the owner can turn it on as
 *   an extra gate. (The caller passes the app's own forward-auth-gate choice here, separate
 *   from the OIDC-login choice — see the installApp call site.)
 * - An app with its own login (native SSO or a planned identity integration) → off by
 *   default (no double-gate) when no explicit choice was made.
 * - manifest.forwardAuth === 'enabled' → on.
 * - Default ('default'/undefined): on only when there's no native SSO section.
 */
function resolveForwardAuth(manifest: AppManifest, hasSSOEnabled: boolean, explicitChoice?: boolean): boolean {
  const fa = manifest.forwardAuth;
  // An app with no web address has no route to gate: its ports are protected by its own login.
  if (fa === 'disabled' || manifest.noWebAddress) return false;
  if (explicitChoice !== undefined) return explicitChoice;
  if (hasSSOEnabled) return false;
  if (fa === 'enabled') return true;
  // Default: use forward-auth when there's no native SSO section
  return !manifest.sso;
}

/**
 * Whether an install turns public access on: the administrator's explicit choice, else the manifest's
 * `public_access` default from a market (the official one or one the owner added and trusted); an app added by URL
 * never takes the default and stays household-only unless the administrator chooses.
 */
export function installWantsPublicAccess(
  manifest: Pick<AppManifest, 'publicAccess' | 'sso' | 'credentials' | 'env_mapping' | 'containers'>,
  config: Pick<InstallConfig, 'publicAccess' | 'forwardAuthGate' | 'sourceId' | 'youeyeSignIn'>,
): boolean {
  // Any market's default counts, the official one's or an added market's the owner trusted; never an app added by URL.
  const market = sourceTakesPublicAccess(config.sourceId);
  // An app without a sign-in of its own (or one that trusts the gate's login header, or signs in with YouEye only)
  // stays for users only.
  if (gateOnlyReason(manifest, market, config.youeyeSignIn === true)) return false;
  return explicitInstallPublicAccess(config) ?? (manifest.publicAccess === true && market);
}

/**
 * Whether an install leaves public access off only because the app was added by URL or from a file: its manifest
 * says `public_access: true` and it could be opened (from a market it would be), but such a source never takes the
 * default and the request made no choice. The install then says so, so a scripted install is not silently closed.
 */
export function publicDefaultNotTaken(
  manifest: Pick<AppManifest, 'publicAccess' | 'sso' | 'credentials' | 'env_mapping' | 'containers'>,
  config: Pick<InstallConfig, 'publicAccess' | 'forwardAuthGate' | 'sourceId'>,
): boolean {
  return manifest.publicAccess === true && !sourceTakesPublicAccess(config.sourceId)
    && explicitInstallPublicAccess(config) === undefined && gateOnlyReason(manifest, true) === null;
}

/**
 * The install record's bypass list (`gateBypass`) and the owner's choice (`youeyeSignIn`), present only when the app
 * has a list from a market.
 */
function gateBypassField(
  manifest: AppManifest, config: Pick<InstallConfig, 'sourceId' | 'youeyeSignIn'>,
): Pick<InstallMetadata, 'gateBypass' | 'youeyeSignIn'> {
  const gateBypass = recordedGateBypass(manifest, sourceTakesPublicAccess(config.sourceId));
  return gateBypass ? { gateBypass, youeyeSignIn: config.youeyeSignIn === true } : {};
}

/**
 * The order an install creates and starts containers in: the start order of updates and the reconcile queue
 * (database, cache, sidecar, worker; the manifest's order within a role), main last.
 */
export function installStartOrder(manifest: AppManifest): AppManifest['containers'] {
  const order = orderContainers(containerTargets(describeContainers(manifest)), 'start').map((target) => target.name);
  const primary = describeContainers(manifest).find((meta) => meta.primary)?.containerName;
  const rank = (spec: AppManifest['containers'][number]) => {
    const name = getContainerName(manifest.metadata.id, spec.name, manifest.containers.length);
    return name === primary ? order.length : order.indexOf(name);
  };
  return [...manifest.containers].sort((a, b) => rank(a) - rank(b));
}

function describeContainers(manifest: AppManifest): ContainerMeta[] {
  return manifest.containers.map((containerSpec) => ({
    name: containerSpec.name,
    containerName: getContainerName(manifest.metadata.id, containerSpec.name, manifest.containers.length),
    type: containerSpec.type,
    role: manifest.database?.mode === 'own' && manifest.database.container === containerSpec.name
      ? 'database' as const : undefined,
    primary: containerSpec.primary || manifest.containers.length === 1,
    network: containerSpec.network || 'isolated',
    port: containerSpec.port,
    ...(containerSpec.aliases?.length ? { aliases: [...containerSpec.aliases] } : {}),
    healthCheck: healthCheckMeta(containerSpec.healthCheck),
  }));
}

/** The install record's native releases: the staged ones, then those recovered runtimes still run. */
function describeNativeArtifacts(
  staged: StagedMarketNativeArtifacts,
  recovered: NonNullable<InstallMetadata['nativeArtifacts']> = [],
): InstallMetadata['nativeArtifacts'] {
  const artifacts = [...[...staged.byContainerName.values()].map((artifact) => ({
    productRelease: artifact.productRelease,
    runtimeUUID: artifact.runtimeUUID,
    containerName: artifact.containerName,
    sourceRepo: artifact.sourceRepo,
    releaseTag: artifact.tag,
    version: artifact.version,
    artifactName: artifact.artifactName,
    sha256: artifact.artifactSHA256,
    bytes: artifact.artifactBytes,
    verification: artifact.verification.status,
    productReleaseSHA256: artifact.verification.status === 'product-release' ? artifact.verification.releaseSHA256 : undefined,
  })), ...recovered.map((artifact) => ({ ...artifact }))];
  return artifacts.length > 0 ? artifacts : undefined;
}

function buildInstallRecoveryMetadata(
  manifest: AppManifest,
  config: InstallConfig,
  selectedIntegrations: string[],
  ssoEnabled: boolean,
  restoreOptions?: RestoreOptions,
): InstallMetadata {
  const hasOwnAccountLogin = ssoEnabled;
  const forwardAuthChoice = hasOwnAccountLogin ? config.forwardAuthGate : !installWantsPublicAccess(manifest, config);
  const forwardAuthEnabled = resolveForwardAuth(manifest, hasOwnAccountLogin, forwardAuthChoice);
  const ssoSlug = ssoEnabled ? `youeye-app-${manifest.metadata.id}` : undefined;
  const installedVersion = manifest.version ?? '';
  return {
    schema: 'youeye.install.v1',
    appId: manifest.metadata.id,
    installationId: config.admissionInstallationId,
    sharedFolders: sharedFoldersOf(manifest),
    ...(config.householdFolders?.length ? { householdFolders: config.householdFolders } : {}),
    lifecycleState: 'installing',
    recoveryPreserveData: Boolean(restoreOptions),
    catalogKey: config.catalogKey || (config.sourceId ? `${config.sourceId}:app:${manifest.metadata.id}` : undefined),
    itemKind: 'app',
    sourceId: config.sourceId,
    sourceName: config.sourceName,
    sourceRepoUrl: config.sourceRepoUrl,
    ...(config.autoUpdate === false ? { autoUpdate: false } : {}),
    manifestPath: config.manifestPath,
    manifestRepo: config.manifestRepo,
    manifestBranch: config.manifestBranch,
    manifestDigest: manifest.frozen?.digest ?? config.manifestDigest,
    integration: manifest.integration,
    perUserData: manifest.data_ownership?.per_user,
    subdomain: config.subdomain,
    domain: config.domain,
    enableSSO: ssoEnabled,
    forwardAuthEnabled,
    protectWithAccountLogin: hasOwnAccountLogin || forwardAuthEnabled,
    ...gateBypassField(manifest, config),
    installedAt: new Date().toISOString(),
    installedVersion,
    catalogVersion: installedVersion || undefined,
    enabled: false,
    desiredState: 'stopped',
    autoRestart: true,
    containers: describeContainers(manifest),
    ...(manifest.jobs?.length ? { jobContainers: manifest.jobs.map((job) => `app-${manifest.metadata.id}-${job.name}`),
      jobImages: [...new Set(manifest.jobs.map((job) => job.image))] } : {}),
    ...(manifest.routes?.length ? { routes: routeRecordsOf(manifest, manifest.metadata.id) } : {}),
    ...(manifest.noWebAddress ? { noWebAddress: true as const } : {}),
    ...installBundleField(config),
    ssoSlug,
    ssoClientId: ssoSlug,
    forwardAuthSlug: forwardAuthEnabled ? `youeye-fa-${manifest.metadata.id}` : undefined,
    manifestSource: config.sourceRepoUrl || 'market',
    credentials: credentialRecords(manifest),
    // A restore or a reinstall from kept data runs no install setup: a credential that was never set up stays so.
    lateSecrets: restoreOptions?.lateSecrets ? lateSecretRecords(manifest, restoreOptions.lateSecrets, []) : undefined,
    selectedIntegrations,
    databaseMode: manifest.database?.mode ?? 'none',
    databaseName: manifest.database?.mode === 'shared' ? manifest.database.name : undefined,
    databaseUser: manifest.database?.mode === 'shared' ? manifest.database.user : undefined,
    databasePasswordFile: manifest.database?.mode === 'shared' ? resolveSharedDatabasePasswordFile(manifest) : undefined,
    sharedDatabaseCreated: manifest.database?.mode === 'shared' && restoreOptions?.sharedDatabaseCreated ? true : undefined,
    hasSSO: ssoEnabled,
    provides: manifest.provides?.length ? manifest.provides : undefined,
    execSidecars: manifest.exec?.length ? [...manifest.exec] : undefined,
    wants: manifest.wants?.length ? manifest.wants : undefined,
    aiConnectionPending: usesManagedAI(manifest, config)
      && config.aiSettings?.externalInstallationId
      && config.aiSettings.ownerUserId
      ? {
          externalInstallationId: config.aiSettings.externalInstallationId,
          ownerUserId: config.aiSettings.ownerUserId,
        }
      : undefined,
    ...aiModelsField(config.aiModels),
    usePerAppBridge: true,
  };
}

/** The shared folders (`shared:` groups) the app mounts; installing it approves them. */
function sharedFoldersOf(manifest: AppManifest): string[] | undefined {
  const groups = [...new Set(manifest.containers.flatMap((container) =>
    container.volumes.map((volume) => volume.storageGroup).filter((group): group is string => Boolean(group))))].sort();
  return groups.length ? groups : undefined;
}

export function preflightManifestStorage(manifest: AppManifest): void {
  const containers = new Map(manifest.containers.map((container) => [container.name, container]));
  for (const container of manifest.containers) {
    const names = new Set<string>();
    for (const volume of container.volumes) {
      if (names.has(volume.name)) throw new Error(`Container ${container.name} declares duplicate storage name ${volume.name}`);
      names.add(volume.name);
      if (!volume.container.startsWith('/') || path.posix.normalize(volume.container) !== volume.container) {
        throw new Error('App storage mount path is invalid');
      }
    }
  }
  for (const configFile of manifest.configFiles) {
    const container = containers.get(configFile.container);
    if (!container) throw new Error('App configuration targets an unknown container');
    const target = path.posix.normalize(configFile.path);
    if (!target.startsWith('/') || target !== configFile.path) throw new Error('App configuration target is invalid');
    const match = deepestConfigStorageMount(
      container.volumes.map((volume) => ({
        ...volume,
        containerPath: volume.container,
        readOnly: volume.read_only,
        ephemeral: volume.type === 'cache' && !volume.sourceVolume,
      })),
      target,
    );
    if (!match) throw new Error('App configuration must target declared app storage');
    if (!match.relativePath) throw new Error('App configuration must target a file inside declared app storage');
    if (match.mount.readOnly) throw new Error('App configuration cannot target read-only storage');
    if (match.mount.ephemeral) throw new Error('App configuration cannot target ephemeral cache storage');
    const mounts = container.volumes.map(volume => {
      const owner = volume.sourceVolume
        ? containers.get(volume.sourceContainer ?? container.name)?.volumes.find(v => v.name === volume.sourceVolume)
        : volume;
      return { path: volume.container, excluded: owner?.backup === false };
    });
    if (unprotectedConfigPath(target, manifest.metadata.id, mounts)) {
      throw new Error('Generated files need a backed-up folder for restore and rollback.');
    }
  }
}

async function ensureRoute(params: Parameters<typeof addRoute>[0]): Promise<void> {
  await addRoute(params);
}

async function preflightInstallResources(
  manifest: AppManifest,
  config: InstallConfig,
  ssoEnabled: boolean,
  restoreOptions?: RestoreOptions,
): Promise<void> {
  const appId = manifest.metadata.id;
  const durableApps = await listInstalledApps();
  const durable = durableApps.find((metadata) => metadata.appId === appId);
  if (durable?.cleanupPending) {
    // The hint follows the mode the removal was asked with (recorded on its lease), so it never deletes kept data.
    const { getAppNetworkLease, removalModeOf } = await import('../incus/app-network');
    const mode = removalModeOf((await getAppNetworkLease(appId).catch(() => null))?.failure?.stage);
    throw new AppNetworkOperationConflictError(`The removal of ${appId} did not finish; finish it first: `
      + (mode === 'keep-data' ? `youeye app remove ${appId} --keep-data`
        : mode === 'delete-data' ? `youeye app remove ${appId} --delete-data`
          : `youeye app remove ${appId} (add --delete-data to delete its data)`));
  }
  if (durable) {
    throw new AppNetworkOperationConflictError(`App ${appId} already has durable install metadata`);
  }
  if (await getInstalledApp(appId)) {
    throw new AppNetworkOperationConflictError(`App ${appId} is already present in installed application state`);
  }

  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!dnsLabel.test(config.subdomain)
    || config.domain.length > 253
    || config.domain.split('.').some((label) => !dnsLabel.test(label))) {
    throw new Error('App subdomain or platform domain is invalid');
  }
  const hostname = `${config.subdomain}.${config.domain}`;
  // The app's other web addresses (`routes:`): one label each, checked like its own host.
  const { recordedHosts, routeHost, routeLabelProblem } = await import('./app-routes');
  const labelProblem = routeLabelProblem(config.subdomain, manifest.routes);
  if (labelProblem) throw new AppNetworkOperationConflictError(labelProblem);
  const hostnames = [hostname, ...(manifest.routes ?? []).map((route) => routeHost(config.subdomain, route.name, config.domain))];
  const durableHostnameCollision = durableApps.find((metadata) =>
    `${metadata.subdomain}.${metadata.domain}` === hostname,
  );
  if (durableHostnameCollision) {
    throw new AppNetworkOperationConflictError(
      `Hostname ${hostname} is already reserved by ${durableHostnameCollision.appId}`,
    );
  }
  const reserved = recordedHosts(durableApps, appId);
  const reservedHost = hostnames.find((host) => reserved.has(host));
  if (reservedHost) throw new AppNetworkOperationConflictError(`Hostname ${reservedHost} is already reserved by another app`);
  const routeCollision = (await getRoutes()).find((route) => route.hostname && hostnames.includes(route.hostname));
  if (routeCollision) {
    throw new AppNetworkOperationConflictError(
      `App ${appId} conflicts with existing route ${routeCollision.id} for ${routeCollision.hostname}`,
    );
  }
  // Container names are exact and unambiguous: refuse names another installed or retained app
  // records (app `foo` + sidecar `bar` vs app `foo-bar`), and any name Incus already holds.
  // A same-name instance is never replaced, reused or deleted.
  // A job's container (`app-<id>-<job>`) is made for each run: its name is held like a container's.
  const containerNames = [
    ...manifest.containers.map((container) => getContainerName(appId, container.name, manifest.containers.length)),
    ...(manifest.jobs ?? []).map((job) => `app-${appId}-${job.name}`),
  ];
  try {
    assertContainerNamesAvailable(appId, containerNames, [...durableApps, ...await listRetainedApps()]);
    await assertInstancesAbsent(containerNames);
  } catch (error) {
    if (error instanceof InstanceOwnershipError) throw new AppNetworkOperationConflictError(error.message);
    throw error;
  }

  // Pi-hole answered before the install took its locks (installApp, waitForPiholeWeb).
  const { getCNAMERecords, getDNSRecords } = await import('../apps/pihole-api');
  const [cnames, dnsRecords] = await Promise.all([getCNAMERecords({ waitForSeat: true }), getDNSRecords({ waitForSeat: true })]);
  const recorded = hostnames.find((host) => cnames.some((record) => record.domain === host)
    || dnsRecords.some((record) => record.domain === host));
  if (recorded) throw new AppNetworkOperationConflictError(`Hostname ${recorded} already has a DNS record`);

  const uiCollision = await execCommand('youeye-postgres', [
    'psql', '-U', 'youeye', '-d', 'youeye_ui', '-v', 'ON_ERROR_STOP=1', '-tAc',
    `SELECT 1 FROM apps WHERE id='${appId}' OR subdomain='${config.subdomain}' LIMIT 1`,
  ], { timeout: 10_000 });
  if (uiCollision.exitCode !== 0) throw new Error('Dashboard registration collision preflight could not be completed');
  if (uiCollision.stdout.trim() === '1') {
    throw new AppNetworkOperationConflictError('App ID or subdomain already exists in dashboard registration state');
  }

  if (ssoEnabled) {
    const { getClient } = await import('@/lib/identity/store');
    // One an earlier installation left goes first, when nothing else of it is here.
    if (await getClient(`youeye-app-${appId}`)
      && (restoreOptions || !await import('./reconciler').then((reconciler) => reconciler.clearLeftoverSignInClient(appId)))) {
      throw new AppNetworkOperationConflictError(`App ${appId} already has an identity OAuth client`);
    }
  }

  if (!restoreOptions) {
    // A fresh install never takes over an earlier installation's volumes: a removal that did not finish left
    // them, and the new install would start on the old data with new secrets. Checked first, so its --force hint is
    // what such a box shows. Retained data (keep-data) keeps its adoption path, which refuses a plain install itself.
    if (!(await listRetainedApps()).some((retained) => retained.appId === appId)) {
      const leftovers = await findAppOwnedVolumes(appId);
      if (leftovers.length) {
        throw new AppNetworkOperationConflictError(
          `Data of an earlier ${appId} installation is still on this box (${leftovers.map((volume) => volume.name).join(', ')}); `
          + `a new install would take it over. Finish its removal first: youeye app remove ${appId} --force --delete-data (deletes it)`,
        );
      }
    }
    // The app directory (install.json, secrets) and the generated CA directory; uninstall with
    // delete-data removes both, so a reinstall passes.
    const orphanPath = leftoverAppPaths(appId)[0];
    if (orphanPath) {
      throw new AppNetworkOperationConflictError(
        `Files of an earlier ${appId} installation are still on this box. Finish its removal first: `
        + `youeye app remove ${appId} --force --delete-data (deletes them)`,
      );
    }
  }

  const database = manifest.database;
  if (database?.mode === 'shared' && database.name && database.user) {
    const identifierPattern = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
    if (!identifierPattern.test(database.name) || !identifierPattern.test(database.user)) {
      throw new Error('Shared database name and user must be safe PostgreSQL identifiers');
    }
    // A partial keep can have only a role or credential left. Reserve the
    // original pair so a later app cannot be mistaken for a survivor.
    const durableDatabaseCollision = [...durableApps, ...await listRetainedApps()].find((metadata) =>
      metadata.appId !== appId && metadata.databaseMode === 'shared'
      && (metadata.databaseName === database.name || metadata.databaseUser === database.user),
    );
    if (durableDatabaseCollision) {
      throw new AppNetworkOperationConflictError(
        `Shared database resources are already reserved by ${durableDatabaseCollision.appId}`,
      );
    }
    if (!restoreOptions) {
      const existing = await execCommand('youeye-postgres', [
        'psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-tAc',
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_database WHERE datname='${database.name}') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${database.user}') THEN 1 ELSE 0 END`,
      ], { timeout: 10_000 });
      if (existing.exitCode !== 0) throw new Error('Shared database collision preflight could not be completed');
      if (existing.stdout.trim() === '1') {
        throw new AppNetworkOperationConflictError(
          `App ${appId} has retained shared database resources; use supported recovery before retrying`,
        );
      }
    }
  }
}

// ─── Dashboard Registration ───────────────────────────────

async function readBridgeToken(): Promise<string | null> {
  try {
    const { readFileSync } = await import('fs');
    return readFileSync('/etc/youeye/ui-bridge-token', 'utf-8').trim();
  } catch {
    return process.env.UI_BRIDGE_TOKEN ?? null;
  }
}

async function registerAppWithUI(
  appId: string,
  name: string,
  subdomain: string,
  containerName: string,
  port: number,
  icon: string | null,
  ssoEntryUrl?: string,
  linkHandlers?: Array<{ type: string; description: string; endpoint?: string; triggers: string[] }>,
  manifest?: Record<string, unknown>,
  extras: UIRegistrationExtras = {},
): Promise<void> {
  const uiIP = await getIncusContainerIP('youeye-ui');
  if (!uiIP) throw new Error('YE-UI container IP is unavailable');

  const bridgeToken = await readBridgeToken();
  if (!bridgeToken) throw new Error('UI bridge token is unavailable');
  const containerUrl = port ? `http://${containerName}.${CONTAINER_DOMAIN}:${port}` : `http://${containerName}.${CONTAINER_DOMAIN}`;

  const payload: Record<string, unknown> = {
    id: appId, name, container_url: containerUrl, subdomain, icon,
    sso_entry_url: ssoEntryUrl,
  };
  if (linkHandlers && linkHandlers.length > 0) {
    payload.link_handlers = linkHandlers;
  }
  if (manifest) {
    payload.manifest = manifest;
  }
  // The bundle that installed it, and (only for a fresh install) `new_install`: the dashboard places a new app once.
  Object.assign(payload, extras);

  const res = await fetch(`http://${uiIP}:3000/api/v1/apps/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(bridgeToken ? { 'X-UI-Bridge-Token': bridgeToken } : {}),
    },
    body: JSON.stringify(payload),
  }).finally(forgetUIRegistrations);

  if (!res.ok) {
    throw new Error(`UI registration failed with HTTP ${res.status}`);
  }
  // Its icon for dark mode follows (the dashboard gives a new picture a light tile until then).
  requestAppIconsSync({ registered: true });
}

async function unregisterAppWithUI(appId: string, keepData = false): Promise<void> {
  const uiIP = await getIncusContainerIP('youeye-ui');
  if (!uiIP) throw new Error('YE-UI container IP is unavailable');
  const bridgeToken = await readBridgeToken();
  if (!bridgeToken) throw new Error('UI bridge token is unavailable');
  const response = await fetch(`http://${uiIP}:3000/api/v1/apps/${encodeURIComponent(appId)}/unregister`, {
    method: 'DELETE',
    headers: { 'X-UI-Bridge-Token': bridgeToken, 'X-YouEye-Keep-Data': keepData ? 'true' : 'false' },
  }).finally(forgetUIRegistrations);
  if (!response.ok && response.status !== 404) {
    throw new Error(`UI unregister failed with HTTP ${response.status}`);
  }
}

/**
 * Push ONLY the SSO entry URL for an already-registered app to the UI.
 *
 * Apps whose SSO is wired by a post-install integration (Jellyfin, Nextcloud,
 * Immich, Memos, Audiobookshelf, …) have no `sso` block in their app manifest,
 * so the main install registers them with `sso_entry_url = null`. The integration
 * manifest carries `sso.entry_url`, but it is applied AFTER the app is registered.
 * This sends just that field so the drawer/header link to the SSO login path.
 *
 * Token-safe: omits token_hash, icon, name and container URL, so the UI preserves
 * the existing bridge token and all other app fields untouched. Best-effort —
 * a failure here only degrades the launch link, it does not break the install.
 */
export async function pushSsoEntryUrlToUI(appId: string, entryUrl: string | null): Promise<void> {
  const uiIP = await getIncusContainerIP('youeye-ui');
  if (!uiIP) throw new Error('YE-UI container IP is unavailable');

  const bridgeToken = await readBridgeToken();
  if (!bridgeToken) throw new Error('UI bridge token is unavailable');
  const res = await fetch(`http://${uiIP}:3000/api/v1/apps/sso-entry-url`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(bridgeToken ? { 'X-UI-Bridge-Token': bridgeToken } : {}),
    },
    body: JSON.stringify({ id: appId, sso_entry_url: entryUrl }),
  });

  if (!res.ok) {
    throw new Error(`UI SSO entry URL update failed with HTTP ${res.status}`);
  }
}

// ─── Env File Writer ──────────────────────────────────────

async function writeEnvToContainer(
  containerName: string,
  env: Record<string, string>,
): Promise<void> {
  const content = envToString(env);
  await incusUploadFile(
    containerName,
    `/etc/${containerName}.env`,
    Buffer.from(content, 'utf8'),
    { timeout: 10_000, mode: '0600' },
  );
  if (!Buffer.from(content, 'utf8').equals(await incusDownloadFile(containerName, `/etc/${containerName}.env`))) {
    throw new Error('Protected runtime environment did not read back');
  }
}

// ─── Shared Postgres Setup ────────────────────────────────

async function setupSharedPostgres(
  dbName: string,
  dbUser: string,
  dbPassword: string,
  rollbackCtx: RollbackContext,
): Promise<void> {
  const POSTGRES_CONTAINER = 'youeye-postgres';
  const identifierPattern = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
  if (!identifierPattern.test(dbName) || !identifierPattern.test(dbUser)) {
    throw new Error('Shared database name and user must be safe PostgreSQL identifiers');
  }
  const quotedName = `"${dbName}"`;
  const quotedUser = `"${dbUser}"`;

  // Verify postgres container is reachable before proceeding
  try {
    const check = await execShell(POSTGRES_CONTAINER, 'pg_isready -U youeye', { timeout: 5_000 });
    if (check.exitCode !== 0) {
      throw new Error('PostgreSQL is not running. Cannot install apps that require a database.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('PostgreSQL is not running')) throw err;
    throw new Error(`PostgreSQL is unreachable: ${err}. Cannot install apps that require a database.`);
  }

  const lockId = `db-${createHash('sha256').update(`${dbName}\0${dbUser}`).digest('hex').slice(0, 40)}`;
  await withAppNetworkOperationLock(lockId, 'database-create', async () => {
    const resourceExists = async (kind: 'database' | 'role', name: string): Promise<boolean> => {
      const table = kind === 'database' ? 'pg_database' : 'pg_roles';
      const column = kind === 'database' ? 'datname' : 'rolname';
      const result = await execCommand(
        POSTGRES_CONTAINER,
        ['psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-tAc', `SELECT 1 FROM ${table} WHERE ${column}='${name}'`],
        { timeout: 10_000 },
      );
      if (result.exitCode !== 0) throw new Error(`Could not observe shared ${kind} state`);
      return result.stdout.trim() === '1';
    };
    const collision = await execCommand(
      POSTGRES_CONTAINER,
      ['psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-tAc',
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_database WHERE datname='${dbName}') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${dbUser}') THEN 1 ELSE 0 END`],
      { timeout: 10_000 },
    );
    if (collision.exitCode !== 0) throw new Error('Shared database collision check failed');
    if (collision.stdout.trim() === '1') {
      throw new AppNetworkOperationConflictError('Shared database resources already exist');
    }

    const passwordSql = `CREATE ROLE ${quotedUser} LOGIN PASSWORD '${dbPassword.replace(/'/g, "''")}';\n`;
    const passwordFile = `/tmp/youeye-role-${randomUUID()}.sql`;
    await incusUploadFile(POSTGRES_CONTAINER, passwordFile, Buffer.from(passwordSql, 'utf8'), {
      timeout: 10_000,
      mode: '0600',
    });
    try {
      try {
        const roleResult = await execCommand(
          POSTGRES_CONTAINER,
          ['psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-f', passwordFile],
          { timeout: 10_000 },
        );
        if (roleResult.exitCode !== 0) throw new Error('Failed to create shared database role');
        rollbackCtx.databaseUserCreated = true;
      } catch (error) {
        // The pre-check proved absence while this cross-app DB lock was held, so
        // an observed role after an uncertain response belongs to this attempt.
        rollbackCtx.databaseUserCreated = await resourceExists('role', dbUser);
        throw error;
      }
    } finally {
      await execCommand(POSTGRES_CONTAINER, ['rm', '-f', passwordFile], { timeout: 5_000 }).catch(() => undefined);
    }

    try {
      const createResult = await execCommand(
        POSTGRES_CONTAINER,
        ['psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${quotedName} OWNER ${quotedUser}`],
        { timeout: 10_000 },
      );
      if (createResult.exitCode !== 0) throw new Error('Failed to create shared database');
      rollbackCtx.databaseCreated = true;
    } catch (error) {
      rollbackCtx.databaseCreated = await resourceExists('database', dbName);
      throw error;
    }
  });
}

// ─── OCI Manifest Builder ─────────────────────────────────

/**
 * An install's jobs, in order: `install` jobs, or the `update` jobs when the app's data came back (a restore, a
 * keep-data reinstall), whose data is already past what an install job sets up. A failure throws, and the install
 * rolls back. Returns the step count after them.
 */
async function runInstallJobs(manifest: AppManifest, input: {
  owner: InstanceOwner;
  ctx: Partial<VariableContext>;
  platform: Record<string, string>;
  storageVolumes: StorageVolumeMeta[];
  nic: Record<string, Record<string, string>>;
  dataCameBack: boolean;
  signal?: AbortSignal;
  step: number;
  totalSteps: number;
  onEvent: InstallEventCallback;
  checkCancelled: () => void;
  /** A job container is about to be made: the rollback deletes it if a run leaves it. */
  created: (containerName: string) => void;
}): Promise<number> {
  const { installJobs, jobVolumes, runAppJob, AppJobError, jobContainerName } = await import('./app-jobs');
  const { jobFailedMessage, jobSecrets } = await import('./job-message');
  const run = new Set(installJobs(manifest, input.dataCameBack).map((job) => job.name));
  const mainName = getContainerName(manifest.metadata.id, (manifest.containers.find((c) => c.primary) ?? manifest.containers[0]).name, manifest.containers.length);
  const mainVolumes = volumesForContainer(input.storageVolumes, mainName);
  let step = input.step;
  for (const job of manifest.jobs ?? []) {
    input.checkCancelled();
    step++;
    if (!run.has(job.name)) {
      emit(input.onEvent, step, input.totalSteps, 'skipped', input.dataCameBack
        ? `The job ${job.name} is not run: the app's data came back`
        : `The job ${job.name} runs at updates only`);
      continue;
    }
    emit(input.onEvent, step, input.totalSteps, 'running', `Running the job ${job.name}...`);
    const started = Date.now();
    const environment = withPlatformVariables(resolveEnvironment(job.environment, input.ctx), input.platform, Object.keys(job.environment));
    input.created(jobContainerName(input.owner.appId, job.name));
    try {
      // A job that runs the app's own image file takes it from the image store, loaded there once.
      const file = manifest.containers.map((container) => fileImageOf(container)).find((image) => image?.image === job.image);
      const imageFingerprint = file
        ? (await stageFileImage(file, { what: `the image of ${manifest.metadata.name}` })).fingerprint : undefined;
      const result = await runAppJob({
        owner: input.owner, job, image: job.image, ...(imageFingerprint ? { imageFingerprint } : {}),
        environment, secrets: jobSecrets(manifest, job, input.ctx), nic: input.nic, signal: input.signal,
        command: job.command?.map((word) => resolveVariables(word, input.ctx)),
        volumes: jobVolumes(job, mainVolumes),
      });
      input.onEvent({ step, totalSteps: input.totalSteps, status: 'success', message: `The job ${job.name} finished`,
        duration: Date.now() - started, ...(result.output ? { detail: result.output } : {}) });
    } catch (error) {
      input.onEvent({
        step, totalSteps: input.totalSteps, status: 'error',
        message: jobFailedMessage(job.name, error instanceof AppJobError ? error.personMessage : undefined),
        duration: Date.now() - started,
        detail: error instanceof AppJobError && error.output ? `${error.message}\n${error.output}` : error instanceof Error ? error.message : String(error),
        errorContext: { suggestion: 'A setup job of the app did not finish. The install is undone.' },
      });
      // A job that never ran: its container's deployment says why.
      throw error instanceof AppJobError ? error : deployError(jobContainerName(input.owner.appId, job.name), error);
    }
  }
  return step;
}

function buildOCIManifest(
  spec: ContainerSpec,
  containerName: string,
  appId: string,
  resolvedEnv: Record<string, string>,
  storageVolumes: StorageVolumeMeta[],
  imageFingerprint?: string,
  trustBundle?: { hostPath: string; containerPath: string },
): OCIManifest {
  const volumes: OCIManifest['volumes'] = storageVolumes.map((volume) => ({
    kind: 'custom',
    pool: volume.pool,
    source: volume.sourcePath ? `${volume.name}/${volume.sourcePath}` : volume.name,
    container: volume.containerPath,
    readOnly: volume.readOnly,
  }));
  if (trustBundle) {
    volumes.push({
      kind: 'bind',
      host: path.dirname(trustBundle.hostPath),
      container: path.dirname(trustBundle.containerPath),
      readOnly: true,
    });
  }

  return {
    name: appId,
    displayName: containerName,
    image: spec.image,
    imageFingerprint,
    containerName,
    command: spec.command,
    ports: [],
    environment: resolvedEnv,
    volumes,
  };
}

/**
 * Set the platform variables in a native container's instance environment (`environment.*`), where the settings
 * propagation keeps them current; a key the app's own env file declares (`declared`) is left to the app.
 */
async function setPlatformConfig(containerName: string, platform: Record<string, string>, declared: string[]): Promise<void> {
  const config = Object.fromEntries(Object.entries(withPlatformVariables({}, platform, declared))
    .map(([key, value]) => [`environment.${key}`, value]));
  const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(containerName)}`, { config });
  if (patched.type === 'error') throw new Error(`Platform environment of ${containerName} could not be set`);
}

/** The `lan0` MAC address of the record a keep-data uninstall left, so a reinstall keeps the app's address. */
async function retainedLanHwaddr(appId: string): Promise<string | undefined> {
  try {
    const { readRetainedInstallMetadata } = await import('./metadata');
    return (await readRetainedInstallMetadata(appId))?.lan?.hwaddr;
  } catch {
    return undefined;
  }
}

// ─── Main Install Function ────────────────────────────────

export async function installApp(
  manifest: AppManifest,
  config: InstallConfig,
  onEvent: InstallEventCallback,
  signal?: AbortSignal,
  restoreOptions?: RestoreOptions
): Promise<void> {
  const appId = manifest.metadata.id;
  // Sign in with YouEye only (an app with `gate_bypass:` from a market): the request's choice, on by default. Decided
  // once here, so the gate, who may enter, the record and every render (`${access.youeye_sign_in}`) agree.
  config = { ...config, youeyeSignIn: installYouEyeSignIn(manifest, sourceTakesPublicAccess(config.sourceId), config) };
  const dbMode = manifest.database?.mode ?? 'none';
  const dbName = manifest.database?.name ?? '';
  const dbUser = manifest.database?.user ?? '';
  const rollbackCtx: RollbackContext = {
    containerNames: [],
    appId,
    subdomain: config.subdomain,
    domain: config.domain,
    routeHosts: (manifest.routes ?? []).map((route) => `${config.subdomain}-${route.name}.${config.domain}`),
    dbName: (dbMode === 'shared' && dbName) ? dbName : undefined,
    dbUser: (dbMode === 'shared' && dbUser) ? dbUser : undefined,
    preserveData: !!restoreOptions,
  };

  // In the first minute after a boot Spine may not have started Pi-hole yet: wait for its web (up to 90 s) before the
  // install takes the app inventory and the platform's shared hold, so a System update is not kept waiting behind it.
  // A Pi-hole stopped while the box runs fails here after 5 s (a restart is shorter), one running for minutes without answering after 15 s
  // more; both are named.
  await (await import('../apps/pihole-ready')).waitForPiholeWeb();

  /** Set while the install has an access record and `rollbackInstall` is not in charge yet. */
  let failedBeforeRollback: (() => Promise<void>) | undefined;
  const closingRecord = async (install: () => Promise<void>) => {
    try {
      await install();
    } catch (error) {
      await failedBeforeRollback?.();
      throw error;
    }
  };
  await withAppInventory(() => withAppLifecycle(appId, () => withPortReservation(appId, () => withAppNetworkOperationLock(appId, 'install', () => closingRecord(async () => {
    // An app that needs a newer YouEye is refused before anything is created.
    await assertYouEyeRequirement(manifest);
    // Household folders: refused here with their sentences (a kind no dictionary knows, a whole space not granted);
    // each path folder points at its place in its space's volume. A restore, and a reinstall over kept data (whose
    // adoption below checks it is this app's), keep what the app had. New folders are recorded once nothing refuses.
    const { keptFoldersOf, prepareHouseholdFolders } = await import('./household-folders');
    const { OFFICIAL_MARKET_SOURCE_ID } = await import('./source');
    const household = await prepareHouseholdFolders(manifest, config.sourceId ?? OFFICIAL_MARKET_SOURCE_ID, restoreOptions
      ? { folders: restoreOptions.keptHouseholdFolders, whole: restoreOptions.keptWholeSpaces }
      : keptFoldersOf(await import('./metadata').then((metadata) => metadata.readRetainedInstallMetadata(appId)).catch(() => null)));
    config.householdFolders = household.installed.length ? household.installed : undefined;
    const restoringBackup = Boolean(restoreOptions);
    if (!restoreOptions) {
      const { prepareRetainedAdoption } = await import('@/lib/admission/retained-data');
      restoreOptions = await prepareRetainedAdoption(manifest, config);
      rollbackCtx.preserveData = Boolean(restoreOptions);
    } else if (config.adoptRetainedData) {
      throw new Error('Retained adoption cannot be combined with backup restore');
    }
    // An away-from-home app's switches: a restore's, else kept data's, else both off (applyRemoteAccessInstallChoices).
    // The box must know the values the app's templates need.
    if (manifest.capabilities?.remote_access) {
      const { applyRemoteAccessInstallChoices, keptRemoteAccessOf } = await import('./remote-access');
      let kept = config.restoredRemoteAccess ?? null;
      if (!kept && restoreOptions?.retainedRuntimes) {
        const { readRetainedInstallMetadata } = await import('./metadata');
        kept = keptRemoteAccessOf(await readRetainedInstallMetadata(appId).catch(() => null));
      }
      applyRemoteAccessInstallChoices(config, manifest.capabilities.remote_access, kept);
    } else {
      delete config.remoteAccess;
    }
    {
      const homeNetwork = await import('./remote-access');
      if (homeNetwork.homeNetworkNeeds(manifest).any || config.remoteAccess) {
        const home = await homeNetwork.readHomeNetwork();
        const problem = homeNetwork.homeNetworkProblem(manifest, home)
          ?? (config.remoteAccess?.homeNetwork && !home.cidr ? homeNetwork.UNKNOWN_HOME_NETWORK : null);
        if (problem) throw new Error(problem);
      }
    }
    // The values the owner types (`inputs:`): unknown names and bad values are refused, and every required input has
    // a value (given now, or kept by a restore or kept data) before anything is created.
    const { planInstallInputs, readStoredInputs } = await import('./app-inputs');
    const storedInputs = restoreOptions?.skipSecrets ? await readStoredInputs(appId, manifest) : {};
    const fqdn = `${config.subdomain}.${config.domain}`;
    const inputHelp = (manifest.inputs ?? []).some((input) => input.required && input.help)
      ? { url: `https://${fqdn}`, fqdn, subdomain: config.subdomain, name: manifest.metadata.name, domain: config.domain,
        siteName: await import('./platform-env').then((m) => m.getPlatformContext()).then((c) => c.siteName, () => 'YouEye') }
      : undefined;
    const inputPlan = planInstallInputs(manifest, config.inputs, storedInputs, restoringBackup && !config.inputs ? 'restore' : 'install', inputHelp);
    if (rollbackCtx.preserveData) {
      rollbackCtx.inputsBefore = Object.fromEntries(Object.keys(inputPlan.write).map((name) => [name, storedInputs[name] ?? null]));
    }
    // The sign-in the owner chose (`credentials[].choose`): an unknown entry, a field that cannot be chosen or a bad
    // value is refused before anything is created; over kept data, also a value for an account the app keeps itself.
    const signInPlan = planInstallSignIn(manifest, config.signIn);
    if (restoreOptions) {
      assertKeptSignIn(manifest, signInPlan);
      if (restoreOptions.skipSecrets) {
        await settleKeptSignIn(appId, restoreOptions.keptInstallationId ?? restoreOptions.restoredIdentity?.installationId);
      }
      rollbackCtx.signInBefore = {
        usernames: Object.fromEntries(await Promise.all(Object.keys(signInPlan.usernames)
          .map(async (id) => [id, await appSignInStore.read(appId, id)] as const))),
        passwords: Object.fromEntries(await Promise.all(Object.keys(signInPlan.passwords)
          .map(async (name) => [name, await readAppSecret(appId, name)] as const))),
      };
    }
    assertPrivateCredentialConfig(manifest.configFiles);
    await preflightManagedAISelection(manifest, config,
      { restoring: restoringBackup, keptAIModels: restoreOptions?.keptAIModels });
    rollbackCtx.aiExternalInstallationId = config.aiSettings?.externalInstallationId;
    const selectedIntegrations = getSelectedIntegrations(manifest, config);
    const ssoEnabled = shouldEnableSSO(manifest, selectedIntegrations);
    const needsSSO = ssoEnabled;
    const { getPendingBridgesForTarget } = await import('../bridges/store');
    const pendingIntegrationCount = (await getPendingBridgesForTarget(appId)).length;
    const requiredAddresses = 1 // bridge gateway
      + manifest.containers.length
      + 1 // Caddy attachment
      + pendingIntegrationCount
      + 4; // DHCP/operational safety margin
    const totalSteps = countSteps(manifest, ssoEnabled, usesManagedAI(manifest, config));
    const operationId = `install-${appId}-${randomUUID()}`;

    // Complete every read-only refusal before entering rollback ownership.
    // In particular, a keep-data uninstall intentionally leaves app-owned
    // custom volumes behind. A later install may adopt only their exact
    // ownership identity; rollback cannot delete retained data it did not create.
    await preflightInstallResources(manifest, config, ssoEnabled, restoreOptions);
    preflightManifestStorage(manifest);
    await preflightAppNetwork(appId, { requiredAddresses, criticalIssuesChecked: restoreOptions?.criticalIssuesChecked });
    // The home network and USB devices: refused here, before anything is created.
    const { planAppDevices } = await import('./app-devices');
    const devicePlan = await planAppDevices(manifest, config, {
      restoring: Boolean(restoreOptions?.restoredIdentity),
      retainedHwaddr: restoreOptions?.retainedRuntimes ? await retainedLanHwaddr(appId) : undefined,
    });
    for (const spec of manifest.containers) {
      if (spec.type !== 'oci' || !manifest.configFiles.some(file => file.container === spec.name)) continue;
      const name = getContainerName(appId, spec.name, manifest.containers.length);
      // A kept runtime is restored as-is without consulting its former registry.
      if (restoreOptions?.retainedRuntimes?.[name]) continue;
      const image = containerImage(spec, recordedGpuPlacement({ gpu: devicePlan.gpuRecord }));
      const file = fileImageOf(spec, image);
      const fingerprint = restoreOptions?.runtimeImages?.[name]
        ?? (file ? (await stageFileImage(file, { what: `the image of ${manifest.metadata.name}` })).fingerprint : undefined);
      const imageConfig = fingerprint ? await (await import('./app-image-file')).localImageConfig(fingerprint)
        : await (await import('@/lib/incus/oci-image-volumes')).imageConfigFor(image);
      const { checkConfigAccess } = await import('./app-format/oci');
      checkConfigAccess(manifest, spec.name, imageConfig.user);
    }
    // Ports on the box's address: decided (and reserved) here, opened after the health checks. A restore opens the
    // backup's ports again; a reinstall from kept data opens the kept ones (with the owner's ports) where the request
    // chose nothing else. One another app took meanwhile stays closed, with a warning.
    const portPlan = await planAppPorts(manifest, { ports: config.ports, restoredPorts: config.restoredPorts,
      keptPorts: restoreOptions?.retainedRuntimes && config.restoredPorts === undefined ? await keptPortsOf(appId) : undefined });
    const { ensureAppAdmission, getAdmissionResourceOwners } = await import('@/lib/admission/store');
    // An access record a removal or an install that ended half-way left: closed when nothing else of it is here.
    if (!restoreOptions) await import('./reconciler').then((reconciler) => reconciler.closeAbandonedAccessRecord(appId));
    // From here on this install has an access record of its own: one that fails and leaves nothing closes it again.
    // A backup restore leaves it as it is.
    const closeRecord = async () => {
      if (restoreOptions?.restoredIdentity || (restoreOptions && !restoreOptions.retainedRuntimes)) return;
      await import('./reconciler').then((reconciler) => reconciler.closeFailedInstallRecord(appId, { adopting: Boolean(restoreOptions) }));
    };
    failedBeforeRollback = closeRecord;
    const admission = await ensureAppAdmission({ appId, actorId: config.admissionActorId,
      // For a new policy and an app that was removed with its data; a reinstall over kept data keeps the policy it had.
      mode: installAccessMode(manifest, config),
      // "Everyone" with YouEye sign-in is a choice (its default is "Only me"); a later reinstall keeps it.
      chosen: config.youeyeSignIn === true && config.accessMode === 'all_users',
      restoredIdentity: restoreOptions?.restoredIdentity,
      adoptRetainedData: Boolean(restoreOptions?.retainedRuntimes), routes: [
      { host: `${config.subdomain}.${config.domain}` },
      // Every other web address of the app is behind the same rules.
      ...(rollbackCtx.routeHosts ?? []).map((host) => ({ host })),
    ] });
    // Its own login off (YouEye sign-in only): a kept open policy closes before anything of the app runs, and a kept
    // "everyone" nobody chose becomes "Only me", as the update that moves an app there does (everyone let in is the
    // app's administrator). An install that asks for everyone keeps it.
    if (!manifest.noWebAddress && config.youeyeSignIn === true) {
      const { closeGateForYouEyeSignIn } = await import('@/lib/admission/store');
      const { closed, onlyMe } = await closeGateForYouEyeSignIn({ appId, actorId: config.admissionActorId, at: 'install',
        version: manifest.version, onlyMeUnlessChosen: config.accessMode !== 'all_users' });
      if (closed) config.youeyeSignInClosedGate = true;
      if (onlyMe) config.youeyeSignInOnlyMe = true;
    }
    config.admissionInstallationId = admission.installationId;
    rollbackCtx.installationId = admission.installationId;
    config.admissionDataOwnerId = admission.ownerId;
    config.admissionResourceOwners = await getAdmissionResourceOwners(appId);
    const recoveredNativeContainers = manifest.containers
      .filter((container) => restoreOptions?.runtimeInstances?.[
        getContainerName(appId, container.name, manifest.containers.length)
      ] || restoreOptions?.retainedRuntimes?.[getContainerName(appId, container.name, manifest.containers.length)])
      .map((container) => container.name);
    const stagedNativeArtifacts = await stageMarketNativeArtifacts(manifest, config, {
      skipContainerNames: recoveredNativeContainers,
    });
    // The recorded release a recovered runtime still runs (without it a restored app is offered its own release).
    const recoveredArtifacts = recoveredNativeArtifacts(
      appId, manifest.version, restoreOptions?.recoveredNativeArtifacts, recoveredNativeContainers);

    failedBeforeRollback = undefined;
    try {
      // A native app's package was checked against its manifest's source.package (size and SHA-256) when it was staged.
      try {
        onEvent({ step: 0, totalSteps, status: 'running', message: 'Reserving isolated /27 app network...' });
        const network = await createAppNetwork(appId, {
          nat: true,
          operationId,
          requiredAddresses,
          installationId: admission.installationId,
          criticalIssuesChecked: restoreOptions?.criticalIssuesChecked,
          containers: describeContainers(manifest),
        });
        await prepareAppEgressAcl(appId, {
          needsSharedDb: dbMode === 'shared',
          needsSSO,
          opensWopi: Boolean(manifest.opens?.wopi),
          needsAI: usesManagedAI(manifest, config),
          ...installReach(manifest, config).installing,
        });
        // Persist the exact recovery map before secrets, databases, identity clients,
        // containers, routes, or UI state can be created. Reconciliation treats this
        // record as non-visible until the final active metadata replaces it.
        const recoveryMetadata = buildInstallRecoveryMetadata(
          manifest,
          config,
          selectedIntegrations,
          ssoEnabled,
          restoreOptions,
        );
        rollbackCtx.forgetHouseholdFolders = await household.record();
        const storageVolumes = await ensureAppStorage(manifest, config);
        if (config.householdFolders) {
          // Incus mounts a place only where it exists: made before any container (never through a link).
          const { makeHouseholdPlaces } = await import('./household-folders');
          await makeHouseholdPlaces(config.householdFolders, storageVolumes);
        }
        recoveryMetadata.storageVolumes = storageVolumes.map(({ created: _created, ...volume }) => volume);
        rollbackCtx.storageVolumes = recoveryMetadata.storageVolumes;
        rollbackCtx.createdStorageVolumes = new Set(
          [
            ...storageVolumes.filter((volume) => volume.created).map((volume) => `${volume.pool}/${volume.name}`),
            ...(restoreOptions?.recoveryCreatedStorage ?? []),
          ],
        );
        recoveryMetadata.nativeArtifacts = describeNativeArtifacts(stagedNativeArtifacts, recoveredArtifacts);
        await saveInstallMetadata(recoveryMetadata);
        onEvent({
          step: 0,
          totalSteps,
          status: 'success',
          message: `Reserved isolated app network ${network.bridgeName} (${network.subnetCIDR})`,
        });
        await installAppLocked(
          manifest,
          config,
          onEvent,
          signal,
          restoreOptions,
          rollbackCtx,
          network.bridgeName,
          recoveryMetadata.storageVolumes,
          stagedNativeArtifacts,
          recoveredArtifacts,
          devicePlan,
          inputPlan,
          portPlan,
          restoringBackup,
          signInPlan,
        );
      } catch (error) {
        if (error instanceof AppServiceIntegrationPending) throw error;
        const rollback = await rollbackInstall(rollbackCtx, onEvent, totalSteps);
        // (One that left something keeps its record for the clean-up that finishes it.)
        if (rollback.clean || restoreOptions?.retainedRuntimes) await closeRecord();
        const rollbackSummary = rollback.clean
          ? 'rollback verified clean'
          : rollback.cleanupPending
            ? 'rollback retained cleanup_pending resources'
            : `rollback incomplete (${rollback.errors.length} error(s))`;
        const reason = error instanceof AppNetworkOperationConflictError
          ? `resource collision: ${error.message}`
          : 'installer stage failed';
        throw new Error(`App installation failed (${reason}); ${rollbackSummary}`, { cause: error });
      }
    } finally {
      await stagedNativeArtifacts.cleanup();
    }
  })))));
  // Pi-hole answers the new app's names for IPv6 too (no data, not the upstream NXDOMAIN): best effort, never fails
  // the install (the health pass writes them too).
  await import('../apps/box-names-dns').then((dns) => dns.refreshBoxHostRecords(`the install of ${appId}`)).catch(() => undefined);
}

/**
 * After `installApp` (never after a backup restore, which brings the app's connections back itself): the connections
 * the owner ticked in the install dialog are made, each as Settings' Approve makes it (the other app's lock is taken
 * then), and one line says what was made and what is left (install-connections.ts). The caller runs it once the
 * install's platform lifecycle hold is released, as a user operation: a consumer's connect file can wait for minutes,
 * and Spine's Control Panel restart or a System update must not wait for that (an approval in Settings does not hold
 * the platform either). `at` is the install's last step, for the progress. Never throws: nothing here fails the install.
 */
export async function connectInstalledApp(
  manifest: AppManifest,
  config: InstallConfig,
  onEvent: InstallEventCallback,
  at: { step: number; totalSteps: number },
): Promise<void> {
  const appId = manifest.metadata.id;
  const send = (status: InstallEvent['status'], message: string) => emit(onEvent, at.step, at.totalSteps, status, message);
  try {
    const { finishInstallConnections } = await import('./install-connections');
    await withUserOperationLockWait(() => finishInstallConnections(appId, config.customName || manifest.metadata.name || appId,
      config.connections ?? [], send, { bundle: config.bundleWiring, ...(config.connectionsPerson ? { person: config.connectionsPerson } : {}) }));
  } catch (error) {
    logOperationFailure(`Connecting ${appId} after its install`, error);
    if (config.connections?.length) {
      send('warning', 'The connections you turned on were not made. They wait in Settings → Apps → Connections.');
    }
  }
}

/**
 * The install's GPU record: the plan's, or for kept images (a restore, a reinstall from kept data) the GPU and the
 * containers on the processor they were chosen for. The containers it keeps on the processor get no GPU device.
 */
function installGpuRecord(devicePlan: AppDevicePlan, restoreOptions: RestoreOptions | undefined): InstallMetadata['gpu'] {
  if (!devicePlan.gpuRecord) return undefined;
  const kept = restoreOptions?.keptImageGpu && (restoreOptions.runtimeImages || restoreOptions.retainedRuntimes)
    ? restoreOptions.keptImageGpu : undefined;
  return kept ? { on: devicePlan.gpuRecord.on, ...gpuPlacementRecord(recordedGpuPlacement({ gpu: kept })) } : devicePlan.gpuRecord;
}

async function installAppLocked(
  manifest: AppManifest,
  config: InstallConfig,
  onEvent: InstallEventCallback,
  signal: AbortSignal | undefined,
  restoreOptions: RestoreOptions | undefined,
  rollbackCtx: RollbackContext,
  appBridgeName: string,
  storageVolumes: StorageVolumeMeta[],
  stagedNativeArtifacts: StagedMarketNativeArtifacts,
  recoveredArtifacts: NonNullable<InstallMetadata['nativeArtifacts']>,
  devicePlan: AppDevicePlan,
  inputPlan: InstallInputPlan,
  portPlan: PortPlan,
  /** A backup restore (not a fresh install, nor a reinstall that takes over kept data). */
  restoringBackup: boolean,
  /** The sign-in the owner chose (`credentials[].choose`), checked before anything was created. */
  signInPlan: InstallSignInPlan,
): Promise<void> {
  const appId = manifest.metadata.id;

  // Determine SSO support from manifest
  const selectedIntegrations = getSelectedIntegrations(manifest, config);
  const identityConfig = await getIdentityProviderConfig();
  const ssoEnabled = shouldEnableSSO(manifest, selectedIntegrations);
  const nativeIdentityIntegrationPlanned = false;
  const totalSteps = countSteps(manifest, ssoEnabled, usesManagedAI(manifest, config));
  let step = 0;

  const dbMode = manifest.database?.mode ?? 'none';
  const dbName = manifest.database?.name ?? '';
  const dbUser = manifest.database?.user ?? '';
  let finalMetadata: InstallMetadata | null = null;
  let dashboardRegistration: {
    displayName: string;
    displayIcon: string | null;
    ssoEntryUrl?: string;
    linkHandlers: NonNullable<AppManifest['capabilities']>['link_handlers'];
  } | null = null;

  function checkCancelled() {
    if (signal?.aborted) throw new Error('Installation cancelled by user');
  }

  // ── Step 1: Generate secrets ────────────────────────────

  checkCancelled();
  step++;
  const secrets: Record<string, string> = {};

  if (restoreOptions?.skipSecrets) {
    emit(onEvent, step, totalSteps, 'running', 'Reading restored secrets...');
    // A secret an update before 0.6.20 never wrote is generated, as in an update (restoredSecrets); any other missing
    // one stops the restore.
    const restored = await restoredSecrets(appId, manifest, async (name) => {
      (rollbackCtx.restoreGeneratedSecrets ??= []).push(name);
      // Recorded before it is written: a restart before the install finishes leaves no secret nobody knows of.
      const recovery = await readInstallMetadata(appId);
      if (!recovery || recovery.lifecycleState !== 'installing') {
        throw new Error('Durable install recovery metadata is unavailable before a secret is generated');
      }
      recordRestoreGeneratedSecret(recovery, manifest, name);
      await saveInstallMetadata(recovery);
    });
    Object.assign(secrets, restored.values);
    for (const name of restored.generated) {
      emit(onEvent, step, totalSteps, 'success', `Generated ${name}: no earlier YouEye wrote it, and nothing used it`);
    }
    emit(onEvent, step, totalSteps, 'success', 'Secrets read from backup');
  } else {
    emit(onEvent, step, totalSteps, 'running', 'Generating secrets...');
    for (const secret of manifest.secrets) {
      // A password the owner chose is written below instead.
      if (Object.hasOwn(signInPlan.passwords, secret.name)) continue;
      const generator = secretGenerator(secret.generator, secret.length);
      secrets[secret.name] = await getOrCreateAppSecret(appId, secret.name, generator);
    }
    emit(onEvent, step, totalSteps, 'success', 'Secrets generated');
  }
  // The sign-in the owner chose: a password in its secret file (over the generated or restored one), a user name in
  // the sign-in store. The event says that it was saved, never a value.
  const chosenPasswords = Object.entries(signInPlan.passwords);
  const chosenUsernames = Object.entries(signInPlan.usernames);
  for (const [name, value] of chosenPasswords) {
    await writeAppSecret(appId, name, value);
    secrets[name] = value;
  }
  for (const [id, value] of chosenUsernames) await appSignInStore.write(appId, id, value);
  if (chosenPasswords.length || chosenUsernames.length) emit(onEvent, step, totalSteps, 'success', 'Saved the sign-in you chose');
  // The values the owner gave (`inputs:`), beside the secrets; the event names how many, never a value.
  const givenInputs = Object.entries(inputPlan.write);
  if (givenInputs.length) {
    const { appInputStore } = await import('./app-inputs');
    for (const [name, value] of givenInputs) await appInputStore.write(appId, name, value);
    emit(onEvent, step, totalSteps, 'success', `Saved ${givenInputs.length} value${givenInputs.length > 1 ? 's' : ''} you gave`);
  }

  let aiConnection: InstallMetadata['aiConnection'];
  if (usesManagedAI(manifest, config)) {
    checkCancelled();
    step++;
    emit(onEvent, step, totalSteps, 'running', 'Connecting this app to AI Settings...');
    aiConnection = await provisionManagedAI(
      manifest,
      config,
      rollbackCtx,
      restoreOptions?.restoredManagedAI,
    ) ?? undefined;
    const recovery = await readInstallMetadata(appId);
    if (!recovery || recovery.lifecycleState !== 'installing' || !aiConnection) {
      throw new Error('Managed AI recovery state could not be committed');
    }
    recovery.aiConnection = aiConnection;
    delete recovery.aiConnectionPending;
    await saveInstallMetadata(recovery);
    emit(onEvent, step, totalSteps, 'success', `Connected to ${aiConnection.groupName}`);
  }

  // ── Step 2: Setup shared PostgreSQL ─────────────────────

  // The database password is the app's `db_password` secret (shared or own database).
  let dbPassword = dbMode === 'own' ? secrets.db_password ?? '' : '';
  // Whether the shared database and role belong to this installation (uninstall drops only those).
  let sharedDatabaseCreated = dbMode === 'shared' && Boolean(restoreOptions?.sharedDatabaseCreated);
  if (dbMode === 'shared' && dbName && dbUser) {
    checkCancelled();
    step++;
    dbPassword = secrets.db_password || generatePassword(32);
    if (restoreOptions?.skipDatabase) {
      emit(onEvent, step, totalSteps, 'skipped', 'Database setup skipped (restored from backup)');
    } else {
      emit(onEvent, step, totalSteps, 'running', 'Setting up shared database...');
      try {
        await setupSharedPostgres(dbName, dbUser, dbPassword, rollbackCtx);
        sharedDatabaseCreated = true;
        const created = await readInstallMetadata(appId);
        if (!created || created.lifecycleState !== 'installing') {
          throw new Error('Durable install recovery metadata is unavailable after database creation');
        }
        created.sharedDatabaseCreated = true;
        await saveInstallMetadata(created);
        emit(onEvent, step, totalSteps, 'success', 'Database ready');
      } catch (err) {
        emit(onEvent, step, totalSteps, 'error', 'Failed to setup database', 'Shared database setup failed');
        throw err;
      }
    }
  }

  // ── Step 4: Pre-deploy SSO — create identity OAuth client ───────

  let ssoSlug: string | undefined;
  let ssoClientId: string | undefined;
  let ssoResult: SsoClient | undefined;

  if (ssoEnabled && manifest.sso) {
    checkCancelled();
    step++;
    emit(onEvent, step, totalSteps, 'running', `Creating ${identityConfig.name} SSO client...`);
    try {
      ssoSlug = `youeye-app-${appId}`;
      const appUrl = `https://${config.subdomain}.${config.domain}`;

      // Build redirect URIs from callback_path + additional_callbacks
      const redirectUris: string[] = [];
      const prelimCtx = await buildCanonicalContext(manifest, config, undefined, dbPassword);
      prelimCtx.secret = secrets;
      prelimCtx.input = inputPlan.values;

      // Callbacks are paths on the app itself (never another host), or custom-scheme URIs of
      // the app's own clients (e.g. app.immich:///oauth-callback), which are used as written.
      for (const callback of [manifest.sso.callback_path, ...manifest.sso.additional_callbacks]) {
        redirectUris.push(callback.startsWith('/') ? `${appUrl}${resolveVariables(callback, prelimCtx)}` : callback);
      }

      rollbackCtx.ssoSlug = ssoSlug;
      const result = await createOAuthClient({
        clientId: ssoSlug,
        name: manifest.metadata.name,
        redirectUris,
        postLogoutRedirectUris: [`https://${config.domain}/`, appUrl + '/'],
        backchannelLogoutUri: manifest.sso.backchannel_logout_path
          ? `${appUrl}${manifest.sso.backchannel_logout_path}` : undefined,
        scopes: oauthScopesForManifest(manifest),
        roleClaim: manifest.sso.role_claim ?? null,
        publicIssuer: manifest.sso.public_issuer === true,
      });

      ssoClientId = result.clientId;
      ssoResult = { clientId: result.clientId, clientSecret: result.clientSecret, slug: ssoSlug, callbackUrl: redirectUris[0] };

      emit(onEvent, step, totalSteps, 'success', `${identityConfig.name} SSO client created`);
    } catch (err) {
      emit(onEvent, step, totalSteps, 'error', 'Failed to create SSO application', 'Identity client creation failed');
      await rollbackInstall(rollbackCtx, onEvent, totalSteps);
      throw err;
    }
  }

  // ── Step 4b: Forward-auth proxy (for apps without native SSO) ──
  // If the app has no `sso` section but forward-auth is not disabled,
  // mark it for a YouEye ID forward-auth handler when Caddy is configured.

  let forwardAuthEnabled = false;
  // The record's `forwardAuthEnabled` keeps its 0.6.18 meaning for older readers: for apps with no login of
  // their own it is the "Only <site> users" switch (not public access); apps that do their own YouEye ID login keep the
  // old optional `forwardAuthGate` flag. The gate itself is decided by the admission policy (`publicAccess`).
  const hasOwnAccountLogin = ssoEnabled || nativeIdentityIntegrationPlanned;
  const forwardAuthChoice = hasOwnAccountLogin
    ? config.forwardAuthGate
    : !installWantsPublicAccess(manifest, config);
  const useForwardAuth = resolveForwardAuth(
    manifest,
    hasOwnAccountLogin,
    forwardAuthChoice
  );

  if (useForwardAuth) {
    try {
      const faSlug = `youeye-fa-${appId}`;
      rollbackCtx.forwardAuthSlug = faSlug;
      forwardAuthEnabled = true;
      emit(onEvent, step, totalSteps, 'success', `${identityConfig.name} forward-auth selected`);
    } catch (err) {
      emit(onEvent, step, totalSteps, 'error', 'Failed to prepare forward-auth', 'Identity route preparation failed');
      await rollbackInstall(rollbackCtx, onEvent, totalSteps);
      throw err;
    }
  }

  // ── Step 5: Build canonical context for the pre-reserved bridge ──

  // `internet: true` is NAT on for the app network; there is no per-host allowlist. The home network goes through the
  // same NAT; the app's egress policy keeps it out unless the install allows it (app-reach.ts).
  const reach = installReach(manifest, config);
  // The policy the app keeps after the install (written then when it differs from the install-time one).
  let finalEgress: Parameters<typeof applyAppEgressAcl>[2] | null = null;

  // An app that names the reverse proxy it trusts (`${app.proxy_address}`) needs Caddy on its network before anything is
  // rendered; for every other app Caddy joins after the app is healthy (Step 6b).
  if (appBridgeName && usesProxyAddress(manifest)) {
    checkCancelled();
    try {
      await reserveAppProxyAddress(appId);
    } catch (err) {
      // The reason is in the message: an event's detail is never shown (install-tracker.ts).
      emit(onEvent, step, totalSteps, 'error', err instanceof AppProxyAddressError ? err.message
        : "The address of YouEye's reverse proxy could not be confirmed");
      await rollbackInstall(rollbackCtx, onEvent, totalSteps);
      throw err;
    }
  }

  await prepareCredentialForAppInstall(appId, appServiceCredentials);
  rollbackCtx.credentialProvisioned = true;
  const appToken = await generateAppToken(appId);
  // Before the environment is rendered: an app that sends its notifications into YouEye has its address from the start.
  const managedNotify = await (await import('./managed-notify')).boxManagedNotify();
  await managedNotify.beforeInstall(appId, manifest, Boolean(restoreOptions));
  const ctx = await buildCanonicalContext(manifest, config, ssoResult, dbPassword, appToken, !!appBridgeName);
  ctx.secret = secrets;
  ctx.input = inputPlan.values;
  if (devicePlan.gpuRecord) ctx.gpu = gpuVariables(devicePlan.gpu?.vendor ?? null);
  const gpuRecord = installGpuRecord(devicePlan, restoreOptions);

  // Resolve env_mapping once — used for all containers
  const envFromMapping = manifest.env_mapping
    ? resolveEnvMapping(manifest.env_mapping, ctx)
    : {};

  const provisionalMetadata = await readInstallMetadata(appId);
  if (!provisionalMetadata || provisionalMetadata.lifecycleState !== 'installing') {
    throw new Error('Durable install recovery metadata is unavailable before container deployment');
  }
  provisionalMetadata.storageVolumes = storageVolumes;
  await saveInstallMetadata(provisionalMetadata);

  // ── Step 6: Deploy containers (universal loop) ──────────

  const containerMetas: ContainerMeta[] = [];
  const containerNames: string[] = [];
  let primaryContainerName = '';
  let primaryPort = 0;
  const identityTrustBundle = ssoEnabled || nativeIdentityIntegrationPlanned
    ? await stageCaddyTrustBundle(appId)
    : undefined;

  // Every instance this install creates carries the installation's ownership tags.
  if (!config.admissionInstallationId) throw new Error('Installation id is unavailable before container deployment');
  const owner = { appId, installationId: config.admissionInstallationId };

  // The system services the app reaches through doorways on its gateway (shared database, YouEye ID, the UI, AI).
  const systemServices = () => getSystemServices({
    needsSharedDb: (manifest.database?.mode ?? 'none') === 'shared',
    needsSSO: ssoEnabled || nativeIdentityIntegrationPlanned,
    needsAI: usesManagedAI(manifest, config),
  });

  // Build NIC device config for per-app bridge (if available)
  let appNIC: Record<string, Record<string, string>> | undefined;
  // An OCI container's eth0 also carries ipv6.address=none when the gate allows it: no DHCPv6 wait at its starts.
  let ociAppNIC: Record<string, Record<string, string>> | undefined;
  if (appBridgeName) {
    appNIC = await buildAppNIC(appId);
    const { devicesWithNicIpv6, nicIpv6Gate } = await import('../incus/nic-ipv6');
    ociAppNIC = devicesWithNicIpv6(appNIC, undefined, await nicIpv6Gate({ refresh: true }), true);
  }

  // Every container starts with the platform variables (site name, timezone, locale, version), not only after the
  // next settings change; a key the app's manifest declares itself keeps the app's value.
  const platform = await platformVariables();

  // The names go on the install's record before the first create: a Control Panel restart from here on leaves its
  // cleanup the instances to wait out and remove, even a create that runs on in Incus (install-tracker.ts). Its jobs'
  // containers too (app-jobs.ts `jobContainerName`): each is created from its image with the same fetch window.
  recordInstallContainers(appId, [
    ...installStartOrder(manifest)
      .map((containerSpec) => getContainerName(appId, containerSpec.name, manifest.containers.length)),
    ...(manifest.jobs ?? []).map((job) => `app-${appId}-${job.name}`),
  ]);

  try {
    for (const containerSpec of installStartOrder(manifest)) {
      const containerName = getContainerName(appId, containerSpec.name, manifest.containers.length);
      containerNames.push(containerName);
      rollbackCtx.containerNames.push(containerName);

      const isPrimary = containerSpec.primary || manifest.containers.length === 1;
      if (isPrimary) {
        primaryContainerName = containerName;
        primaryPort = containerSpec.port || 3000;
      }

      containerMetas.push(describeContainers(manifest).find((item) => item.name === containerSpec.name)!);
      // Its start priority at boot, by its role: databases and caches first, the main container last.
      const autostartPriority = appAutostartPriority(containerRole(describeContainers(manifest), containerName)) ?? undefined;

      // The jobs run when every other container is healthy, before main is created (main is last in the order). The
      // gateway's doorways come first: an app without sidecars has none yet, and a job dials the database by them.
      if (isPrimary && manifest.jobs?.length) {
        if (appBridgeName) await addSystemProxyDevices(appId, await systemServices());
        step = await runInstallJobs(manifest, {
          owner, ctx, platform, storageVolumes, nic: ociAppNIC ?? {}, dataCameBack: Boolean(restoreOptions), signal,
          step, totalSteps, onEvent, checkCancelled,
          created: (name) => rollbackCtx.containerNames.push(name),
        });
      }

      checkCancelled();
      step++;
      emit(onEvent, step, totalSteps, 'running', `Deploying ${containerName}...`);

      try {
        if (containerSpec.type === 'lxd') {
          // ── LXD container deployment ──────────────────
          const source = containerSpec.source;
          if (!source) throw new Error(`LXD container ${containerSpec.name} missing source config`);
          const stagedArtifact = stagedNativeArtifacts.byContainerName.get(containerSpec.name);

          const lxdSpec = {
            name: appId,
            displayName: manifest.metadata.name,
            containerName,
            autostartPriority,
            // The box's own Debian base, whatever an older record or registration names (`debian/12` from the
            // image server): a native runtime is made from the image the System image pins, with no download.
            image: NATIVE_BASE_IMAGE,
            // The package's own Node.js runs the app; the manifest's `source.node` (22 or 24) is read by older boxes
            // only, which install that NodeSource line.
            appDir: '/opt/app',
            port: containerSpec.port || 3000,
            volumes: volumesForContainer(storageVolumes, containerName).map((volume) => ({
              kind: 'custom' as const,
              pool: volume.pool,
              source: volume.sourcePath ? `${volume.name}/${volume.sourcePath}` : volume.name,
              container: volume.containerPath,
              readOnly: volume.readOnly,
            })),
          };
          const recoveredRuntime = restoreOptions?.runtimeInstances?.[containerName];
          const retainedRuntime = restoreOptions?.retainedRuntimes?.[containerName];
          if (retainedRuntime) {
            const { copyRetainedRuntime } = await import('@/lib/admission/retained-runtime');
            await inDeployPhase('create', () => copyRetainedRuntime({ appId, installationId: config.admissionInstallationId!,
              ownerId: retainedRuntime.ownerId, sourceName: containerName,
              retainedName: retainedRuntime.name, pool: retainedRuntime.pool }));
            await adoptRestoredLXDContainer(lxdSpec, appNIC, owner);
          } else if (recoveredRuntime) {
            const recoveryNetwork = appNIC?.eth0?.network;
            if (!recoveryNetwork) throw new Error('Recovered native runtime has no target app network');
            await inDeployPhase('create', () => spineClient.importIncusInstance({
              archivePath: recoveredRuntime.archivePath,
              name: containerName,
              pool: recoveredRuntime.pool,
              network: recoveryNetwork,
            }));
            await adoptRestoredLXDContainer(lxdSpec, appNIC, owner, recoveredRuntime.dataOwnerId);
          } else {
            if (!stagedArtifact) throw new Error(`Native artifact preflight is missing for ${containerSpec.name}`);
            await deployMarketLXDContainer(lxdSpec, stagedArtifact, appNIC, owner);
          }

          // Write env file to LXD container
          const staticEnv = resolveEnvironment(containerSpec.environment || {}, ctx);
          const fullEnv = isPrimary ? { ...envFromMapping, ...staticEnv } : staticEnv;
          assertPrivateCredentialMapping(fullEnv, appToken);
          await writeEnvToContainer(containerName, fullEnv);
          // The platform variables live in the instance's environment, where a settings change rewrites them.
          await setPlatformConfig(containerName, platform, Object.keys(fullEnv));

          // Restart service to pick up env
          await inDeployPhase('start', () => execShell(containerName, `systemctl restart ${containerName}`, { timeout: 15_000 }));

        } else {
          // ── OCI container deployment ─────────────────
          // The app's env goes to its own container; a sidecar gets only its own env.
          const staticEnv = resolveEnvironment(containerSpec.environment || {}, ctx);
          const manifestEnv = isPrimary ? { ...envFromMapping, ...staticEnv } : staticEnv;
          assertPrivateCredentialMapping(manifestEnv, appToken);
          const fullEnv = withPlatformVariables(manifestEnv, platform, Object.keys(manifestEnv));
          // Trust the YouEye root CA for SERVER-SIDE HTTPS to YouEye-managed services — chiefly the
          // identity provider's OIDC discovery (https://id.<domain>/.../.well-known/openid-configuration),
          // which env-OIDC apps fetch from inside the container. injectCaddyRootCA() (step 7) adds the cert
          // to the system trust store + a systemd drop-in, but non-systemd OCI runtimes that ship their own
          // CA bundle (Python httpx/certifi, Node) ignore the system store and never see the drop-in — so
          // they fail with CERTIFICATE_VERIFY_FAILED. Set the standard CA-bundle env vars here so they are
          // in the process environment from boot. The cert file is written during install (step 7), well
          // before any user login / OIDC discovery. Never override a value the manifest set explicitly.
          if (ssoEnabled || nativeIdentityIntegrationPlanned) {
            if (!identityTrustBundle) throw new Error('Identity trust bundle was not staged');
            const caPath = identityTrustBundle.containerPath;
            if (!fullEnv.SSL_CERT_FILE) fullEnv.SSL_CERT_FILE = caPath;
            if (!fullEnv.REQUESTS_CA_BUNDLE) fullEnv.REQUESTS_CA_BUNDLE = caPath;
            if (!fullEnv.NODE_EXTRA_CA_CERTS) fullEnv.NODE_EXTRA_CA_CERTS = caPath;
          }
          // The image for the box's GPU where the manifest names one (`gpu.images`) and the container uses the GPU
          // (kept images are the kept ones, whatever this says).
          const imageSpec = { ...containerSpec, image: containerImage(containerSpec, recordedGpuPlacement({ gpu: devicePlan.gpuRecord })) };
          // An image that comes as a release file (`image_file:`) is loaded into the box's image store first (a kept
          // runtime's image is usually still there); a restore takes the backed-up image.
          const retainedRuntime = restoreOptions?.retainedRuntimes?.[containerName];
          const fileImage = fileImageOf(containerSpec, imageSpec.image);
          let imageFingerprint = restoreOptions?.runtimeImages?.[containerName];
          if (!imageFingerprint && fileImage) {
            emit(onEvent, step, totalSteps, 'running', `Loading the image of ${manifest.metadata.name}...`);
            imageFingerprint = (await inDeployPhase('image', () =>
              stageFileImage(fileImage, { what: `the image of ${manifest.metadata.name}` }))).fingerprint;
          }
          const ociManifest = buildOCIManifest(
            // `${…}` in a command resolve at install as they do on update (update-provider.ts), one argument at a time.
            containerSpec.command
              ? { ...imageSpec, command: resolveCommand(containerSpec.command, (word) => resolveVariables(word, ctx)) }
              : imageSpec,
            containerName,
            appId,
            fullEnv,
            volumesForContainer(storageVolumes, containerName),
            imageFingerprint,
            identityTrustBundle,
          );
          if (autostartPriority !== undefined) ociManifest.autostartPriority = autostartPriority;
          // The owner's USB devices and the GPU are there from the container's first start.
          const usbDevices = usbDevicesFor(containerSpec.name, devicePlan.slots, devicePlan.usb);
          const gpuDevices = gpuDevicesFor(containerSpec, devicePlan.gpu ?? null, recordedGpuPlacement({ gpu: gpuRecord }).held);
          await deployOCIContainer(ociManifest, '', { ...ociAppNIC, ...usbDevices, ...gpuDevices }, { start: !appBridgeName, owner, signal,
            ...(retainedRuntime ? { retainedRuntime: { appId,
              installationId: config.admissionInstallationId!, ownerId: retainedRuntime.ownerId,
              sourceName: containerName, retainedName: retainedRuntime.name, pool: retainedRuntime.pool } } : {}) });
        }

        const containerConfigFiles = manifest.configFiles.filter((item) => item.container === containerSpec.name);
        // Kept or restored configuration stays as it is, except the files that use an input or a sign-in YouEye keeps
        // (change: restart): those are written again from the stores, so they agree with the app's environment and
        // its secret files, also after an earlier install over this data failed and put the old values back. So are
        // those that name the app's network, the proxy on it or the box's address there (notifications): this installation has a network of its own.
        const configFilesToWrite = restoreOptions?.skipConfigFiles
          ? containerConfigFiles.filter((item) => usesInput(item.template)
            || usesRestartSignIn(item.template, manifest.credentials)
            || usesVariable(item.template, APP_NETWORK_VARIABLES)
            || usesNotify(item.template))
          : containerConfigFiles;
        if (containerConfigFiles.length > 0) {
          if (restoreOptions?.retainedRuntimes?.[containerName] && containerSpec.type === 'oci'
            && (await import('./update-operations')).getAppUpdateOperation(appId)?.errorCode === 'ended-by-removal') {
            const { repairKeptScript } = await import('./config-writer');
            for (const file of containerConfigFiles) {
              await repairKeptScript(containerName, file, ctx, volumesForContainer(storageVolumes, containerName));
            }
          }
          if (configFilesToWrite.length < containerConfigFiles.length) {
            emit(onEvent, step, totalSteps, 'skipped', `Kept restored configuration for ${containerName}`);
          }
          if (configFilesToWrite.length > 0) {
            await writeAllConfigFiles(
              configFilesToWrite,
              containerSpec.name,
              containerName,
              ctx,
              containerSpec.type === 'oci'
                ? volumesForContainer(storageVolumes, containerName)
                : undefined,
            );
          }
        }

        await applyResourcePolicy(containerName, 'normal');

        if (appBridgeName) {
          await addSystemProxyDevices(appId, await systemServices());

          const running = await inDeployPhase('read-back', async () => {
            const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${containerName}/state`);
            if (state.type === 'error') throw new Error(state.error || state.status);
            return state.metadata?.status === 'Running';
          });
          if (!running) {
            await startOCIContainer(containerName);
          }
        }

        if (configFilesToWrite.length > 0) {
          await enforceAllConfigFilePermissions(configFilesToWrite, containerSpec.name, containerName, ctx,
            containerSpec.type === 'oci' ? volumesForContainer(storageVolumes, containerName) : undefined);
        }

        emit(onEvent, step, totalSteps, 'success', `${containerName} deployed`);
      } catch (err) {
        // Which part failed and why, in words from fixed lists; Incus's own text goes to the log with the cause.
        const failure = deployError(containerName, err);
        onEvent({
          step,
          totalSteps,
          status: 'error',
          message: signal?.aborted ? `Failed to deploy ${containerName}` : failure.message,
          detail: 'Container deployment or exact read-back failed',
          errorContext: {
            phase: failure.phase,
            reason: failure.reason,
            suggestion: 'Container deployment failed. Check disk space, image availability, and incus status.',
          },
        });
        throw failure;
      }

      // Health check
      if (containerSpec.healthCheck) {
        step++;
        emit(onEvent, step, totalSteps, 'running', `Waiting for ${containerName} to be healthy...`);

        const hcStart = Date.now();
        const healthy = await waitForHealthCheck(containerName, containerSpec.healthCheck, containerSpec.port);

        const hcDuration = Date.now() - hcStart;
        if (healthy) {
          onEvent({ step, totalSteps, status: 'success', message: `${containerName} is healthy`, duration: hcDuration });
        } else {
          const hcUrl = containerSpec.healthCheck.type === 'postgres'
            ? `postgres://${containerName}`
            : containerSpec.healthCheck.type === 'tcp'
              ? `tcp://${containerName}:${containerSpec.healthCheck.port}`
              : containerSpec.healthCheck.type === 'command'
                ? `the command ${containerSpec.healthCheck.command.join(' ')} in ${containerName}`
                : `http://${containerName}:${containerSpec.port || 80}${containerSpec.healthCheck.path || '/'}`;
          onEvent({
            step,
            totalSteps,
            status: 'error',
            message: `${containerName} health check timed out`,
            duration: hcDuration,
            errorContext: {
              url: hcUrl,
              suggestion: 'Health check timed out. The app may need more startup time, or the health endpoint path may be wrong.',
            },
          });
        }
        if (!healthy) throw new Error(`Health check failed for ${containerName}`);
      }
    }
  } catch (err) {
    await rollbackInstall(rollbackCtx, onEvent, totalSteps);
    throw err;
  }

  // ── Step 6b: Network isolation — proxy devices + Caddy NIC ──────
  // Per-app bridge provides structural isolation.
  // Control-owned proxy devices expose system services on the app bridge gateway.
  // Caddy NIC lets the reverse proxy reach the app on its bridge.

  if (appBridgeName) {
    try {
      // Ensure Control owns the system-service proxies for this app bridge.
      await addSystemProxyDevices(appId, await systemServices());

      // Hot-plug Caddy NIC onto the app bridge (Docker/Traefik model)
      await addCaddyToAppNetwork(appId);

      // Layer 4: Per-app egress isolation ACL. An app may reach only its gateway
      // (DNS + proxied doorways) and the specific core services it's entitled to;
      // the CP dashboard, Caddy admin, Pi-Hole, and Postgres (for non-DB apps)
      // are rejected. Port-specific rules so they survive nat-mode (DNAT'd traffic
      // arrives with a core-IP destination). Throws on failure — caught by the
      // outer network-config handler and logged, never silently skipped (the old
      // ye-app-infra-block was swallowed and never actually applied).
      const egressNeeds = {
        needsSharedDb: (manifest.database?.mode ?? 'none') === 'shared',
        needsSSO: ssoEnabled || nativeIdentityIntegrationPlanned,
        opensWopi: Boolean(manifest.opens?.wopi),
        needsAI: usesManagedAI(manifest, config),
      };
      finalEgress = { ...egressNeeds, ...reach.record };
      await applyAppEgressAcl(appId, containerNames, { ...egressNeeds, ...reach.installing });

      // Manifest `exec:`: Spine's Docker API stand-in on the app's gateway, for main only.
      if (manifest.exec?.length) {
        rollbackCtx.appExec = true;
        const { ensureAppExec } = await import('./app-exec');
        await ensureAppExec({
          appId,
          installationId: config.admissionInstallationId,
          containers: containerMetas,
          execSidecars: manifest.exec,
        }, appBridgeName);
      }

      emit(onEvent, step, totalSteps, 'success', `Network isolation configured for ${containerNames.length} containers`);
    } catch (netErr) {
      const reason = netErr instanceof Error ? netErr.message : 'unknown network policy failure';
      console.error(`[market] Network isolation failed for ${appId}: ${reason}`);
      emit(onEvent, step, totalSteps, 'error', 'Network isolation could not be applied and verified', 'Network policy operation or exact read-back failed');
      throw netErr;
    }
  }

  // ── Steps 7-10: Post-deploy (SSO configure, Caddy, metadata, dashboard)
  // All wrapped in try/catch for comprehensive rollback on failure.

  try {

  // ── Step 7: Setup files (install, then SSO) ─────────────

  // Inject Caddy root CA into OCI containers that use native identity, so they
  // can reach YouEye-managed HTTPS services such as YouEye ID.
  if (ssoEnabled || nativeIdentityIntegrationPlanned) {
    for (const containerSpec of manifest.containers) {
      if (containerSpec.type === 'oci') {
        const cn = getContainerName(appId, containerSpec.name, manifest.containers.length);
        await injectCaddyRootCA(cn);
      }
    }
  }

  const setupContainers = Object.fromEntries(manifest.containers.map((containerSpec) => [
    containerSpec.name, getContainerName(appId, containerSpec.name, manifest.containers.length),
  ]));
  // With `restoreOptions` the app's data came back (a restore, or kept data taken over): see installSetupPlan.
  for (const { purpose, file, run, mustSucceed, afterDatabase } of installSetupPlan(manifest, {
    ssoEnabled, dataCameBack: Boolean(restoreOptions), ssoAfterDatabase: restoreOptions?.ssoSetupAfterDatabase,
  })) {
    checkCancelled();
    step++;
    const label = purpose === 'sso' ? `${manifest.metadata.name} SSO` : manifest.metadata.name;
    if (!run) {
      emit(onEvent, step, totalSteps, 'skipped', afterDatabase
        ? `${file.name} runs after the database is restored`
        : `${file.name} not run: ${manifest.metadata.name} came back with its data`);
      continue;
    }
    emit(onEvent, step, totalSteps, 'running', `Configuring ${label} (${file.name})...`);
    try {
      await runSetup(manifest, purpose, {
        appId,
        containers: setupContainers,
        variables: ctx,
        onProgress: (message) => emit(onEvent, step, totalSteps, 'running', message),
      });
      emit(onEvent, step, totalSteps, 'success', `${label} configured`);
    } catch (err) {
      if (!mustSucceed) {
        logOperationFailure(`${file.name} of ${appId} (its data came back; the install goes on)`, err);
        emit(onEvent, step, totalSteps, 'warning',
          `${file.name} failed: turn YouEye ID sign-in for ${manifest.metadata.name} off and on again in its settings`);
        continue;
      }
      onEvent({
        step,
        totalSteps,
        status: 'error',
        message: (err instanceof SetupStepError && err.safeHttpMessage) || `${file.name} failed`,
        detail: err instanceof Error ? err.message : 'Setup file failed',
        errorContext: err instanceof SetupStepError && err.httpFailure ? {
          method: err.httpFailure.method,
          statusCode: err.httpFailure.statusCode,
        } : undefined,
      });
      throw err;
    }
  }

  // ── Step 7a: The GPU setup file ──────────────────
  // The app's hardware acceleration follows the GPU it was given (or none): also after a restore, whose data may say
  // otherwise. A failure leaves the app on its own setting and the install goes on (the switch in its settings runs
  // the file again).
  let gpuSetupFailed = false;
  if (setupFor(manifest, 'gpu')) {
    checkCancelled();
    step++;
    emit(onEvent, step, totalSteps, 'running', `Setting up ${manifest.metadata.name} for the GPU...`);
    try {
      await runSetup(manifest, 'gpu', {
        appId,
        containers: setupContainers,
        variables: ctx,
        onProgress: (message) => emit(onEvent, step, totalSteps, 'running', message),
      });
      emit(onEvent, step, totalSteps, 'success', devicePlan.gpu
        ? `${manifest.metadata.name} uses the GPU` : `${manifest.metadata.name} uses the processor`);
    } catch (err) {
      logOperationFailure(`setup/gpu.yaml of ${appId} (the install goes on)`, err);
      gpuSetupFailed = true;
      emit(onEvent, step, totalSteps, 'warning',
        `${manifest.metadata.name} could not be set up for the GPU yet: it is tried again in a few minutes`);
    }
  }

  // ── Step 7a2: The notify setup file ──────────────────
  // The app's own settings for its notifications into YouEye. A failure doesn't fail the install, and an app whose data
  // came back may still get its database: the notify keeper runs the file then (`pending`).
  if (setupFor(manifest, 'notify') && !restoreOptions) {
    checkCancelled();
    step++;
    emit(onEvent, step, totalSteps, 'running', `Setting up the notifications of ${manifest.metadata.name}...`);
    try {
      await runSetup(manifest, 'notify', {
        appId,
        containers: setupContainers,
        variables: ctx,
        onProgress: (message) => emit(onEvent, step, totalSteps, 'running', message),
      });
      await managedNotify.installedSetup(appId);
      emit(onEvent, step, totalSteps, 'success', `${manifest.metadata.name} sends its notifications into YouEye`);
    } catch (err) {
      logOperationFailure(`setup/notify.yaml of ${appId} (the install goes on)`, err);
      emit(onEvent, step, totalSteps, 'warning',
        `The notifications of ${manifest.metadata.name} could not be set up yet: it is tried again in a few minutes`);
    }
  }

  // ── Step 7b: The home network ──────────────────
  // After the setup files, which talk to the app through its own network: the app's own container gets `lan0` and
  // restarts (an OCI container's DHCP client runs only at start), and is healthy again before its route is added.
  for (const warning of devicePlan.warnings) emit(onEvent, step, totalSteps, 'warning', warning);
  if (devicePlan.lan) {
    checkCancelled();
    emit(onEvent, step, totalSteps, 'running', 'Joining the home network...');
    const primarySpec = manifest.containers.find((containerSpec) =>
      getContainerName(appId, containerSpec.name, manifest.containers.length) === primaryContainerName);
    await joinHomeNetworkAndWait(primaryContainerName, devicePlan.lan, primarySpec);
    emit(onEvent, step, totalSteps, 'success', 'Joined the home network');
  }

  // ── Step 7c: Ports on the box's address ─────────────────
  // After the health checks, before the route: a failed install deletes the containers, and their port devices go
  // with them.
  for (const warning of portPlan.warnings) emit(onEvent, step, totalSteps, 'warning', warning);
  if (portPlan.ports.length) {
    checkCancelled();
    emit(onEvent, step, totalSteps, 'running', 'Opening ports...');
    await applyAppPorts({ containers: manifest.containers.map((containerSpec) => ({
      name: containerSpec.name, containerName: getContainerName(appId, containerSpec.name, manifest.containers.length), type: containerSpec.type,
    })) }, portPlan.ports);
    emit(onEvent, step, totalSteps, 'success', `Ports open: ${portPlan.ports.map((port) => `${port.host} (${port.name})`).join(', ')}`);
  }

  // ── Step 8: Add Caddy route ─────────────────────────────
  // An app with no web address has none: people connect to its ports.

  checkCancelled();
  step++;
  if (manifest.noWebAddress) {
    emit(onEvent, step, totalSteps, 'skipped', `${manifest.metadata.name} has no web page: no address on the dashboard's proxy`);
  } else {
    emit(onEvent, step, totalSteps, 'running', 'Configuring reverse proxy...');
    try {
      // Build forward-auth config for Caddy if enabled
      let forwardAuthConfig: { upstreamDial: string; uri: string; copyHeaders: string[] } | undefined;
      {
        forwardAuthConfig = {
          upstreamDial: await resolveCaddyUpstreamDial(identityConfig.containerName, identityConfig.port),
          uri: '/forward-auth/caddy',
          copyHeaders: [
            'X-YouEye-Username',
            'X-YouEye-Groups',
            'X-YouEye-Email',
            'X-YouEye-Name',
            'X-YouEye-Uid',
          ],
        };
      }

      const hostname = `${config.subdomain}.${config.domain}`;

      // For per-app bridge containers, use IP instead of DNS name.
      // Caddy's DNS resolver (incusbr0) can't resolve names on app bridges.
      let routeUpstream = primaryContainerName;
      if (appBridgeName) {
        routeUpstream = await appContainerAddress(primaryContainerName, appId);
      }
      await ensureRoute({
        hostname,
        path: '/*',
        upstream: routeUpstream,
        port: primaryPort,
        forwardAuth: forwardAuthConfig,
        appId,
        // A page provider's page may be shown inside another app on the box (frame headers for the box's names).
        ...(manifest.provides.some((provided) => provided.type === 'page') ? { pageFrame: { domain: config.domain } } : {}),
      });
      // The app's other web addresses (`routes:`): the same gate, to their container's port.
      const { routeHost, routeRecords, writeAppRoute } = await import('./app-routes');
      for (const route of routeRecords(manifest, appId)) {
        await writeAppRoute({ appId, host: routeHost(config.subdomain, route.name, config.domain), route,
          usePerAppBridge: Boolean(appBridgeName), forwardAuth: forwardAuthConfig });
      }
      emit(onEvent, step, totalSteps, 'success', `Route added: ${[hostname, ...(rollbackCtx.routeHosts ?? [])].join(', ')}`);
      await migrateSystemUpstreamsToIPv4();
    } catch (err) {
      emit(onEvent, step, totalSteps, 'error', 'Failed to configure route', 'Caddy route creation or verification failed');
      throw err;
    }
  }

  // ── Step 9: Save metadata ───────────────────────────────

  step++;
  emit(onEvent, step, totalSteps, 'running', 'Saving configuration...');
  const installedVersion = manifest.version ?? '';

  const meta: InstallMetadata = {
    schema: 'youeye.install.v1',
    appId,
    installationId: config.admissionInstallationId,
    sharedFolders: sharedFoldersOf(manifest),
    ...(config.householdFolders?.length ? { householdFolders: config.householdFolders } : {}),
    ...(chosenAppIcon(config.customIcon) ? { customIcon: true as const } : {}),
    lifecycleState: 'installing',
    recoveryPreserveData: Boolean(restoreOptions),
    storageVolumes,
    catalogKey: config.catalogKey || (config.sourceId ? `${config.sourceId}:app:${appId}` : undefined),
    itemKind: 'app',
    sourceId: config.sourceId,
    sourceName: config.sourceName,
    sourceRepoUrl: config.sourceRepoUrl,
    ...(config.autoUpdate === false ? { autoUpdate: false } : {}),
    manifestPath: config.manifestPath,
    manifestRepo: config.manifestRepo,
    manifestBranch: config.manifestBranch,
    manifestDigest: manifest.frozen?.digest ?? config.manifestDigest,
    nativeArtifacts: describeNativeArtifacts(stagedNativeArtifacts, recoveredArtifacts),
    integration: manifest.integration,
    perUserData: manifest.data_ownership?.per_user,
    subdomain: config.subdomain,
    domain: config.domain,
    enableSSO: ssoEnabled,
    forwardAuthEnabled,
    protectWithAccountLogin: ssoEnabled || nativeIdentityIntegrationPlanned || forwardAuthEnabled,
    ...gateBypassField(manifest, config),
    installedAt: provisionalMetadata.installedAt,
    installedVersion,
    catalogVersion: installedVersion || undefined,
    enabled: false,
    desiredState: 'stopped',
    autoRestart: true,
    // The record keeps the manifest's order (containers are started in role order, see installStartOrder).
    containers: describeContainers(manifest).flatMap((described) =>
      containerMetas.filter((meta) => meta.name === described.name)),
    ...(manifest.jobs?.length ? { jobContainers: manifest.jobs.map((job) => `app-${appId}-${job.name}`),
      jobImages: [...new Set(manifest.jobs.map((job) => job.image))] } : {}),
    ...(manifest.routes?.length ? { routes: routeRecordsOf(manifest, appId) } : {}),
    ssoSlug,
    ssoClientId,
    forwardAuthSlug: rollbackCtx.forwardAuthSlug,
    manifestSource: config.sourceRepoUrl || 'market',
    credentials: credentialRecords(manifest),
    // A restore or a reinstall from kept data runs no install setup: a credential that was never set up stays so, and
    // one whose secret this restore generated was never set up either.
    lateSecrets: lateSecretRecords(manifest, restoreOptions?.lateSecrets, rollbackCtx.restoreGeneratedSecrets ?? []),
    selectedIntegrations,
    ssoEntryUrl: manifest.sso?.entry_url
      ? resolveVariables(manifest.sso.entry_url, ctx)
      : undefined,
    databaseMode: manifest.database?.mode ?? 'none',
    databaseName: manifest.database?.mode === 'shared' ? manifest.database.name : undefined,
    databaseUser: manifest.database?.mode === 'shared' ? manifest.database.user : undefined,
    databasePasswordFile: manifest.database?.mode === 'shared' ? resolveSharedDatabasePasswordFile(manifest) : undefined,
    sharedDatabaseCreated: sharedDatabaseCreated || undefined,
    hasSSO: ssoEnabled,
    provides: manifest.provides?.length ? manifest.provides : undefined,
    execSidecars: manifest.exec?.length ? [...manifest.exec] : undefined,
    wants: manifest.wants?.length ? manifest.wants : undefined,
    aiConnection,
    ...aiModelsField(config.aiModels),
    usePerAppBridge: !!appBridgeName,
    ...(devicePlan.lanRecord ? { lan: devicePlan.lanRecord } : {}),
    ...reach.record,
    ...(devicePlan.usb.length ? { usbDevices: devicePlan.usb } : {}),
    ...(config.remoteAccess ? { remoteAccess: { ...config.remoteAccess } } : {}),
    ...(gpuRecord ? { gpu: { ...gpuRecord, ...(gpuSetupFailed ? { setupPending: true as const } : {}) } } : {}),
    ...(portPlan.ports.length ? { ports: portPlan.ports } : {}),
    ...(manifest.noWebAddress ? { noWebAddress: true as const } : {}),
    // The Market bundle that installed it (the dashboard keeps a bundle's apps in one folder).
    ...installBundleField(config),
  };
  // Native apps are Market apps: no product release sequence floor is written for them any more.
  await saveInstallMetadata(meta);
  finalMetadata = meta;

  emit(onEvent, step, totalSteps, 'success', 'Configuration saved');

  // ── Step 10: Prepare UI dashboard commit ────────────────

  step++;
  emit(onEvent, step, totalSteps, 'running', 'Preparing dashboard registration...');
  try {
    const displayName = config.customName || manifest.metadata.name;
    // Inline the icon from the app's market (a picture its accepted index or bundle names, never a URL)
    // so it works on all subdomains; fall back to the Lucide icon name.
    const { readInstallIconPicture } = await import('./market-store');
    const displayIcon = await resolveAppIcon({
      appId,
      iconUrl: manifest.metadata.iconUrl,
      lucide: manifest.metadata.icon,
      customIcon: config.customIcon,
      sourceId: config.sourceId,
    }, readInstallIconPicture);
    const ssoEntryUrl = manifest.sso?.entry_url
      ? resolveVariables(manifest.sso.entry_url, ctx)
      : undefined;
    const linkHandlers = manifest.capabilities?.link_handlers ?? [];
    dashboardRegistration = { displayName, displayIcon, ssoEntryUrl, linkHandlers };
    emit(onEvent, step, totalSteps, 'success', 'Dashboard registration prepared');
  } catch (err) {
    emit(onEvent, step, totalSteps, 'error', 'Dashboard registration failed', 'Dashboard registration or verification failed');
    throw err;
  }

  // ── Step 12: Suggestions for the connections not approved ──
  // Quietly: what was made and what is left is said in one line once the install is done (installConnectionsLine).
  // The connections ticked in the install dialog get their suggestion too (kept when their approval fails). No notice
  // when the dialog showed the connections (`connections`, an empty list too): the owner has just decided on them.

  try {
    await generateSuggestionsForApp(manifest, undefined, { shown: config.connections !== undefined });
  } catch (error) {
    logOperationFailure(`Connection suggestions for ${appId}`, error);
  }

  } catch (err) {
    logOperationFailure(`Post-deploy configuration of ${appId}`, err);
    // Comprehensive rollback: clean up containers, DB, SSO, Caddy, metadata
    await rollbackInstall(rollbackCtx, onEvent, totalSteps);
    throw err;
  }

  // Post-install: disable NAT on the app bridge if the app may reach neither the internet nor the home network.
  // NAT was enabled during install so containers could pull packages/images.
  // internet.proxy scopes are handled through the UI gateway, not bridge NAT.
  try {
    if (appBridgeName && !reach.nat) {
      await setAppNetworkNAT(appId, false);
    }
    // The home network without the internet: the internet rejects, now that setup no longer downloads.
    if (finalEgress && reach.internetClosedAfterInstall) {
      await applyAppEgressAcl(appId, containerNames, finalEgress);
    }

    await markAppNetworkActive(appId);
    if (!finalMetadata) throw new Error('Final install metadata was not prepared');
    if (!dashboardRegistration) throw new Error('Final dashboard registration was not prepared');
    finalMetadata.lifecycleState = 'active';
    finalMetadata.enabled = false;
    finalMetadata.serviceCredentialState = 'pending';
    finalMetadata.desiredState = restoreOptions?.desiredState ?? 'running';
    const { bindInstalledAdmission } = await import('@/lib/admission/lifecycle');
    await bindInstalledAdmission(finalMetadata, config.admissionActorId);
    await saveInstallMetadata(finalMetadata);
    await upsertInstalledApp({
      appId,
      type: manifest.integration,
      installedVersion: finalMetadata.installedVersion ?? '',
      catalogVersion: finalMetadata.catalogVersion ?? null,
      subdomain: config.subdomain,
      ssoSlug,
      forwardAuthEnabled,
      catalogKey: finalMetadata.catalogKey,
      sourceId: config.sourceId,
      sourceName: config.sourceName,
      sourceRepoUrl: config.sourceRepoUrl,
    });
    if (!await getInstalledApp(appId)) throw new Error('Installed-app state did not read back after commit');
    await registerAppWithUI(
      appId,
      dashboardRegistration.displayName,
      config.subdomain,
      primaryContainerName,
      primaryPort,
      dashboardRegistration.displayIcon,
      dashboardRegistration.ssoEntryUrl,
      dashboardRegistration.linkHandlers ?? [],
      withConnect(manifest as unknown as Record<string, unknown>, finalMetadata),
      // A restore registers the app again; a fresh install (kept data taken over included) is new to the dashboard.
      uiRegistrationExtras(finalMetadata, { newInstall: !restoringBackup }),
    );
    const { isAppRegisteredWithUI } = await import('./reconciler');
    if (!await isAppRegisteredWithUI(appId)) throw new Error('Dashboard registration did not read back after commit');
    // An away-from-home app: its first state (sign in, connected) is read a minute from now.
    if (manifest.capabilities?.remote_access) {
      void import('./remote-access-watch').then((watch) => watch.nudgeRemoteAccessWatch()).catch(() => undefined);
    }
    // The app is installed again: a restore that had left it removed is over (`app.<id>.restore-failed`).
    await import('@/lib/health/issues').then(({ resolveIssue }) => resolveIssue(`app.${appId}.restore-failed`))
      .catch((error) => logOperationFailure(`Resolving the failed restore of ${appId}`, error));
    if (restoreOptions?.deferServiceCredentialReadiness) {
      finalMetadata.serviceCredentialDesiredState = finalMetadata.desiredState;
      await saveInstallMetadata(finalMetadata);
      emit(onEvent, step, totalSteps, 'success', 'App runtime restored; service credentials await reconciliation');
      await activateWaitingConnections();
      requestSharedFolderAccess(finalMetadata.storageVolumes ?? []);
      return;
    }
    await activateProvisionedCredential(appId, () => probeNativeAppCredential(appId, manifest));
    finalMetadata.serviceCredentialState = 'ready';
    finalMetadata.enabled = true;
    await saveInstallMetadata(finalMetadata);
    await bindInstalledAdmission(finalMetadata, config.admissionActorId);
    // A backup restore (restoredIdentity) brings back the app's own access policy; retained-data adoption is a normal
    // install, so the administrator's choice or the manifest default applies.
    // The "Only <site> users" switch: off opens the app, on keeps (or, on a reinstall that kept an open
    // policy, makes) it for users only. The manifest default never overrides an administrator's earlier change.
    // An app with no web page has no address to open (or keep) for anyone.
    const wantsPublicAccess = !manifest.noWebAddress && installWantsPublicAccess(manifest, config);
    const accessChoice = manifest.noWebAddress ? undefined : explicitInstallPublicAccess(config);
    if (!restoreOptions?.restoredIdentity && config.admissionActorId && accessChoice === true && !wantsPublicAccess) {
      emit(onEvent, step, totalSteps, 'warning',
        `${manifest.metadata.name} has no sign-in of its own (or trusts the YouEye sign-in), so it stays for users only`);
    }
    if (!restoreOptions?.restoredIdentity && !manifest.noWebAddress && publicDefaultNotTaken(manifest, config)) {
      const { getAdmissionPolicy } = await import('@/lib/admission/store');
      if ((await getAdmissionPolicy(appId).catch(() => null))?.publicAccess !== true) {
        emit(onEvent, step, totalSteps, 'warning', 'Public access is off: an app added by URL or from a file doesn\'t take '
          + 'its manifest\'s default. Turn it on in the app\'s Access settings, or install with --public-access');
      }
    }
    if (!restoreOptions?.restoredIdentity && config.admissionActorId && (wantsPublicAccess || accessChoice === false)) {
      // After the route exists and the app is healthy. A failure leaves the app household-only (the safe side).
      let publicNow = false;
      try {
        const { applyInstallPublicAccess } = await import('@/lib/admission/store');
        publicNow = await applyInstallPublicAccess({
          appId, actorId: config.admissionActorId, explicit: accessChoice !== undefined, publicAccess: wantsPublicAccess,
        });
        if (wantsPublicAccess) emit(onEvent, step, totalSteps, publicNow ? 'success' : 'warning', publicNow
          ? 'Public access on: anyone who can reach the address can open the app; it protects itself'
          : 'Public access not changed: an administrator already set who may open this app');
      } catch (error) {
        console.warn(`[Market] Public access for ${appId} was not applied: ${error instanceof Error ? error.message : String(error)}`);
        emit(onEvent, step, totalSteps, 'warning', wantsPublicAccess
          ? 'Public access was not applied; the app is household-only. Change it in the app\'s access settings.'
          : 'Access was not changed; check who can open the app in its access settings.');
      }
      // The record follows what was applied (older readers; apps with their own login keep their own flag).
      if (!hasOwnAccountLogin && manifest.forwardAuth !== 'disabled' && finalMetadata.forwardAuthEnabled !== !publicNow) {
        finalMetadata.forwardAuthEnabled = !publicNow;
        finalMetadata.protectWithAccountLogin = !publicNow;
        await saveInstallMetadata(finalMetadata);
        await updateForwardAuthEnabled(appId, !publicNow);
      }
    }
    // An app that signs in with YouEye only has its own login off: a policy kept open (a reinstall, a restore) closes
    // (already before its containers were made; again here for a kept policy adopted since).
    if (!manifest.noWebAddress && config.youeyeSignIn === true) {
      const { closeGateForYouEyeSignIn } = await import('@/lib/admission/store');
      const { closed, onlyMe } = await closeGateForYouEyeSignIn({ appId, actorId: config.admissionActorId, at: 'install',
        version: finalMetadata.installedVersion, onlyMeUnlessChosen: config.accessMode !== 'all_users' });
      if (onlyMe || config.youeyeSignInOnlyMe) {
        emit(onEvent, step, totalSteps, 'success', `${manifest.metadata.name} signs in with YouEye only, so its address `
          + 'is for your users only. Only its owner may open it for now; Access settings add others (each gets full '
          + 'admin rights in the app).');
      } else if (closed || config.youeyeSignInClosedGate) {
        emit(onEvent, step, totalSteps, 'success', `${manifest.metadata.name} signs in with YouEye only, so its address `
          + 'is for your users only again. Who may open it stays as it was; each person let in gets full admin rights in the app.');
      }
      if (finalMetadata.forwardAuthEnabled !== true || finalMetadata.protectWithAccountLogin !== true) {
        finalMetadata.forwardAuthEnabled = true;
        finalMetadata.protectWithAccountLogin = true;
        await saveInstallMetadata(finalMetadata);
        await updateForwardAuthEnabled(appId, true);
      }
    }
    await pushConnectionsToUI(appId);
    const { reconcileAdmissionProjections, admissionReconciliationState } = await import('@/lib/admission/projection');
    await reconcileAdmissionProjections();
    const pendingAdmission = await admissionReconciliationState(appId) !== 'applied';
    if (restoreOptions?.retainedRuntimes) {
      const { finishRetainedAdoption } = await import('@/lib/admission/retained-data');
      // Consumption must be durable before success. Only cleanup of already
      // consumed recovery roots may remain pending.
      if (!await finishRetainedAdoption(appId)) {
        emit(onEvent, step, totalSteps, 'warning',
          'App installed; cleanup of retained recovery copies is pending.');
      }
    }
    emit(onEvent, step, totalSteps, 'success', pendingAdmission
      ? `${manifest.metadata.name} installed; household admission synchronization is pending.`
      : `${manifest.metadata.name} installed successfully!`);
  } catch (error) {
    if (finalMetadata?.serviceCredentialState === 'pending') {
      finalMetadata.desiredState = 'stopped';
      finalMetadata.serviceCredentialDesiredState = 'running';
      await saveInstallMetadata(finalMetadata);
      await quiesceAppCredentialRuntime(rollbackCtx.containerNames, finalMetadata.containers);
      emit(onEvent, step, totalSteps, 'error', 'App service integration is pending; reconcile credentials');
      throw new AppServiceIntegrationPending();
    }
    logOperationFailure(`Final installation commit of ${appId}`, error);
    await rollbackInstall(rollbackCtx, onEvent, totalSteps);
    throw error;
  }
  await activateWaitingConnections();
  // Its shared folders' files open to every app that uses them, in the background (shared-folder-access.ts).
  requestSharedFolderAccess(finalMetadata?.storageVolumes ?? []);

  /**
   * Connections other apps were waiting for (from a bundle) that target this app. They need
   * this app's network lease to be active, so they run after the install is committed; a
   * failure is logged and never fails or rolls back the install.
   */
  async function activateWaitingConnections(): Promise<void> {
    try {
      const platform = await getPlatformContext();
      const activated = await activatePendingBridges(appId, primaryContainerName, primaryPort, config.subdomain,
        platform.domain || config.domain);
      if (activated.length > 0) emit(onEvent, step, totalSteps, 'success', `Activated ${activated.length} waiting connections`);
    } catch (error) {
      logOperationFailure(`Activating connections waiting for ${appId}`, error);
      emit(onEvent, step, totalSteps, 'warning', 'Connections waiting for this app could not be activated');
    }
    // Links (`connects: - link: true`) need no approval: made with every installed app they reach, in the background.
    void import('@/lib/bridges/link-manager')
      .then(({ requestLinkReconcile }) => requestLinkReconcile(appId))
      .catch((error) => console.warn(`[links] Links could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`));
    // Apps that serve AI models: their provider in YouEye AI follows (in the background; never waits for Pointer).
    void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(appId)).catch(() => undefined);
  }
}

// Re-export for backward compat
export { getContainerName } from './engine-helpers';
