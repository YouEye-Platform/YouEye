/**
 * Installs and bundles in the app queue (`app-queue.ts`). A route checks the request as it always did
 * (`readInstallRequest`, then `prepareInstall` against the box), queues it and follows it (`followInstallJob`); at the
 * job's turn the same checks run again on what the box holds then, and the install runs as it always ran, under the
 * platform lifecycle the queue's runner holds for it.
 *
 * The request a job keeps is the one the route checked, before the market read (`prepareInstall` resolves the manifest
 * again at the turn): the app, its choices and the values the owner typed (`inputs`). It lives only in the job's 0600
 * file and goes when the job ends.
 */
import type { SessionPayload } from '@/lib/auth/session';
import type { AppManifest, InstallConfig, InstallEvent } from '@/lib/market/types';
import type { InstallAIUser } from '@/lib/market/install-ai-settings';
import {
  enqueueAppJob, registerAppJobExecutor, subscribeAppJob,
  type AppJobContext, type AppJobOutcome, type AppJobRecord, type AppJobView,
} from '@/lib/market/app-queue';
import { isMarketAppUnavailable, resolveCatalogApp } from '@/lib/market/catalog';
import { directAppRefusal, isMarketSourceConsentError, OFFICIAL_MARKET_SOURCE_ID } from '@/lib/market/source';
import { assertManagedAISelectable, connectInstalledApp, installApp } from '@/lib/market/engine';
import { isManagedAIRefusal } from '@/lib/market/managed-ai-refusal';
import { readInstallConnections } from '@/lib/market/install-connection-pairs';
import {
  cancelInstall, finishTracking, installErrorCode, logOperationFailure, sanitiseInstallEvent, sensitivitySafeInstallError,
  startTracking, trackEvent,
} from '@/lib/market/install-tracker';
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import { sendNotificationToUI } from '@/lib/health/notification-bridge';
import { emitEvent } from '@/lib/events/emitter';
import { settingsService } from '@/lib/settings';
import { hasOpenCriticalIssue, INSTALL_GATE_IGNORED_ISSUES } from '@/lib/health/issues';
import { admissionAdministrator } from '@/lib/admission/management';
import { getUserByUsername } from '@/lib/identity/store';
import { resolveInstallAISettings } from '@/lib/market/install-ai-settings';
import { getDirectMarketApp } from '@/lib/market/direct-apps';
import { updateInstalledAppSource } from '@/lib/market/installed-apps';
import { readInputValues } from '@/lib/market/app-format/inputs';
import { installInputsRefusal } from '@/lib/market/app-inputs';
import { readSignInRequest } from '@/lib/market/app-format/sign-in';
import { installSignInRefusal } from '@/lib/market/app-sign-in';
import { installPortRefusal, keptPortsOf } from '@/lib/market/app-ports';
import { homeNetworkInstallRefusal } from '@/lib/market/remote-access';
import { fetchBundle } from '@/lib/market/catalog';
import { installBundle, type BundleInstallOptions } from '@/lib/market/bundle-installer';

/** A refusal as the route answers it: its JSON body and status. */
export interface InstallRefusal { body: Record<string, unknown>; status: number }

