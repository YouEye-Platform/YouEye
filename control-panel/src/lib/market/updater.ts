/**
 * Unified App Updater.
 *
 * Supports two update paths based on container.type:
 *   - LXD (container.type === 'lxd', a native app): download the package its manifest pins (`source.package`), extract,
 *     restart service
 *   - OCI (container.type === 'oci'): stop → rebuild with new image → start
 *
 * Both paths support:
 *   - `requires.youeye`: an update that needs a newer platform is refused
 *   - Durable scoped runtime, volume, database and metadata recovery
 *   - SSE event emission for real-time progress
 *   - Version tracking in installed_apps DB
 *
 * Key design decisions:
 *   - Secrets are ALWAYS preserved across updates (never regenerated)
 *   - Data volumes are preserved by default (configurable via manifest)
 *   - SSO configuration is preserved (identity app not recreated)
 *   - Restart recovery before watchdogs and operation admission
 */

import { appUpdateJournalStore, withAppLifecycle } from './update-admission';
import { prepareIncusAppUpdate } from './update-provider';
import { runAppUpdateTransaction } from './update-transaction';
import { updateDigest } from './update-workspace';
import { logOperationFailure } from './install-tracker';
import { freezeUpdateOCIImage } from './update-oci';
import { checkConfigAccess, checkConfigMode } from './app-format/oci';
import { fileImageOf, frozenFileImage, localImageConfig, stageFileImage, type FileImageSpec } from './app-image-file';
import { DATABASE_MOVE_STAGES, DATABASE_MOVE_STAGE_LABELS } from './update-database-move';
import { execShell, incusRequest, incusUploadFile } from '@/lib/incus/server';
import { moveNativeUnitToBundledNode } from '@/lib/infrastructure/node-unit';
import { readFile } from 'fs/promises';
import { stopContainer, rebuildContainer, fetchImage, findLocalImage, type LocalImage } from '@/lib/incus/snapshot';
import { withImageStoreUse } from '@/lib/incus/image-store-use';
import { clearCatalogCache, isMarketAppUnavailable, resolveCatalogApp } from './catalog';
import { readInstallMetadata, saveInstallMetadata } from './metadata';
import { changeFolderMounts, ensureSharedFolderVolumes, sharedFolderPoolFor } from './storage';
import {
  getInstalledApp,
  recordCatalogAppUpdate,
} from './installed-apps';
import { getContainerName, healthCheckMeta } from './engine-helpers';
import { jobContainerName, jobsFor, jobVolumes, runAppJob, startAroundJobs, AppJobError } from './app-jobs';
import { jobFailedMessage, jobSecrets } from './job-message';
import { routeRecords, updateAppRoutes } from './app-routes';
import { assertContainerNamesAvailable } from './instance-ownership';
import { applyContainerDevices, updatedAppDevices } from './app-devices';
import { appliedGpu, appUsesGpu, containerImage, readHostGpus } from './gpu';
import { setupFor } from './setup-runner';
import { applyAppPorts, updatedAppPorts } from './app-ports';
import { assertYouEyeRequirement, buildCanonicalContext, generateAppToken } from './platform-env';
import { AppProxyAddressError, reserveAppProxyAddress, withAppNetworkOperationLock, writeAppShortNames } from '../incus/app-network';
import { usesProxyAddress } from './app-format/variables';
import { readAppSecret } from '../infrastructure/secrets';
import {
  createMissingSecret, credentialRecords, generatedSecretStep, InstalledSecretMissingError, lateSecretRecords, lostInstalledSecrets,
  missingSecrets, neverWrittenSecrets, secretFileWritten,
} from './manifest-secrets';
import { waitForHealthCheck } from './health';
import {
  appInputStore, checkUpdateInputs, InputRequiredError, missingRequiredInputs, readStoredInputs, setInputStep, type InputPrompt,
} from './app-inputs';
import { displayRelease, isNewer } from '@/lib/version';
import { syncAppManifestObjectToUI } from './ui-manifest-sync';
import {
  classifyAppUpdateRouting,
  recordedCatalogSourceIds,
  recordedSourceAddressChange,
} from './update-routing';
import { fetchDirectMarketAppUpdate, saveDirectMarketApp } from './direct-apps';
import { readFrozenUpdateManifest } from './frozen-manifest';
import { isMarketSourceConsentError, MarketSourceConsentError, OFFICIAL_MARKET_SOURCE_ID, setupFilesChanged, sourceTakesPublicAccess } from './source';
import { installYouEyeSignIn, recordedGateBypass, youeyeSignInOn } from './public-access';
import { stageMarketNativeArtifacts, type StagedMarketNativeArtifact } from './native-artifact';
import { sameBuild } from './update-routing';
import { adoptNativeMarketManifest, nativeManifestChanged, olderMarketVersion } from './update-release-metadata';
import { applyBackchannelLogoutChange, backchannelLogoutChange, SSO_BACKCHANNEL_STEP } from './update-sso';
import {
  appClientId, applyIssuerKindChange, ATTACH_IDENTITY_TRUST_STEP, attachUpdateTrust, createUpdateSsoClient,
  IDENTITY_TRUST_STEP, issuerKindChange, OPEN_IDENTITY_PATH_STEP, openUpdateIdentityPath, SSO_CLIENT_STEP,
  SSO_ISSUER_STEP, stageUpdateTrust, updateAddsSignIn, updateSignInIO,
} from './update-sign-in';
import { installedSsoClient } from './setup-context';
import { assertAIValues, withSignInOff } from './update-configuration';
import { withAIModels } from './ai-jobs';
import { resolveVariables } from './variables';
import { isLifecycleBusy } from '@/lib/http/lifecycle-busy';
import type {
  AppManifest,
  InstallEventCallback,
  InstallEvent,
  JobSpec,
  StorageVolumeMeta,
} from './types';
import { waitUntilAppAnswers, type ReopenedContainer } from './app-answers';
import { APP_UPDATE_STAGES, APP_UPDATE_STAGE_TEXT, type AppUpdateStage } from './update-stages';
import type { FolderProblem } from './household-dictionary';
import { englishFolderLine, folderLines, type HouseholdFolderView } from './household-lines';

// ─── Types ────────────────────────────────────────────────

export interface UpdateConfig {
  appId: string;
  /** The owner allows changed setup files of an app added by URL (asked again on every such change). */
  allowSetup?: boolean;
  /**
   * The GPU switch (`app-gpu.ts`), when it changes an image (`gpu.images`), which only a rebuild can: the installed
   * release again, with the switch set to this, through the same transaction (checkpoint and rollback). The app's
   * source is not read, and nothing else of the app changes.
   */
  gpu?: boolean;
  /**
   * Values for inputs the new version declares and the app has none for (`inputs:`; an update that adds a required
   * input waits for it). In memory only; written inside the update transaction.
   */
  inputs?: Record<string, string>;
  /**
   * The version the caller decided on (the nightly automatic update): when the market offers another one by the time
   * the update starts, nothing is changed and the result says `version-changed`.
   */
  expectVersion?: string;
  /**
   * The manifest the caller decided on (an AI agent's update the person allowed on the box): when the app's source
   * gives another one by the time the update starts, nothing is changed and the result says `app_changed`.
   */
  expectManifestDigest?: string;
  /**
   * The admin allows a release that widens what the app sees of the household folders (a folder of a private space
   * added, a read-only folder it now changes, a space mounted whole): without it such an update changes nothing and
   * answers `folders-widened` with its lines.
   */
  allowFolders?: boolean;
  /** Called once the update holds the app (its turn in the queue came and the app's lock is taken). */
  onLocked?: () => void;
  /**
   * Called once a successful update is finished and lets go of the app, before the wait until the app answers
   * (app-answers.ts): from here on a restart of the Control Panel changes nothing about it.
   */
  onFinished?: (result: UpdateResult) => void;
}

export interface UpdateResult {
  success: boolean;
  previousVersion: string;
  newVersion: string;
  migrationsRun: number;
  /** The installed version is already the one its source offers: nothing was changed. */
  unchanged?: boolean;
  /** A native app installed from the channel moved to its market (record only). */
  moved?: boolean;
  /** A native app took its market's new manifest for the package it runs (record only, no restart). */
  manifestUpdated?: boolean;
  /** Shared folders the app mounts (e.g. `media`): updated in place and never rolled back. */
  sharedFolders?: string[];
  /** Shared folders the app uses from this update on (the new release mounts them; it used none of them before). */
  addedSharedFolders?: string[];
  /** The app's name, for the final message ("Audiobookshelf now uses the shared folder media"). */
  appName?: string;
  /** Updated, but the app did not answer within the wait after its reopening (app-answers.ts): it is still starting. */
  stillStarting?: true;
  /** A native app, numbered like YouEye: the final message shows its version as "0.7". */
  releaseNumbering?: true;
  error?: string;
  /** `committed-reopen-pending`: the new version is installed, but the app is still in maintenance until recovery
   * finishes reopening it (`youeye app recover <app>`). */
  errorCode?: string;
  /** The journal operation this attempt created (success or not); absent when it ended before one (preflight, busy,
   * already up to date). */
  operationId?: string;
  /** `setup-changed`: the setup files the new version would run (nothing was changed). */
  setups?: Array<{ name: string; for: string }>;
  /** `input-required`: the inputs the new version needs a value for (nothing was changed). */
  inputs?: InputPrompt[];
  /**
   * `folders-widened`: what the release would newly see or change of the household folders (nothing was changed);
   * on success, what it sees now that it did not ("Jellyfin now sees Music").
   */
  householdFolders?: HouseholdFolderView;
  /** `folders-widened`: the manifest those folders are of; the allowed update asks for it (`expectManifestDigest`). */
  manifestDigest?: string;
  /** `folders-refused`: why, with codes, for a screen's own words. */
  householdRefusals?: FolderProblem[];
}

/**
 * A download needs room for the compressed layers, their unpacked copy and the image Incus makes of them; only the
 * last stays. Four times the compressed size covers ordinary images.
 */
export const IMAGE_DOWNLOAD_ROOM_FACTOR = 4;

/** An image of the new version could not be downloaded before the update: nothing was stopped or changed. */
export class ImageDownloadError extends Error {
  readonly code = 'image-download-failed';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageDownloadError';
  }
}

// ─── Emit Helper ──────────────────────────────────────────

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
 * The update's stages (`APP_UPDATE_STAGES`) as it reaches them, each said once and never going back: a second
 * container's start after the first one's health check stays in the health check.
 */
function updateStages(cb: InstallEventCallback) {
  let reached = -1;
  return (stage: AppUpdateStage, step: number, totalSteps: number) => {
    const index = APP_UPDATE_STAGES.indexOf(stage);
    if (index <= reached) return;
    reached = index;
    cb({ step, totalSteps, status: 'running', message: APP_UPDATE_STAGE_TEXT[stage], updateStage: stage });
  };
}

/** An event the update's stream shows as it is (`InstallEvent.shown`): only fixed words and names the updater knows. */
function emitShown(cb: InstallEventCallback, step: number, totalSteps: number, status: InstallEvent['status'], message: string) {
  cb({ step, totalSteps, status, message, shown: true });
}

/**
 * What an app update shows of Incus's download progress: the percentage of its text ("rootfs: 45% (12.3MB/s)"; a
 * split image's "metadata: …" part is left out), or
 * fixed words for the OCI pull's stages ("Retrieving OCI image from registry", "Unpacking the OCI image"); null for
 * anything else. Incus's own text is never passed on.
 */
export function downloadProgress(text: string): string | null {
  // A split image's small metadata file reaches 100% before its rootfs starts at 0%: only the rootfs counts.
  if (/^metadata\b/i.test(text)) return null;
  const match = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(text);
  if (match) {
    const value = Math.floor(Number(match[1]));
    return value >= 0 && value <= 100 ? `${value}%` : null;
  }
  if (/^retrieving\b/i.test(text)) return 'from its registry';
  if (/^unpacking\b/i.test(text)) return 'unpacking';
  return null;
}

