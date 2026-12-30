import { AsyncLocalStorage } from 'node:async_hooks';
import { getAllInstalledApps, updateHealthProbeState, updateHealthStatus } from './installed-apps';
import { readInstallMetadata } from './metadata';
import { getContainerIP } from '@/lib/infrastructure/oci-deployer';
import { forgetLeasesExcept, runningInstanceAddress, type InstanceRecord } from '@/lib/incus/container-ip';
import { tcpAccepts } from './health';
import { incusRequest, execShell } from '@/lib/incus/server';
import { endConnectionDhcpClients, onlyConnectionClientsLeft } from '@/lib/incus/snapshot';
import { observeIssue, resolveIssue } from '@/lib/health/issues';
import type { InstallMetadata } from './types';
import { isContainerMaintenanceActive } from '@/lib/maintenance/container-maintenance';
import { inspectAppStorage, type StorageRound } from './storage';
import { isAppHeld, isAppHeldByCaller, isAppUpdateReserved } from './update-admission';
import { isIntendedRestart } from '@/lib/apps/intended-restarts';
import { appReconciler, shouldSuppressAppRecovery } from '@/lib/apps/app-reconciler';
import { agentCatalogAppHealthy } from '@/lib/agents/app-catalog';

export { shouldSuppressAppRecovery };

export type AppHealthState = 'starting' | 'running' | 'unhealthy' | 'crash-looping' | 'unknown' | 'maintenance';

export interface AppProbeResult {
  appId: string;
  state: AppHealthState;
  failingLevel?: 'L1' | 'L2' | 'L3';
  detail: string;
}

export interface ProbeState {
  failures: number;
  backoffMs: number;
  capCycles: number;
  lastRestartAt: number;
  healthySince: number | null;
}

const DEFAULT_PERIOD_MS = 30_000;
const DEFAULT_FAILURES = 3;
const BACKOFF_INITIAL_MS = 10_000;
const BACKOFF_CAP_MS = 300_000;
const HEALTHY_RESET_MS = 10 * 60_000;

/**
 * A service asked with `systemctl is-active` in its container (an exec) while its answer was "active": not asked again
 * for 5 minutes while the container keeps the same start. A failure, a new start, or a probe whose HTTP check failed
 * asks at once. A container with a declared port is asked over TCP instead, and never by an exec.
 */
export const SERVICE_CHECK_STEADY_MS = 5 * 60_000;
const serviceChecks = new Map<string, { at: number; started: string }>();

/**
 * How long a start may take when the install record's health check names no `timeout`: until then, a running app that
 * has not answered since its container's last start is starting, not failing.
 */
export const START_TIMEOUT_DEFAULT_MS = 120_000;
/** The container start (`last_used_at`) in which each app last answered. */
const answeredStarts = new Map<string, string>();

const states = new Map<string, ProbeState>();
const results = new Map<string, AppProbeResult>();

/**
 * A round reads every instance at once (`GET /1.0/instances?recursion=1`), when its first running app is checked, and
 * again when the list is older than ROUND_LIST_FRESH_MS (a slow check in between): no read per app, and none at all
 * while every app is stopped on purpose. The list only answers "running": a container it does not show running is read
 * on its own before that counts, as is every container of a probe outside a round (a restore's check).
 */
export const ROUND_LIST_FRESH_MS = 5_000;
type ListedInstance = InstanceRecord & { name: string };
interface RoundInstances { at: number; records: Map<string, ListedInstance> | null; read: boolean; storage: StorageRound }
const round = new AsyncLocalStorage<RoundInstances>();
/** The containers' starts (`last_used_at`) the last round listed: the dashboard's tells a status push it restarted. */
let lastListedStarts = new Map<string, string>();

export function lastListedStart(name: string): string | null {
  return lastListedStarts.get(name) ?? null;
}

/**
 * A round checks the apps one after another, and waits this long for one: an app that takes a connection and never
 * answers would otherwise hold up the check of every other app, and the restarts, for its whole health limit (up to
 * five minutes). Its own check goes on to that limit and counts as always; until then the app keeps its last result.
 */
export const ROUND_APP_WAIT_MS = 10_000;
const slowChecks = new Set<string>();

export function getAppProbeResults(): Record<string, AppProbeResult> {
  return Object.fromEntries(results);
}

