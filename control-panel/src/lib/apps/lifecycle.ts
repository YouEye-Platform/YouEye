import { incusRequest } from '@/lib/incus/server';
import { listReadableInstalledApps, readInstallMetadata, saveInstallMetadata } from '@/lib/market/metadata';
import type { ContainerMeta, InstallMetadata } from '@/lib/market/types';
import { aiTurnedOff } from '@/lib/market/ai-switch';
import { containerTargets, orderContainers, type ContainerTarget } from './container-order';
import { stopContainerOrForce, stopTimeoutSec } from '@/lib/incus/snapshot';
import { setPointerManagedAppEnabled } from '@/lib/pointer/managed-apps';
import { pushAppRuntimeStatusToUI } from '@/lib/ui/app-status';
import { randomUUID } from 'crypto';
import { withAppLifecycle } from '@/lib/market/update-admission';
import { appReconciler } from './app-reconciler';
import { waitForIncusOperation } from '../incus/operations';

export type AppPowerAction = 'start' | 'stop' | 'restart' | 'status';
export type AppRuntimeStatus = 'running' | 'stopped' | 'partial' | 'not-installed' | 'unknown';

export interface AppLifecycleResult {
  success: boolean;
  appId: string;
  action: AppPowerAction;
  enabled: boolean;
  desiredState: 'running' | 'stopped';
  status: AppRuntimeStatus;
  databaseMode: InstallMetadata['databaseMode'];
  containers: Array<{
    name: string;
    status: string;
    role: ContainerMeta['role'];
    primary: boolean;
    error?: string;
  }>;
  intentPersisted: boolean;
  operationState: 'applying' | 'completed' | 'partial';
  observationErrors: string[];
  /** Why it did not (fully) work, when `success` is false. */
  error?: string;
  repairRequired: boolean;
  uiStatusSynced?: boolean;
  message: string;
}

function isIncusError(resp: { type?: string; error?: string; error_code?: number; status_code?: number }): boolean {
  return resp.type === 'error' || !!resp.error || (typeof resp.error_code === 'number' && resp.error_code > 0);
}

function assertIncusOK(resp: { type?: string; error?: string; error_code?: number; status_code?: number }, context: string): void {
  if (isIncusError(resp)) {
    throw new Error(`${context}: ${resp.error || `Incus error ${resp.error_code ?? resp.status_code ?? 'unknown'}`}`);
  }
}

async function getContainerStatus(name: string): Promise<string> {
  const resp = await incusRequest<Record<string, unknown>>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
  if (resp.status_code === 404 || resp.error_code === 404) return 'not-found';
  assertIncusOK(resp, `Failed to read ${name} state`);
  const meta = resp.metadata ?? {};
  return ((meta.status as string) ?? 'unknown').toLowerCase();
}

/**
 * How long a change of a container may take to be answered. In the first minutes after the box starts, Incus holds it
 * until it has started the box's apps (43 to 56 s with 20 of them).
 */
const CHANGE_ANSWER_MS = 90_000;

async function setBootAutostart(name: string, enabled: boolean): Promise<void> {
  const resp = await incusRequest<Record<string, unknown>>(
    'PATCH',
    `/1.0/instances/${encodeURIComponent(name)}`,
    { config: { 'boot.autostart': enabled ? 'true' : 'false' } },
    { timeout: CHANGE_ANSWER_MS },
  );
  if (resp.status_code === 404 || resp.error_code === 404) {
    throw new Error(`Container ${name} does not exist`);
  }
  assertIncusOK(resp, `Failed to set ${name} boot.autostart`);
  await waitForIncusOperation(resp, 90, `Setting ${name} boot.autostart`);
}

/** true: the action was taken; false: the container already was where the action leads. */
async function changeContainerState(
  name: string,
  action: 'start' | 'stop' | 'restart',
  force = false,
  reason = `app ${action}`,
): Promise<boolean> {
  const status = await getContainerStatus(name);
  if (status === 'not-found') throw new Error(`Container ${name} does not exist`);
  if (action === 'start' && status === 'running') return false;
  if (action === 'stop' && status === 'stopped') return false;
  if (action === 'restart' && status !== 'running') {
    throw new Error(`Container ${name} must be running before restart`);
  }

  const resp = await incusRequest<Record<string, unknown>>(
    'PUT',
    `/1.0/instances/${encodeURIComponent(name)}/state`,
    { action, force, timeout: 45 },
    { timeout: CHANGE_ANSWER_MS },
  );
  assertIncusOK(resp, `Failed to ${action} ${name}`);
  await waitForIncusOperation(resp, 90, `${action[0].toUpperCase()}${action.slice(1)} of ${name}`);
  // The owner's start or restart holds the app: the default route is repaired here, as `lib/incus/snapshot.ts` does
  // after its own starts, before the pending URL change setup and any health wait.
  if (action !== 'stop') await repairRouteAfterStart(name, reason);
  return true;
}