async function pushFileToContainer(
  localPath: string,
  containerName: string,
  remotePath: string,
): Promise<void> {
  try {
    const data = await readFile(localPath);
    await incusUploadFile(containerName, remotePath, data, { timeout: 300_000 });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to push update artifact into ${containerName}: ${detail}`);
  }
}

/**
 * Update an LXD container with a CP-downloaded release tarball.
 * The app container never receives broad internet/NAT for code updates.
 */
async function updateLXDContainer(
  containerName: string,
  appDir: string,
  serviceName: string,
  port: number,
  healthEndpoint: string,
  artifact: StagedMarketNativeArtifact,
  onEvent: InstallEventCallback,
  step: number,
  totalSteps: number,
): Promise<{ step: number; version: string }> {
  // This runs under an idle init, so systemd and ordinary workers are stopped.
  // Verify the on-disk unit rather than querying a running service manager.
  if (!/^\/(?:opt|srv)\/[A-Za-z0-9_./-]+$/.test(appDir)
    || appDir.split('/').some(p => p === '..' || p === '.')) throw new Error('Native app directory is unsupported');
  const unit = await execShell(containerName, `cat '/etc/systemd/system/${serviceName}.service'`, { timeout: 10_000, wholeStdout: true });
  const workingDirs = unit.stdout.split('\n').filter(line => line.startsWith('WorkingDirectory='));
  if (unit.exitCode !== 0 || workingDirs.length !== 1 || workingDirs[0].slice(17) !== appDir) {
    throw new Error('Native service directory does not match the frozen application declaration');
  }
  const resolvedDir = appDir;

  step++;
  emit(onEvent, step, totalSteps, 'success', `Preflight accepted v${artifact.version} (package digest)`);

  step++;
  emit(onEvent, step, totalSteps, 'running', `Staging preflighted v${artifact.version} bytes...`);
  await pushFileToContainer(artifact.path, containerName, '/tmp/update.tar');
  const stagedDigest = await execShell(
    containerName,
    `test "$(sha256sum /tmp/update.tar | awk '{print $1}')" = '${artifact.artifactSHA256}'`,
    { timeout: 30_000 },
  );
  if (stagedDigest.exitCode !== 0) throw new Error('Staged update artifact changed before extraction');
  emit(onEvent, step, totalSteps, 'success', 'Exact preflighted artifact staged');

  // Extract tarball
  step++;
  emit(onEvent, step, totalSteps, 'running', 'Extracting files...');
  const prepare = await execShell(containerName, `rm -rf -- '${resolvedDir}' && mkdir -p -- '${resolvedDir}'`, { timeout: 30_000 });
  if (prepare.exitCode !== 0) throw new Error('Native extraction directory could not be prepared');
  const extractResult = await execShell(
    containerName,
    `tar -xf /tmp/update.tar -C '${resolvedDir}' --no-same-owner`,
    { timeout: 60_000 }
  );
  if (extractResult.exitCode !== 0) {
    throw new Error('Native artifact extraction failed');
  }
  if ((await execShell(containerName, 'rm -f /tmp/update.tar', { timeout: 10_000 })).exitCode !== 0) {
    throw new Error('Native artifact staging cleanup failed');
  }
  emit(onEvent, step, totalSteps, 'success', 'Files extracted');

  // The app runs the Node.js its new package carries: checked (a refused runtime fails the update, which puts the
  // runtime back), the unit switched to start it, whatever it started before (NodeSource's /usr/bin/node on a box
  // an older YouEye set up), then NodeSource's Node.js removed. systemd is not running here; the container's next start
  // reads the unit.
  await moveNativeUnitToBundledNode(containerName, resolvedDir, serviceName, unit.stdout);

  return { step, version: artifact.version };
}

// ─── Main Update Function ─────────────────────────────────

interface UpdateCandidate {
  directUpdate: Awaited<ReturnType<typeof fetchDirectMarketAppUpdate>> | null;
  /** An app added by URL (`manifestUrl`) or from a file (`manifestUrl: null`). */
  directEntry: { sourceId: string; manifestUrl: string | null; manifestDigest: string; manifest: AppManifest;
    /** From a file: shown as 'From a file' or (an admin's agent's draft) 'Draft'. */
    sourceName?: string;
    /** From a file: an admin's agent's draft, updated only to the manifest of an allowed request. */
    draft?: boolean } | null;
  resolvedCatalog: Awaited<ReturnType<typeof resolveCatalogApp>> | null;
  routing: ReturnType<typeof classifyAppUpdateRouting> | null;
  manifest: AppManifest;
  sourceId: string;
}

/** A version in a message the owner reads: a native app's in YouEye's numbering ("0.7"), any other app's as it is. */
function shownVersion(app: { type?: string }, version: string): string {
  return app.type === 'native' ? displayRelease(version) : version;
}

/**
 * The update's candidate: the app's market (or its URL) read again. `early`: the update ends here (already up to date,
 * not in its market, waiting for a newer YouEye, or a native app that took its market's manifest without a restart).
 */
async function resolveUpdateCandidate(
  appId: string,
  installedApp: NonNullable<Awaited<ReturnType<typeof getInstalledApp>>>,
  installMeta: NonNullable<Awaited<ReturnType<typeof readInstallMetadata>>>,
  originalInstallMeta: NonNullable<Awaited<ReturnType<typeof readInstallMetadata>>>,
  onEvent: InstallEventCallback,
): Promise<{ early: UpdateResult } | { target: UpdateCandidate }> {
  // The app's own recorded source, else the official Market; never another one (resolveCatalogApp refuses a
  // custom source the owner has not accepted). An app added by URL re-reads its URL, without saving it yet.
  const recordedSourceId = recordedCatalogSourceIds(installedApp, installMeta)[0];
  // An update uses the market as it is now: that one source is asked again (the others are left to their timers).
  const fromFile = recordedSourceId?.startsWith('file:') === true;
  if (!recordedSourceId?.startsWith('direct:') && !fromFile) clearCatalogCache(recordedSourceId || OFFICIAL_MARKET_SOURCE_ID);
  const directUpdate = recordedSourceId?.startsWith('direct:') ? await fetchDirectMarketAppUpdate(recordedSourceId) : null;
  // An app from a file updates to the newest file of it the owner added (its consent was given then).
  const fileEntry = fromFile ? await (await import('./file-apps')).getFileMarketApp(recordedSourceId!, appId) : null;
  if (fromFile && !fileEntry) {
    const message = `No file of ${appId} has been added; add a newer file of it to update it (Market → Install from a file)`;
    emit(onEvent, 1, 1, 'error', message);
    return { early: { success: false, previousVersion: installedApp.installedVersion || '0.0.0', newVersion: installedApp.installedVersion || '0.0.0',
      migrationsRun: 0, error: message, errorCode: 'not-in-market' } };
  }
  const directEntry = directUpdate ? {
    sourceId: directUpdate.entry.sourceId,
    manifestUrl: directUpdate.entry.manifestUrl,
    manifestDigest: directUpdate.manifest.frozen!.digest,
    manifest: directUpdate.manifest,
  } : fileEntry ? {
    sourceId: fileEntry.sourceId,
    manifestUrl: null,
    manifestDigest: fileEntry.manifestDigest,
    manifest: fileEntry.manifest,
    sourceName: fileEntry.draft ? 'Draft' : 'From a file',
    draft: fileEntry.draft === true,
  } : null;
  let resolvedCatalog: Awaited<ReturnType<typeof resolveCatalogApp>> | null = null;
  if (!directEntry) {
    try {
      resolvedCatalog = await resolveCatalogApp(appId, recordedSourceId);
    } catch (err) {
      if (isMarketSourceConsentError(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // The market's version needs a newer YouEye: the update waits for the platform, like any such manifest.
      if (isMarketAppUnavailable(err)) {
        emit(onEvent, 1, 1, 'error', message);
        return { early: { success: false, previousVersion: installedApp.installedVersion || '0.0.0', newVersion: err.version || '0.0.0',
          migrationsRun: 0, error: message, errorCode: 'requires-newer-youeye' } };
      }
      if (/\(app is not present\)$/.test(message)) {
        const notListed = `No update source: ${appId} is not in ${recordedSourceId && recordedSourceId !== OFFICIAL_MARKET_SOURCE_ID ? `the Market source "${recordedSourceId}"` : 'the YouEye Market'}; it keeps running as it is`;
        emit(onEvent, 1, 1, 'error', notListed);
        return { early: { success: false, previousVersion: installedApp.installedVersion || '0.0.0', newVersion: installedApp.installedVersion || '0.0.0',
          migrationsRun: 0, error: notListed, errorCode: 'not-in-market' } };
      }
      throw new Error(`Failed to resolve Market source for "${appId}": ${message}`);
    }
    // The id may name another market address by now (a source re-pointed, or its id handed out again): the app
    // follows the address it recorded, never just the id.
    const change = recordedSourceAddressChange({ sourceRepoUrl: installMeta.sourceRepoUrl ?? installedApp.sourceRepoUrl }, resolvedCatalog.source);
    if (change) throw new MarketSourceConsentError('source-changed', change.message);
  }

  // Every app, native or container, updates from its market: the candidate is the market's manifest. A native
  // app's manifest pins its package (`source.package`); the same package under another version name is no update.
  const routing = resolvedCatalog ? classifyAppUpdateRouting({
    appId,
    installed: installedApp,
    installMetadata: installMeta,
    catalog: {
      sourceId: resolvedCatalog.source.id,
      entry: resolvedCatalog.entry,
      manifestIntegration: resolvedCatalog.manifest.integration,
    },
  }) : null;

  const manifest: AppManifest = directEntry?.manifest ?? resolvedCatalog!.manifest;
  const installedVersion = installedApp.installedVersion || '0.0.0';
  const targetVersion = manifest.version || '0.0.0';
  const sourceId = directEntry?.sourceId ?? resolvedCatalog!.source.id;
  const candidatePackage = resolvedCatalog?.reference.artifactSHA256 ?? null;
  const samePackage = sameBuild(installMeta.nativeArtifacts?.map((artifact) => artifact.sha256), candidatePackage);
  // A native app whose record does not name its market's manifest takes it first when the market pins the very package
  // it runs and the same runtime configuration: one metadata-only transaction, no download, no restart. That moves an
  // app installed from the channel before 0.6.20 to its market and takes a new manifest the market published
  // for the same package. With another package it is an ordinary update by version below; with the same
  // package and another runtime configuration, an ordinary update of that package (it restarts the app).
  if (resolvedCatalog && nativeManifestChanged(installMeta, resolvedCatalog.reference.digest)) {
    try {
      const adopted = await adoptNativeMarketManifest(appUpdateJournalStore(), originalInstallMeta, installedApp, manifest, resolvedCatalog.reference);
      if (adopted.moved) {
        emit(onEvent, 1, 1, 'success', adopted.fromChannel
          ? `${appId} now takes its updates from ${resolvedCatalog.source.name} (${shownVersion(installedApp, adopted.version)}); nothing was downloaded or restarted`
          : `${appId} now runs ${resolvedCatalog.source.name}'s new manifest (${shownVersion(installedApp, adopted.version)}) for the same package; nothing was downloaded or restarted`);
        return { early: { success: true, previousVersion: adopted.previousVersion, newVersion: adopted.version, migrationsRun: 0,
          unchanged: true, ...(adopted.fromChannel ? { moved: true } : { manifestUpdated: true }) } };
      }
      if (adopted.reason !== 'package-differs') console.warn(`[Market] ${appId} keeps its recorded manifest for now: ${adopted.detail}`);
    } catch (error) {
      // An adoption that did not converge was rolled back (the journal says why); the update goes on as for any app.
      logOperationFailure(`Taking the market manifest of ${appId}`, error);
    }
  }
  // The same package: the manifest decides. The one the record names is up to date; another (a new runtime
  // configuration, or a stopped app) is an ordinary update of the same package. A lower version name than a Market
  // record's is never applied, as for any app.
  if (samePackage && (!nativeManifestChanged(installMeta, resolvedCatalog?.reference.digest) || olderMarketVersion(installMeta, targetVersion))) {
    emit(onEvent, 1, 1, 'success', `${appId} is already up to date (${shownVersion(installedApp, installedVersion)})`);
    return { early: { success: true, previousVersion: installedVersion, newVersion: installedVersion, migrationsRun: 0, unchanged: true,
      ...(installedApp.type === 'native' ? { releaseNumbering: true as const } : {}) } };
  }
  if (!samePackage && !isNewer(targetVersion, installedVersion)) {
    emit(onEvent, 1, 1, 'success', `${appId} is already up to date (v${shownVersion(installedApp, installedVersion)})`);
    return { early: { success: true, previousVersion: installedVersion, newVersion: installedVersion, migrationsRun: 0, unchanged: true,
      ...(installedApp.type === 'native' ? { releaseNumbering: true as const } : {}) } };
  }
  return { target: { directUpdate, directEntry, resolvedCatalog, routing, manifest, sourceId } };
}


