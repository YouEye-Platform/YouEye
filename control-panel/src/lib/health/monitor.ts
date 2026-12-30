/**
 * Health Monitor — Background job that watches platform service health
 * and sends notifications on state transitions.
 *
 * Runs about every 60 seconds (jittered). Only sends notifications when state CHANGES
 * (running → degraded, degraded → running, etc.) — never on every tick.
 *
 * Monitors:
 * - Container service health (Pi-Hole, Caddy, PostgreSQL, Spine)
 * - Container watchdog — restarts the platform's own containers; app containers are only observed, and
 *   started by their app's reconcile queue (lib/apps/app-reconciler.ts)
 * - Disk space (every 5 minutes via Spine API)
 * - Memory pressure (via Spine API)
 * - A Control Panel restart that waits for a backup or restore past its longest wait (every 5 minutes, Spine API)
 * - Swap-aware memory throttling — applies soft limits under pressure
 * - TLS certificate expiry (every 6 hours)
 * - App updates available (from version checker)
 *
 * Pattern: same setInterval + guard flag as update-cache.ts
 */

import { getAllServicesHealth, type ServiceHealth, type ServiceStatus } from './service';
import { sendNotificationToUI } from './notification-bridge';
import { spineClient } from '@/lib/spine/client';
import { readFileSync } from 'fs';
import { observeIssue, resolveIssue, recordTimelineEvent } from './issues';
import { createMemoryThrottle, memInfoKB } from './memory-throttle';
import { isAppHeld } from '@/lib/market/update-admission';
import { isContainerHeldByOperation, isContainerMaintenanceActive } from '@/lib/maintenance/container-maintenance';
import { appReconciler, shouldSuppressAppRecovery, startWatchdogContainer } from '@/lib/apps/app-reconciler';
import { completeUnfinishedStarts } from '@/lib/apps/unfinished-starts';
import { startJitteredLoop } from './jittered-timer';
import { listReadableInstalledApps } from '@/lib/market/metadata';
import { inspectAppStorage, type StorageRound } from '@/lib/market/storage';
import { syncControlRestartHeldIssue } from './control-restart-held';
import { syncStartupReconciliationIssue } from '@/lib/incus/startup-reconciliation';
import { retainIncusRestarts, takeIncusRestarts } from '@/lib/incus/incus-restarts';

// ─── State Tracking ───────────────────────────────────────────

interface ServiceState {
  status: ServiceStatus;
  lastAlertedAt: string | null;
}

/** Last known state per service slug */
const serviceStates = new Map<string, ServiceState>();

/** Last known cert expiry alert level */
let lastCertAlertLevel: 'none' | 'info' | 'warning' | 'critical' | 'expired' = 'none';

/** Last known memory alert state */
let memoryAlertActive = false;
let lowMemoryCount = 0;

/** Last known update notification hash */
let lastUpdateNotificationHash = '';

/** Whether a check is currently running */
let isChecking = false;

/** Tick counter for less-frequent checks */
let tickCount = 0;

const SERVICE_CHECK_INTERVAL_MS = 60_000;  // 60 seconds
const DISK_CHECK_INTERVAL_TICKS = 5;       // Every 5 minutes
const CERT_CHECK_INTERVAL_TICKS = 360;     // Every 6 hours
const MEMORY_CONSECUTIVE_THRESHOLD = 3;    // 3 consecutive low readings

// ─── Container Watchdog State ────────────────────────────────

interface ContainerWatchState {
  previousStatus: string;
  restarts: number[];      // timestamps of recent restarts
  crashLoopDetected: boolean;
}

const watchStates = new Map<string, ContainerWatchState>();
let watchdogFirstTick = true;

/** Containers excluded from auto-restart */
const WATCHDOG_EXCLUDE = new Set(['youeye-pihole', 'youeye-control']);

const CRASH_LOOP_THRESHOLD = 3;           // restarts within window
const CRASH_LOOP_WINDOW_MS = 5 * 60_000;  // 5 minutes
const CRASH_LOOP_CLEAR_MS = 10 * 60_000;  // 10 minutes of stability

// ─── Memory Throttle ─────────────────────────────────────────

const THROTTLE_INTERVAL_MS = 15_000;  // 15 seconds

// ─── Notification Helpers ─────────────────────────────────────

