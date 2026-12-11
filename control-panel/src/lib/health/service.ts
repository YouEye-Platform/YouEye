/**
 * Platform Health Service
 *
 * Queries Incus container state + per-service health endpoints to build
 * a unified health snapshot of the core platform services:
 * Pi-Hole, Caddy, PostgreSQL, and Spine.
 */

import { getInstanceState, execShell, incusDownloadFile } from '@/lib/incus/server';
import { spineClient } from '@/lib/spine/client';
import { selectedRelease } from '@/lib/releases/installed-release';
import { platformCommand } from '@/lib/postgres/platform';
import { caddyAdminAddress } from '@/lib/caddy/client';

export type ServiceStatus = 'running' | 'stopped' | 'error' | 'degraded' | 'unknown';

export interface ServiceHealth {
  name: string;
  slug: string;
  status: ServiceStatus;
  uptime: string;
  version: string;
  lastCheck: string;
  cpu: number;
  /** CPU utilization as a percentage (0-100), or -1 if not available (first poll / Spine) */
  cpuPercent: number;
  memory: number;
  restartable: boolean;
}

// ─── CPU Delta-Sampling State ────────────────────────────────
// Incus reports CPU as cumulative nanoseconds. To get real utilization %,
// we compute (cpu_now - cpu_last) / (wall_now - wall_last) * 100.

interface CpuReading {
  ns: number;
  timestamp: number;
}

// Route bundles and the monitor share state in the same server process.
const healthKey = Symbol.for('youeye.service-health');
interface HealthState {
  readings: Map<string, CpuReading>;
  cache?: { value: ServiceHealth[]; at: number };
  pending?: Promise<ServiceHealth[]>;
}
const processState = globalThis as typeof globalThis & { [healthKey]?: HealthState };
const healthState: HealthState = processState[healthKey] ??= { readings: new Map() };
const lastCpuReadings = healthState.readings;

function computeCpuPercent(container: string, currentNs: number): number {
  const now = Date.now();
  const prev = lastCpuReadings.get(container);
  lastCpuReadings.set(container, { ns: currentNs, timestamp: now });

  if (!prev) {
    // First poll — no baseline yet
    return -1;
  }

  const wallDeltaMs = now - prev.timestamp;
  if (wallDeltaMs <= 0) return -1;

  const cpuDeltaNs = currentNs - prev.ns;
  if (cpuDeltaNs < 0) return -1; // counter reset

  // Convert wall delta to nanoseconds for consistent units
  const wallDeltaNs = wallDeltaMs * 1_000_000;
  const pct = (cpuDeltaNs / wallDeltaNs) * 100;
  return Math.round(pct * 10) / 10; // one decimal place
}

interface IncusContainerState {
  status: string;
  status_code: number;
  cpu?: { usage: number };
  memory?: { usage: number; peak: number };
  processes: number;
}

/** Map container names to display info */
const SERVICE_MAP: ReadonlyArray<{
  name: string;
  slug: string;
  container: string;
  restartable: boolean;
}> = [
  { name: 'Pi-Hole', slug: 'pihole', container: 'youeye-pihole', restartable: true },
  { name: 'Caddy', slug: 'caddy', container: 'youeye-caddy', restartable: true },
  { name: 'PostgreSQL', slug: 'postgres', container: 'youeye-postgres', restartable: true },
  { name: 'YouEye AI', slug: 'pointer', container: 'youeye-pointer', restartable: true },
];

function formatUptime(seconds: number): string {
  if (seconds <= 0) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(' ');
}