export function validAppSubdomain(value: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

export async function canonicalPlatformDomain(): Promise<string> {
  const settings = await settingsService.getRaw();
  const domain = typeof settings.domain === 'string' ? settings.domain.trim() : '';
  if (!domain) throw new Error('Platform domain is not configured');
  return domain;
}

function refusal(error: string, status: number, extra: Record<string, unknown> = {}): { refusal: InstallRefusal } {
  return { refusal: { body: { error, ...extra }, status } };
}

/** Box-level critical issues, or one of this same app, block an install; another app's never does. */
async function criticalIssueRefusal(appId: string | undefined): Promise<InstallRefusal | null> {
  let blocking;
  try {
    blocking = await hasOpenCriticalIssue(appId, INSTALL_GATE_IGNORED_ISSUES);
  } catch (err) {
    logOperationFailure('Reading health issues before an install', err);
    return { body: { error: 'Health status is unavailable; try again shortly' }, status: 503 };
  }
  return blocking ? { body: { error: `App install blocked while critical health issue is open: ${blocking.title}` }, status: 423 } : null;
}

/**
 * The install request's own checks (the Market install route's body): what the client may choose, the actor, the
 * official Market by default, the box's domain. Nothing is read from the market here.
 */
export async function readInstallRequest(body: unknown, session: SessionPayload):
  Promise<{ config: InstallConfig } | { refusal: InstallRefusal }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal('Invalid JSON body', 400);
  const config = body as InstallConfig;
  // Box-level critical issues, or one of this same app, block the install; another app's never does, and YouEye AI
  // being down does not either (an app that uses it is refused by its own AI preflight).
  const blocked = await criticalIssueRefusal(typeof config.appId === 'string' ? config.appId : undefined);
  if (blocked) return { refusal: blocked };
  // Browser JSON cannot nominate an owner. Authenticated CLI/PAM installs
  // resolve the authoritative appliance claim, including after delete-data.
  delete config.admissionActorId;
  delete config.admissionInstallationId;
  delete config.admissionDataOwnerId;
  delete config.admissionResourceOwners;
  const actorId = await admissionAdministrator(session);
  if (!actorId) return refusal('Active administrator required', 403);
  config.admissionActorId = actorId;
  if (config.adoptRetainedData !== undefined && typeof config.adoptRetainedData !== 'boolean') return refusal('Invalid adoption request', 400);
  if (config.publicAccess !== undefined && typeof config.publicAccess !== 'boolean') return refusal('Invalid public access choice', 400);
  if (config.accessMode !== undefined && config.accessMode !== 'all_users' && config.accessMode !== 'owner') {
    return refusal('Invalid access choice: use all_users or owner', 400);
  }
  if (config.youeyeSignIn !== undefined && typeof config.youeyeSignIn !== 'boolean') return refusal('Invalid sign-in choice', 400);
  delete config.youeyeSignInClosedGate;
  delete config.youeyeSignInOnlyMe;
  // The home network and USB picks; what a restore carries over is never taken from a request.
  delete config.restoredReach;
  delete config.restoredRemoteAccess;
  delete config.remoteAccess;
  delete config.autoUpdate;
  delete config.restoredLanHwaddr;
  delete config.restoredUsbDevices;
  delete config.restoredGpu;
  delete config.restoredPorts;
  delete config.keptPorts;
  delete config.bundleWiring;
  // Whose connections the install makes: the person asking now, never a name in the request.
  delete config.connectionsPerson;
  const person = connectionsPersonOf(session);
  if (person) config.connectionsPerson = person;
  // Only the bundle installer says which bundle an app came with.
  delete config.bundle;
  if (config.allowInternet !== undefined && typeof config.allowInternet !== 'boolean') return refusal('Invalid internet choice', 400);
  if (config.lanAccess !== undefined && typeof config.lanAccess !== 'boolean') return refusal('Invalid home network access choice', 400);
  if (config.joinHomeNetwork !== undefined && typeof config.joinHomeNetwork !== 'boolean') return refusal('Invalid home network choice', 400);
  if (config.gpu !== undefined && typeof config.gpu !== 'boolean') return refusal('Invalid GPU choice', 400);
  if (config.usb !== undefined && (!config.usb || typeof config.usb !== 'object' || Array.isArray(config.usb)
    || Object.keys(config.usb).length > 8
    || Object.values(config.usb).some((value) => value !== null && typeof value !== 'string'))) {
    return refusal('Invalid USB device choice', 400);
  }
  // The values the owner typed (`inputs:`): at most 16 one-line strings; checked against the manifest later.
  try {
    if (config.inputs !== undefined) config.inputs = readInputValues(config.inputs) as Record<string, string>;
  } catch (error) {
    return refusal(error instanceof Error ? error.message : 'Invalid values', 400, { code: 'input-invalid' });
  }
  // The sign-in the owner chose (`credentials[].choose`): user names and passwords by entry id; checked against the
  // manifest later.
  try {
    if (config.signIn !== undefined) config.signIn = readSignInRequest(config.signIn);
  } catch (error) {
    return refusal(error instanceof Error ? error.message : 'Invalid sign-in', 400, { code: 'sign-in-invalid' });
  }
  if (!config.appId) return refusal('Missing required field: appId', 400);
  if (typeof config.appId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(config.appId)) return refusal('Invalid app id', 400);
  // The connections ticked in the install dialog: pairs of app ids, this app on one side (made after the install, each
  // as Settings' Approve makes it; what the installed apps do not declare is left then).
  try {
    config.connections = readInstallConnections(config.connections, config.appId);
  } catch (error) {
    return refusal(error instanceof Error ? error.message : 'Invalid connections', 400);
  }
  if (config.sourceId !== undefined && typeof config.sourceId !== 'string') return refusal('Invalid Market source', 400);
  // The official Market unless the caller named a source, so the install record always carries a real sourceId
  // (update detection depends on it). Catalog identity fields come from the resolved source, never the client.
  config.sourceId = config.sourceId?.trim() || OFFICIAL_MARKET_SOURCE_ID;
  delete config.catalogKey;
  delete config.sourceName;
  delete config.sourceRepoUrl;
  delete config.manifestPath;
  delete config.manifestRepo;
  delete config.manifestBranch;
  delete config.manifestDigest;
  try {
    const canonicalDomain = await canonicalPlatformDomain();
    if (config.domain && config.domain !== canonicalDomain) {
      console.warn(`[Market] Ignoring client-supplied install domain "${config.domain}", using platform domain "${canonicalDomain}"`);
    }
    config.domain = canonicalDomain;
  } catch {
    return refusal('Platform domain is not configured', 400);
  }
  return { config };
}