async function notify(
  title: string,
  message: string,
  type: 'info' | 'warning' | 'error',
  actionUrl?: string
): Promise<void> {
  try {
    await sendNotificationToUI({
      title,
      message,
      type,
      source: 'system',
      userId: null, // All admins
      actionUrl,
    });
  } catch (err) {
    console.error('[health-monitor] Failed to send notification:', err);
  }
}

// ─── Service Health Checks ────────────────────────────────────

export function serviceFailureCopy(
  service: Pick<ServiceHealth, 'slug' | 'name'>,
  previous: ServiceStatus,
  current: ServiceStatus,
): { title: string; body: string; notification: string } {
  if (service.slug === 'spine') {
    return {
      title: 'Control Panel cannot reach Spine',
      body: `The local Spine API socket was unavailable (${previous} to ${current}). This does not prove that the host Spine service is down.`,
      notification: 'The Control Panel could not reach the local Spine API socket. Check System Health for transport details.',
    };
  }
  if (service.slug === 'id') {
    return {
      title: 'YouEye ID is not answering',
      body: 'Sign-in with YouEye ID, to the Control Panel and to apps, does not work until it answers. The box-password sign-in on the box itself still works.',
      notification: 'YouEye ID is not answering, so signing in with it does not work. Check System Health for details.',
    };
  }
  return {
    title: `${service.name} is down`,
    body: `${service.name} transitioned from ${previous} to ${current}.`,
    notification: `${service.name} has transitioned from ${previous} to ${current}. Check the Health Dashboard for details.`,
  };
}

/** One pass over the platform services (exported for the spec of YouEye ID's issue). */
export async function checkServiceHealth(): Promise<void> {
  let services: ServiceHealth[];
  try {
    services = await getAllServicesHealth();
  } catch (err) {
    console.error('[health-monitor] Failed to get service health:', err);
    return;
  }

  for (const svc of services) {
    // A server restore has stopped this service on purpose and starts it again itself. Reporting it as down would
    // raise a critical issue, and an open critical issue refuses the app installs the restore is about to run.
    if (isContainerHeldByOperation(`youeye-${svc.slug}`)) continue;
    const prev = serviceStates.get(svc.slug);
    const prevStatus = prev?.status ?? 'unknown';
    const currentStatus = svc.status;

    if (currentStatus === 'stopped' || currentStatus === 'error') {
      const copy = serviceFailureCopy(svc, prevStatus, currentStatus);
      await observeIssue({
        id: `service.${svc.slug}.down`,
        severity: svc.slug === 'postgres' || svc.slug === 'caddy' || svc.slug === 'pointer' ? 'critical' : 'error',
        source: 'health-monitor',
        title: copy.title,
        body: copy.body,
        fixable: svc.restartable,
        repairFn: svc.restartable ? `restart-service:${svc.slug}` : null,
        debounce: 2,
      });
    } else if (currentStatus === 'degraded') {
      await observeIssue({
        id: `service.${svc.slug}.down`,
        severity: 'warning',
        source: 'health-monitor',
        title: `${svc.name} is degraded`,
        body: `${svc.name} is responding but not fully healthy.`,
        fixable: svc.restartable,
        repairFn: svc.restartable ? `restart-service:${svc.slug}` : null,
        debounce: 2,
      });
    }

    // Notify only on state transitions.
    if (prevStatus !== currentStatus) {
      if (currentStatus === 'stopped' || currentStatus === 'error') {
        const copy = serviceFailureCopy(svc, prevStatus, currentStatus);
        await notify(
          copy.title,
          copy.notification,
          'error',
          '/settings/system/health'
        );
      } else if (currentStatus === 'degraded') {
        await notify(
          `${svc.name} is degraded`,
          `${svc.name} is responding but not fully healthy. Monitor the Health Dashboard.`,
          'warning',
          '/settings/system/health'
        );
      } else if (
        currentStatus === 'running' &&
        (prevStatus === 'stopped' || prevStatus === 'error' || prevStatus === 'degraded')
      ) {
        await resolveIssue(`service.${svc.slug}.down`);
        await notify(
          `${svc.name} is back online`,
          `${svc.name} has recovered and is now running normally.`,
          'info',
          '/settings/system/health'
        );
      }
    } else if (currentStatus === 'running') {
      await resolveIssue(`service.${svc.slug}.down`);
    }

    serviceStates.set(svc.slug, {
      status: currentStatus,
      lastAlertedAt: prevStatus !== currentStatus ? new Date().toISOString() : (prev?.lastAlertedAt ?? null),
    });
  }
}

