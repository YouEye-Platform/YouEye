/**
 * Health Checker — Background periodic health monitoring for installed apps.
 *
 * Probes each installed app about every 30 seconds (jittered, so it never runs in step with the
 * health monitor) and publishes the result, to the drawer too when it changed. Probes only read; restarts go to the
 * app reconcile queue.
 */

import { APP_PROBER_DEFAULT_PERIOD_MS, getAppProbeResults, lastListedStart, probeInstalledApps, resetHealthyBackoff } from './app-prober';
import { reconcileApps } from './reconciler';
import { startJitteredLoop } from '@/lib/health/jittered-timer';
import { observeUIStart, pushProbeStatusToUI } from '@/lib/ui/app-status';

/** Whether a check is currently running */
let isChecking = false;

/** Timestamp of the last completed check */
let lastCheckedAt: string | null = null;

/** Last check results */
const lastResults: Map<string, 'healthy' | 'unhealthy' | 'unknown'> = new Map();

const CHECK_INTERVAL_MS = APP_PROBER_DEFAULT_PERIOD_MS;

/**
 * Between the two halves of a periodic check: the apps' health, then their networks and records. Each is a burst of
 * work that grows with the running apps; one right after the other took over half a core for a second.
 */
const BETWEEN_HALVES_MS = 2_000;

// ─── Public API ───────────────────────────────────────────────

export function getHealthStatus(appId: string): 'healthy' | 'unhealthy' | 'unknown' {
  return lastResults.get(appId) || 'unknown';
}

export function getAllHealthStatuses(): Record<string, 'healthy' | 'unhealthy' | 'unknown'> {
  return Object.fromEntries(lastResults);
}

export function getLastHealthCheckAt(): string | null {
  return lastCheckedAt;
}

export function getAppProbeStatus() {
  return getAppProbeResults();
}

export function isHealthCheckInProgress(): boolean {
  return isChecking;
}

/**
 * Run a full health check across all installed apps. The periodic check leaves a moment between its two halves
 * (`periodic`); one that somebody asked for does not.
 */
export async function refreshHealthCheck(options: { periodic?: boolean } = {}): Promise<void> {
  if (isChecking) return;

  isChecking = true;
  let probeResults: Awaited<ReturnType<typeof probeInstalledApps>> = [];
  try {
    probeResults = await probeInstalledApps();
    for (const result of probeResults) {
      const status = result.state === 'running'
        ? 'healthy'
        : result.state === 'unhealthy' || result.state === 'crash-looping'
          ? 'unhealthy'
          : 'unknown';
      lastResults.set(result.appId, status);
    }
    await resetHealthyBackoff();
    if (options.periodic) await new Promise((resolve) => { setTimeout(resolve, BETWEEN_HALVES_MS); });
    await reconcileApps();

    lastCheckedAt = new Date().toISOString();
  } catch (err) {
    console.error('[health-checker] Check failed:', err);
  } finally {
    // The drawer shows what the UI was told: without this a crash-looping app stayed "running" until a power action.
    // After the restarts, never ahead of them, and all at once: each push gives up after its own short timeout, so
    // a slow dashboard costs one check a few seconds, not a wait per app.
    await pushProbeStatuses(probeResults);
    isChecking = false;
  }
}

async function pushProbeStatuses(probeResults: Array<{ appId: string; state: string }>): Promise<void> {
  // Only a change is sent; a dashboard that restarted since the last round gets every status again.
  observeUIStart(lastListedStart('youeye-ui'));
  await Promise.all(probeResults.map((result) => pushProbeStatusToUI(result.appId, result.state).catch((err) => {
    console.warn(`[health-checker] UI status push failed for ${result.appId}:`, err);
  })));
}

// ─── Background Timer ─────────────────────────────────────────

let stopBackgroundTimer: (() => void) | null = null;

export function startHealthChecker(): void {
  if (stopBackgroundTimer) return;

  // First check 60–90 s after start (after version-checker at 45s), then every 30 s ±15 %.
  stopBackgroundTimer = startJitteredLoop(() => {
    refreshHealthCheck({ periodic: true }).catch((err) => {
      console.error('[health-checker] Periodic check failed:', err);
    });
  }, { periodMs: CHECK_INTERVAL_MS });
}

export function stopHealthChecker(): void {
  stopBackgroundTimer?.();
  stopBackgroundTimer = null;
}

// NO module-import auto-start. instrumentation.ts is the single owner of
// background-job startup (see version-checker.ts for the youeye-id race
// this pattern caused).