/**
 * The YouEye ID person of a signed-in session, or none: the CLI, the local admin's door and the first-run setup have
 * no person. Read from the session alone (every YouEye ID sign-in carries `identityId`), so an install never waits on
 * YouEye ID; `sessionPerson` (Keys and access) also looks up a session from before `identityId` by its username.
 */
export function connectionsPersonOf(session: SessionPayload): string | undefined {
  if (session.authMethod === 'pam' || session.authMethod === 'cli' || session.authMethod === 'setup') return undefined;
  return session.identityId || undefined;
}

/** The YouEye ID account behind a request (none for the CLI): its AI Settings are the installing person's. */
export async function installAIUser(session: SessionPayload): Promise<InstallAIUser | null> {
  if (session.authMethod === 'cli') return null;
  const user = await getUserByUsername(session.username);
  return user ? { id: user.id, username: user.username, ...(user.name ? { name: user.name } : {}) } : null;
}

/** How long an install request waits for YouEye AI's answer to the check above before it goes on without it. */
export const INSTALL_AI_CHECK = { waitMs: 5_000 };

export interface PrepareOptions {
  /** The installing person's YouEye ID account, or null (the CLI). */
  aiUser: InstallAIUser | null;
  /** An app added by URL whose route already fetched and checked it: no AI Settings, no GPU plan (as it always was). */
  viaUrl?: boolean;
}

/**
 * The checks against the market and the box: the manifest from its source (consent included), the ports, AI
 * Settings, the subdomain, the inputs, the GPU. Fills `config` in for the install. Run by the route, then again at
 * the job's turn on a fresh copy of the request.
 */