// ─── Container Watchdog ──────────────────────────────────────

/** Incus reads a boolean key as true for these. */
function isTrue(value: string | undefined): boolean {
  return ['true', '1', 'yes', 'on'].includes((value ?? '').toLowerCase());
}

/**
 * Count one restart of a platform container (the watchdog's, or Incus's own for a container with
 * `boot.autorestart`) and open the crash-loop issue at 3 in 5 minutes; below that, a timeline entry and a
 * notification. A container already in a crash loop only has the restart counted (the issue is open).
 */
async function countRestart(name: string, state: ContainerWatchState, now: number, isInfra: boolean, by: 'watchdog' | 'incus'): Promise<void> {
  state.restarts = [...state.restarts, now].filter(t => now - t < CRASH_LOOP_WINDOW_MS);
  if (state.crashLoopDetected) return;
  const restarter = by === 'incus' ? 'Incus' : 'the watchdog';
  if (state.restarts.length >= CRASH_LOOP_THRESHOLD) {
    state.crashLoopDetected = true;
    console.error(`[watchdog] ${name} — crash loop detected (${state.restarts.length} restarts in 5 min)`);
    const paused = by === 'incus'
      ? 'If it stays stopped, one more start 10 minutes after the last restart.'
      : 'Automatic restarts are paused; one more try 10 minutes after the last restart.';
    await observeIssue({
      id: `container.${name}.crash-loop`,
      severity: 'error',
      source: 'watchdog',
      title: `${name} keeps crashing`,
      body: `${name} restarted ${state.restarts.length} times in the last 5 minutes. ${paused}`,
      fixable: false,
      debounce: 1,
    });
    await notify(
      `${name} keeps crashing`,
      `${name} has restarted ${state.restarts.length} times in the last 5 minutes. ${paused} Your server may not have enough resources for all installed apps.`,
      'error',
      '/settings/system/health'
    );
    return;
  }
  await recordTimelineEvent({
    id: `container.${name}.self-healed.${now}`,
    source: 'watchdog',
    title: `${name} self-healed`,
    body: `${name} stopped unexpectedly and was restarted by ${restarter}.`,
  });
  const notifType = isInfra ? 'warning' as const : 'info' as const;
  const suffix = isInfra ? ' — monitor the Health Dashboard' : '';
  await notify(
    `${name} was restarted automatically`,
    `${name} stopped unexpectedly and was restarted by ${restarter}${suffix}.`,
    notifType,
    '/settings/system/health'
  );
}

/** A round of `completeUnfinishedStarts` is still going. */
let completingStarts = false;