/**
 * Update an installed app to the latest version from the catalog.
 * Handles both OCI (Market-installed) and LXD (native) apps through a unified flow.
 *
 * Resolve immutable target artifacts under lifecycle exclusion, prepare a
 * verified quiesced recovery set, apply and verify, then publish metadata and
 * durably commit. The transaction owns coherent rollback and restart recovery.
 */
async function updateMarketAppUnderLifecycle(
  config: UpdateConfig,
  onEvent: InstallEventCallback,
  reopened: ReopenedContainer[],
): Promise<UpdateResult> {
  return withAppNetworkOperationLock(config.appId, 'update', () => updateMarketAppLocked(config, onEvent, reopened));
}

/** `reopened` gets the containers a finished update started again, for the wait until the app answers. */
async function updateMarketAppLocked(
  config: UpdateConfig,
  onEvent: InstallEventCallback,
  reopened: ReopenedContainer[],
): Promise<UpdateResult> {
  const { appId } = config;
  config.onLocked?.();

  // ── Preflight checks ────────────────────────────────────

  const installedApp = await getInstalledApp(appId);
  if (!installedApp) throw new Error(`App "${appId}" is not installed`);

  const installMeta = await readInstallMetadata(appId);
  if (!installMeta) throw new Error(`No install metadata found for "${appId}"`);
  if (installMeta.serviceCredentialState !== 'ready') throw new Error('App credentials require reconciliation before update');
  const originalInstallMeta = structuredClone(installMeta);

  // The candidate: the market's manifest, or for the GPU switch (`config.gpu`) the installed one again.
  let candidate: UpdateCandidate;
  if (config.gpu !== undefined) {
    candidate = { directUpdate: null, directEntry: null, resolvedCatalog: null, routing: null,
      manifest: await readFrozenUpdateManifest(appId, installMeta.installedVersion),
      sourceId: installMeta.sourceId ?? recordedCatalogSourceIds(installedApp, installMeta)[0] ?? OFFICIAL_MARKET_SOURCE_ID };
    // An app from a file runs the image a file carried: taken from the image store, never from a registry.
    if (candidate.sourceId.startsWith('file:')) {
      const files = await import('./file-apps');
      const fileEntry = await files.getFileMarketApp(candidate.sourceId, appId);
      if (fileEntry) files.markFileImages(candidate.manifest, appId, fileEntry.image, fileEntry.earlierImages);
    }
    // The switch as the owner set it: the release's devices, images and record follow it below.
    installMeta.gpu = { on: config.gpu, applied: installMeta.gpu?.applied ?? 'none',
      ...(installMeta.gpu?.held ? { held: installMeta.gpu.held } : {}) };
  } else {
    const resolved = await resolveUpdateCandidate(appId, installedApp, installMeta, originalInstallMeta, onEvent);
    if ('early' in resolved) return resolved.early;
    candidate = resolved.target;
  }
  const { directUpdate, directEntry, resolvedCatalog, routing, manifest, sourceId } = candidate;
  const installedVersion = installedApp.installedVersion || '0.0.0';
  const targetVersion = config.gpu !== undefined ? installedVersion : manifest.version || '0.0.0';
  if (config.expectVersion && targetVersion !== config.expectVersion) {
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0,
      error: `The market now offers ${shownVersion(installedApp, targetVersion)}, not ${shownVersion(installedApp, config.expectVersion)}; nothing was changed`, errorCode: 'version-changed' };
  }
  const candidateDigest = directEntry?.manifestDigest ?? resolvedCatalog?.reference.digest ?? manifest.frozen?.digest;
  if (config.expectManifestDigest) {
    if (candidateDigest !== config.expectManifestDigest) {
      return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0,
        error: `${appId} changed since its update was allowed; nothing was changed`, errorCode: 'app_changed' };
    }
  }
  // A draft is updated only to the manifest of an allowed request (its digest pinned above); never by the nightly
  // updates or a plain Update.
  if (directEntry?.draft) {
    const { draftUpdateNeedsRequest, DRAFT_NEEDS_REQUEST } = await import('./file-apps');
    if (draftUpdateNeedsRequest(directEntry, config.expectManifestDigest)) {
      emit(onEvent, 1, 1, 'error', DRAFT_NEEDS_REQUEST.message);
      return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0,
        error: DRAFT_NEEDS_REQUEST.message, errorCode: DRAFT_NEEDS_REQUEST.code };
    }
  }
  const containerSpecs = manifest.containers || [];

  // An app added by URL whose new version changes its setup files asks again (decision 7). Compared with the installed
  // copy; nothing is written before the owner allows it.
  if (directUpdate && !config.allowSetup) {
    const installedCopy = await readFrozenUpdateManifest(appId).catch(() => directUpdate.entry.manifest);
    if (setupFilesChanged(installedCopy, manifest)) {
      const setups = manifest.setups.map((setup) => ({ name: setup.name, for: setup.for }));
      const message = `The new version of ${appId} changes its setup steps; allow them to update (allowSetup, youeye app update ${appId} --allow-setup)`;
      emit(onEvent, 1, 1, 'error', message);
      return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: 'setup-changed', setups };
    }
  }

  // An update that needs a newer YouEye waits for the platform (it is never offered).
  try {
    await assertYouEyeRequirement(manifest);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit(onEvent, 1, 1, 'error', message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: 'requires-newer-youeye' };
  }

  // An app that gains or drops its web page changes how the box reaches it (its web address, sign-in, the route):
  // that is a new install, never an update.
  if (Boolean(manifest.noWebAddress) !== Boolean(installMeta.noWebAddress)) {
    const message = manifest.noWebAddress
      ? `The new version of ${appId} has no web page any more; remove ${appId} (keeping its data) and install it again to take it`
      : `The new version of ${appId} gains a web page; remove ${appId} (keeping its data) and install it again to take it`;
    emit(onEvent, 1, 1, 'error', message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: 'web-page-changed' };
  }
  // So does one that becomes, or stops being, an away-from-home app: what it may reach on the home network follows
  // its switches (remote_access:), which only an install sets.
  if (Boolean(manifest.capabilities?.remote_access) !== Boolean(installMeta.remoteAccess)) {
    const message = manifest.capabilities?.remote_access
      ? `The new version of ${appId} reaches the box from away from home; remove ${appId} (keeping its data) and install it again to take it`
      : `The new version of ${appId} no longer reaches the box from away from home; remove ${appId} (keeping its data) and install it again to take it`;
    emit(onEvent, 1, 1, 'error', message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: 'web-page-changed' };
  }

  // The values the owner types (`inputs:`): a required input the new version adds waits for its value, like changed
  // setup steps; nothing is changed before it is given (the dialog asks, or youeye app update <app> --set …).
  const storedInputs = await readStoredInputs(appId, manifest);
  let givenInputs: Record<string, string>;
  try {
    givenInputs = checkUpdateInputs(manifest, storedInputs, config.inputs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit(onEvent, 1, 1, 'error', message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: 'input-invalid' };
  }
  const missingInputs = missingRequiredInputs(manifest, { ...storedInputs, ...givenInputs });
  if (missingInputs.length) {
    const fqdn = `${installMeta.subdomain}.${installMeta.domain}`;
    const siteName = await import('./platform-env').then((m) => m.getPlatformContext()).then((c) => c.siteName, () => 'YouEye');
    const required = new InputRequiredError(appId, manifest.metadata.name, missingInputs, 'update', {
      url: `https://${fqdn}`, fqdn, subdomain: installMeta.subdomain, name: manifest.metadata.name, domain: installMeta.domain, siteName,
    });
    emit(onEvent, 1, 1, 'error', required.message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: required.message,
      errorCode: required.code, inputs: required.inputs };
  }

  // Household folders (docs/market.md "Household folders"): checked as an install checks them, and a release that
  // widens what the app sees waits for the admin (allowFolders; youeye app update <app> --allow-folders). Narrowing
  // goes through. The target's path folders point at their places from here on.
  const { planUpdateHouseholdFolders } = await import('./household-folders');
  const household = await planUpdateHouseholdFolders(manifest, sourceId, installMeta);
  if (household?.problems.length) {
    const message = household.problems.join('. ');
    emit(onEvent, 1, 1, 'error', message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: 'folders-refused',
      householdRefusals: household.refusals };
  }
  if (household?.widens && !config.allowFolders) {
    const name = manifest.metadata.name;
    const lines = folderLines(household.widening, { internet: false }).map((line) => englishFolderLine(line, name, 'install'));
    const message = `The new version of ${name} wants more of the household folders: ${lines.join('; ')}. Nothing was changed. `
      + `Allow it to update (allowFolders, youeye app update ${appId} --allow-folders)`;
    emit(onEvent, 1, 1, 'error', message);
    return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message,
      errorCode: 'folders-widened', householdFolders: household.widening, ...(candidateDigest ? { manifestDigest: candidateDigest } : {}) };
  }

  // Each container has an explicit type ('lxd' | 'oci')
  const containerNames = containerSpecs.map((c) => getContainerName(appId, c.name, containerSpecs.length));
  const lxdContainers = containerSpecs.filter((c) => c.type === 'lxd');
  const ociContainers = containerSpecs.filter((c) => c.type === 'oci');

  // ── Count total steps ──────────────────────────────────

  let totalSteps = 1; // preflight
  totalSteps += containerNames.length; // snapshots

  // LXD containers: fetch metadata + stop service + CP download/stage + extract + start + health each
  totalSteps += lxdContainers.length * 6;
  // OCI containers: stop + rebuild + start per container
  totalSteps += ociContainers.length * 3;
  // Health checks for OCI containers that have them
  totalSteps += ociContainers.filter((c) => c.healthCheck).length;
  // The jobs that run at an update (manifest `jobs:`), after the other containers are healthy and before main starts
  const updateJobs = jobsFor(manifest, 'update');
  totalSteps += updateJobs.length;

  totalSteps += 3; // sync UI manifest + save metadata + cleanup

  let step = 0;
  const stage = updateStages(onEvent);

  // ── Step 1: Preflight ──────────────────────────────────

  const containerTypes = containerSpecs.map((c) => c.type).join(', ');
  step++;
  emit(onEvent, step, totalSteps, 'running', config.gpu !== undefined
    ? `Turning the GPU of ${appId} ${config.gpu ? 'on' : 'off'}: its images change, so v${shownVersion(installedApp, installedVersion)} is set up again (containers: ${containerTypes})`
    : `Updating ${appId} from v${shownVersion(installedApp, installedVersion)} to v${shownVersion(installedApp, targetVersion)} (containers: ${containerTypes})`);

  // The release signs in with YouEye only (`gate_bypass:` from a market, and the owner's switch not off; a record from
  // before the list takes the default, on): its gate closes before it runs, below. An app that moves there now (its
  // record had no list) and whose policy no administrator ever chose starts "Only me".
  const signsInWithYouEyeOnly = installYouEyeSignIn(manifest, sourceTakesPublicAccess(sourceId),
    { youeyeSignIn: installMeta.youeyeSignIn });
  const movesToYouEyeSignIn = signsInWithYouEyeOnly && config.gpu === undefined && !youeyeSignInOn(installMeta);

  // A release that names the reverse proxy it trusts (`${app.proxy_address}`): Caddy's address on the app's network is
  // fixed and proved before anything of the app changes. An address that was recorded before never changes (it is refused
  // instead), so what the installed release trusts stays right when this update is refused or undone.
  if (installMeta.usePerAppBridge === true && usesProxyAddress(manifest)) {
    try {
      await reserveAppProxyAddress(appId);
    } catch (error) {
      if (!(error instanceof AppProxyAddressError)) throw error;
      const message = `${error.message} The app was not changed.`;
      emit(onEvent, step, totalSteps, 'error', message);
      return { success: false, previousVersion: installedVersion, newVersion: targetVersion, migrationsRun: 0, error: message, errorCode: error.code };
    }
  }

  // Build variable context — preserves existing secrets. The app's YouEye ID client, when it has one, gives the
  // `${sso.*}` values a release may add, and the derived ones (`${sso.issuer}`, `${sso.discovery_url}`) fresh.
  // AI Settings on: the app's stored key, for a value that holds it among other text. Without it, only an update that
  // needs it is refused (`assertAIValues`).
  const aiKey = installMeta.aiConnection ? await readAppSecret(appId, 'pointer_api_key').catch(() => null) : null;
  const canonicalConfig = { appId, subdomain: installMeta.subdomain, domain: installMeta.domain, youeyeSignIn: signsInWithYouEyeOnly,
    ...(aiKey ? { aiSettings: { enabled: true, runtimeCredential: aiKey } } : {}) };
  const installedClient = await installedSsoClient(installMeta);
  let ctx = await buildCanonicalContext(
    manifest, canonicalConfig, installedClient, undefined, await generateAppToken(appId),
    installMeta.usePerAppBridge === true,
  );
  // YouEye AI's jobs as the app was given them: an update asks YouEye AI nothing and gives no new one.
  ctx = withAIModels(ctx, installMeta);
  const secretValues: Record<string, string> = {};
  ctx.secret = secretValues;
  // The owner's values, kept as they are (an input this version drops keeps its file until the app is removed).
  ctx.input = Object.fromEntries((manifest.inputs ?? []).map((input) => [input.name, storedInputs[input.name] ?? input.default ?? '']));

  // Reload existing secrets. A missing one (null) is generated inside the transaction below; one that cannot be
  // read safely is never replaced (the update then fails on it).
  const unreadableSecrets = new Set<string>();
  for (const secret of manifest.secrets) {
    try {
      const value = await readAppSecret(appId, secret.name);
      if (value) secretValues[secret.name] = value;
    } catch {
      unreadableSecrets.add(secret.name);
    }
  }

  emit(onEvent, step, totalSteps, 'success', 'Preflight checks passed');

  const stagedNativeArtifacts = await stageMarketNativeArtifacts(manifest, { appId });

  let attemptedOperation: string | undefined;
  /** The app's containers in start order, only those that ran before the update: what its reopening starts again. */
  let ranBefore: string[] = [];
  // A release that no longer uses the GPU: the installed release's setup file, told `none`, before the update.
  let gpuDroppedFrom: AppManifest | null = null;
  // Takes the household folders this update recorded out of the box's record again, when it is rolled back.
  let forgetHouseholdFolders: (() => Promise<void>) | undefined;
  const restoreDroppedGpuSetup = async () => {
    if (!gpuDroppedFrom) return;
    const { runGpuSetup } = await import('./app-gpu');
    await runGpuSetup(appId, gpuDroppedFrom, appliedGpu(originalInstallMeta))
      .catch((error) => logOperationFailure(`setup/gpu.yaml of ${appId} after its update was undone`, error));
  };
  try {
    const preflight = await prepareIncusAppUpdate(originalInstallMeta, manifest);
    ctx = await preflight.provider.configurationContext(ctx);
    assertAIValues(preflight.old, manifest, ctx);
    const addsSignIn = updateAddsSignIn(preflight.old, manifest, installMeta);
    // No sign-in before the update and none after it: the release's `${sso.*}` values are empty, as at an install.
    if (!installMeta.enableSSO && !addsSignIn) ctx = withSignInOff(ctx);
    // Only recovery of the operation that made a client can remove it. A client already there may belong to this
    // installation even when neither the frozen manifest nor the install record declares sign-in.
    if (addsSignIn && await updateSignInIO.client(appClientId(appId))) {
      throw new Error(`A YouEye ID client for ${appId} exists already`);
    }
    // A secret the installed version already declared is never made again, also when it reads as missing or empty
    // (an install before 0.6.3 kept it elsewhere): its data was made with the old value. Stop before any change.
    // Unless no YouEye ever wrote it and nothing a running install ran used it (an update before 0.6.20 did not
    // generate a secret its release added): that one is generated below like a new one.
    // A file that exists but reads as missing (empty, or in the place an install before 0.6.3 used) was written.
    const unusableSecrets = new Set(unreadableSecrets);
    for (const secret of manifest.secrets) {
      if (!ctx.secret?.[secret.name] && await secretFileWritten(appId, secret.name)) unusableSecrets.add(secret.name);
    }
    const neverWritten = neverWrittenSecrets(manifest, preflight.old, ctx.secret ?? {}, unusableSecrets);
    const lost = lostInstalledSecrets(manifest, preflight.old, ctx.secret ?? {}, unusableSecrets);
    if (lost.length) throw new InstalledSecretMissingError(appId, lost);
    // The release's devices: USB, the home network NIC and the GPU (read again now; a GPU the box could not read
    // leaves the GPU device, images and record as they are).
    const hostGpuNow = await readHostGpus({ refresh: true }).then((state) => state, () => undefined);
    const devices = updatedAppDevices(installMeta, manifest, sourceId, hostGpuNow?.chosen, hostGpuNow?.memoryMiB ?? null);
    const frozenOCI = new Map<string, Awaited<ReturnType<typeof freezeUpdateOCIImage>>>();
    // Images that come as release files (`image_file:`): pinned by the manifest itself, loaded instead of downloaded
    // from a registry, and no registry is read for them.
    const fileImages = new Map<string, FileImageSpec>();
    // The app's own database keeps its image, unless this version moves it to a new engine (database.engine_upgrade).
    const databaseMove = preflight.databaseMove;
    for (const spec of ociContainers) {
      if (installMeta.databaseMode === 'own' && installMeta.containers.find(c => c.name === spec.name)?.role === 'database'
        && databaseMove?.spec !== spec.name) continue;
      const image = containerImage(spec, devices.gpuPlacement);
      const file = fileImageOf(spec, image);
      if (file) fileImages.set(file.image, file);
      frozenOCI.set(spec.name, file ? frozenFileImage(file) : await freezeUpdateOCIImage(image));
    }
    // The jobs' images too, downloaded with the others below; their names are held like the app's containers'.
    const frozenJobs = new Map<string, Awaited<ReturnType<typeof freezeUpdateOCIImage>>>();
    for (const job of updateJobs) {
      const file = manifest.containers.map((container) => fileImageOf(container)).find((image) => image?.image === job.image);
      if (file) fileImages.set(file.image, file);
      frozenJobs.set(job.name, file ? frozenFileImage(file) : await freezeUpdateOCIImage(job.image));
    }
    if (manifest.jobs?.length) {
      const { listInstalledApps, listRetainedApps } = await import('./metadata');
      assertContainerNamesAvailable(appId, manifest.jobs.map((job) => jobContainerName(appId, job.name)),
        [...await listInstalledApps(), ...await listRetainedApps()]);
    }
    // Each new image's configuration, read before anything changes: its environment replaces the old image's after
    // the rebuild (Incus keeps it), its VOLUMEs decide the tmpfs devices.
    const { imageConfigFor } = await import('@/lib/incus/oci-image-volumes');
    const imageEnvironments: Record<string, Record<string, string>> = {};
    const checkAccess = async (name: string, user?: string) => {
      checkConfigAccess(manifest, name, user);
      const runtime = installMeta.containers.find(c => c.name === name)!;
      const volumes = installMeta.storageVolumes?.filter(v => v.containerName === runtime.containerName) ?? [];
      for (const file of manifest.configFiles.filter(f => f.container === name)) {
        const { checkStoredConfigFolders } = await import('./config-writer');
        await checkStoredConfigFolders(file, ctx, volumes, (folder, mode, fileMode) =>
          checkConfigMode(appId, folder, mode, user, fileMode));
      }
    };
    for (const [name, artifact] of frozenOCI) {
      if (!fileImages.has(artifact.image)) {
        const config = await imageConfigFor(artifact.image);
        await checkAccess(name, config.user);
        imageEnvironments[name] = config.env;
      }
    }
    // Every new image is downloaded into the box's image store now, while the app still runs: the rebuilds below take
    // it from there, so no registry is read while the app is down. A download that fails changes nothing.
    const localImages = new Map<string, LocalImage>();
    // image → the containers (by their manifest names) that take it
    const downloads = new Map<string, string[]>();
    for (const [specName, artifact] of [...frozenOCI, ...[...frozenJobs].map(([job, artifact]) => [`job ${job}`, artifact] as const)]) {
      if (downloads.has(artifact.image)) { downloads.get(artifact.image)!.push(specName); continue; }
      if (localImages.has(artifact.image)) continue;
      const found = await findLocalImage(artifact.image);
      if (found) localImages.set(artifact.image, found);
      else downloads.set(artifact.image, [specName]);
    }
    const appName = manifest.metadata?.name || appId;
    let downloadBytes = 0;
    for (const image of downloads.keys()) {
      downloadBytes += IMAGE_DOWNLOAD_ROOM_FACTOR * (fileImages.get(image)?.imageFile.size ?? (await imageConfigFor(image)).compressedBytes);
    }
    await preflight.provider.assertImageDownloadRoom(
      [...frozenOCI.keys()].map(specName => containerNames[containerSpecs.findIndex(c => c.name === specName)]), downloadBytes);
    totalSteps += downloads.size;
    for (const [image, specs] of downloads) {
      step++;
      // A job's image (`job <name>`) is named as the job's; one also a container's goes with the container.
      const containersOf = specs.filter((spec) => !spec.startsWith('job '));
      const what = containersOf.length
        ? `the new version of ${appName}${containerSpecs.length > 1 ? ` (${containersOf.join(', ')})` : ''}`
        : `the ${specs.length > 1 ? 'jobs' : 'job'} ${specs.map((spec) => spec.slice(4)).join(', ')} of ${appName}`;
      stage('download', step, totalSteps);
      emitShown(onEvent, step, totalSteps, 'running', `Downloading ${what}...`);
      let shownProgress: string | null = null;
      try {
        const file = fileImages.get(image);
        localImages.set(image, file ? await stageFileImage(file, { what }) : await fetchImage(image, {
          onProgress: text => {
            const progress = downloadProgress(text);
            if (progress === null || progress === shownProgress) return;
            shownProgress = progress;
            emitShown(onEvent, step, totalSteps, 'running', `Downloading ${what}... ${progress}`);
          },
        }));
      } catch (error) {
        throw new ImageDownloadError(`${what[0].toUpperCase()}${what.slice(1)} could not be downloaded: `
          + `${error instanceof Error ? error.message : String(error)}. Nothing was changed; ${appName} kept running.`, { cause: error });
      }
      emitShown(onEvent, step, totalSteps, 'success', `Downloaded ${what}`);
    }
    // A file image's configuration is read from the image store, where it now is.
    for (const [name, artifact] of frozenOCI) {
      if (fileImages.has(artifact.image)) {
        const config = await localImageConfig(localImages.get(artifact.image)!.fingerprint);
        await checkAccess(name, config.user);
        imageEnvironments[name] = config.env;
      }
    }
    // The new release drops `gpu:`: its device goes with the update, so the app is told to use the processor first,
    // while the installed release (and its setup file) still runs. An update that is undone sets it up again.
    if (!appUsesGpu(manifest) && appUsesGpu(preflight.old) && appliedGpu(originalInstallMeta) !== null
      && originalInstallMeta.desiredState !== 'stopped' && setupFor(preflight.old, 'gpu')) {
      gpuDroppedFrom = preflight.old;
      const { runGpuSetup } = await import('./app-gpu');
      await runGpuSetup(appId, preflight.old, null)
        .catch((error) => logOperationFailure(`setup/gpu.yaml of ${appId} before an update without the GPU`, error));
    }
    const localImage = (image: string): LocalImage => {
      const local = localImages.get(image);
      if (!local) throw new Error(`The image ${image} was not downloaded before the update`);
      return local;
    };
    // A release that signs in with YouEye only (its own login off behind YouEye's proxy, `gate_bypass:`) never runs
    // on an open address: the gate closes before it starts, people an administrator chose keep access ("everyone" nobody
    // chose becomes "Only me"), and an update that is
    // undone leaves it closed (the earlier release then has its own login behind the gate; Access settings can open it
    // again). Closing changes nothing else, so it comes before the transaction.
    if (signsInWithYouEyeOnly && !manifest.noWebAddress) {
      const { closeGateForYouEyeSignIn } = await import('@/lib/admission/store');
      const gate = await closeGateForYouEyeSignIn({ appId, at: 'update', version: targetVersion,
        onlyMeUnlessChosen: movesToYouEyeSignIn });
      if (gate.closed || gate.onlyMe) {
        const { reconcileAdmissionProjections } = await import('@/lib/admission/projection');
        await reconcileAdmissionProjections()
          .catch((error) => logOperationFailure(`Access projection after closing ${appId} for its update`, error));
        // Older readers' flag follows the policy (the install record's is written with the update below).
        const { updateForwardAuthEnabled } = await import('./installed-apps');
        await updateForwardAuthEnabled(appId, true)
          .catch((error) => logOperationFailure(`The access flag of ${appId} after closing it for its update`, error));
        emit(onEvent, step, totalSteps, 'success', `${appName} now signs in with YouEye only: its own login is off, so `
          + 'its address is for your users only. ' + (gate.onlyMe
          ? 'Only its owner may open it for now; Access settings add others (each gets full admin rights in the app).'
          : 'The people chosen in its Access settings keep access; each has full admin rights in the app.'));
      }
    }
    // The client of sign-in this update adds (below, in the transaction), for the record and the dashboard after it.
    let signInClient: Awaited<ReturnType<typeof createUpdateSsoClient>> | undefined;
    const result = await runAppUpdateTransaction(appUpdateJournalStore(), {
      appId, resources: preflight.inventory.resources,
      originalRunning: preflight.inventory.originalRunning,
      metadataBeforeSHA256: preflight.metadataBeforeSHA256,
      source: { manifestSHA256: updateDigest(JSON.stringify(preflight.old)),
        artifactSHA256: preflight.sourceArtifacts },
      target: { manifestSHA256: updateDigest(JSON.stringify(manifest)),
        artifactSHA256: [...stagedNativeArtifacts.byContainerName.values()].map(a => a.artifactSHA256)
          .concat([...frozenOCI.values(), ...frozenJobs.values()].map(a => a.sha256)) },
    }, preflight.provider, async transaction => {
    // All checkpoints are verified with every writer stopped before any
    // automatic first-start migration. Ordinary ingress remains fenced.
    const runner = <T>(name: string, run: () => Promise<T>) =>
      preflight.provider.withMigrationRunner(transaction.record(), name, run);
    // Shared folders the release adds (`shared:` on main or a sidecar; update-inventory.ts): their household volumes
    // first, one no app has made yet made empty now (it stays if the update is undone: household storage, deletable in
    // Settings → Drive → Library). Each container mounts its own before its rebuild, so its image volumes are made
    // around them; the restore puts the container's old devices back.
    const addedFolders = preflight.inventory.addedSharedFolders;
    // The ones the app did not use at all before (a sidecar may mount one main already has): said in the result.
    const newSharedFolders = [...new Set(addedFolders.map(folder => folder.group))]
      .filter(group => !preflight.inventory.sharedFolders.includes(group)).sort();
    const sharedVolumes = new Map<string, { pool: string; name: string }>();
    if (addedFolders.length) {
      const placements = await transaction.mutate('ensure-shared-folders', () => ensureSharedFolderVolumes(
        [...new Set(addedFolders.map(folder => folder.group))],
        { pool: sharedFolderPoolFor(originalInstallMeta.storageVolumes), create: true }));
      for (const placement of placements) {
        sharedVolumes.set(placement.group, { pool: placement.pool, name: placement.name });
        if (placement.created) emit(onEvent, step, totalSteps, 'success', `Made the shared folder ${placement.group}`);
      }
    }
    // Household folders the release mounts another way (update-inventory.ts householdMountChanges): their spaces'
    // volumes found (or made, as an install makes them), the release's new folders recorded and their places made
    // (Spine, never through a link), then each container's mounts changed before its rebuild with the shared folders.
    const householdMounts = preflight.inventory.householdMounts;
    const householdVolumes = new Map<string, { pool: string; name: string }>();
    if (household && householdMounts.length) {
      const groups = [...new Set(householdMounts.flatMap(change => [...change.add, ...change.drop].map(mount => mount.group)))];
      const placements = await transaction.mutate('ensure-household-folders', () => ensureSharedFolderVolumes(groups,
        { pool: sharedFolderPoolFor(originalInstallMeta.storageVolumes), create: true }));
      for (const placement of placements) {
        householdVolumes.set(placement.group, { pool: placement.pool, name: placement.name });
        if (placement.created) emit(onEvent, step, totalSteps, 'success', `Made the shared folder ${placement.group}`);
      }
      forgetHouseholdFolders = await household.record();
      const { makeHouseholdPlaces } = await import('./household-folders');
      await transaction.mutate('make-household-places', () => makeHouseholdPlaces(household.installed,
        [...householdVolumes].map(([group, volume]) => ({ ...volume, sharedGroup: group } as StorageVolumeMeta))));
    } else if (household) {
      forgetHouseholdFolders = await household.record();
    }
    // One write per container: the release may mount a whole space where a folder of it was, and Incus refuses two
    // disks at one path.
    const mountAddedFolders = async (i: number) => {
      const folders = addedFolders.filter(folder => folder.container === containerSpecs[i].name);
      const change = householdMounts.find(entry => entry.container === containerSpecs[i].name);
      if (!folders.length && !change) return;
      await transaction.mutate(`change-folder-mounts-${i}`, () => changeFolderMounts(containerNames[i], {
        shared: folders.map(folder => ({ group: folder.group, containerPath: folder.containerPath, ...sharedVolumes.get(folder.group)! })),
        add: change?.add.map(mount => ({ ...mount, ...householdVolumes.get(mount.group)! })),
        drop: change?.drop.map(mount => ({ ...mount, ...householdVolumes.get(mount.group)! })),
      }));
      if (folders.length) {
        emit(onEvent, step, totalSteps, 'success', `${containerNames[i]} mounts the shared folder${folders.length > 1 ? 's' : ''} `
          + folders.map(folder => `${folder.group} at ${folder.containerPath}`).join(', '));
      }
      if (change) emit(onEvent, step, totalSteps, 'success', `${containerNames[i]} mounts its household folders as the new version declares them`);
    };

    // ── Step 5: Update containers by type ────────────────

    for (let i = 0; i < containerSpecs.length; i++) {
      const spec = containerSpecs[i];
      const name = containerNames[i];
      if (installMeta.databaseMode === 'own' && installMeta.containers.find(c => c.containerName === name)?.role === 'database') {
        await mountAddedFolders(i);
        // A database that moves to a new engine moves once the new version's secrets and inputs exist (below).
        if (databaseMove?.container !== name) emit(onEvent, step, totalSteps, 'success', `${name} keeps its database engine`);
        continue;
      }

      stage('new-image', step, totalSteps);
      if (spec.type === 'lxd' && spec.source) {
        // ── LXD path: the package the manifest pins, staged and checked above; extract, restart service ──
        const appDir = '/opt/app';
        const healthEndpoint = spec.healthCheck?.type === 'http' ? spec.healthCheck.path : '/api/health';
        const port = spec.port || 3000;
        const stagedArtifact = stagedNativeArtifacts.byContainerName.get(spec.name);
        if (!stagedArtifact) throw new Error(`Native artifact preflight is missing for ${spec.name}`);
        await mountAddedFolders(i);
        // A runtime made from an older Debian base moves onto the box's own first (its data volumes stay as they are),
        // so the app gets Debian's fixes with its update.
        const rebased = await transaction.mutate(`native-rebase-${i}`,
          () => preflight.provider.rebaseNativeRuntime(transaction.record(), name));
        emit(onEvent, step, totalSteps, 'success', rebased);
        const result = await transaction.mutate(`native-replace-${i}`, () => runner(name, () => updateLXDContainer(
          name, appDir, name,
          port, healthEndpoint, stagedArtifact, onEvent, step, totalSteps,
        )));
        step = result.step;
      } else {
        // ── OCI path: stop → rebuild with new image → start ──
        step++;
        emit(onEvent, step, totalSteps, 'running', `Stopping ${name}...`);
        await transaction.mutate(`stop-runtime-${i}`, () => stopContainer(name));
        emit(onEvent, step, totalSteps, 'success', `${name} stopped`);
        await mountAddedFolders(i);

        step++;
        emit(onEvent, step, totalSteps, 'running', `Rebuilding ${name} with ${containerImage(spec, devices.gpuPlacement)}...`);
        const artifact = frozenOCI.get(spec.name);
        if (!artifact) throw new Error('OCI update artifact is not frozen');
        await transaction.mutate(`oci-replace-${i}`, async () => {
          await rebuildContainer(name, localImage(artifact.image));
          // The new image may link the network files Incus mounts over.
          const { replaceSymlinkedNetworkFiles } = await import('@/lib/infrastructure/oci-network-files');
          await replaceSymlinkedNetworkFiles(name);
          // An image VOLUME above a data mount gets an empty tmpfs device, or Incus's own tmpfs covers the mount. A
          // file image's VOLUMEs are read from the image store (no registry has it).
          const { applyImageVolumeDevices, localImageVolumes } = await import('@/lib/incus/oci-image-volumes');
          if (fileImages.has(artifact.image)) await applyImageVolumeDevices(name, localImage(artifact.image).fingerprint, { read: localImageVolumes });
          else await applyImageVolumeDevices(name, artifact.image);
        });
        emit(onEvent, step, totalSteps, 'success', `${name} rebuilt`);

      }
    }
    // The rebuild keeps the containers' devices: set the release's USB devices, home network NIC and GPU again
    // (an app that was given none of them has no step).
    if (installMeta.lan || installMeta.usbDevices?.length || originalInstallMeta.gpu || devices.gpu) {
      await transaction.mutate('apply-app-devices', async () => {
        for (const container of devices.containers) await applyContainerDevices(container.containerName, container.wanted);
      });
    }
    // Host ports stay open through an update while their container (and, for a manifest port, its name) is still in
    // the release; ports a release adds stay closed. An app that never had a port open has no step.
    const ports = updatedAppPorts(installMeta, manifest);
    if (installMeta.ports?.length) {
      await transaction.mutate('apply-app-ports', () => applyAppPorts(installMeta, ports, { only: 'all' }));
    }
    // A secret new in this release (the installed version never declared it; say its new admin password) is generated
    // now, before the configuration is rendered: one journaled step each, so a rollback deletes only these.
    // A secret the installed version declared that no YouEye ever wrote, and nothing used, is generated the same way.
    const generatedSecrets: string[] = [];
    const neverWrittenNames = new Set(neverWritten.map((secret) => secret.name));
    for (const secret of [...missingSecrets(manifest, preflight.old, ctx.secret ?? {}, unreadableSecrets), ...neverWritten]) {
      // Checked again before the journal names it: a rollback deletes what a generate step names, so never one
      // that exists.
      if (await readAppSecret(appId, secret.name) !== null) throw new Error(`The secret ${secret.name} of ${appId} appeared during the update`);
      const value = await transaction.mutate(generatedSecretStep(secret.name), () => createMissingSecret(appId, secret));
      ctx = { ...ctx, secret: { ...ctx.secret, [secret.name]: value } };
      generatedSecrets.push(secret.name);
      emit(onEvent, step, totalSteps, 'success', neverWrittenNames.has(secret.name)
        ? `Generated ${secret.name}: no earlier YouEye wrote it, and nothing used it`
        : `Generated the new secret ${secret.name}`);
    }
    // The values given with this update, for inputs the app had none for: one journaled step each, so a rollback
    // deletes only these, never a value the app had before.
    for (const [name, value] of Object.entries(givenInputs)) {
      if (await appInputStore.read(appId, name) !== null) throw new Error(`The input ${name} of ${appId} got a value during the update`);
      await transaction.mutate(setInputStep(name), () => appInputStore.write(appId, name, value));
      ctx = { ...ctx, input: { ...ctx.input, [name]: value } };
      emit(onEvent, step, totalSteps, 'success', `Saved the value for ${name}`);
    }
    // The app's own database moves to the new version's engine: dumped by the old one, loaded into the new one on an
    // emptied data volume, compared. One journal step per stage; any failure rolls the update back (old image, old
    // files).
    if (databaseMove) {
      const image = frozenOCI.get(databaseMove.spec)?.image;
      if (!image) throw new Error('The new database engine image is not frozen');
      let majors: { from?: number; to?: number } = {};
      for (const stage of DATABASE_MOVE_STAGES) {
        const engine = majors.to ? `PostgreSQL ${majors.to}` : 'a newer PostgreSQL';
        emitShown(onEvent, step, totalSteps, 'running', `Moving the database to ${engine}: ${DATABASE_MOVE_STAGE_LABELS[stage]}...`);
        majors = await transaction.mutate(`database-move-${stage}`, () => preflight.provider.moveOwnDatabase(
          transaction.record(), stage, { image, local: localImage(image), target: manifest, context: ctx,
            imageEnv: imageEnvironments[databaseMove.spec] }));
      }
      emitShown(onEvent, step, totalSteps, 'success', `Moved the database from PostgreSQL ${majors.from} to PostgreSQL ${majors.to}`);
    }
    // YouEye ID sign-in the release adds (`sso:` on an app installed without it, update-sign-in.ts): its client and
    // admission binding, the box's CA bundle and variables, and the identity doorway, as an install with sign-in
    // makes them. Each checked before its journal step names it: a rollback removes what the journal names.
    let trustBundle: string | undefined;
    if (addsSignIn) {
      if (await updateSignInIO.client(appClientId(appId))) throw new Error(`A YouEye ID client for ${appId} exists already`);
      const client = await transaction.mutate(SSO_CLIENT_STEP, () =>
        createUpdateSsoClient(manifest, installMeta, (callback) => resolveVariables(callback, ctx)));
      signInClient = client;
      ctx = { ...ctx, sso: (await buildCanonicalContext(manifest, canonicalConfig, client, undefined, undefined,
        installMeta.usePerAppBridge === true)).sso };
      if (!await updateSignInIO.trustStaged(appId)) {
        trustBundle = (await transaction.mutate(IDENTITY_TRUST_STEP, () => stageUpdateTrust(appId))).containerPath;
      } else {
        trustBundle = '/etc/youeye/trust/ca-bundle.crt';
      }
      const ownDatabase = installMeta.databaseMode === 'own' && !databaseMove
        ? installMeta.containers.find((container) => container.role === 'database')?.containerName : undefined;
      const trusting = containerSpecs.flatMap((spec, index) =>
        spec.type === 'oci' && containerNames[index] !== ownDatabase ? [containerNames[index]] : []);
      await transaction.mutate(ATTACH_IDENTITY_TRUST_STEP, () => attachUpdateTrust(appId, trusting));
      await transaction.mutate(OPEN_IDENTITY_PATH_STEP, () => openUpdateIdentityPath(manifest, installMeta, containerNames));
      emit(onEvent, step, totalSteps, 'success', `${manifest.metadata.name} now signs in with YouEye ID`);
    }
    // A release that sets or clears `sso.public_issuer`: the app's client gets the issuer kind it asks for (its
    // `${sso.issuer}` values follow, rendered fresh). A rollback writes the old kind back.
    const issuerChange = issuerKindChange(preflight.ssoBackchannel, manifest);
    if (issuerChange) {
      await transaction.mutate(SSO_ISSUER_STEP, () => applyIssuerKindChange(issuerChange));
      if (installedClient && ctx.sso) {
        // Only the derived values: the others may have been taken from the installed environment.
        const fresh = (await buildCanonicalContext(manifest, canonicalConfig, { ...installedClient, publicIssuer: issuerChange.next },
          undefined, undefined, installMeta.usePerAppBridge === true)).sso;
        ctx = { ...ctx, sso: { ...ctx.sso, issuer: fresh?.issuer ?? '', discovery_url: fresh?.discovery_url ?? '' } };
      }
      emit(onEvent, step, totalSteps, 'success', issuerChange.next
        ? `${manifest.metadata.name} now reads YouEye ID at its public https address`
        : `${manifest.metadata.name} now reads YouEye ID at its internal address`);
    }
    // The release's back-channel logout endpoint (`sso.backchannel_logout`), added, changed or dropped: the app's
    // YouEye ID client follows it, so signing out of YouEye ID reaches the app. A rollback writes the old URI back.
    const backchannelChange = backchannelLogoutChange(preflight.ssoBackchannel, manifest, installMeta);
    if (backchannelChange) {
      await transaction.mutate(SSO_BACKCHANNEL_STEP, () => applyBackchannelLogoutChange(backchannelChange));
      emit(onEvent, step, totalSteps, 'success', backchannelChange.next
        ? `Signing out of YouEye ID now also signs you out of ${manifest.metadata.name}`
        : `Signing out of YouEye ID no longer signs you out of ${manifest.metadata.name}`);
    }
    // The release's short names (sidecar names and aliases) are on the app's bridge before its containers start; after
    // the update (or its rollback) they follow the record again.
    await transaction.mutate('write-short-names', () => writeAppShortNames(appId, containerSpecs.map((spec, index) => ({
      name: spec.name, containerName: containerNames[index], aliases: spec.aliases }))));
    await transaction.mutate('apply-generated-configuration', () => preflight.provider.applyConfiguration(transaction.record(), manifest, ctx, imageEnvironments,
      trustBundle ? { trustBundle } : {}));
    // Start order: the app's database and caches are ready before its workers and the app itself start.
    const startRuntime = async (name: string) => {
      const i = containerNames.indexOf(name);
      if (i < 0) throw new Error(`Installed container ${name} is not in the target manifest`);
      stage('starting', step, totalSteps);
      await transaction.mutate(`first-start-${i}`, () => preflight.provider.startRuntime(transaction.record(), name, manifest));
    };
    const healthChecked = new Set<string>();
    const waitHealthy = async (name: string) => {
      const i = containerNames.indexOf(name);
      const spec = containerSpecs[i];
      if (!spec?.healthCheck || healthChecked.has(name)) return;
      healthChecked.add(name);
      step++;
      stage('health-check', step, totalSteps);
      emit(onEvent, step, totalSteps, 'running', `Waiting for ${name} to be healthy...`);
      const healthy = await waitForHealthCheck(name, spec.healthCheck, spec.port);
      emit(onEvent, step, totalSteps, healthy ? 'success' : 'error',
        healthy ? `${name} is healthy` : `${name} health check timed out`);
      if (!healthy) throw new Error(`Health check failed for ${name}`);
    };
    // The jobs run on the new release's data once every other container is up and healthy, before main starts. A job
    // that fails rolls the update back: the restore points undo what it wrote.
    const main = containerNames[Math.max(0, containerSpecs.findIndex((spec) => spec.primary))];
    let runJob: (job: JobSpec) => Promise<void> = async () => {};
    if (updateJobs.length) {
      const installationId = installMeta.installationId;
      if (!installationId) throw new Error(`${appId} has no installation id: its jobs cannot run`);
      const owner = { appId, installationId };
      const mainVolumes = (installMeta.storageVolumes ?? []).filter((volume) => volume.containerName === main);
      const { platformVariables, withPlatformVariables } = await import('./platform-env');
      const { resolveEnvironment, resolveVariables } = await import('./variables');
      const platform = await platformVariables();
      // A job is an OCI container: no DHCPv6 wait at its start where the box allows it (incus/nic-ipv6.ts).
      const nic = installMeta.usePerAppBridge === true
        ? await Promise.all([import('@/lib/incus/app-network'), import('@/lib/incus/nic-ipv6')]).then(async ([network, ipv6]) =>
          ipv6.devicesWithNicIpv6(await network.buildAppNIC(appId), undefined, await ipv6.nicIpv6Gate({ refresh: true }), true))
        : {};
      runJob = async (job) => {
        step++;
        emit(onEvent, step, totalSteps, 'running', `Running the job ${job.name}...`);
        const artifact = frozenJobs.get(job.name)!;
        const result = await transaction.mutate(`job-${job.name}`, () => runAppJob({
          owner, job, image: artifact.image, imageFingerprint: localImage(artifact.image).fingerprint,
          command: job.command?.map((word) => resolveVariables(word, ctx)),
          environment: withPlatformVariables(resolveEnvironment(job.environment, ctx), platform, Object.keys(job.environment)),
          secrets: jobSecrets(manifest, job, ctx),
          volumes: jobVolumes(job, mainVolumes), nic,
        })).catch((error: unknown) => {
          // `shown`: the job's name, and the app's own line for people, checked and cut (job-message.ts).
          onEvent({ step, totalSteps, status: 'error', shown: true,
            message: jobFailedMessage(job.name, error instanceof AppJobError ? error.personMessage : undefined),
            detail: error instanceof AppJobError && error.output ? `${error.message}\n${error.output}` : error instanceof Error ? error.message : String(error) });
          throw error;
        });
        emit(onEvent, step, totalSteps, 'success', `The job ${job.name} finished`, result.output || undefined);
      };
    }
    const startOrder = preflight.provider.startOrder(transaction.record());
    ranBefore = startOrder.filter((name) => transaction.record().originalRunning[name]);
    await startAroundJobs({ order: startOrder, main, jobs: updateJobs,
      start: startRuntime, waitHealthy, runJob });
    // Connections to other apps survive the rebuild (Incus keeps devices): re-point their ACLs and prove each NIC is
    // still in place before the app is reopened.
    await transaction.mutate('verify-connections', () => verifyConnections(appId, containerNames));
    for (let i = 0; i < containerSpecs.length; i++) {
      const spec = containerSpecs[i];
      const name = containerNames[i];
      // Check health only after every runtime has the target code/configuration.
      if (spec.healthCheck && !healthChecked.has(name)) {
          step++;
          stage('health-check', step, totalSteps);
          emit(onEvent, step, totalSteps, 'running', `Waiting for ${name} to be healthy...`);

          const healthy = await waitForHealthCheck(name, spec.healthCheck, spec.port);

          emit(onEvent, step, totalSteps, healthy ? 'success' : 'error',
            healthy ? `${name} is healthy` : `${name} health check timed out`);
          if (!healthy) throw new Error(`Health check failed for ${name}`);
      }
    }

    // The release's other web addresses (`routes:`, app-routes.ts): a dropped one goes, a new one is written behind
    // the app's maintenance fence. One whose address another app holds is skipped and raised as a health issue.
    const appRoutes = await updateAppRoutes(transaction, {
      appId, before: installMeta.routes, after: routeRecords(manifest, appId), subdomain: installMeta.subdomain,
      domain: installMeta.domain, usePerAppBridge: installMeta.usePerAppBridge === true, appName: manifest.metadata.name,
      fence: () => preflight.provider.fenceIngress(transaction.record()),
    });

    transaction.verifying();
    // ── Step N-2: Sync manifest cache to UI ──────────────

    step++;
    emit(onEvent, step, totalSteps, 'running', 'Syncing app manifest to YouEye UI...');
    await transaction.mutate('publish-ui-manifest', () => syncAppManifestObjectToUI(appId, manifest as unknown as Record<string, unknown>, ports));
    const { probeNativeAppCredential } = await import('@/lib/apps/service-credential-probe');
    await transaction.mutate('verify-native-service-credential', () => probeNativeAppCredential(appId, manifest));
    emit(onEvent, step, totalSteps, 'success', 'App manifest synced to YouEye UI');

    // ── Step N-1: Update version in DB ───────────────────

    step++;
    emit(onEvent, step, totalSteps, 'running', 'Updating version records...');
    installMeta.installedVersion = targetVersion;
    // What the app offers and asks of other apps is the new release's (the suggestions follow after the commit).
    installMeta.provides = manifest.provides?.length ? manifest.provides : undefined;
    installMeta.wants = manifest.wants?.length ? manifest.wants : undefined;
    // The sidecars main may run commands in; the reopen registers the stand-in from this record.
    installMeta.execSidecars = manifest.exec?.length ? [...manifest.exec] : undefined;
    // The sign-in details Settings → Apps shows are the new release's (an app that gains its own login lists them;
    // one that drops `credentials:` lists none). A rollback restores the previous ones.
    installMeta.credentials = credentialRecords(manifest);
    // The paths the gate lets through on the app's own key follow the release (from a market only); the admission
    // binding after the update hands them to forward auth.
    const gateBypass = recordedGateBypass(manifest, sourceTakesPublicAccess(sourceId));
    if (gateBypass) {
      installMeta.gateBypass = gateBypass;
      installMeta.youeyeSignIn = signsInWithYouEyeOnly;
    } else {
      // The owner's choice stays for a later release with a list again.
      delete installMeta.gateBypass;
    }
    if (signsInWithYouEyeOnly) {
      installMeta.forwardAuthEnabled = true;
      installMeta.protectWithAccountLogin = true;
    }
    // A generated secret only the install setup would have used: the sign-in built on it was never set up here.
    installMeta.lateSecrets = lateSecretRecords(manifest, installMeta.lateSecrets, generatedSecrets);
    // productReleaseFloors are not written for native apps any more; a record's old floors stay, unread.
    // Where the release came from (the GPU switch applies the installed release again: its source stays).
    if (directEntry || resolvedCatalog) {
      installMeta.catalogKey = `${sourceId}:app:${appId}`;
      installMeta.itemKind = 'app';
      installMeta.sourceId = sourceId;
      installMeta.sourceName = directEntry ? (directEntry.manifestUrl ? 'Added' : directEntry.sourceName ?? 'From a file') : resolvedCatalog!.source.name;
      installMeta.sourceRepoUrl = directEntry ? directEntry.manifestUrl ?? undefined : resolvedCatalog!.source.url;
      installMeta.manifestSource = directEntry ? directEntry.manifestUrl ?? undefined : resolvedCatalog!.source.url;
      if (directEntry) {
        installMeta.manifestPath = directEntry.manifestUrl ?? `file:${appId}`;
        installMeta.manifestDigest = directEntry.manifestDigest;
      } else if (routing) {
        installMeta.manifestPath = resolvedCatalog!.reference.path;
        installMeta.manifestRepo = resolvedCatalog!.reference.repo;
        installMeta.manifestBranch = resolvedCatalog!.reference.branch;
        installMeta.manifestDigest = resolvedCatalog!.reference.digest;
      }
    }
    installMeta.nativeArtifacts = [...stagedNativeArtifacts.byContainerName.values()].map((artifact) => ({
      containerName: artifact.containerName,
      sourceRepo: artifact.sourceRepo,
      releaseTag: artifact.tag,
      version: artifact.version,
      artifactName: artifact.artifactName,
      sha256: artifact.artifactSHA256,
      bytes: artifact.artifactBytes,
      verification: artifact.verification.status,
    }));
    // What the app was given: a dropped USB slot's device goes, and the home network NIC follows the release.
    if (devices.lan) installMeta.lan = devices.lan;
    if (devices.gpu) installMeta.gpu = devices.gpu;
    else delete installMeta.gpu;
    if (devices.usbDevices) installMeta.usbDevices = devices.usbDevices;
    else delete installMeta.usbDevices;
    // The host ports the app keeps (absent when none is open).
    if (ports.length) installMeta.ports = ports;
    else delete installMeta.ports;
    // The other web addresses the app now has (a skipped one is not the app's: nothing removes it with the app).
    if (appRoutes.length) installMeta.routes = appRoutes;
    else delete installMeta.routes;
    // The shared folders the release added, recorded as an install records them (the admission share is bound after
    // the commit). A rollback restores the old record with the old devices (update-provider.ts restore()).
    if (addedFolders.length) {
      installMeta.storageVolumes = [...(installMeta.storageVolumes ?? []), ...addedFolders.map((folder) => ({
        appId, ...sharedVolumes.get(folder.group)!, logicalName: folder.group,
        containerName: containerNames[containerSpecs.findIndex((spec) => spec.name === folder.container)],
        containerPath: folder.containerPath, type: 'media' as const, sharedGroup: folder.group, readOnly: false, backup: true as const,
      }))];
      installMeta.sharedFolders = [...new Set([...(installMeta.sharedFolders ?? []), ...addedFolders.map((folder) => folder.group)])].sort();
    }
    // The household mounts as the release declares them, and the folders it uses (install.json `householdFolders`).
    if (householdMounts.length) {
      const containerOf = (container: string) => containerNames[containerSpecs.findIndex((spec) => spec.name === container)];
      const dropped = (volume: StorageVolumeMeta) => householdMounts.some((change) => containerOf(change.container) === volume.containerName
        && change.drop.some((mount) => householdVolumes.get(mount.group)?.name === volume.name && mount.containerPath === volume.containerPath
          && (mount.sourcePath ?? undefined) === (volume.sourcePath ?? undefined)));
      installMeta.storageVolumes = [...(installMeta.storageVolumes ?? []).filter((volume) => !dropped(volume)),
        ...householdMounts.flatMap((change) => change.add.map((mount) => ({
          appId, ...householdVolumes.get(mount.group)!, logicalName: mount.logicalName, containerName: containerOf(change.container),
          containerPath: mount.containerPath, type: 'media' as const, sharedGroup: mount.group, readOnly: mount.readOnly,
          backup: true as const, sourcePath: mount.sourcePath,
        })))];
      const groups = [...new Set((installMeta.storageVolumes ?? []).map((volume) => volume.sharedGroup).filter((group): group is string => Boolean(group)))].sort();
      if (groups.length) installMeta.sharedFolders = groups;
      else delete installMeta.sharedFolders;
    }
    if (household) {
      if (household.installed.length) installMeta.householdFolders = household.installed;
      else delete installMeta.householdFolders;
    }
    // The new release's job containers (held against other apps' names).
    if (manifest.jobs?.length) {
      installMeta.jobContainers = manifest.jobs.map((job) => jobContainerName(appId, job.name));
      installMeta.jobImages = [...new Set(manifest.jobs.map((job) => job.image))];
    } else {
      delete installMeta.jobContainers;
      delete installMeta.jobImages;
    }
    installMeta.containers = installMeta.containers.map((container) => {
      const spec = containerSpecs.find((candidate) => candidate.name === container.name);
      if (!spec) return container;
      // The type follows the release: a native app whose new version comes as an image (`platform: native`) was
      // rebuilt from a system container into an OCI one, and starts, restarts and backs up as one from now on.
      const next = { ...container, type: spec.type, healthCheck: healthCheckMeta(spec.healthCheck) };
      // The new release's short names (app-network.ts `appShortNameLines`): an alias it drops goes.
      if (spec.aliases?.length) next.aliases = [...spec.aliases];
      else delete next.aliases;
      return next;
    });
    // Sign-in the release added: the record says so, as the sign-in switch writes it (sign-in.ts). A rollback restores
    // the record from before.
    if (signInClient) {
      installMeta.enableSSO = true;
      installMeta.hasSSO = true;
      installMeta.ssoSlug = signInClient.slug;
      installMeta.ssoClientId = signInClient.clientId;
      installMeta.selectedIntegrations = [...new Set([...(installMeta.selectedIntegrations ?? []), 'youeye-id'])];
      if (manifest.sso?.entry_url) installMeta.ssoEntryUrl = resolveVariables(manifest.sso.entry_url, ctx);
    }
    const { changedBackupPolicies, setVolumeBackup } = await import('./storage');
    const changes = changedBackupPolicies(installMeta.storageVolumes ?? [], manifest);
    if (changes.length) {
      await transaction.mutate('set-volume-backups', async () => {
        for (const change of changes) {
          await setVolumeBackup(change);
          for (const volume of installMeta.storageVolumes ?? []) {
            if (volume.pool === change.pool && volume.name === change.name) volume.backup = change.backup;
          }
        }
      });
    }
    await transaction.mutate('publish-install-metadata', () => saveInstallMetadata(installMeta));
    // Provenance: the market version installed now (a native app's channel release tag and repository are cleared).
    if (config.gpu === undefined) await transaction.mutate('publish-provenance', () => recordCatalogAppUpdate(appId, targetVersion));
    emit(onEvent, step, totalSteps, 'success', 'Version updated');

    const saved = await readInstallMetadata(appId);
    const installed = await getInstalledApp(appId);
    if (saved?.installedVersion !== targetVersion || installed?.installedVersion !== targetVersion) {
      throw new Error('Installed metadata did not converge with verified runtime');
    }
    return { value: {
      success: true, previousVersion: installedVersion, newVersion: targetVersion,
      migrationsRun: 0, sharedFolders: preflight.inventory.sharedFolders, appName,
      ...(newSharedFolders.length ? { addedSharedFolders: newSharedFolders } : {}),
      ...(household && (household.added.folders.length || household.added.whole.length) ? { householdFolders: household.added } : {}),
    }, metadataDigest: updateDigest(JSON.stringify(saved)) };
    }, id => { attemptedOperation = id; }, (phase) => stage(phase, step, totalSteps));
    if (result.success) stage('done', step, totalSteps);
    // Current ownership is reconciled only after durable commit and cleanup.
    // Namespace declarations are additive and do not restore old grants.
    const { bindInstalledAdmission } = await import('@/lib/admission/lifecycle');
    await bindInstalledAdmission(installMeta);
    const { reconcileAdmissionProjections } = await import('@/lib/admission/projection');
    await reconcileAdmissionProjections();
    // The app's hardware acceleration follows the GPU it has now (Jellyfin resets its own on an upgrade): its `gpu`
    // setup file runs after every update. A failure leaves the update in place, is reported, and leaves the setup
    // pending in the record: the GPU watch runs the file again within five minutes.
    if (!result.success) await restoreDroppedGpuSetup();
    // The dashboard opens the app at the entry its sign-in gives (sign-in.ts does the same).
    if (result.success && signInClient && installMeta.ssoEntryUrl) {
      const { pushSsoEntryUrlToUI } = await import('./engine');
      await pushSsoEntryUrlToUI(appId, installMeta.ssoEntryUrl)
        .catch((error) => logOperationFailure(`The sign-in entry of ${appId} after its update`, error));
    }
    await writeAppShortNames(appId).catch((error) => logOperationFailure(`The short names of ${appId} after its update`, error));
    if (result.success && setupFor(manifest, 'gpu') && originalInstallMeta.desiredState === 'stopped') {
      // A stopped app stays stopped after its update: its setup file (which talks to the running app) is left
      // pending, and the GPU watch runs it once the app runs again.
      const { markGpuSetupPending } = await import('./app-gpu');
      await markGpuSetupPending(appId)
        .catch((failure) => logOperationFailure(`Recording the pending GPU setup of ${appId}`, failure));
      emit(onEvent, step, totalSteps, 'success', `${appId} is set up for the GPU when it runs again`);
    } else if (result.success && setupFor(manifest, 'gpu')) {
      const { markGpuSetupPending, runGpuSetup } = await import('./app-gpu');
      await runGpuSetup(appId, manifest, devices.gpuPlacement.vendor).then(() => {
        emit(onEvent, step, totalSteps, 'success', devices.gpuPlacement.vendor ? `${appId} uses the GPU` : `${appId} uses the processor`);
      }, async (error) => {
        logOperationFailure(`setup/gpu.yaml of ${appId} after its update`, error);
        await markGpuSetupPending(appId)
          .catch((failure) => logOperationFailure(`Recording the pending GPU setup of ${appId}`, failure));
        emit(onEvent, step, totalSteps, 'warning', `${appId} could not be set up for the GPU yet; the box tries again within five minutes`);
      });
    }
    // Connection suggestions follow the release's `connects`: dropped ones go, new ones appear.
    if (result.success && config.gpu === undefined) {
      const { refreshSuggestionsForUpdatedApp } = await import('@/lib/bridges/suggestions');
      await refreshSuggestionsForUpdatedApp(manifest)
        .catch((error) => logOperationFailure(`Refreshing the connection suggestions of ${appId}`, error));
    }
    // A release that adds or drops `provides: - type: page` gets or loses its route's frame headers (written only then).
    if (result.success && !manifest.noWebAddress && installMeta.subdomain && installMeta.domain) {
      const { setRoutePageFrame } = await import('@/lib/caddy/client');
      const page = manifest.provides?.some((provided) => provided.type === 'page');
      await setRoutePageFrame(`${installMeta.subdomain}.${installMeta.domain}`, page ? installMeta.domain : null)
        .catch((error) => logOperationFailure(`Setting the frame headers of ${appId}'s page`, error));
    }
    // Links follow the release too: new ones are made, dropped ones go, and the app's links run their file again.
    if (result.success) {
      void import('@/lib/bridges/link-manager')
        .then(({ requestLinkReconcile }) => requestLinkReconcile(appId))
        .catch((error) => console.warn(`[links] Links could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`));
      // Apps that serve AI models: their provider in YouEye AI follows (in the background; never waits for Pointer).
      void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(appId)).catch(() => undefined);
    }
    // The shared folders the release added get their household access pass, as after an install (in the background;
    // a folder already marked done is left as it is, one its owner took access off keeps it off).
    if (result.success) requestAccessOfSharedFolders(installMeta.storageVolumes);
    // The Market listing of an Added app now shows what is installed (the copy the owner agreed to).
    if (directUpdate && result.success) {
      await saveDirectMarketApp({
        manifestUrl: directUpdate.entry.manifestUrl, manifest, homeNetworkAddress: directUpdate.entry.homeNetworkAddress === true,
      })
        .catch((error) => logOperationFailure(`Recording the updated Added app ${appId}`, error));
    }
    if (result.success) {
      // A stopped app stays stopped, and is not waited for.
      for (const name of ranBefore) {
        const spec = containerSpecs[containerNames.indexOf(name)];
        if (spec?.healthCheck) reopened.push({ name, check: spec.healthCheck, port: spec.port });
      }
    }
    return { ...result, operationId: attemptedOperation };
  } catch (error) {
    logOperationFailure(`Update of ${appId} (operation ${attemptedOperation ?? 'not admitted'})`, error);
    const record = attemptedOperation ? appUpdateJournalStore().read(attemptedOperation) : undefined;
    const committed = !!record?.commit;
    // Never "success" while the app is still behind the maintenance fence; never "in maintenance" once it reopened.
    const reopened = !!record?.steps.some(s => s.id === 'reopen-compatible-app' && s.state === 'completed');
    // Not committed and its rollback not verified: recovery failed. The app is in maintenance, whatever failed first.
    const recoveryFailed = !!record && !committed && !record.rollbackVerifiedAt;
    // Nothing was changed and the app is not back yet (its stop still goes on, say): it is started again in the background.
    let startsAgain = false;
    if (record?.recoveryFailures?.length && !record.cleanupComplete) {
      const { reportRecoveryFailure, resumeUnchangedApp } = await import('./update-operations');
      startsAgain = resumeUnchangedApp(record);
      if (!startsAgain) await reportRecoveryFailure(record).catch(e => logOperationFailure('Recording failed rollback', e));
    }
    if (!committed && !recoveryFailed) await restoreDroppedGpuSetup();
    // The app that starts again was told to use the processor and is not up yet: the GPU watch sets it up once it runs.
    if (startsAgain && gpuDroppedFrom) {
      const { markGpuSetupPending } = await import('./app-gpu');
      await markGpuSetupPending(appId)
        .catch((failure) => logOperationFailure(`Recording the pending GPU setup of ${appId}`, failure));
    }
    // Rolled back: the folders only the new version declared are not the box's.
    if (!committed && (!recoveryFailed || startsAgain) && forgetHouseholdFolders) {
      await forgetHouseholdFolders().catch((failure) => logOperationFailure(`The household folders of ${appId} after its update`, failure));
    }
    if (attemptedOperation) {
      await writeAppShortNames(appId).catch((failure) => logOperationFailure(`The short names of ${appId} after its update`, failure));
    }
    // Installed, but a step after the commit failed: the shared folders it added still get their pass.
    if (committed) requestAccessOfSharedFolders(installMeta.storageVolumes);
    // Installed, but a step after the commit failed before the `gpu` setup file ran: it is left pending, and the GPU
    // watch runs it once the app runs.
    if (committed && setupFor(manifest, 'gpu')) {
      const { markGpuSetupPending } = await import('./app-gpu');
      await markGpuSetupPending(appId)
        .catch((failure) => logOperationFailure(`Recording the pending GPU setup of ${appId}`, failure));
    }
    const message = committed
      ? reopened
        ? `Version ${shownVersion(installedApp, targetVersion)} is installed and the app is open, but a step after the update failed `
          + '(checkpoint cleanup or access reconciliation); the cause is in the Control Panel log.'
        : `Version ${shownVersion(installedApp, targetVersion)} is installed, but reopening the app did not finish; it stays in maintenance until `
          + `recovery succeeds (youeye app recover ${appId}).`
      : recoveryFailed && !startsAgain
        ? 'Update recovery requires attention. Maintenance reservations and checkpoints are retained.'
        : error instanceof AppJobError ? jobFailedMessage(error.job, error.personMessage)
        : error instanceof Error ? error.message : 'Application update failed.';
    emit(onEvent, step, totalSteps, 'error', message);
    return {
      success: false, previousVersion: installedVersion,
      newVersion: committed ? targetVersion : installedVersion,
      migrationsRun: 0, error: message, operationId: attemptedOperation,
      errorCode: committed ? (reopened ? 'committed-post-update-failed' : 'committed-reopen-pending')
        // Never the first failure's code (a stop timeout says "Nothing was changed"): the failed recovery is the news.
        : recoveryFailed && !startsAgain ? 'recovery_required'
        : !attemptedOperation && isLifecycleBusy(error) ? 'operation_in_progress'
        : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined,
    };
  } finally {
    await stagedNativeArtifacts.cleanup();
  }
}