export async function prepareInstall(config: InstallConfig, options: PrepareOptions):
  Promise<{ manifest: AppManifest; appName: string } | { refusal: InstallRefusal }> {
  let manifest: AppManifest;
  const sourceId = config.sourceId ?? OFFICIAL_MARKET_SOURCE_ID;
  try {
    if (sourceId.startsWith('direct:')) {
      const direct = await getDirectMarketApp(sourceId, config.appId);
      if (!direct) throw new Error('Direct Market entry no longer exists');
      const consent = directAppRefusal(direct.manifest.setups, config);
      if (consent) throw consent;
      manifest = direct.manifest;
      config.catalogKey = `${direct.sourceId}:app:${direct.manifest.metadata.id}`;
      config.sourceName = 'Added';
      config.sourceRepoUrl = direct.manifestUrl;
      config.manifestPath = direct.manifestUrl;
      config.manifestDigest = direct.manifestDigest;
    } else if (sourceId.startsWith('file:')) {
      // An app from a file: the same consent as an Added app; its image is the one loaded when the file was added.
      const { fileAppSourceName, getFileMarketApp } = await import('@/lib/market/file-apps');
      const fromFile = await getFileMarketApp(sourceId, config.appId);
      if (!fromFile) throw new Error('This app\'s file is no longer added; add the file again (Market → Install from a file)');
      const consent = directAppRefusal(fromFile.manifest.setups, config);
      if (consent) throw consent;
      manifest = fromFile.manifest;
      config.catalogKey = `${fromFile.sourceId}:app:${fromFile.appId}`;
      config.sourceName = fileAppSourceName(fromFile);
      config.manifestPath = `file:${fromFile.fileName}`;
      config.manifestDigest = fromFile.manifestDigest;
    } else {
      const resolved = await resolveCatalogApp(config.appId, sourceId);
      manifest = resolved.manifest;
      config.catalogKey = `${resolved.source.id}:app:${config.appId}`;
      config.sourceName = resolved.source.name;
      config.sourceRepoUrl = resolved.source.url || undefined;
      config.manifestPath = resolved.reference.path;
      config.manifestRepo = resolved.reference.repo;
      config.manifestBranch = resolved.reference.branch;
      config.manifestDigest = resolved.reference.digest;
    }
  } catch (error) {
    if (isMarketSourceConsentError(error)) {
      return refusal(error.message, error.code === 'source-unavailable' ? 400 : 403,
        { code: error.code, ...(error.setups ? { setups: error.setups } : {}) });
    }
    // The app needs a newer YouEye than this box runs: refused with that reason and the version it needs.
    if (isMarketAppUnavailable(error)) {
      return refusal(error.message, 409, { code: error.code, ...(error.needsYouEye ? { needsYouEye: error.needsYouEye } : {}) });
    }
    // resolveCatalogApp's own messages name only the app, the source and the reason its market or manifest gave.
    const directError = error instanceof Error && (sourceId.startsWith('direct:') || sourceId.startsWith('file:')
      || /^App "[^"]*" could not be resolved from Market source/.test(error.message))
      ? error.message
      : 'Failed to fetch or verify the app manifest';
    return refusal(directError, 400);
  }
  delete config.acceptUnverifiedPublisher;
  delete config.allowSetup;

  // An app that renders the box's home network needs to know it (an older Spine does not say the network's size).
  const homeRefusal = await homeNetworkInstallRefusal(manifest);
  if (homeRefusal) return { refusal: homeRefusal };

  // The ports the app opens on the box: a number another app holds, or one kept for the box, is refused here with the
  // holder's name, before anything is created (the install decides again, under the port registry). On a reinstall
  // from kept data the kept ports stand in for the defaults; one taken meanwhile stays closed, with a warning.
  const portRefusal = await installPortRefusal(manifest, config.ports, undefined,
    { keptPorts: config.adoptRetainedData === true ? await keptPortsOf(config.appId) : undefined });
  if (portRefusal) return { refusal: { body: portRefusal.body as Record<string, unknown>, status: portRefusal.status } };

  const appName = manifest.metadata?.name || config.appId;

  // Never trust client-supplied Pointer owner or credential fields. AI-capable apps default to the installing
  // administrator's AI Settings; a CLI request has no YouEye ID user, so its installs default to AI Settings off.
  if (manifest.capabilities?.ai_api && !options.viaUrl) {
    const decision = resolveInstallAISettings(config.aiSettings, options.aiUser);
    if ('error' in decision) return refusal(decision.error, 400);
    config.aiSettings = decision.aiSettings;
    // YouEye AI must have a model for the app before the install is queued (and again at its turn): the owner learns
    // why now, not from a failed install. YouEye AI not answering (an error, or no answer within
    // `INSTALL_AI_CHECK.waitMs`) is not decided here: the install goes on and the install's own check decides.
    if (config.aiSettings.enabled) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const answered = await Promise.race([
          assertManagedAISelectable(manifest, config.aiSettings).then(() => true),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), INSTALL_AI_CHECK.waitMs); }),
        ]);
        if (!answered) logOperationFailure(`Checking YouEye AI for the install of ${config.appId}`,
          new Error(`YouEye AI did not answer within ${INSTALL_AI_CHECK.waitMs / 1000} s; the install checks again`));
      } catch (error) {
        if (isManagedAIRefusal(error)) return refusal(error.message, 409, { code: error.code });
        logOperationFailure(`Checking YouEye AI for the install of ${config.appId}`, error);
      } finally {
        clearTimeout(timer);
      }
    }
  } else {
    delete config.aiSettings;
  }

  // Default the subdomain from the manifest when the caller omitted it (CLI installs send only appId).
  if (!config.subdomain) config.subdomain = manifest.metadata?.defaultSubdomain || config.appId;
  config.subdomain = config.subdomain.trim().toLowerCase();
  if (!validAppSubdomain(config.subdomain)) {
    return refusal('Subdomain must be a single DNS label using lowercase letters, numbers, and hyphens', 400);
  }

  // Every required input has a value before the install starts (the engine checks again before creating anything).
  const inputRefusal = await installInputsRefusal(manifest, config);
  if (inputRefusal) {
    const body = await inputRefusal.json().catch(() => ({ error: 'This app needs values from you' })) as Record<string, unknown>;
    return { refusal: { body, status: inputRefusal.status } };
  }

  // The chosen sign-in: an entry that cannot be chosen, or a value it cannot take, before the install starts.
  const signInRefusal = installSignInRefusal(manifest, config);
  if (signInRefusal) {
    const body = await signInRefusal.json().catch(() => ({ error: 'This sign-in cannot be used' })) as Record<string, unknown>;
    return { refusal: { body, status: signInRefusal.status } };
  }

  // The GPU: an app that needs one on a box without one is refused here, before anything starts (the engine decides
  // again before creating anything). Only for an app that uses the GPU, or a request that names it.
  if (!options.viaUrl && (config.gpu !== undefined || (manifest.containers ?? []).some((container) => container.gpu))) {
    try {
      const { planAppGpu } = await import('@/lib/market/app-devices');
      await planAppGpu(manifest, config, { restoring: false });
    } catch (error) {
      return refusal(error instanceof Error ? error.message : 'The GPU choice is not possible', 409, { code: 'gpu-refused' });
    }
  }
  return { manifest, appName };
}