async function checkContainerWatchdog(): Promise<void> {
  try {
    const { incusRequest } = await import('@/lib/incus/server');
    const { applyResourcePolicy } = await import('@/lib/infrastructure/resource-policy');

    // List all containers with their state
    const resp = await incusRequest<any[]>('GET', '/1.0/instances?recursion=1');
    if (!resp.metadata) return;

    const now = Date.now();
    // Containers of installed apps: the watchdog only observes them. name → [app, recovery allowed]
    const appContainers = new Map<string, { appId: string; recover: boolean }>();
    let appIntentObservationComplete = false;
    // One look at each storage location for every app.
    const storage: StorageRound = new Map();
    try {
      const apps = await listReadableInstalledApps();
      // In the background: a start that is finished can wait for Incus, and the watchdog goes on.
      if (!completingStarts) {
        completingStarts = true;
        void completeUnfinishedStarts(apps, new Map(resp.metadata.map((instance) => [instance.name, instance.status])))
          .catch((error) => console.error('[app-lifecycle] looking for unfinished starts failed:', error))
          .finally(() => { completingStarts = false; });
      }
      for (const app of apps) {
        const stopIntent = shouldSuppressAppRecovery(app);
        let storageUnavailable = false;
        try {
          // A stopped-on-purpose app is never restarted, so its storage needn't be inspected (pool and volume reads
          // for every stopped app, every minute, before).
          storageUnavailable = !stopIntent && !(await inspectAppStorage(app.storageVolumes, false, storage)).available;
        } catch (error) {
          // Reachability uncertainty is a fail-closed recovery boundary. The
          // app prober records the detailed issue; the watchdog must not race
          // it by starting a container against missing persistent storage.
          storageUnavailable = true;
          console.error(`[watchdog] Could not prove storage reachability for ${app.appId}; automatic recovery is paused:`, error);
        }
        for (const container of app.containers ?? []) {
          const name = container.containerName;
          if (name) appContainers.set(name, { appId: app.appId, recover: !stopIntent && !storageUnavailable });
        }
      }
      appIntentObservationComplete = true;
      // A container no install record owns any more (its app was uninstalled) keeps no crash-loop record or issue.
      appReconciler().retainContainers(new Set(appContainers.keys()));
    } catch (error) {
      console.error('[watchdog] Could not read durable app intent; automatic app recovery is paused:', error);
    }

    for (const instance of resp.metadata) {
      const name: string = instance.name;
      const status: string = instance.status; // "Running", "Stopped", etc.

      // Only watch app containers and infrastructure (except excluded)
      const isApp = name.startsWith('app-') || name.startsWith('ye-app-');
      const isInfra = name.startsWith('youeye-');
      if (!isApp && !isInfra) continue;
      if (WATCHDOG_EXCLUDE.has(name)) continue;
      if (isApp && !appIntentObservationComplete) continue;
      const owned = appContainers.get(name);
      if (owned) {
        // Observe and ask. The app's reconcile queue takes the lock, re-checks and starts; a busy app is retried
        // there within seconds. An app under an update or a backup is left to that operation.
        const autostart = ((instance.config ?? {}) as Record<string, string>)['boot.autostart'] !== 'false';
        appReconciler().observeContainer(owned.appId, name, status,
          owned.recover && autostart && !isContainerMaintenanceActive(name));
        continue;
      }

      // App updates intentionally stop/rebuild containers. The updater holds a
      // durable filesystem-backed maintenance lease for the entire mutation
      // and rollback/recovery window. Separate Next.js bundles and a restarted
      // CP therefore observe the same fail-closed suppression boundary.
      if (isContainerMaintenanceActive(name)) {
        const state = watchStates.get(name) ?? {
          previousStatus: status,
          restarts: [],
          crashLoopDetected: false,
        };
        state.previousStatus = status;
        watchStates.set(name, state);
        continue;
      }

      // Incus restarts a container with `boot.autorestart` by itself within seconds (the platform's system containers,
      // the core parts), up to 10 times a minute: the watchdog counts those restarts (Incus's lifecycle events,
      // incus/incus-restarts.ts) for the crash-loop rule, never restarts it after a stop, and starts it only once it
      // was Stopped on two ticks in a row (Incus gave up, or never started it).
      const incusRestarts = isTrue(((instance.config ?? {}) as Record<string, string>)['boot.autorestart']);
      if (incusRestarts) {
        const restarts = takeIncusRestarts(name, now);
        if (restarts.length > 0) {
          const seen = watchStates.get(name) ?? { previousStatus: status, restarts: [], crashLoopDetected: false };
          watchStates.set(name, seen);
          console.log(`[watchdog] ${name} was restarted by Incus ${restarts.length === 1 ? 'once' : `${restarts.length} times`} since the last check`);
          for (const at of restarts) await countRestart(name, seen, at, isInfra, 'incus');
        }
      }

      // The platform's own containers (and an app container no install record owns) are started here.
      // Desired-state reconcile: start a container that SHOULD be running but is
      // Stopped — even one we never observed Running (e.g. it crashed at boot,
      // before CP/watchdog started, like an app racing Postgres). The
      // Running→Stopped transition check below misses this case, so such a
      // container would otherwise stay down forever. Honors boot.autostart=false
      // and the crash-loop backoff.
      {
        const cfg = (instance.config ?? {}) as Record<string, string>;
        const shouldRun = (cfg['boot.autostart'] ?? 'true') !== 'false';
        const ws = watchStates.get(name);
        const stoppedTwice = !incusRestarts || (!!ws && !watchdogFirstTick && ws.previousStatus === 'Stopped');
        if (shouldRun && status === 'Stopped' && !ws?.crashLoopDetected && stoppedTwice) {
          const recent = (ws?.restarts ?? []).filter((t) => now - t < CRASH_LOOP_WINDOW_MS);
          if (recent.length < CRASH_LOOP_THRESHOLD) {
            console.log(`[watchdog] ${name} should be running but is Stopped — starting`);
            try {
              if (!await startWatchdogContainer(name)) continue;
              await applyResourcePolicy(name, isInfra ? 'critical' as const : 'normal' as const);
              const s = watchStates.get(name) ?? { previousStatus: 'Stopped', restarts: [], crashLoopDetected: false };
              s.restarts = [...recent, now];
              if (s.restarts.length >= CRASH_LOOP_THRESHOLD) {
                s.crashLoopDetected = true;
                await observeIssue({
                  id: `container.${name}.crash-loop`,
                  severity: 'error',
                  source: 'watchdog',
                  title: `${name} keeps crashing`,
                  body: `${name} failed to stay running after ${s.restarts.length} starts in 5 minutes. Automatic starts are paused; one more try 10 minutes after the last start.`,
                  fixable: false,
                  debounce: 1,
                });
                await notify(`${name} keeps crashing`, `${name} failed to stay running after ${s.restarts.length} starts in 5 minutes. Automatic starts are paused; one more try 10 minutes after the last start.`, 'error', '/settings/system/health');
              }
              s.previousStatus = 'Running';
              watchStates.set(name, s);
            } catch (err) {
              console.error(`[watchdog] Failed to start ${name}:`, err);
            }
            continue;
          }
        }
      }

      const state = watchStates.get(name);

      if (!state) {
        // First time seeing this container — record state, don't act
        watchStates.set(name, {
          previousStatus: status,
          restarts: [],
          crashLoopDetected: false,
        });
        continue;
      }

      // On first tick after startup, just record states
      if (watchdogFirstTick) {
        state.previousStatus = status;
        continue;
      }

      // Clear crash loop flag after stability period
      if (state.crashLoopDetected && state.restarts.length > 0) {
        const lastRestart = state.restarts[state.restarts.length - 1];
        if (now - lastRestart > CRASH_LOOP_CLEAR_MS) {
          state.crashLoopDetected = false;
          state.restarts = [];
          console.log(`[watchdog] ${name} — crash loop cleared after stability period`);
          await resolveIssue(`container.${name}.crash-loop`);
        }
      }

      // Detect running → stopped transition
      if (state.previousStatus === 'Running' && status === 'Stopped') {
        const cfg = (instance.config ?? {}) as Record<string, string>;
        const shouldRun = (cfg['boot.autostart'] ?? 'true') !== 'false';
        if (!shouldRun) {
          console.log(`[watchdog] ${name} is intentionally stopped — not restarting`);
          state.previousStatus = status;
          state.restarts = [];
          state.crashLoopDetected = false;
          continue;
        }

        if (state.crashLoopDetected) {
          // Already in crash loop — don't restart
          state.previousStatus = status;
          continue;
        }

        if (incusRestarts) {
          // Incus starts it again itself; if it does not, the next tick finds it Stopped twice and starts it.
          console.log(`[watchdog] ${name} stopped; Incus restarts it`);
          state.previousStatus = status;
          continue;
        }

        // Restart the container
        console.log(`[watchdog] ${name} stopped unexpectedly — restarting`);
        try {
          if (!await startWatchdogContainer(name)) continue;

          // Re-apply resource policy
          const priority = isInfra ? 'critical' as const : 'normal' as const;
          await applyResourcePolicy(name, priority);

          await countRestart(name, state, now, isInfra, 'watchdog');
        } catch (err) {
          console.error(`[watchdog] Failed to restart ${name}:`, err);
        }
      }

      state.previousStatus = status;
    }

    // Clean up watch states for containers that no longer exist
    const currentNames = new Set<string>(resp.metadata.map((i: any) => i.name));
    for (const name of watchStates.keys()) {
      if (!currentNames.has(name)) watchStates.delete(name);
    }
    retainIncusRestarts(currentNames);

    watchdogFirstTick = false;
  } catch (err) {
    console.error('[watchdog] Check failed:', err);
  }
}