export async function probeInstalledApps(): Promise<AppProbeResult[]> {
  const apps = await getAllInstalledApps();
  const output: AppProbeResult[] = [];
  const instances: RoundInstances = { at: 0, records: null, read: false, storage: new Map() };
  for (const app of apps) {
    if (slowChecks.has(app.appId)) {
      output.push(lastResult(app.appId));
      continue;
    }
    const check = round.run(instances, () => probeInstalledApp(app.appId, app.healthProbeState)).catch(async (err) => {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[app-prober] ${app.appId} probe failed:`, err);
      await updateHealthStatus(app.appId, 'unknown', { appHealthState: 'unknown', healthDetail: detail });
      await observeIssue({
        id: `app.${app.appId}.health`,
        severity: 'error',
        source: 'app-prober',
        title: `${app.appId} could not be checked`,
        body: detail,
        fixable: false,
        debounce: 1,
      });
      return { appId: app.appId, state: 'unknown' as const, detail };
    }).then((result) => {
      results.set(app.appId, result);
      return result;
    });
    output.push(await withinRound(app.appId, check));
  }
  if (instances.records) {
    forgetLeasesExcept(new Set(instances.records.keys()));
    lastListedStarts = new Map([...instances.records].map(([name, record]) => [name, record.last_used_at ?? '']));
  }
  return output;
}

function lastResult(appId: string): AppProbeResult {
  return results.get(appId) ?? { appId, state: 'unknown', detail: 'The app has not answered its check yet' };
}

/** The check's result, or the app's last one when the check takes longer than a round waits for it. */
async function withinRound(appId: string, check: Promise<AppProbeResult>): Promise<AppProbeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ROUND_APP_WAIT_MS); });
  const result = await Promise.race([check, slow]);
  clearTimeout(timer);
  if (result) return result;
  slowChecks.add(appId);
  const done = () => { slowChecks.delete(appId); };
  void check.then(done, done);
  return lastResult(appId);
}

/** The round's record of `name` (undefined outside a round, or when Incus could not list). */
async function listedInstance(name: string): Promise<ListedInstance | undefined> {
  const instances = round.getStore();
  if (!instances) return undefined;
  const now = Date.now();
  if (!instances.read || now - instances.at > ROUND_LIST_FRESH_MS || now < instances.at) {
    instances.read = true;
    instances.at = now;
    instances.records = null;
    try {
      const resp = await incusRequest<ListedInstance[]>('GET', '/1.0/instances?recursion=1');
      if (resp.type !== 'error' && Array.isArray(resp.metadata)) {
        instances.records = new Map(resp.metadata
          .filter((record) => record && typeof record.name === 'string')
          .map((record) => [record.name, record]));
      }
    } catch {
      // Each container is read on its own this round, as before.
    }
  }
  return instances.records?.get(name);
}

/**
 * A probe only reads, and never takes the app's lifecycle lock (a probe that held it starved the watchdog).
 * It reads intent first: an app under an update is in maintenance, an app an operation holds is busy, and
 * neither counts as a failure. A restart it decides on goes to the app's reconcile queue.
 */
export async function probeInstalledApp(appId: string, persistedState?: ProbeState): Promise<AppProbeResult> {
  // The check also applies to verification calls inside an updater.
  if (isAppUpdateReserved(appId)) return await publishAppMaintenance(appId);
  const meta = await readInstallMetadata(appId);
  if (meta && shouldSuppressAppRecovery(meta)) return await publishIntentionallyStopped(appId);
  if (heldByAnother(appId)) return busy(appId);
  return await probeOne(appId, meta, persistedState);
}

/** An operation (a backup, an install step, a start) holds the app: not maintenance, and not a new state. */
function busy(appId: string): AppProbeResult {
  return { appId, state: 'unknown', detail: 'Busy with another operation on this app' };
}

/** An operation may probe the app it holds (a restore checks what it restored); every other holder means busy. */
function heldByAnother(appId: string): boolean {
  return isAppHeld(appId) && !isAppHeldByCaller(appId);
}

/**
 * The app was taken while its probe ran, or restarts because its setup file asked for it: what the probe saw says
 * nothing about its health.
 */
function takenMeanwhile(appId: string, containers: string[]): boolean {
  return heldByAnother(appId) || isAppUpdateReserved(appId) || isIntendedRestart(appId)
    || containers.some(name => isContainerMaintenanceActive(name));
}

async function publishIntentionallyStopped(appId: string): Promise<AppProbeResult> {
  const detail = 'Intentionally stopped by administrator';
  states.delete(appId);
  await updateHealthStatus(appId, 'unknown', { appHealthState: 'unknown', healthDetail: detail });
  await resolveIssue(`app.${appId}.health`);
  return { appId, state: 'unknown', detail };
}

async function publishAppMaintenance(appId: string): Promise<AppProbeResult> {
  const detail = 'Update maintenance or explicit recovery is pending';
  states.delete(appId);
  await updateHealthStatus(appId, 'unknown', { appHealthState: 'maintenance', healthDetail: detail });
  return { appId, state: 'maintenance', detail };
}

async function probeOne(appId: string, meta: InstallMetadata | null, persistedState?: ProbeState): Promise<AppProbeResult> {
  if (!meta) {
    await updateHealthStatus(appId, 'unknown', {
      appHealthState: 'unknown',
      healthDetail: 'install metadata missing',
    });
    return { appId, state: 'unknown', detail: 'install metadata missing' };
  }
  const metaAny = meta as any;

  const storage = await inspectAppStorage(meta.storageVolumes, false, round.getStore()?.storage);
  if (!storage.available) {
    states.delete(appId);
    await updateHealthStatus(appId, 'unhealthy', {
      appHealthState: 'unknown',
      healthDetail: storage.detail,
    });
    await observeIssue({
      id: `app.${appId}.storage`,
      severity: 'error',
      source: 'app-prober',
      title: `${appId} storage is disconnected`,
      body: `${storage.detail}. Reconnect the storage location before starting or repairing this app.`,
      fixable: false,
      debounce: 1,
    });
    await resolveIssue(`app.${appId}.health`);
    return { appId, state: 'unknown', detail: storage.detail };
  }
  await resolveIssue(`app.${appId}.storage`);

  if (containerNames(meta).some((name) => isContainerMaintenanceActive(name))) {
    states.delete(appId);
    return publishAppMaintenance(appId);
  }

  const primary = primaryContainer(meta.containers, appId);
  const containerName = primary.containerName;
  const healthcheck = primary.healthCheck || metaAny.healthcheck || metaAny.healthCheck;
  if (!states.has(appId) && persistedState) states.set(appId, { ...persistedState });

  const instance = await instanceStatus(containerName);
  const l1 = instance.running;
  if (!l1) {
    return await handleFailure(appId, containerName, 'L1', `${containerName} is not RUNNING`, meta, healthcheck);
  }

  // A passing HTTP check proves the service runs, so the service is asked (an exec into the container) only when the
  // app has no HTTP check or the check fails. The outcome order is unchanged: L2, then a dependency, then L3.
  // An app with no web address (no `port`) is asked over TCP (its `health.tcp`), or only whether it runs (UDP only).
  // A command check (`health.command`) is waited for when the app starts, never run at rest: running is enough.
  const l3 = healthcheck === false || healthcheck?.type === 'command' ? null
    : healthcheck?.type === 'tcp' ? await probeTCP(containerName, healthcheck)
      : meta.noWebAddress ? null
        : await probeHTTP(containerName, healthcheck, primary.port);
  const service = primary.service || primary.systemdService || metaAny.serviceName || inferServiceName(primary, containerName);
  if (service && !l3?.ok) {
    // A failed HTTP or TCP check is a failure: the service is asked at once, not from an earlier answer.
    const check = await serviceRuns(containerName, service, primary.port, instance.started, l3 !== null);
    if (!check.active) {
      return await handleFailure(appId, containerName, 'L2', check.detail, meta, healthcheck, instance.started);
    }
  }

  const dependencyFailure = await checkDependencyFailure(meta.containers, containerName);
  if (dependencyFailure) {
    return await handleDependencyWait(appId, dependencyFailure.level, dependencyFailure.detail);
  }

  if (l3 && !l3.ok) {
    return await handleFailure(appId, containerName, 'L3', l3.detail, meta, healthcheck, instance.started);
  }

  // Nothing asks this app anything, so no check of it can fail: whether it is still there is looked at now and then.
  if (!l3 && !service && lookDue(containerName, instance.started)) {
    const ended = await endedByItself(appId, containerName, meta);
    if (ended) return ended;
  }

  const previous = states.get(appId);
  const nextState = {
    failures: 0,
    backoffMs: previous?.backoffMs ?? BACKOFF_INITIAL_MS,
    capCycles: previous?.capCycles ?? 0,
    lastRestartAt: previous?.lastRestartAt ?? 0,
    healthySince: previous?.healthySince ?? Date.now(),
  };
  states.set(appId, nextState);
  answeredStarts.set(appId, instance.started);
  await updateHealthProbeState(appId, nextState);
  await updateHealthStatus(appId, 'healthy', {
    appHealthState: 'running',
    healthDetail: 'L1/L2/L3 healthy',
  });
  await resolveIssue(`app.${appId}.health`);
  // A crash-loop record left by a prober restart clears on this, not on the container merely running.
  appReconciler().observeHealthy(appId);
  // Its address is there now, when agents' tools still wait for it.
  agentCatalogAppHealthy(appId);
  return { appId, state: 'running', detail: 'L1/L2/L3 healthy' };
}

/**
 * How long the app may still be starting, counted from its container's last start: its health check's `timeout`, while
 * it has not answered in that start. 0 once it answered, and when the start time cannot be read.
 */
function startTimeMs(appId: string, started: string, healthcheck: any, state: ProbeState, now: number): number {
  const startedAt = Date.parse(started);
  if (!Number.isFinite(startedAt) || startedAt <= 0 || startedAt > now) return 0;
  // After a Control Panel restart only the kept state tells it answered, and its first failure clears that.
  if ((state.healthySince ?? 0) >= startedAt) answeredStarts.set(appId, started);
  return answeredStarts.get(appId) === started ? 0 : appStartTimeMs(healthcheck);
}

function appStartTimeMs(healthcheck: any): number {
  const timeout = Number(healthcheck?.timeoutMs ?? healthcheck?.timeout);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : START_TIMEOUT_DEFAULT_MS;
}

/** An app that nothing is asked of: looked at every SERVICE_CHECK_STEADY_MS, and first that long after its start. */
function lookDue(containerName: string, started: string): boolean {
  const key = `${containerName}\u0000`;
  const at = Date.now();
  const kept = serviceChecks.get(key);
  if (kept && kept.started === started && at >= kept.at && at - kept.at < SERVICE_CHECK_STEADY_MS) return false;
  serviceChecks.set(key, { at, started });
  return kept?.started === started;
}

/**
 * An app that ended by itself after a connection was approved while it ran: the DHCP client of that connection's NIC
 * keeps its container Running with nothing in it. That client is ended, so the container stops and the watchdog starts
 * the app again, as after any other exit (and counts it towards the crash loop). Null: the app is still there, or was
 * taken by an operation meanwhile.
 */
async function endedByItself(appId: string, containerName: string, meta: InstallMetadata): Promise<AppProbeResult | null> {
  if (!await onlyConnectionClientsLeft(containerName)) return null;
  if (takenMeanwhile(appId, containerNames(meta))) return busy(appId);
  console.warn(`[app-prober] ${appId} ended by itself; only the DHCP client of a connection kept ${containerName} running: ending it, so that the app is started again`);
  await endConnectionDhcpClients(containerName);
  const detail = `${containerName} ended by itself and is started again`;
  await updateHealthStatus(appId, 'unknown', { appHealthState: 'starting', failingLevel: 'L1', healthDetail: detail });
  return { appId, state: 'starting', failingLevel: 'L1', detail };
}

/** `started`: the running container's last start; none for a container that does not run (L1). */
async function handleFailure(
  appId: string,
  containerName: string,
  failingLevel: 'L1' | 'L2' | 'L3',
  detail: string,
  meta: any,
  healthcheck: any,
  started = '',
): Promise<AppProbeResult> {
  if (takenMeanwhile(appId, containerNames(meta))) return busy(appId);
  // Before the start time's answer: an app that ended while it was starting is not starting.
  if (failingLevel !== 'L1') {
    const ended = await endedByItself(appId, containerName, meta);
    if (ended) return ended;
    if (takenMeanwhile(appId, containerNames(meta))) return busy(appId);
  }
  forgetServiceChecks(containerNames(meta));
  const now = Date.now();
  const current = states.get(appId) ?? initialProbeState();
  const threshold = Number(healthcheck?.retries ?? DEFAULT_FAILURES);
  const autoRestart = meta.autoRestart !== false && healthcheck?.autoRestart !== false;
  const installedAt = Date.parse(meta.installedAt || '') || 0;
  const startTime = startTimeMs(appId, started, healthcheck, current, now);
  const starting = startTime > 0 && now - Date.parse(started) < startTime;
  const decision = advanceProbeFailure(current, {
    threshold,
    autoRestart,
    startPeriodMs: starting ? startTime : Number(healthcheck?.startPeriod ?? 0),
  }, now, starting ? Date.parse(started) : Math.max(installedAt, current.lastRestartAt));
  const state = decision.state;
  const resultState = decision.resultState;

  states.set(appId, state);
  await updateHealthProbeState(appId, state);

  if (decision.inStartPeriod) {
    await updateHealthStatus(appId, 'unknown', { appHealthState: 'starting', failingLevel, healthDetail: `Starting: ${detail}` });
    return { appId, state: 'starting', failingLevel, detail: `Starting: ${detail}` };
  }

  if (decision.shouldRestart) {
    appReconciler().request(appId, 'restart',
      `${failingLevel} failed: ${detail}. Next backoff is ${state.backoffMs / 1000}s.`, appStartTimeMs(healthcheck));
  }

  await updateHealthStatus(
    appId,
    resultState === 'crash-looping' || resultState === 'unhealthy' ? 'unhealthy' : 'unknown',
    {
      appHealthState: resultState,
      failingLevel,
      healthDetail: detail,
    },
  );
  if (resultState === 'unhealthy' || resultState === 'crash-looping') {
    const excerpt = resultState === 'crash-looping' ? await logExcerpt(containerName) : '';
    await observeIssue({
      id: `app.${appId}.health`,
      severity: resultState === 'crash-looping' ? 'error' : 'warning',
      source: 'app-prober',
      title: resultState === 'crash-looping'
        ? `${appId} stopped restarting after repeated failures`
        : `${appId} health check failed`,
      body: `${failingLevel}: ${detail}${excerpt ? ` Recent logs: ${excerpt}` : ''}`,
      fixable: false,
      debounce: 1,
    });
  }
  return { appId, state: resultState, failingLevel, detail };
}

async function handleDependencyWait(
  appId: string,
  failingLevel: 'L1' | 'L2',
  detail: string,
): Promise<AppProbeResult> {
  await updateHealthStatus(appId, 'unknown', {
    appHealthState: 'starting',
    failingLevel,
    healthDetail: detail,
  });
  await resolveIssue(`app.${appId}.health`);
  return { appId, state: 'starting', failingLevel, detail };
}

async function checkDependencyFailure(
  containers: any[] | undefined,
  primaryContainerName: string,
): Promise<{ level: 'L1' | 'L2'; detail: string } | null> {
  for (const dependency of dependencyContainers(containers, primaryContainerName)) {
    const instance = await instanceStatus(dependency.containerName);
    if (!instance.running) {
      return {
        level: 'L1',
        detail: `waiting on ${dependency.name}: ${dependency.containerName} is not RUNNING`,
      };
    }

    const service = dependency.service
      || dependency.systemdService
      || inferServiceName(dependency, dependency.containerName);
    if (service) {
      const check = await serviceRuns(dependency.containerName, service, dependency.port, instance.started, false);
      if (!check.active) {
        return {
          level: 'L2',
          detail: `waiting on ${dependency.name}: ${check.detail}`,
        };
      }
    }
  }

  return null;
}

/**
 * The instance record carries the status. `/state` would also make Incus measure disk usage (a `zfs get` per call),
 * which the prober never reads. A missing instance or an unreachable Incus reads as not running, as before. In a round,
 * a container the round's list shows running is running; any other is read on its own first.
 */
async function instanceStatus(name: string): Promise<{ running: boolean; started: string }> {
  const listed = await listedInstance(name);
  if (listed?.status === 'Running') {
    return { running: true, started: typeof listed.last_used_at === 'string' ? listed.last_used_at : '' };
  }
  try {
    const resp = await incusRequest<{ status?: unknown; last_used_at?: unknown }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
    if (resp.type === 'error') return { running: false, started: '' };
    const started = typeof resp.metadata?.last_used_at === 'string' ? resp.metadata.last_used_at : '';
    return { running: resp.metadata?.status === 'Running', started };
  } catch {
    return { running: false, started: '' };
  }
}

/**
 * Whether a container's service runs. With a declared port: whether the port accepts a connection (no exec). Without
 * one: `systemctl is-active` in the container, or its last "active" answer when it was given in the same start less
 * than SERVICE_CHECK_STEADY_MS ago and `now` is not asked for.
 */
async function serviceRuns(
  containerName: string,
  service: string,
  port: unknown,
  started: string,
  now: boolean,
): Promise<{ active: boolean; detail: string }> {
  const declared = Number(port);
  if (Number.isInteger(declared) && declared > 0 && declared < 65536) {
    const tcp = await probeTCP(containerName, { port: declared, timeout: 5_000 });
    return { active: tcp.ok, detail: `${service} does not accept connections on port ${declared}` };
  }
  const key = `${containerName}\u0000${service}`;
  const kept = serviceChecks.get(key);
  const at = Date.now();
  if (!now && kept && started && kept.started === started && at - kept.at >= 0 && at - kept.at < SERVICE_CHECK_STEADY_MS) {
    return { active: true, detail: `${service} is active` };
  }
  const res = await execShell(containerName, `systemctl is-active ${shellQuote(service)}`, { timeout: 10_000 });
  const active = res.exitCode === 0 && res.stdout.trim() === 'active';
  if (active) serviceChecks.set(key, { at, started });
  else serviceChecks.delete(key);
  return { active, detail: `${service} is not active` };
}

/** The kept service answers of an app's containers go: its next probe asks them again. */
function forgetServiceChecks(containers: string[]): void {
  for (const key of [...serviceChecks.keys()]) {
    if (containers.some((name) => key.startsWith(`${name}\u0000`))) serviceChecks.delete(key);
  }
}

/**
 * A check on a container's address. In a round the address of a running container comes from its listed record and a
 * lease kept for its start (`runningInstanceAddress`); a check that fails on a kept address reads the lease again and,
 * when it changed, checks once more on the new one.
 */
async function onAddress(
  containerName: string,
  check: (ip: string) => Promise<{ ok: boolean; detail: string }>,
): Promise<{ ok: boolean; detail: string }> {
  const listed = await listedInstance(containerName);
  const first = listed?.status === 'Running'
    ? await runningInstanceAddress(listed)
    : { address: await getContainerIP(containerName), kept: false };
  if (!first.address) return { ok: false, detail: 'container has no IP address' };
  const result = await check(first.address);
  if (result.ok || !first.kept || !listed) return result;
  const fresh = await runningInstanceAddress(listed, { fresh: true });
  if (!fresh.address || fresh.address === first.address) return result;
  return await check(fresh.address);
}

async function probeHTTP(containerName: string, healthcheck: any, fallbackPort?: number): Promise<{ ok: boolean; detail: string }> {
  return await onAddress(containerName, async (ip) => {
    const port = Number(healthcheck?.port ?? fallbackPort ?? 3000);
    const path = String(healthcheck?.path ?? '/');
    const timeoutMs = Number(healthcheck?.timeoutMs ?? healthcheck?.timeout ?? 5000);
    try {
      const res = await fetch(`http://${ip}:${port}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      // Only the status counts: let the body go, or the idle connection ends later under a paused body and Node's HTTP
      // client throws an uncaught assertion (`assert(!this.paused)`), as waitForAppHealth did.
      await res.body?.cancel().catch(() => undefined);
      if ((res.status >= 200 && res.status < 400) || res.status === 401 || res.status === 403) {
        return { ok: true, detail: `HTTP ${res.status}` };
      }
      return { ok: false, detail: `HTTP ${res.status} from ${path}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  });
}

async function probeTCP(containerName: string, healthcheck: { port?: unknown; timeout?: unknown }): Promise<{ ok: boolean; detail: string }> {
  return await onAddress(containerName, async (ip) => {
    const port = Number(healthcheck.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, detail: 'the TCP health check names no port' };
    const ok = await tcpAccepts(ip, port, Math.min(Number(healthcheck.timeout) || 5000, 5000));
    return ok ? { ok: true, detail: `TCP ${port} accepts` } : { ok: false, detail: `TCP ${port} does not accept connections` };
  });
}

async function logExcerpt(containerName: string): Promise<string> {
  try {
    const res = await execShell(containerName, 'journalctl -n 20 --no-pager 2>/dev/null | tail -20', { timeout: 10_000 });
    return res.stdout.trim().slice(-1200);
  } catch (error) {
    return `Log excerpt unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function primaryContainer(containers: any[] | undefined, appId: string): any {
  if (!containers || containers.length === 0) return { containerName: `app-${appId}`, port: 3000 };
  const primary = containers.find((c) => c.primary) ?? containers[0];
  return { ...primary, containerName: primary.containerName || primary.name || `app-${appId}` };
}

function inferServiceName(primary: any, containerName: string): string | undefined {
  if (primary?.type !== 'lxd' && primary?.type !== 'native') return undefined;
  return `${containerName}.service`;
}

function containerNames(meta: Pick<InstallMetadata, 'containers'>): string[] {
  return (meta.containers ?? []).map((container) => container.containerName).filter(Boolean);
}

function dependencyContainers(containers: any[] | undefined, primaryContainerName: string): any[] {
  if (!containers) return [];
  return containers
    .map((container) => ({ ...container, name: container.name || container.containerName, containerName: container.containerName || container.name }))
    .filter((container) => container.containerName && container.containerName !== primaryContainerName);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function resetHealthyBackoff(): Promise<void> {
  const now = Date.now();
  for (const [appId, state] of states) {
    const reset = resetProbeBackoff(state, now);
    if (reset !== state) {
      states.set(appId, reset);
      await updateHealthProbeState(appId, reset);
    }
  }
}

export interface ProbePolicy {
  threshold: number;
  autoRestart: boolean;
  startPeriodMs: number;
}

export interface ProbeDecision {
  state: ProbeState;
  resultState: AppHealthState;
  shouldRestart: boolean;
  inStartPeriod: boolean;
}

export function initialProbeState(): ProbeState {
  return { failures: 0, backoffMs: BACKOFF_INITIAL_MS, capCycles: 0, lastRestartAt: 0, healthySince: null };
}

export function advanceProbeFailure(
  current: ProbeState,
  policy: ProbePolicy,
  now: number,
  startReference: number,
): ProbeDecision {
  const state = { ...current };
  if (policy.startPeriodMs > 0 && startReference > 0 && now - startReference < policy.startPeriodMs) {
    state.failures = 0;
    state.healthySince = null;
    return { state, resultState: 'starting', shouldRestart: false, inStartPeriod: true };
  }

  state.failures += 1;
  state.healthySince = null;
  const threshold = Math.max(1, Number.isFinite(policy.threshold) ? policy.threshold : DEFAULT_FAILURES);
  let resultState: AppHealthState = state.failures >= threshold ? 'unhealthy' : 'starting';
  let shouldRestart = false;

  if (state.failures >= threshold && policy.autoRestart && now - state.lastRestartAt >= state.backoffMs) {
    if (state.backoffMs >= BACKOFF_CAP_MS) state.capCycles += 1;
    if (state.capCycles >= 2) {
      resultState = 'crash-looping';
    } else {
      state.lastRestartAt = now;
      state.backoffMs = Math.min(state.backoffMs * 2, BACKOFF_CAP_MS);
      resultState = 'starting';
      shouldRestart = true;
    }
  }

  return { state, resultState, shouldRestart, inStartPeriod: false };
}

export function resetProbeBackoff(state: ProbeState, now: number): ProbeState {
  if (!state.healthySince || now - state.healthySince < HEALTHY_RESET_MS) return state;
  return { failures: 0, backoffMs: BACKOFF_INITIAL_MS, capCycles: 0, lastRestartAt: 0, healthySince: now };
}

export const APP_PROBER_DEFAULT_PERIOD_MS = DEFAULT_PERIOD_MS;