/** After an update: its shared folders' household access pass (shared-folder-access.ts), never awaited, never thrown. */
function requestAccessOfSharedFolders(volumes: ReadonlyArray<{ pool?: string; name: string; sharedGroup?: string }> | undefined): void {
  if (!volumes?.some((volume) => volume.sharedGroup)) return;
  void import('./shared-folder-access')
    .then(({ requestSharedFolderAccess }) => requestSharedFolderAccess(volumes))
    .catch((error) => console.warn(`[shared-folders] Household access could not be asked for: ${error instanceof Error ? error.message : String(error)}`));
}

/** Every active network connection of the app still has its NIC, and its ACL points at the peer's current address. */
async function verifyConnections(appId: string, containerNames: string[]): Promise<void> {
  const { refreshConnectionGrants } = await import('@/lib/bridges/manager');
  const { loadBridges } = await import('@/lib/bridges/store');
  // A refresh failure can come from the peer's side (its record or ACL): log it, never roll this app back for it.
  // The 30 s reconcile pass retries. Only a missing NIC on this app fails the update.
  const failed = await refreshConnectionGrants(appId);
  if (failed.length) console.warn(`[Market] Update of ${appId}: connection ACLs not refreshed for ${failed.join(', ')}`);
  for (const bridge of await loadBridges()) {
    if (!bridge.active || bridge.accessMode === 'proxy' || bridge.accessMode === 'caddy') continue;
    const peer = bridge.from === appId ? bridge.to : bridge.to === appId && bridge.direction === 'both-ways' ? bridge.from : null;
    if (!peer) continue;
    let found = false;
    for (const name of containerNames) {
      const instance = await incusRequest<{ expanded_devices?: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
      if (instance.type !== 'error' && instance.metadata?.expanded_devices?.[`net-${peer}`]?.type === 'nic') { found = true; break; }
    }
    if (!found) throw new Error(`The connection to ${peer} lost its network interface during the update`);
  }
}

/**
 * One app update at a time in this Control Panel. Updates and installs take their turn in the app queue
 * (`app-queue.ts`), which runs one job at a time; this exclusion keeps a native app's manifest adoption (which runs
 * outside the queue, from the update check) from racing an update's Caddy fence writes and free-space checks. An
 * update waits for it at most `waitMs` (it runs inside the queue's platform hold, which a System update and a Control
 * Panel restart wait for), then answers busy; the adoption waits its turn.
 */
const updateQueue = globalThis as typeof globalThis & { __youeyeAppUpdateTail?: Promise<void>; __youeyeAppUpdateRunning?: number };
const UPDATE_EXCLUSION_WAIT_MS = 2 * 60_000;
async function oneUpdateAtATime<T>(work: () => Promise<T>, waitMs?: number): Promise<T> {
  const previous = updateQueue.__youeyeAppUpdateTail ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  updateQueue.__youeyeAppUpdateTail = previous.then(() => mine, () => mine);
  if (waitMs !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const turn = await Promise.race([
      previous.then(() => true, () => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]);
    clearTimeout(timer);
    if (!turn) {
      release();
      throw Object.assign(new Error('A manifest update of an app is still running; try again when it finishes'),
        { name: 'AppLifecycleBusyError', code: 'operation_in_progress' });
    }
  } else {
    await previous.catch(() => undefined);
  }
  updateQueue.__youeyeAppUpdateRunning = (updateQueue.__youeyeAppUpdateRunning ?? 0) + 1;
  // From its image lookup through the rebuild and the way back, no image is pruned under it (and a pruning's deletion
  // under way ends before the update looks up its images).
  try { return await withImageStoreUse('an app update', work); } finally {
    updateQueue.__youeyeAppUpdateRunning = Math.max(0, (updateQueue.__youeyeAppUpdateRunning ?? 1) - 1);
    release();
  }
}

/**
 * Re-record every native app whose market pins the very package it runs under another manifest, metadata only
 * (`adoptNativeMarketManifest`): one installed from the channel before 0.6.20 moves to its market, a Market one
 * takes its market's new manifest. The update check runs it first (so also once right after the Control Panel
 * starts). The digests are compared without any lock, and only an app whose market manifest changed is re-recorded,
 * under the same exclusion as its update (`native-adoption.ts`). A failure only leaves that app on its record
 * (another runtime configuration stays offered as an ordinary update). `only`: that app alone (its source was switched).
 */
export async function adoptNativeMarketManifests(only?: string): Promise<string[]> {
  const { getAllInstalledApps } = await import('./installed-apps');
  const { adoptChangedNativeManifests } = await import('./native-adoption');
  return adoptChangedNativeManifests({
    appIds: async () => (await getAllInstalledApps()).map(app => app.appId).filter(appId => !only || appId === only),
    updateRunning: () => Boolean(updateQueue.__youeyeAppUpdateRunning),
    eligible: async (appId) => {
      const meta = await readInstallMetadata(appId);
      return meta?.integration === 'native' && meta.serviceCredentialState === 'ready';
    },
    plan: nativeAdoptionPlan,
    locked: (appId, work) => oneUpdateAtATime(() => withAppLifecycle(appId, () => withAppNetworkOperationLock(appId, 'update', work))),
    adopt: async (appId, plan) => {
      try {
        const outcome = await adoptNativeMarketManifest(appUpdateJournalStore(), plan.before, plan.installed, plan.resolved.manifest, plan.resolved.reference);
        if (!outcome.moved && outcome.reason !== 'stopped') moveAttempts().set(appId, plan.attempt);
        return outcome;
      } catch (error) {
        moveAttempts().set(appId, plan.attempt);
        throw error;
      }
    },
    report: (appId, outcome) => {
      if (outcome.moved) {
        moveAttempts().delete(appId);
        console.log(outcome.fromChannel
          ? `[Market] ${appId} moved to its market at ${outcome.version} (no download, no restart)`
          : `[Market] ${appId} took its market's new manifest at ${outcome.version} for the same package (no download, no restart)`);
      } else if (outcome.reason !== 'package-differs') {
        console.warn(`[Market] ${appId} keeps its recorded manifest for now: ${outcome.detail}`);
      }
    },
    failed: (appId, error) => logOperationFailure(`Taking the market manifest of ${appId}`, error),
  });
}

/**
 * Read-only: the market manifest a native app would take, or null when its record already has it, the app follows a
 * URL, its market can't be read, or this record and manifest were tried already without taking.
 */
async function nativeAdoptionPlan(appId: string) {
  const before = await readInstallMetadata(appId);
  const installed = await getInstalledApp(appId);
  if (!before || !installed || before.integration !== 'native') return null;
  const sourceId = recordedCatalogSourceIds(installed, before)[0];
  // An app added by URL re-reads its URL only when the owner updates it.
  if (sourceId?.startsWith('direct:') || sourceId?.startsWith('file:')) return null;
  const resolved = await resolveCatalogApp(appId, sourceId).catch(() => null);
  if (!resolved || !nativeManifestChanged(before, resolved.reference.digest)) return null;
  // An app that could not take it is tried again only once its record, its market's manifest or this box's YouEye
  // version changed (a stopped app every time: it takes it once it runs). The version is part of it because a
  // manifest that needs a newer YouEye waits for the box's update, and an unknown version ("0.0.0" while
  // Spine does not answer) must not hold the app back once Spine says which it is.
  const platform = await import('./platform-env').then(m => m.getPlatformContext()).then(c => c.version, () => '');
  const attempt = `${updateDigest(JSON.stringify(before))}\0${resolved.reference.repo}\0${resolved.reference.digest}\0${platform}`;
  if (moveAttempts().get(appId) === attempt) return null;
  return { before, installed, resolved, attempt };
}

/** The last adoption tried per app that did not take (record digest, market address, manifest digest, YouEye version). */
function moveAttempts(): Map<string, string> {
  const registry = globalThis as typeof globalThis & { __youeyeNativeMoveAttempts?: Map<string, string> };
  registry.__youeyeNativeMoveAttempts ??= new Map();
  return registry.__youeyeNativeMoveAttempts;
}

export async function updateMarketApp(config: UpdateConfig, onEvent: InstallEventCallback): Promise<UpdateResult> {
  const reopened: ReopenedContainer[] = [];
  let last = { step: 1, totalSteps: 1 };
  const result = await oneUpdateAtATime(() => withAppLifecycle(config.appId, () => updateMarketAppUnderLifecycle(config, (event) => {
    last = { step: event.step, totalSteps: event.totalSteps };
    onEvent(event);
  }, reopened), { update: true }), UPDATE_EXCLUSION_WAIT_MS);
  if (!result.success || !reopened.length) return result;
  // The update is over and holds nothing any more: the app can be stopped or removed while this waits for it.
  config.onFinished?.(result);
  onEvent({ ...last, status: 'running', message: APP_UPDATE_STAGE_TEXT.answering, updateStage: 'answering' });
  const answer = await waitUntilAppAnswers(reopened, {
    healthCheck: waitForHealthCheck,
    closed: async () => {
      const meta = await readInstallMetadata(config.appId);
      return !meta || meta.desiredState === 'stopped';
    },
    waiting: (name) => emit(onEvent, last.step, last.totalSteps, 'running', `Waiting for ${name} to be healthy...`),
  });
  return answer === 'starting' ? { ...result, stillStarting: true } : result;
}