async function getContainerHealth(container: string): Promise<{
  status: ServiceStatus;
  cpu: number;
  cpuPercent: number;
  memory: number;
  uptime: string;
}> {
  try {
    const stateRes = await getInstanceState(container);
    const state = stateRes.metadata as IncusContainerState | undefined;
    if (!state || state.status !== 'Running') {
      return { status: 'stopped', cpu: 0, cpuPercent: -1, memory: 0, uptime: '—' };
    }

    // CPU usage from Incus is cumulative nanoseconds — delta-sample for real %
    const cpuUsageNs = state.cpu?.usage ?? 0;
    const cpuPercent = computeCpuPercent(container, cpuUsageNs);

    const memoryBytes = state.memory?.usage ?? 0;
    const memoryMB = Math.round(memoryBytes / 1024 / 1024);

    // Get uptime from /proc/uptime inside the container
    let uptime = '—';
    try {
      const uptimeText = (await incusDownloadFile(container, '/proc/uptime')).toString('utf8');
      const uptimeSec = Number(uptimeText.trim().split(/\s+/)[0]);
      if (Number.isFinite(uptimeSec)) uptime = formatUptime(Math.floor(uptimeSec));
    } catch {
      // Uptime not available
    }

    return {
      status: 'running',
      cpu: cpuUsageNs,
      cpuPercent,
      memory: memoryMB,
      uptime,
    };
  } catch {
    return { status: 'unknown', cpu: 0, cpuPercent: -1, memory: 0, uptime: '—' };
  }
}

async function checkPiholeHealth(container: string): Promise<{ status: ServiceStatus; version: string }> {
  try {
    // Pi-Hole v6 requires authentication for all API endpoints (returns 401).
    // Use 'pihole status' inside the container instead.
    const result = await execShell(container, 'pihole status 2>&1', { timeout: 5000 });
    if (result.exitCode === 0 && result.stdout.includes('FTL is listening')) {
      // Read the installed version without starting another process.
      let version = '';
      try {
        const versions = (await incusDownloadFile(container, '/etc/pihole/versions')).toString('utf8');
        version = versions.match(/^CORE_VERSION=v?([^\s]+)$/m)?.[1] || '';
      } catch {
        // Version not critical
      }
      return { status: 'running', version };
    }
    return { status: 'degraded', version: '' };
  } catch {
    return { status: 'degraded', version: '' };
  }
}

async function checkCaddyHealth(container: string): Promise<ServiceStatus> {
  // FIX-3: Switch from IP-based fetch to exec-based check.
  // Fetching from outside the container via IP was unreliable when CP's
  // fetch() couldn't reach the Caddy admin API from inside youeye-control.
  // Using execShell to run curl inside the Caddy container is always reliable,
  // consistent with how Pi-Hole and PostgreSQL health checks work.
  // The admin API listens only on Caddy's static incusbr0 address, not localhost.
  let adminAddress: string;
  try {
    adminAddress = await caddyAdminAddress();
  } catch {
    return 'degraded';
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await execShell(
        container,
        `curl -s -o /dev/null -w "%{http_code}" http://${adminAddress}/config/`,
        { timeout: 5000 }
      );
      const code = result.stdout?.trim().replace(/'/g, '');
      if (code === '200') return 'running';
    } catch {
      // exec failed — try again
    }
    if (attempt === 0) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  return 'degraded';
}

async function checkPostgresHealth(): Promise<{ status: ServiceStatus; version: string }> {
  try {
    const version = await platformCommand('SHOW server_version');
    return { status: 'running', version };
  } catch {
    return { status: 'degraded', version: '' };
  }
}

/**
 * YouEye AI's readiness over its management port, from here: its image has no shell and no curl, so nothing is run
 * inside it (the same probe as lifecycle.ts waitForPointer).
 */
async function checkPointerHealth(): Promise<{ status: ServiceStatus; version: string }> {
  try {
    const { POINTER_MANAGEMENT_BASE } = await import('@/lib/pointer/client');
    const response = await fetch(`${POINTER_MANAGEMENT_BASE}/readyz`, { signal: AbortSignal.timeout(5_000), cache: 'no-store' });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'degraded', version: '' };
    }
    const body = await response.json() as { status?: string; build?: { version?: string } };
    // The installed release's version; Pointer's own (baked) version only when no release is recorded.
    const { installedPointerVersion } = await import('@/lib/pointer/release-metadata');
    return {
      status: body.status === 'ready' || body.status === 'ok'
        ? 'running'
        : body.status === 'degraded' ? 'degraded' : 'error',
      version: await installedPointerVersion() || body.build?.version || '',
    };
  } catch {
    return { status: 'degraded', version: '' };
  }
}