/**
 * One watchdog pass now: the start-up reconciliation's end, so an app container that stopped during the boot (it
 * started before its database) is handed to its reconcile queue at once, not at the first health check 60-90 s
 * later. Skipped while a health check runs (it runs the watchdog itself).
 */
export async function runWatchdogPassNow(): Promise<void> {
  if (isChecking) return;
  isChecking = true;
  try {
    await checkContainerWatchdog();
  } finally {
    isChecking = false;
  }
}

// ─── Disk Space Monitoring ────────────────────────────────────

async function checkDiskSpace(): Promise<void> {
  try {
    // State and Data as Spine reads them on the host (Data from inside this container with an older Spine).
    await (await import('./host-space')).syncHostSpace();
  } catch (err) {
    // Disk check is best-effort
    console.error('[health-monitor] Disk check failed:', err);
  }
  try {
    await (await import('../usage/growth')).checkDiskGrowth();
  } catch (err) {
    console.error('[health-monitor] Disk growth check failed:', err);
  }
}

// ─── Memory Monitoring ────────────────────────────────────────

async function checkMemory(): Promise<void> {
  try {
    // Read host memory from bind-mounted /host/proc/meminfo (same source as throttle).
    // Previously used `free -m` inside the Control Panel container, which showed cgroup values.
    let meminfo: string;
    try {
      meminfo = readFileSync('/host/proc/meminfo', 'utf-8');
    } catch {
      return; // Host meminfo not mounted yet
    }

    const memAvailableKB = memInfoKB(meminfo, 'MemAvailable');
    if (memAvailableKB === 0) return;

    const availableMB = Math.floor(memAvailableKB / 1024);

    if (availableMB < 512) {
      lowMemoryCount++;
    } else {
      lowMemoryCount = 0;
    }

    if (lowMemoryCount >= MEMORY_CONSECUTIVE_THRESHOLD && !memoryAlertActive) {
      memoryAlertActive = true;
      await observeIssue({
        id: 'host.memory.low',
        severity: 'warning',
        source: 'memory-watcher',
        title: 'Low memory',
        body: `Available RAM has been below 512 MB for ${lowMemoryCount} consecutive checks (${availableMB} MB available now).`,
        fixable: false,
        debounce: 1,
      });
      await notify(
        'Low memory warning',
        `Available RAM has been below 512 MB for ${lowMemoryCount} consecutive checks (${availableMB} MB available now).`,
        'warning',
        '/settings/system/health'
      );
    } else if (lowMemoryCount === 0 && memoryAlertActive) {
      memoryAlertActive = false;
      await resolveIssue('host.memory.low');
      await notify(
        'Memory recovered',
        `Available RAM is now ${availableMB} MB — above the 512 MB threshold.`,
        'info'
      );
    }
  } catch {
    // Memory check is best-effort
  }
}