/** What an install job keeps until it ends. */
interface InstallJobRequest {
  /** The request as `readInstallRequest` left it (and, for a URL install, as its route built it). */
  config: InstallConfig;
  aiUser: InstallAIUser | null;
  /** An app added by URL: its address, for the installed record and its rollback. */
  manifestUrl?: string;
  /**
   * The manifest the person allowed (an AI agent's request they answered on the box): at the job's turn the app's
   * source must still give this one, else nothing is installed (`app_changed`).
   */
  expectManifestDigest?: string;
}

/** An install event for the job's followers and the tracker (`sanitiseInstallEvent`: no provider text). */
function errorEvent(message: string, code?: string): InstallEvent {
  return { step: 0, totalSteps: 0, status: 'error', message, detail: message, ...(code ? { code } : {}) };
}

function progressOf(event: InstallEvent) {
  return {
    message: event.message,
    progress: event.totalSteps > 0 ? Math.max(0, Math.min(99, Math.round(event.step / event.totalSteps * 100))) : 0,
    stage: event.status,
  };
}

async function notifyInstall(appId: string, appName: string, ok: boolean): Promise<void> {
  await sendNotificationToUI(ok
    ? { title: `${appName} installed`, message: `${appName} has been installed successfully and is ready to use`,
      type: 'success', source: 'system', userId: null, appId }
    : { title: `${appName} installation failed`,
      message: `Failed to install ${appName}; open System Health for cleanup and repair status.`,
      type: 'error', source: 'system', userId: null, appId }).catch(() => { /* best effort */ });
}

/**
 * Whether the administrator who asked for a job is still an active one at its turn (a job can wait a long time, and
 * resumes after a restart). null when YouEye ID can't say now (the job fails; it can be asked for again).
 */
async function stillAdministrator(actorId: string | undefined): Promise<boolean | null> {
  if (!actorId) return true;
  try {
    return await admissionAdministrator({ identityId: actorId } as SessionPayload) === actorId;
  } catch (error) {
    logOperationFailure('Checking the administrator of a queued install at its turn', error);
    return null;
  }
}

const NO_LONGER_ADMIN = 'The administrator who asked for this install is no longer an active administrator; nothing was installed.';
const ADMIN_UNKNOWN = 'Whether the administrator who asked for this install still is one could not be checked; nothing was installed. Try again.';

/**
 * An install at its turn: the request checked again against the box as it is now, then the install as it always ran
 * (tracked for reconnection, cancellable through the queue), a URL app's record and rollback, the notification.
 */