async function repairRouteAfterStart(name: string, reason: string): Promise<void> {
  try {
    const { repairDefaultRouteAfterStart } = await import('@/lib/incus/default-route-repair');
    await repairDefaultRouteAfterStart(name, reason);
  } catch (error) {
    console.warn(`[default-route] default route check of ${name} failed (${reason}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * A container this start (or restart) started read its environment: it no longer waits for the restart a settings
 * propagation or URL change owes it (`ENV_RESTART_PENDING`, lib/market/propagation.ts). A mark that could not be
 * cleared costs one more restart at the next propagation, not the start.
 */
async function envRestartDone(appId: string, containerName: string): Promise<void> {
  try {
    const { clearEnvRestartPending } = await import('@/lib/market/propagation');
    await clearEnvRestartPending(containerName);
  } catch (err) {
    console.warn(`[lifecycle] ${appId}: restart mark not cleared on ${containerName}:`, err);
  }
}

/**
 * Restarts one container of an app that is on, the others running on. The caller holds the app
 * (`withContainerLifecycle`), so no health check or reconcile pass starts it meanwhile; should its start fail, they do.
 */
export async function restartAppContainer(appId: string, containerName: string): Promise<'restarted' | 'off' | 'not-running'> {
  const meta = await readInstallMetadata(appId);
  const container = meta && normalizeContainers(meta).find((candidate) => candidate.name === containerName);
  if (!meta || !container) throw new Error(`App ${appId} has no container ${containerName}`);
  if (meta.enabled === false || meta.desiredState === 'stopped') return 'off';
  if (await getContainerStatus(containerName) !== 'running') return 'not-running';
  appReconciler().resetCrashLoop(appId);
  await stopContainerCleanly(container);
  await changeContainerState(containerName, 'start', true, 'container restart');
  await envRestartDone(appId, containerName);
  // As after the app's own restart: its connections are wired again when their time has come.
  if (container.primary) {
    await import('@/lib/bridges/manager').then(({ requestRewire }) => requestRewire(appId, Date.now, { owner: true })).catch(() => undefined);
  }
  return 'restarted';
}

/** The owner's stop must always succeed: clean with the role's timeout, then forced (logged). */
async function stopContainerCleanly(container: ContainerTarget): Promise<void> {
  if (await getContainerStatus(container.name) === 'not-found') throw new Error(`Container ${container.name} does not exist`);
  await stopContainerOrForce(container.name, { timeoutSec: stopTimeoutSec(container.role) });
}

function normalizeContainers(meta: InstallMetadata): ContainerTarget[] {
  return containerTargets(meta.containers);
}

function aggregateStatus(statuses: string[]): AppRuntimeStatus {
  if (statuses.length === 0) return 'unknown';
  const running = statuses.filter((s) => s === 'running').length;
  if (running === statuses.length) return 'running';
  if (statuses.some((s) => s === 'unknown')) return running > 0 ? 'partial' : 'unknown';
  if (running === 0) {
    if (statuses.every((s) => s === 'not-found')) return 'not-installed';
    return 'stopped';
  }
  return 'partial';
}

async function resolveInstalledApp(appId: string): Promise<InstallMetadata | null> {
  const direct = await readInstallMetadata(appId);
  if (direct) return direct;

  const normalized = appId.toLowerCase();
  const installed = await listReadableInstalledApps();
  return installed.find((meta) => meta.appId.toLowerCase() === normalized) ?? null;
}

async function buildResult(
  meta: InstallMetadata,
  action: AppPowerAction,
  containers: ContainerTarget[],
  uiStatusSynced?: boolean,
): Promise<AppLifecycleResult> {
  const statuses: Array<ContainerTarget & { status: string; error?: string }> = await Promise.all(
    containers.map(async (container) => {
      try {
        return { ...container, status: await getContainerStatus(container.name) };
      } catch (error) {
        return {
          ...container,
          status: 'unknown',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  const status = aggregateStatus(statuses.map((container) => container.status));
  const enabled = meta.enabled !== false && meta.desiredState !== 'stopped';
  const desiredState: 'running' | 'stopped' = enabled ? 'running' : 'stopped';
  const label = meta.appId;
  const actionMessage: Record<AppPowerAction, string> = {
    start: `${label} started`,
    stop: `${label} turned off`,
    restart: `${label} restarted`,
    status: `${label} is ${status}`,
  };

  const observationErrors = statuses
    .filter((container) => container.error)
    .map((container) => `${container.name}: ${container.error}`);
  const operationState = meta.lifecycleOperation?.state ?? 'completed';
  const error = [operationState === 'completed' ? undefined : meta.lifecycleOperation?.error, ...observationErrors].filter(Boolean).join('; ');

  return {
    success: operationState === 'completed' && observationErrors.length === 0,
    ...(error ? { error } : {}),
    appId: meta.appId,
    action,
    enabled,
    desiredState,
    status,
    databaseMode: meta.databaseMode ?? 'none',
    containers: statuses.map((container) => ({
      name: container.name,
      status: container.status,
      role: container.role,
      primary: container.primary,
      error: container.error,
    })),
    intentPersisted: true,
    operationState,
    observationErrors,
    repairRequired: operationState === 'partial' || observationErrors.length > 0,
    uiStatusSynced,
    message: actionMessage[action],
  };
}

/** A record from before 0.14 doesn't say that an admin turned AI off for the app: said now (`aiTurnedOff`). */
function rememberAITurnedOff(meta: InstallMetadata): void {
  if (meta.aiConnection && aiTurnedOff(meta)) meta.aiConnection.turnedOff = true;
}

function desiredStateFor(action: Exclude<AppPowerAction, 'status'>): 'running' | 'stopped' {
  return action === 'stop' ? 'stopped' : 'running';
}

async function beginLifecycleOperation(
  meta: InstallMetadata,
  action: Exclude<AppPowerAction, 'status'>,
  actor: string,
  containers: ContainerTarget[],
  refusedPlace?: InstallMetadata['refusedPlace'],
): Promise<void> {
  const now = new Date().toISOString();
  const desiredState = desiredStateFor(action);
  meta.enabled = desiredState === 'running';
  meta.desiredState = desiredState;
  meta.lastPowerAction = action;
  if (desiredState === 'stopped') {
    meta.disabledAt = now;
    meta.disabledBy = actor;
  } else {
    delete meta.disabledAt;
    delete meta.disabledBy;
  }
  if (refusedPlace) meta.refusedPlace = refusedPlace;
  else delete meta.refusedPlace;
  meta.lifecycleOperation = {
    id: randomUUID(),
    action,
    desiredState,
    state: 'applying',
    actor,
    startedAt: now,
    updatedAt: now,
    containers: containers.map((container) => ({
      name: container.name,
      bootAutostart: 'pending',
      runtime: 'pending',
    })),
  };
  await saveInstallMetadata(meta);
}

async function updateLifecycleProgress(
  meta: InstallMetadata,
  containerName: string,
  field: 'bootAutostart' | 'runtime',
): Promise<void> {
  const progress = meta.lifecycleOperation?.containers.find((entry) => entry.name === containerName);
  if (progress) progress[field] = 'applied';
  if (meta.lifecycleOperation) meta.lifecycleOperation.updatedAt = new Date().toISOString();
  await saveInstallMetadata(meta);
}

async function finishLifecycleOperation(meta: InstallMetadata, error?: unknown): Promise<void> {
  if (!meta.lifecycleOperation) return;
  meta.lifecycleOperation.state = error ? 'partial' : 'completed';
  meta.lifecycleOperation.updatedAt = new Date().toISOString();
  if (error) meta.lifecycleOperation.error = error instanceof Error ? error.message : String(error);
  else delete meta.lifecycleOperation.error;
  await saveInstallMetadata(meta);
}

/**
 * `options.automatic`: YouEye restarts the app on its own (a DNS repair), not the owner: the crash-loop count and the
 * connections' wiring back-off stay as they are. `options.refusedPlace`: why YouEye stops it, for Settings (a household
 * folder's place that is a link or a file).
 */
export async function controlInstalledApp(
  appId: string,
  action: AppPowerAction,
  actor: string,
  options: { force?: boolean; automatic?: boolean; refusedPlace?: InstallMetadata['refusedPlace'] } = {},
): Promise<AppLifecycleResult> {
  if (action === 'status') return controlInstalledAppLocked(appId, action, actor, options);
  // The owner's start gives automatic starts a fresh count after a crash loop.
  if ((action === 'start' || action === 'restart') && !options.automatic) appReconciler().resetCrashLoop(appId.toLowerCase());
  return withAppLifecycle(appId.toLowerCase(), () => controlInstalledAppLocked(appId, action, actor, options));
}

/**
 * A start or restart that never finished on record: it failed, or the Control Panel stopped in the middle. The app was
 * not turned off since.
 */
export function startUnfinished(meta: InstallMetadata): boolean {
  const operation = meta.lifecycleOperation;
  return !!operation && operation.state !== 'completed' && operation.desiredState === 'running'
    && meta.enabled !== false && meta.desiredState !== 'stopped' && meta.lifecycleState !== 'installing';
}

/**
 * Finish such a start once every container of the app runs (Incus or the reconcile queue started it after all). It is
 * a start like any other, so all that follows one happens too (YouEye AI, web access, a URL change that waited), but
 * a running container is not touched. false: nothing to finish. Throws while another operation holds the app, and when
 * a step fails: the start then stays unfinished.
 */
export async function completeUnfinishedStart(appId: string): Promise<boolean> {
  return withAppLifecycle(appId, async () => {
    const meta = await readInstallMetadata(appId);
    if (!meta || !startUnfinished(meta)) return false;
    const containers = normalizeContainers(meta);
    if (containers.length === 0) return false;
    for (const container of containers) {
      if (await getContainerStatus(container.name) !== 'running') return false;
    }
    try {
      const result = await controlInstalledApp(appId, 'start', meta.lifecycleOperation!.actor, { automatic: true });
      if (result.operationState !== 'completed') throw new Error(result.error ?? 'the start could not be finished');
      return true;
    } catch (error) {
      // The containers' part is done, but not what follows it (YouEye ID still starts): the next look
      // tries again.
      const now = await readInstallMetadata(appId);
      if (now?.lifecycleOperation?.state === 'completed') await finishLifecycleOperation(now, error);
      throw error;
    }
  }, { automatic: true });
}

/** A stop that never finished on record, of an app that is still meant to be off. */
export function stopUnfinished(meta: InstallMetadata): boolean {
  const operation = meta.lifecycleOperation;
  return !!operation && operation.state !== 'completed' && operation.desiredState === 'stopped'
    && (meta.enabled === false || meta.desiredState === 'stopped') && meta.lifecycleState !== 'installing';
}

/** The containers were asked to stop, and not all of them did. */
export class StopNotFinishedError extends Error {
  override name = 'StopNotFinishedError';
}

/**
 * Finish such a stop: the same stop again, asked by who asked it and for the reason it had. A container that is off
 * already is not touched. false: nothing to finish. Throws while another operation holds the app, and when the stop
 * fails again (`StopNotFinishedError` once it reached the containers).
 */
export async function completeUnfinishedStop(appId: string): Promise<boolean> {
  return withAppLifecycle(appId, async () => {
    const meta = await readInstallMetadata(appId);
    if (!meta || !stopUnfinished(meta)) return false;
    const result = await controlInstalledApp(appId, 'stop', meta.lifecycleOperation!.actor, { automatic: true, refusedPlace: meta.refusedPlace });
    if (result.operationState !== 'completed') throw new StopNotFinishedError(result.error ?? 'the stop could not be finished');
    return true;
  }, { automatic: true });
}

/**
 * A start or stop still "applying" on record although nothing holds the app: the Control Panel stopped in the middle.
 * It says so from now on, so a System update no longer waits for its end. Throws while an operation holds the app.
 */
export async function endInterruptedOperation(appId: string): Promise<boolean> {
  return withAppLifecycle(appId, async () => {
    const meta = await readInstallMetadata(appId);
    if (meta?.lifecycleOperation?.state !== 'applying') return false;
    await finishLifecycleOperation(meta, new Error(`the last ${meta.lifecycleOperation.action} was interrupted before it finished`));
    return true;
  }, { automatic: true });
}

/** How long a start waits for YouEye AI to turn the app's key on. */
const AI_KEY_WAIT_MS = 5_000;

/**
 * An older YouEye turned an app's AI key off when it stopped the app or its start failed, so a start or restart turns
 * it on again, unless an admin turned it off. YouEye AI never holds up a start: when it does not answer, the app
 * starts without AI and the next start tries again.
 */
async function turnOnAIKey(meta: InstallMetadata): Promise<void> {
  rememberAITurnedOff(meta);
  const connection = meta.aiConnection;
  // `turnedOff: false`: an earlier start could not turn it on; whoever connected it may be away since.
  if (!connection || connection.turnedOff || (connection.state !== 'disabled' && connection.turnedOff !== false)) return;
  try {
    await setPointerManagedAppEnabled(connection.externalInstallationId, true, undefined, AbortSignal.timeout(AI_KEY_WAIT_MS));
    if (connection.state === 'disabled') connection.state = 'active';
    delete connection.turnedOff;
  } catch (error) {
    connection.turnedOff = false;
    console.warn(`[lifecycle] ${meta.appId} starts without AI: YouEye AI did not turn its key on; the next start tries again:`,
      error instanceof Error ? error.message : error);
  }
}

async function controlInstalledAppLocked(
  appId: string,
  action: AppPowerAction,
  actor: string,
  options: { force?: boolean; automatic?: boolean; refusedPlace?: InstallMetadata['refusedPlace'] },
): Promise<AppLifecycleResult> {
  const meta = await resolveInstalledApp(appId);
  if (!meta) {
    throw new Error(`Unknown installed app: ${appId}`);
  }

  const containers = normalizeContainers(meta);
  if (containers.length === 0) {
    throw new Error(`App ${meta.appId} has no controllable containers`);
  }

  if (action === 'status') {
    return buildResult(meta, action, containers);
  }
  if ((action === 'start' || action === 'restart') && meta.householdFolders?.length) {
    // Incus mounts a household folder's place only where it is a folder: made (or repaired) first, never through a
    // link; a place the app mounts alone that became a link or a file refuses the start with its reason.
    const { makeHouseholdPlaces } = await import('@/lib/market/household-folders');
    await makeHouseholdPlaces(meta.householdFolders, meta.storageVolumes ?? []);
  }
  if ((action === 'start' || action === 'restart')
    && (meta.serviceCredentialState === 'pending' || meta.serviceCredentialState === 'revoked')) {
    // A removal that stopped after the revocation can't be reconciled; running it again finishes it.
    const { removalUnfinished, unfinishedRemovalMessage } = await import('./unfinished-removal');
    if (await removalUnfinished(meta)) throw new Error(unfinishedRemovalMessage(meta.appId, meta.removalForRestore));
    throw new Error('App service access requires credential reconciliation before start');
  }

  let uiStatusSynced: boolean | undefined;
  if (action === 'stop') {
    if (meta.installationId) {
      const { setAdmissionAppEnabled } = await import('@/lib/admission/store');
      await setAdmissionAppEnabled(meta.appId, meta.installationId, false);
      const { reconcileAdmissionProjections } = await import('@/lib/admission/projection');
      await reconcileAdmissionProjections().catch(() => undefined);
    }
    const ordered = orderContainers(containers, 'stop');
    // The app's AI switch stays as it is: a stopped app can't use its key.
    rememberAITurnedOff(meta);
    await beginLifecycleOperation(meta, action, actor, ordered, options.refusedPlace);
    try {
      for (const container of ordered) {
        await setBootAutostart(container.name, false);
        await updateLifecycleProgress(meta, container.name, 'bootAutostart');
      }
      for (const container of ordered) {
        await stopContainerCleanly(container);
        await updateLifecycleProgress(meta, container.name, 'runtime');
      }
      await finishLifecycleOperation(meta);
    } catch (error) {
      await finishLifecycleOperation(meta, error);
    }

    uiStatusSynced = await pushAppRuntimeStatusToUI(meta.appId, 'stopped');
    // An app that serves AI models: its provider in YouEye AI says it is stopped.
    void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(meta.appId)).catch(() => undefined);
    return buildResult(meta, action, containers, uiStatusSynced);
  }

  if (action === 'start') {
    const ordered = orderContainers(containers, 'start');
    await turnOnAIKey(meta);
    await beginLifecycleOperation(meta, action, actor, ordered);
    try {
      for (const container of ordered) {
        await setBootAutostart(container.name, true);
        await updateLifecycleProgress(meta, container.name, 'bootAutostart');
      }
      for (const container of ordered) {
        // A container that already ran keeps its mark: its process still has the environment it started with.
        if (await changeContainerState(container.name, 'start', options.force === true)) {
          await envRestartDone(meta.appId, container.name);
        }
        await updateLifecycleProgress(meta, container.name, 'runtime');
      }
      await finishLifecycleOperation(meta);
    } catch (error) {
      await finishLifecycleOperation(meta, error);
    }

    // Connections to this app follow its current address (unchanged unless it was recreated); connections an
    // uninstall that did not complete had unwired, or approved while this app was stopped, are wired by the
    // next re-wire pass (the start brings them forward but does not wait for the peer's lock or the
    // wiring).
    await import('@/lib/bridges/manager')
      .then(async ({ refreshConnectionGrants, requestRewire }) => {
        await refreshConnectionGrants(meta.appId);
        requestRewire(meta.appId);
      })
      .catch(() => undefined);
    if (meta.urlChangeSetupPending && meta.lifecycleOperation?.state === 'completed') {
      const { runPendingUrlChangeSetup } = await import('@/lib/reconfigure');
      await runPendingUrlChangeSetup(meta);
    }
    const result = await buildResult(meta, action, containers);
    if (meta.installationId && meta.lifecycleOperation?.state === 'completed') {
      const { setAdmissionAppEnabled } = await import('@/lib/admission/store');
      await setAdmissionAppEnabled(meta.appId, meta.installationId, true);
      const { reconcileAdmissionProjections } = await import('@/lib/admission/projection');
      await reconcileAdmissionProjections().catch(() => undefined);
    }
    // An app that serves AI models: its provider in YouEye AI runs again, at the app's address now (a recreated app
    // has a new one).
    void import('@/lib/pointer/app-providers').then(({ reconcileAppProvidersAfterLifecycle }) => reconcileAppProvidersAfterLifecycle(meta.appId)).catch(() => undefined);
    uiStatusSynced = await pushAppRuntimeStatusToUI(meta.appId, result.status === 'running' ? 'healthy' : 'unhealthy');
    return { ...result, uiStatusSynced };
  }

  if (action === 'restart') {
    if ((meta.enabled === false || meta.desiredState === 'stopped') && options.force !== true) {
      throw new Error(`App ${meta.appId} is turned off. Start it before restarting.`);
    }

    const stopOrder = orderContainers(containers, 'stop');
    const startOrder = orderContainers(containers, 'start');
    await turnOnAIKey(meta);
    await beginLifecycleOperation(meta, action, actor, startOrder);
    try {
      for (const container of startOrder) {
        await setBootAutostart(container.name, true);
        await updateLifecycleProgress(meta, container.name, 'bootAutostart');
      }
      for (const container of stopOrder) await stopContainerCleanly(container);
      for (const container of startOrder) {
        await changeContainerState(container.name, 'start', true, 'app restart');
        await envRestartDone(meta.appId, container.name);
        await updateLifecycleProgress(meta, container.name, 'runtime');
      }
      await finishLifecycleOperation(meta);
    } catch (error) {
      await finishLifecycleOperation(meta, error);
    }

    // YouEye's own restart leaves the wiring's back-off: a wiring that keeps failing is not started again each time.
    await import('@/lib/bridges/manager')
      .then(({ requestRewire }) => requestRewire(meta.appId, Date.now, { owner: !options.automatic }))
      .catch(() => undefined);
    const result = await buildResult(meta, action, containers);
    if (result.success) {
      void import('@/lib/pointer/app-providers')
        .then(({ reconcileAppProvidersAfterLifecycle }) => reconcileAppProvidersAfterLifecycle(meta.appId)).catch(() => undefined);
    }
    uiStatusSynced = await pushAppRuntimeStatusToUI(meta.appId, result.status === 'running' ? 'healthy' : 'unhealthy');
    return { ...result, uiStatusSynced };
  }

  throw new Error(`Unsupported app power action: ${String(action)}`);
}