// ─── Swap-Aware Memory Throttling (`./memory-throttle`) ──────

let memoryThrottle: ReturnType<typeof createMemoryThrottle> | null = null;

function serverMemoryThrottle(): ReturnType<typeof createMemoryThrottle> {
  memoryThrottle ??= createMemoryThrottle({
    incus: async (method, path, body) => {
      const { incusRequest } = await import('@/lib/incus/server');
      return incusRequest(method as never, path, body) as never;
    },
    wait: async (answer, label) => {
      const { waitForIncusOperation } = await import('@/lib/incus/operations');
      return waitForIncusOperation(answer, 60, label);
    },
    // The host's /proc/meminfo, bind-mounted by Spine when it deploys the Control Panel: the container's own shows
    // cgroup-limited values whatever the host's state.
    meminfo: () => {
      try {
        return readFileSync('/host/proc/meminfo', 'utf-8');
      } catch {
        return null;
      }
    },
    busy: (appId) => isAppHeld(appId),
    aiApps: async () => {
      const { scanInstalledApps } = await import('@/lib/market/metadata');
      const { aiModelsEntry } = await import('@/lib/pointer/app-providers');
      const { apps, damaged } = await scanInstalledApps();
      // An app whose own record is damaged may serve models: it is not limited either.
      return new Set([...apps.filter((app) => aiModelsEntry(app.provides)).map((app) => app.appId), ...damaged]);
    },
    appName: async (appId) => {
      const { readDashboardAppRegistration } = await import('@/lib/market/app-icon');
      return (await readDashboardAppRegistration(appId))?.name ?? null;
    },
    notify: (title, message, type) => notify(title, message, type, '/settings/system/health'),
    log: (message) => console.log(`[throttle] ${message}`),
  });
  return memoryThrottle;
}

