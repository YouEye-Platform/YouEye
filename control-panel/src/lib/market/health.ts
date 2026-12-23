/**
 * Health check utilities for market app containers.
 * Waits for containers to become responsive after deployment.
 */

import { connect } from 'node:net';
import { getContainerIP } from '../infrastructure/oci-deployer';
import type { HealthCheckSpec } from './types';

/**
 * Wait for an app to respond on its HTTP port.
 * Accepts 2xx, 3xx, 401, 403 as healthy. Rejects 5xx as unhealthy.
 */
export async function waitForAppHealth(
  containerName: string,
  port: number,
  path = '/',
  timeoutMs = 120_000,
  /** Checked before every probe: true ends the wait at once with false (the caller has to let go of the app). */
  giveUp?: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  // Give the container a few seconds to start
  await new Promise((r) => setTimeout(r, 3000));

  while (Date.now() < deadline) {
    if (giveUp?.()) return false;
    const ip = await getContainerIP(containerName);
    if (ip) {
      try {
        const resp = await fetch(`http://${ip}:${port}${path}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(3000),
        });
        // Only the status counts: the body is let go at once. Left unread, each probe kept its connection with a
        // paused body, and when the app stopped (an update rolling back) Node's HTTP client hit an internal assertion
        // (`assert(!this.paused)`, an uncaught exception in the Control Panel).
        await resp.body?.cancel().catch(() => undefined);
        if ((resp.status >= 200 && resp.status < 400) || resp.status === 401 || resp.status === 403) return true;
      } catch {
        // Not ready yet
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }

  return false;
}

/**
 * Wait for PostgreSQL to accept connections inside a container.
 */
export async function waitForPostgresHealth(
  containerName: string,
  user = 'postgres',
  timeoutMs = 60_000,
  /** Checked before every probe: true ends the wait at once with false (the caller has to let go of the app). */
  giveUp?: () => boolean,
): Promise<boolean> {
  if (!/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/.test(user)) {
    throw new Error(`Invalid PostgreSQL health-check user: ${user}`);
  }

  const { execCommand } = await import('../incus/server');
  const deadline = Date.now() + timeoutMs;
  let lastFailure = 'PostgreSQL did not accept the probe';

  while (Date.now() < deadline) {
    if (giveUp?.()) return false;
    for (const executable of ['/usr/local/bin/pg_isready', '/usr/bin/pg_isready']) {
      try {
        const result = await execCommand(containerName, [executable, '-U', user], {
          timeout: 5000,
        });
        if (result.exitCode === 0) return true;
        lastFailure = `${executable} exited with status ${result.exitCode}`;
        if (result.exitCode !== 127) break;
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : 'PostgreSQL probe failed';
        // Try the fallback path, then wait for PostgreSQL to become ready.
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }

  console.warn(`[market] PostgreSQL health probe timed out for ${containerName}: ${lastFailure}`);
  return false;
}

/**
 * Wait for an app with no web page to accept a TCP connection on `port` (manifest `health.tcp`, or its first TCP
 * port). The connection is closed at once; nothing is sent.
 */
export async function waitForTcpHealth(
  containerName: string,
  port: number,
  timeoutMs = 120_000,
  giveUp?: () => boolean,
  deps: { address?: (containerName: string) => Promise<string | null>; firstWait?: number; interval?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const address = deps.address ?? getContainerIP;
  await new Promise((r) => setTimeout(r, deps.firstWait ?? 3000));
  while (Date.now() < deadline) {
    if (giveUp?.()) return false;
    const ip = await address(containerName).catch(() => null);
    if (ip && await tcpAccepts(ip, port, 3000)) return true;
    await new Promise((r) => setTimeout(r, deps.interval ?? 2000));
  }
  return false;
}

/** True when `host:port` accepts a TCP connection within `timeoutMs`. */
export function tcpAccepts(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** One try of a command health check: at most 10 s. */
export const COMMAND_PROBE_TIMEOUT_MS = 10_000;

/**
 * Wait for a command health check (manifest `health.command`): the argv runs in the container (found through the
 * image's PATH, `execInImagePath`) until it exits 0, a try every 2 s, each at most 10 s, until `timeoutMs`. Only when a
 * container starts (install, update, rollback, restore): the prober never runs it at rest.
 */
export async function waitForCommandHealth(
  containerName: string,
  command: string[],
  timeoutMs = 120_000,
  giveUp?: () => boolean,
  deps: {
    exec?: (containerName: string, command: string[], options: { timeout: number }) => Promise<{ exitCode: number }>;
    firstWait?: number;
    interval?: number;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const deadline = now() + timeoutMs;
  const exec = deps.exec ?? (async (name: string, argv: string[], options: { timeout: number }) =>
    (await import('../incus/server')).execInImagePath(name, argv, options));
  let lastFailure = 'the command did not run';
  await new Promise((r) => setTimeout(r, deps.firstWait ?? 1000));
  while (now() < deadline) {
    if (giveUp?.()) return false;
    try {
      const result = await exec(containerName, command, { timeout: COMMAND_PROBE_TIMEOUT_MS });
      if (result.exitCode === 0) return true;
      lastFailure = `it exited with status ${result.exitCode}`;
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : 'the command failed';
    }
    await new Promise((r) => setTimeout(r, deps.interval ?? 2000));
  }
  console.warn(`[market] Health command ${command[0]} of ${containerName} timed out: ${lastFailure}`);
  return false;
}

/**
 * Wait for a container's health check, whatever its kind: an HTTP path on `httpPort`, a TCP connect,
 * `pg_isready`, or a command.
 */
export function waitForHealthCheck(
  containerName: string,
  check: HealthCheckSpec,
  httpPort: number | undefined,
  giveUp?: () => boolean,
): Promise<boolean> {
  if (check.type === 'postgres') return waitForPostgresHealth(containerName, check.user, check.timeout, giveUp);
  if (check.type === 'tcp') return waitForTcpHealth(containerName, check.port, check.timeout, giveUp);
  if (check.type === 'command') return waitForCommandHealth(containerName, check.command, check.timeout, giveUp);
  return waitForAppHealth(containerName, httpPort || 80, check.path, check.timeout, giveUp);
}