export async function runInstallJob(job: AppJobRecord, context: AppJobContext): Promise<AppJobOutcome> {
  const stored = (job.request ?? {}) as unknown as InstallJobRequest;
  const config = structuredClone(stored.config) as InstallConfig;
  const failedBefore = (message: string, code?: string): AppJobOutcome => {
    context.emit(errorEvent(message, code), { message, stage: 'error' });
    return { state: 'failed', reason: message, result: { success: false, errorCode: code ?? 'refused', message, extra: { streamed: true } } };
  };
  if (!config?.appId) return failedBefore('The install request is not readable; nothing was installed.');

  const viaUrl = typeof stored.manifestUrl === 'string';
  if (!viaUrl) {
    const blocked = await criticalIssueRefusal(config.appId);
    if (blocked) return failedBefore(String(blocked.body.error), 'refused');
  }
  // What the request fixed when it was asked is read again: the box's address (it may have changed while the job
  // waited) and that whoever asked is still an administrator.
  try {
    config.domain = await canonicalPlatformDomain();
  } catch {
    return failedBefore('The box\'s address is not configured; nothing was installed.');
  }
  const admin = await stillAdministrator(config.admissionActorId);
  if (admin === false) return failedBefore(NO_LONGER_ADMIN, 'actor-not-admin');
  if (admin === null) return failedBefore(ADMIN_UNKNOWN);
  let prepared: Awaited<ReturnType<typeof prepareInstall>>;
  try {
    prepared = await prepareInstall(config, { aiUser: stored.aiUser ?? null, viaUrl });
  } catch (error) {
    logOperationFailure(`Checking the install of ${config.appId} at its turn`, error);
    return failedBefore('The install could not be checked at its turn; the cause is in the Control Panel log.');
  }
  if ('refusal' in prepared) {
    const code = typeof prepared.refusal.body.code === 'string' ? prepared.refusal.body.code : 'refused';
    return failedBefore(String(prepared.refusal.body.error ?? 'The install was refused'), code);
  }
  if (typeof stored.expectManifestDigest === 'string' && config.manifestDigest !== stored.expectManifestDigest) {
    return failedBefore(`${prepared.appName} changed since it was allowed; nothing was installed.`, 'app_changed');
  }
  const { manifest, appName } = prepared;

  let abortController: AbortController;
  try {
    abortController = startTracking(config.appId, appName);
  } catch (err) {
    return failedBefore(err instanceof Error ? err.message : 'Install operation could not start', 'operation_in_progress');
  }
  context.onCancel(() => cancelInstall(config.appId));

  // The install's last step, for the connections made after it.
  const at = { step: 0, totalSteps: 0 };
  const onEvent = (event: InstallEvent) => {
    if (event.totalSteps) { at.step = event.step; at.totalSteps = event.totalSteps; }
    const safeEvent = sanitiseInstallEvent(event);
    trackEvent(config.appId, safeEvent);
    context.emit(safeEvent, progressOf(safeEvent));
  };
  let baseInstallComplete = false;
  try {
    await withUserOperationLockWait(
      () => installApp(manifest, config, onEvent, abortController.signal),
      { signal: abortController.signal },
    );
    baseInstallComplete = true;
    if (viaUrl) {
      await updateInstalledAppSource(config.appId, 'url', stored.manifestUrl!);
    } else if (config.sourceId?.startsWith('direct:') && config.sourceRepoUrl) {
      await updateInstalledAppSource(config.appId, 'url', config.sourceRepoUrl);
    } else if (config.sourceId?.startsWith('file:')) {
      await updateInstalledAppSource(config.appId, 'file');
    }
    // The app is installed: the platform is let go before the connections the owner ticked are made (a connect file
    // can wait for minutes; a URL install ticks none, and the line says what waits), and the progress goes on until
    // they are (engine.ts connectInstalledApp; never throws). A System update may restart the Control Panel from here
    // on: the job then ends done, since the app stays installed and a connection not made waits as a suggestion.
    context.releaseHold?.({ state: 'done', message: installedBeforeRestartMessage(appName) });
    await new Promise((resolve) => setImmediate(resolve)); // the release lands (holdPlatformLifecycle)
    await connectInstalledApp(manifest, config, onEvent, at);
    finishTracking(config.appId);
    emitEvent('app.installed', { appId: config.appId, appName, subdomain: config.subdomain });
    await notifyInstall(config.appId, appName, true);
    return { state: 'done', result: { success: true, message: `${appName} installed`, extra: { streamed: true } } };
  } catch (err) {
    logOperationFailure(`${viaUrl ? 'URL install' : 'Install'} of ${config.appId}`, err);
    const errorMsg = sensitivitySafeInstallError(err);
    if (viaUrl && baseInstallComplete) {
      const { uninstallApp } = await import('@/lib/market/uninstaller');
      const rollback = await withUserOperationLockWait(
        // An install that adopted kept data rolls back keeping it: the kept copy was consumed by the adoption, and a
        // delete-data rollback would delete the owner's data. A plain install deletes what it created.
        () => uninstallApp(config.appId, { keepData: config.adoptRetainedData === true }),
      ).catch(() => null);
      if (!rollback?.success) {
        onEvent({ step: 0, totalSteps: 0, status: 'warning', message: 'URL install rollback retained cleanup_pending resources' });
      }
    }
    finishTracking(config.appId, err ?? errorMsg);
    const code = installErrorCode(err);
    const event = errorEvent(errorMsg, code);
    trackEvent(config.appId, event);
    context.emit(event, { message: errorMsg, stage: 'error' });
    await notifyInstall(config.appId, appName, false);
    const cancelled = abortController.signal.aborted;
    return {
      state: cancelled ? 'cancelled' : 'failed', reason: errorMsg,
      result: { success: false, errorCode: cancelled ? 'cancelled' : code ?? null, message: errorMsg, extra: { streamed: true } },
    };
  }
}

/** What a bundle job keeps until it ends. */
interface BundleJobRequest {
  bundleId: string;
  sourceId?: string;
  options: BundleInstallOptions;
}