// ─── Certificate Expiry ───────────────────────────────────────

async function checkCertExpiry(): Promise<void> {
  try {
    // The certificate Caddy serves for the box's domain, read over a TLS connect from here: nothing runs inside
    // Caddy (its image has no tool that could read it there).
    const { getConfiguredDomain } = await import('@/lib/caddy/client');
    const { getContainerIP } = await import('@/lib/incus/container-ip');
    const { certificateExpiry } = await import('@/lib/health/tls-expiry');
    const domain = await getConfiguredDomain();
    const address = domain ? await getContainerIP('youeye-caddy') : null;
    if (!domain || !address) return;
    const expiryDate = await certificateExpiry(address, domain, 10_000);
    if (!expiryDate) return;
    const now = new Date();
    const daysUntilExpiry = Math.floor((expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

    let newLevel: typeof lastCertAlertLevel = 'none';
    if (daysUntilExpiry < 0) newLevel = 'expired';
    else if (daysUntilExpiry <= 3) newLevel = 'critical';
    else if (daysUntilExpiry <= 14) newLevel = 'warning';
    else if (daysUntilExpiry <= 30) newLevel = 'info';

    if (newLevel !== lastCertAlertLevel) {
      if (newLevel === 'expired') {
        await notify(
          'TLS certificate expired!',
          'The platform TLS certificate has expired. Check that Caddy is running and can reach the ACME provider.',
          'error'
        );
      } else if (newLevel === 'critical') {
        await notify(
          'TLS certificate expires in 3 days',
          `Certificate expires on ${expiryDate.toISOString().split('T')[0]}. Verify Caddy is running for auto-renewal.`,
          'error'
        );
      } else if (newLevel === 'warning') {
        await notify(
          'TLS certificate expires in 14 days',
          `Certificate expires on ${expiryDate.toISOString().split('T')[0]}. Caddy should auto-renew, but verify it is running.`,
          'warning'
        );
      } else if (newLevel === 'info') {
        await notify(
          'TLS certificate renewing soon',
          `Certificate expires in ${daysUntilExpiry} days. Caddy handles auto-renewal — no action needed.`,
          'info'
        );
      }
      lastCertAlertLevel = newLevel;
    }
  } catch {
    // Cert check is best-effort
  }
}

// ─── App Updates Notification ─────────────────────────────────

async function checkAppUpdates(): Promise<void> {
  try {
    const { getLastVersionCheckResults } = await import('@/lib/market/version-checker');
    // Apps the automatic updates take care of (installed tonight or later, or held or failed with their own notice)
    // are not news: only the others are counted.
    const { appsUpdatingThemselves } = await import('@/lib/market/auto-update/server');
    const automatic = await appsUpdatingThemselves().catch(() => new Set<string>());
    const updates = getLastVersionCheckResults().filter((u) => !automatic.has(u.appId));

    if (updates.length === 0) {
      if (lastUpdateNotificationHash !== '' && lastUpdateNotificationHash !== 'none') {
        lastUpdateNotificationHash = 'none';
        // Don't notify when updates are resolved — user installed them
      }
      return;
    }

    // Build a hash to avoid duplicate notifications
    const hash = updates.map((u) => `${u.appId}:${u.catalogVersion}`).sort().join(',');
    if (hash === lastUpdateNotificationHash) return;

    const appNames = updates.map((u) => u.appId).join(', ');
    await notify(
      `Updates available for ${updates.length} app${updates.length > 1 ? 's' : ''}`,
      `Update available: ${appNames}. Visit Market to update.`,
      'info',
      '/market'
    );

    lastUpdateNotificationHash = hash;
  } catch {
    // Update notification is best-effort
  }
}

// ─── Core Container Routes ────────────────────────────────────

let coreRouteFailure = '';
let coreRouteRetryAt = 0;
/** After a failed reconciliation (it wrote and rolled back): the next try waits this long, not a minute. */
const CORE_ROUTE_RETRY_MS = 10 * 60_000;

/**
 * AI agents' /mcp and Drive's WebDAV are routed once youeye-api and youeye-drive exist: both are made after an update
 * commits, after this Control Panel's start-up pass left their routes out (ensureCoreContainerRoutes). Not while the
 * start-up pass runs or a server address change is unfinished: they write the routes of the box's address themselves.
 */
async function checkCoreContainerRoutes(): Promise<void> {
  try {
    const [{ startupReconciliationSettled }, { addressChangeUnfinished }] = await Promise.all([
      import('@/lib/incus/startup-reconciliation'), import('@/lib/reconfigure/journal')]);
    if (Date.now() < coreRouteRetryAt || !startupReconciliationSettled() || addressChangeUnfinished()) return;
    const raw = await (await import('@/lib/settings')).settingsService.getRaw();
    if (!raw.setup_completed || !raw.domain) return;
    if (await (await import('@/lib/caddy/client')).ensureCoreContainerRoutes(raw.domain)) {
      console.log('[health-monitor] the routes of AI agents and Drive were put in once their containers were made');
    }
    coreRouteFailure = '';
  } catch (error) {
    // Said once per distinct failure; tried again in 10 minutes.
    const message = error instanceof Error ? error.message : String(error);
    if (message !== coreRouteFailure) console.warn('[health-monitor] the routes of AI agents and Drive:', message);
    coreRouteFailure = message;
    coreRouteRetryAt = Date.now() + CORE_ROUTE_RETRY_MS;
  }
}

// ─── Main Check Loop ──────────────────────────────────────────

async function runHealthChecks(): Promise<void> {
  if (isChecking) return;
  isChecking = true;

  try {
    tickCount++;
    await syncStartupReconciliationIssue();
    await (await import('./incomplete-data')).syncIncompleteDataIssues()
      .catch(error => console.warn('[health-monitor] Kept app data check failed', error));

    // Every tick: service health + container watchdog
    await checkServiceHealth();
    await checkContainerWatchdog();
    // Caddy's proxy devices never send PROXY headers to a server without the wrappers.
    await (await import('@/lib/caddy/client-address')).checkClientAddressDevices();
    await checkCoreContainerRoutes();
    await (await import('./disk-health')).checkDiskHealth(); // the disk's health: at start, then hourly

    // Every 5 ticks: disk + memory
    if (tickCount % DISK_CHECK_INTERVAL_TICKS === 0) {
      await checkDiskSpace();
      await checkMemory();
      // A restart of this Control Panel that waits for a backup or restore that does not end.
      await syncControlRestartHeldIssue(() => spineClient.controlRestartStatus());
    }

    // Every 360 ticks (6 hours): cert expiry, PostgreSQL move cleanup
    if (tickCount % CERT_CHECK_INTERVAL_TICKS === 0) {
      await checkCertExpiry();
      // The old PostgreSQL files 14 days after a move of the system database, the dumps of one that was kept.
      await (await import('@/lib/infrastructure/postgres-cleanup')).cleanPostgresMovesOnBox()
        .catch(error => console.warn('[health-monitor] PostgreSQL move cleanup:', error));
    }

    // Every 30 ticks (30 minutes): check for app update notifications
    if (tickCount % 30 === 0) {
      await checkAppUpdates();
    }
  } catch (err) {
    console.error('[health-monitor] Check loop error:', err);
  } finally {
    isChecking = false;
  }
}

// ─── Background Timer ─────────────────────────────────────────

let stopMonitorTimer: (() => void) | null = null;
let throttleTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Start the health monitor background job.
 */
export function startHealthMonitor(): void {
  if (stopMonitorTimer) return;

  // First check 60–90 s after start (let services boot), then every 60 s ±15 %: never in step with the app prober.
  stopMonitorTimer = startJitteredLoop(() => {
    runHealthChecks().catch((err) => {
      console.error('[health-monitor] Periodic check failed:', err);
    });
  }, { periodMs: SERVICE_CHECK_INTERVAL_MS });

  // Memory throttle: its first check (at once) clears the limits a previous run left; then every 15 s.
  const throttle = serverMemoryThrottle();
  void throttle.check();
  throttleTimer = setInterval(() => { void throttle.check(); }, THROTTLE_INTERVAL_MS);

  console.log('[health-monitor] Started — health about every 60s, throttle every 15s');
}

/**
 * Stop the health monitor.
 */
export function stopHealthMonitor(): void {
  stopMonitorTimer?.();
  stopMonitorTimer = null;
  if (throttleTimer) {
    clearInterval(throttleTimer);
    throttleTimer = null;
  }
}