async function checkSpineHealth(): Promise<ServiceHealth> {
  // BUG-024: Retry Spine health check to reduce transient false positives
  // caused by socket connection timing or brief Spine restarts.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const [health, version] = await Promise.all([
        spineClient.health(),
        spineClient.version(),
      ]);
      return {
        name: 'Spine',
        slug: 'spine',
        status: health.status === 'ok' ? 'running' : 'degraded',
        uptime: '—',
        // The installed release's version, never the build name baked into Spine.
        version: version.release || selectedRelease()?.version || version.version || '',
        lastCheck: new Date().toISOString(),
        cpu: 0,
        cpuPercent: -2, // -2 = N/A (Spine is a host process, not a container)
        memory: 0,
        restartable: false, // Spine self-manages
      };
    } catch {
      if (attempt === 0) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
  return {
    name: 'Spine',
    slug: 'spine',
    status: 'error',
    uptime: '—',
    version: '',
    lastCheck: new Date().toISOString(),
    cpu: 0,
    cpuPercent: -2,
    memory: 0,
    restartable: false,
  };
}

/** How long Health waits for YouEye ID's answer (a ping through its internal API to its database). */
const IDENTITY_HEALTH_TIMEOUT_MS = 10_000;

/**
 * YouEye ID, in youeye-id. Not restartable from here: Spine makes and starts its container. Its issue is
 * `service.id.down`.
 */
async function checkIdentityHealth(): Promise<ServiceHealth> {
  const answers = await import('@/lib/identity/ping')
    .then(({ identityAnswersWithin }) => identityAnswersWithin(IDENTITY_HEALTH_TIMEOUT_MS), () => false);
  return {
    name: 'YouEye ID',
    slug: 'id',
    status: answers ? 'running' : 'error',
    uptime: '—',
    version: '',
    lastCheck: new Date().toISOString(),
    cpu: 0,
    cpuPercent: -2,
    memory: 0,
    restartable: false,
  };
}

/**
 * Get health status for all platform services
 */
async function collectServicesHealth(): Promise<ServiceHealth[]> {
  const now = new Date().toISOString();

  // Check all container services in parallel
  const containerResults = await Promise.all(
    SERVICE_MAP.map(async (svc) => {
      const containerHealth = await getContainerHealth(svc.container);

      let appStatus = containerHealth.status;
      let version = '';

      // If container is running, check the service-level health
      if (containerHealth.status === 'running') {
        switch (svc.slug) {
          case 'caddy': {
            // FIX-3: Exec-based check inside the Caddy container (no IP fetch needed)
            appStatus = await checkCaddyHealth(svc.container);
            break;
          }
          case 'pihole': {
            // BUG-019: Pi-Hole v6 requires auth for all API endpoints.
            // Use exec-based 'pihole status' inside container instead.
            const ph = await checkPiholeHealth(svc.container);
            appStatus = ph.status;
            version = ph.version;
            break;
          }
          case 'postgres': {
            // Check the real platform connection without a container exec.
            const pg = await checkPostgresHealth();
            appStatus = pg.status;
            version = pg.version;
            break;
          }
          case 'pointer': {
            const pointer = await checkPointerHealth();
            appStatus = pointer.status;
            version = pointer.version;
            break;
          }
        }
      }

      const health: ServiceHealth = {
        name: svc.name,
        slug: svc.slug,
        status: appStatus,
        uptime: containerHealth.uptime,
        version,
        lastCheck: now,
        cpu: containerHealth.cpu,
        cpuPercent: containerHealth.cpuPercent,
        memory: containerHealth.memory,
        restartable: svc.restartable,
      };
      return health;
    })
  );

  // Check Spine (not a container) and YouEye ID (through its API)
  const [spineHealth, identityHealth] = await Promise.all([checkSpineHealth(), checkIdentityHealth()]);

  return [...containerResults, spineHealth, identityHealth];
}

// Share one observation between dashboard clients and the background monitor.
// The 15s display cache does not change admission leases or the watchdog cadence.
export function getAllServicesHealth(): Promise<ServiceHealth[]> {
  if (healthState.pending) return healthState.pending;
  if (healthState.cache && Date.now() - healthState.cache.at < 15_000) return Promise.resolve(healthState.cache.value);
  healthState.pending = collectServicesHealth().then(value => {
    healthState.cache = { value, at: Date.now() };
    return value;
  }).finally(() => { healthState.pending = undefined; });
  return healthState.pending;
}