/** A bundle at its turn: read again from its market, its members installed one after another inside the one job. */
export async function runBundleJob(job: AppJobRecord, context: AppJobContext): Promise<AppJobOutcome> {
  const request = (job.request ?? {}) as unknown as BundleJobRequest;
  const send = (event: InstallEvent | Record<string, unknown>) => {
    const install = event as InstallEvent;
    context.emit(event, typeof install.message === 'string' ? progressOf({ ...install, step: install.step ?? 0, totalSteps: install.totalSteps ?? 0 }) : undefined);
  };
  const admin = await stillAdministrator(request.options?.admissionActorId);
  if (admin !== true) {
    const message = admin === false ? NO_LONGER_ADMIN : ADMIN_UNKNOWN;
    send({ step: 0, totalSteps: 0, status: 'error', message });
    return { state: 'failed', reason: message, result: { success: false, errorCode: admin === false ? 'actor-not-admin' : 'refused', message, extra: { streamed: true } } };
  }
  let bundle;
  try {
    bundle = await fetchBundle(request.bundleId, request.sourceId);
  } catch (err) {
    logOperationFailure(`Loading bundle ${request.bundleId}`, err);
  }
  if (!bundle) {
    const message = 'The bundle could not be loaded at its turn; nothing was installed.';
    send({ step: 0, totalSteps: 0, status: 'error', message });
    return { state: 'failed', reason: message, result: { success: false, errorCode: 'bundle-unavailable', message, extra: { streamed: true } } };
  }
  const abortController = new AbortController();
  context.onCancel(() => { abortController.abort(); return true; });
  try {
    // Members' lifecycle and network locks wait for a busy holder instead of failing, as a person's operation does.
    const result = await withUserOperationLockWait(() => installBundle(bundle, (e) => send(e), abortController.signal, request.options));
    const failed = result.members.some((m) => m.status === 'failed')
      || result.connections.some((c) => c.status === 'failed' || c.status === 'setup-failed');
    const message = failed ? 'done with failures' : 'done';
    send({ step: 0, totalSteps: 0, status: failed ? 'error' : 'success', message, detail: JSON.stringify(result) });
    return { state: failed ? 'failed' : 'done', ...(failed ? { reason: `${bundle.name}: some apps or connections failed` } : {}),
      result: { success: !failed, errorCode: failed ? 'bundle-partial' : null, message: failed ? `${bundle.name}: done with failures` : `${bundle.name} installed`, extra: { streamed: true } } };
  } catch (err) {
    logOperationFailure(`Bundle ${bundle.id} install`, err);
    const message = `Bundle install failed: ${sensitivitySafeInstallError(err)}`;
    send({ step: 0, totalSteps: 0, status: 'error', message });
    return { state: abortController.signal.aborted ? 'cancelled' : 'failed', reason: message,
      result: { success: false, errorCode: abortController.signal.aborted ? 'cancelled' : null, message, extra: { streamed: true } } };
  }
}

/** An install whose app was in place when the Control Panel restarted during its connections (`ifInterrupted`). */
export function installedBeforeRestartMessage(appName: string): string {
  return `${appName} installed. The Control Panel restarted while it connected it to your other apps: `
    + 'a connection it did not make waits in Settings → Apps → Connections.';
}

/** The jobs that already waited for Pi-hole: a job whose hold is refused runs `beforeHold` again, and waits once. */
const piholeWaited = new Set<string>();

/** The queue words of an install that waits for Pi-hole (the log and, through `blockedBy: 'starting'`, the job). */
export const PIHOLE_WAIT_REASON = 'the box is still starting: Pi-hole, which holds the apps\' names, does not answer yet (up to 90 seconds)';

/**
 * Right after a boot an install waits for Pi-hole, which holds the app's DNS records: once per job, before it takes
 * the platform, and the queue says why while it waits. The wait is the install's own (lib/apps/pihole-ready.ts): it
 * covers only the start after a boot; a Pi-hole stopped while the box runs is not waited for, and the install then
 * fails with the reason within a few seconds (installApp asks again).
 */
export async function waitForPiholeOnce(jobId: string, waits: (why: string) => void,
  wait: (options: { onWaiting: () => void }) => Promise<unknown> = async (options) =>
    (await import('@/lib/apps/pihole-ready')).waitForPiholeWeb(undefined, undefined, options.onWaiting)): Promise<void> {
  if (piholeWaited.has(jobId)) return;
  piholeWaited.add(jobId);
  // The set only grows with jobs a person asked for; keep it small all the same.
  if (piholeWaited.size > 200) piholeWaited.delete(piholeWaited.values().next().value as string);
  await wait({ onWaiting: () => waits(PIHOLE_WAIT_REASON) }).catch(() => undefined);
}

let registered = false;
/** The queue runs installs and bundles with these (instrumentation, before the queue starts). */
export function registerInstallJobs(): void {
  if (registered) return;
  registered = true;
  registerAppJobExecutor('install', {
    // The leftovers of an install a Control Panel restart cut go first (their removal needs the platform lifecycle);
    // right after a boot the install also waits for Pi-hole, which holds the app's DNS records.
    beforeHold: async (job, waits) => {
      await (await import('@/lib/market/reconciler')).waitForInterruptedInstallCleanup(job.appId).catch(() => undefined);
      await waitForPiholeOnce(job.id, waits);
    },
    run: runInstallJob,
    interrupted: 'The Control Panel restarted during the install; what it had made is removed, so install it again.',
  });
  registerAppJobExecutor('bundle', {
    beforeHold: async (job, waits) => {
      await (await import('@/lib/market/reconciler')).waitForInterruptedInstallCleanup().catch(() => undefined);
      await waitForPiholeOnce(job.id, waits);
    },
    run: runBundleJob,
    interrupted: 'The Control Panel restarted during the bundle\'s install; the app it was installing is removed, the ones '
      + 'before it stay. Install the bundle again for the rest.',
  });
}

/** Queue a checked install. The private job request carries any inputs and chosen sign-in until the job ends. */
export function queueInstall(config: InstallConfig, appName: string, aiUser: InstallAIUser | null, manifestUrl?: string,
  expectManifestDigest?: string) {
  const request: InstallJobRequest = { config, aiUser, ...(manifestUrl ? { manifestUrl } : {}),
    ...(expectManifestDigest ? { expectManifestDigest } : {}) };
  return enqueueAppJob({ kind: 'install', appId: config.appId, name: appName, origin: 'user',
    request: request as unknown as Record<string, unknown> });
}

export function queueBundle(bundle: { id: string; name: string; apps: string[] }, sourceId: string | undefined, options: BundleInstallOptions) {
  const request: BundleJobRequest = { bundleId: bundle.id, ...(sourceId ? { sourceId } : {}), options };
  return enqueueAppJob({ kind: 'bundle', appId: bundle.id, apps: bundle.apps, name: bundle.name, origin: 'user',
    request: request as unknown as Record<string, unknown> });
}

/** The words of a waiting job's place (the CLI prints them as they are; the screens use their own). */
export function waitingText(job: AppJobView): string {
  if (job.blockedBy === 'backup') return 'Waiting: a backup or a restore runs';
  if (job.blockedBy === 'system') return 'Waiting: a System update runs first';
  if (job.blockedBy === 'starting') return 'Waiting: the box is still starting (Pi-hole does not answer yet)';
  if (job.blockedBy === 'address') return 'Waiting: the box\'s address changes';
  return job.after ? `Waiting, after ${job.after.name}` : 'Waiting its turn';
}

/**
 * An install's or a bundle's stream: `queued` with its place (once per place), then the install's own events, then
 * the end. A client that goes away stops following; the job keeps its place.
 */
export function followInstallJob(jobId: string): Response {
  const encoder = new TextEncoder();
  let stop: (() => void) | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let lastPlace = '';
      const send = (event: unknown) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); } catch { /* client closed */ }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        stop?.();
        try { controller.close(); } catch { /* already closed */ }
      };
      stop = subscribeAppJob(jobId, (event) => {
        if (event.type === 'queued') {
          const place = `${event.job.position}:${event.job.after?.id ?? ''}:${event.job.blockedBy ?? ''}`;
          if (place === lastPlace) return;
          lastPlace = place;
          send({ step: 0, totalSteps: 0, status: 'queued', message: waitingText(event.job), jobId: event.job.id,
            position: event.job.position ?? 1,
            after: event.job.after ? { appId: event.job.after.appId, name: event.job.after.name, kind: event.job.after.kind } : null,
            ...(event.job.blockedBy ? { blockedBy: event.job.blockedBy } : {}) });
        } else if (event.type === 'progress') {
          send(event.event);
        } else if (event.type === 'ended') {
          // A job that ended before its runner said anything (cancelled while it waited, a restart) says so here.
          if (event.outcome.result?.extra?.streamed !== true) {
            const message = event.outcome.reason ?? (event.outcome.state === 'cancelled' ? 'Installation was cancelled' : 'The install did not run');
            send({ ...errorEvent(message, event.outcome.state === 'cancelled' ? 'cancelled' : event.outcome.result?.errorCode ?? undefined) });
          }
          close();
        }
      });
      if (closed) stop();
    },
    cancel() { stop?.(); },
  });
  // X-App-Job names the job, so a client whose stream a restart cuts can follow it (GET /api/market/queue).
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-App-Job': jobId },
  });
}
