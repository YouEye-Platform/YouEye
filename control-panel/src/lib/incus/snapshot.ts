/**
 * Shared Incus Snapshot & Container Operations
 *
 * Reusable helpers for snapshot-based update workflows across OCI and LXD updaters.
 * All operations go through the Incus REST API via unix socket.
 */

import { incusRequest, execShell, forgetExecPath } from './server';
import { stopConnectionDhcpClients } from './app-network-caddy-nic';
import { retryImageFetch } from '../infrastructure/image-fetch-retry';

// ─── Operation Helpers ───────────────────────────────────────────────────────

export async function waitForOperation(operationPath: string, timeoutSeconds = 300): Promise<void> {
  const waitPath = `${operationPath}/wait?timeout=${timeoutSeconds}`;
  const resp = await incusRequest<Record<string, unknown>>('GET', waitPath, undefined, {
    timeout: (timeoutSeconds + 30) * 1000,
  });
  const meta = resp.metadata as Record<string, unknown> | undefined;
  if (!meta) return;
  if ((meta.status as string) === 'Failure') {
    throw new Error(`Operation failed: ${(meta.err as string) || 'unknown'}`);
  }
}

// ─── Container State ─────────────────────────────────────────────────────────

export async function containerState(name: string): Promise<string> {
  try {
    const resp = await incusRequest<Record<string, unknown>>('GET', `/1.0/instances/${name}/state`);
    return ((resp.metadata as Record<string, unknown>)?.status as string) ?? 'Unknown';
  } catch {
    return 'Unknown';
  }
}

export class ContainerStopTimeoutError extends Error {
  constructor(readonly container: string, readonly timeoutSec: number) {
    super(`Container ${container} did not stop within ${timeoutSec} s`);
    this.name = 'ContainerStopTimeoutError';
  }
}

/** How long a clean stop may take. A database writes its last checkpoint, so it gets longer. */
export function stopTimeoutSec(role?: string): number {
  return role === 'database' ? 120 : 60;
}

/**
 * Clean stop: asks the container to shut down and waits for it. Never kills: a container that is still running
 * after the timeout throws ContainerStopTimeoutError.
 *
 * Only the timeout is a timeout. A stop that Incus refuses or fails early (another operation on the instance, a
 * dropped connection) leaves the container Running long before the time is up, and it may never have been told to
 * shut down. The container keeps its full time to stop: its state is polled until then and the clean stop is asked
 * again every STOP_RETRY_MS, with the time that is left, so callers that force or give up after a timeout never do
 * so at once and never kill a container that was not asked first.
 */
export async function stopContainer(name: string, options: { timeoutSec?: number } = {}): Promise<void> {
  if ((await containerState(name)) !== 'Running') return;
  await endConnectionDhcpClients(name);
  const timeoutSec = options.timeoutSec ?? stopTimeoutSec();
  const deadline = Date.now() + timeoutSec * 1000;
  /** undefined: Incus took the stop (and it stopped, or its time passed). Otherwise why it did not. */
  const ask = async (seconds: number): Promise<unknown> => {
    try {
      const resp = await incusRequest<Record<string, unknown>>(
        'PUT', `/1.0/instances/${name}/state`,
        { action: 'stop', force: false, timeout: seconds },
        { timeout: (seconds + 30) * 1000 },
      );
      if (resp.type === 'error') throw new Error(`Container ${name} could not be stopped: ${resp.error || resp.status || 'Incus refused the stop'}`);
      if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, seconds + 30);
      return undefined;
    } catch (error) {
      // Incus fails the operation when the timeout passes; the state read below decides.
      return error ?? new Error(`Container ${name} could not be stopped`);
    }
  };
  let refusal = await ask(timeoutSec);
  let failure = refusal;
  let askedAt = Date.now();
  let state = await containerState(name);
  while (state === 'Running' && Date.now() < deadline) {
    if (refusal !== undefined && Date.now() - askedAt >= STOP_RETRY_MS) {
      refusal = await ask(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
      failure = refusal ?? failure;
      askedAt = Date.now();
    } else {
      await new Promise(resolve => setTimeout(resolve, Math.min(STOP_POLL_MS, Math.max(deadline - Date.now(), 1))));
    }
    state = await containerState(name);
  }
  if (state === 'Stopped') return;
  if (state === 'Running') {
    if (failure) console.warn(`[incus] ${name} is still running ${timeoutSec} s after a stop that failed:`, failure);
    throw new ContainerStopTimeoutError(name, timeoutSec);
  }
  throw failure instanceof Error ? failure : new Error(`Container ${name} is ${state} after stop`);
}

/**
 * A running container's hot-plugged connection NICs have DHCP clients that no stop ends: they are ended first, or a
 * clean stop of an app connected while it ran times out (`stopConnectionDhcpClients`). Never throws.
 */
export function endConnectionDhcpClients(name: string): Promise<void> {
  return stopConnectionDhcpClients(name, { incusRequest, execShell });
}

const STOP_POLL_MS = 1000;
/** A stop that Incus did not take is asked again this often while the container still runs. */
const STOP_RETRY_MS = 5000;

/**
 * Kill. Only for a container that is deleted or replaced right after, or after a clean stop timed out. A kill is never
 * held up by a connection NIC's DHCP client, so none is ended first: after a timed-out clean stop that would only
 * delay the kill.
 */
export async function forceStopContainer(name: string): Promise<void> {
  if ((await containerState(name)) !== 'Running') return;
  const resp = await incusRequest<Record<string, unknown>>(
    'PUT', `/1.0/instances/${name}/state`,
    { action: 'stop', force: true, timeout: 30 }
  );
  if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 60);
}

/**
 * A stop that must succeed (the owner's stop, uninstall, restore): clean first, forced after the timeout, with a
 * logged warning.
 */
export async function stopContainerOrForce(name: string, options: { timeoutSec?: number } = {}): Promise<void> {
  try {
    await stopContainer(name, options);
  } catch (error) {
    if (!(error instanceof ContainerStopTimeoutError)) throw error;
    console.warn(`[incus] ${name} did not stop cleanly within ${error.timeoutSec} s; forcing it to stop`);
    await forceStopContainer(name);
  }
}

/**
 * Restart a running container: a clean stop (forced after the timeout, logged, as `stopContainerOrForce`), then a
 * start. A container that is not running is left alone and the restart fails, as an Incus restart does.
 */
export async function restartContainer(name: string, options: { timeoutSec?: number } = {}): Promise<void> {
  const state = await containerState(name);
  if (state !== 'Running') throw new Error(`Container ${name} could not restart: it is ${state}`);
  await stopContainerOrForce(name, options);
  const resp = await incusRequest<Record<string, unknown>>('PUT', `/1.0/instances/${name}/state`, { action: 'start' });
  if (resp.type === 'error') throw new Error(`Container ${name} could not start after its stop: ${resp.error || resp.status}`);
  if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 60);
}

export async function startContainer(name: string): Promise<void> {
  const resp = await incusRequest<Record<string, unknown>>(
    'PUT', `/1.0/instances/${name}/state`,
    { action: 'start' }
  );
  if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 60);
}

export async function waitForRunning(name: string, maxWait = 30): Promise<void> {
  for (let i = 0; i < maxWait; i++) {
    const state = await containerState(name);
    if (state === 'Running') return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Container ${name} did not reach Running state within ${maxWait}s`);
}

/**
 * Wait until Incus can run a command inside a container that has just started: right after Incus reports it Running,
 * an exec can still fail while its transport into the new container comes up (587a5e2d). Bounded; fails closed.
 *
 * An image without a shell (a static binary: Garage, many Go/Rust services) answers the probe with 127 (`sh` not
 * found) or 126 (not executable). That exec reached the container, so the transport is ready; there is just no shell
 * to run anything in. `shell: false` tells callers to use host-side checks instead. `execShell` looks `sh` up
 * through the image's PATH and then the standard directories, so an image whose PATH lacks /bin, or that keeps `sh`
 * outside /bin (Nix), still counts as having a shell.
 */
export async function waitForContainerExec(name: string, maxWait = 30): Promise<{ shell: boolean }> {
  for (let i = 0; i < maxWait; i++) {
    try {
      const result = await execShell(name, 'echo ready', { timeout: 5000 });
      if (result.stdout.trim() === 'ready') return { shell: true };
      if (result.exitCode === 127 || result.exitCode === 126) return { shell: false };
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Container ${name} did not become exec-ready within ${maxWait}s`);
}

// ─── Snapshot Operations ─────────────────────────────────────────────────────

export async function createSnapshot(name: string, snapshotName: string): Promise<void> {
  // Delete existing snapshot with the same name (ignore errors)
  try {
    await incusRequest('DELETE', `/1.0/instances/${name}/snapshots/${snapshotName}`);
    await new Promise((r) => setTimeout(r, 1000));
  } catch {
    // fine — snapshot didn't exist
  }

  const resp = await incusRequest<Record<string, unknown>>(
    'POST', `/1.0/instances/${name}/snapshots`,
    { name: snapshotName, stateful: false }
  );
  if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 120);
}

export async function restoreSnapshot(name: string, snapshotName: string): Promise<void> {
  const resp = await incusRequest<Record<string, unknown>>(
    'PUT', `/1.0/instances/${name}`,
    { restore: snapshotName }
  );
  if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 300);
}

export async function deleteSnapshot(name: string, snapshotName: string): Promise<void> {
  try {
    const resp = await incusRequest<Record<string, unknown>>(
      'DELETE', `/1.0/instances/${name}/snapshots/${snapshotName}`
    );
    if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 60);
  } catch {
    // non-critical
  }
}

// ─── OCI Container Operations ────────────────────────────────────────────────

/**
 * Parse an OCI image reference into Incus source format.
 * Examples:
 *   "caddy" → { server: "https://docker.io", alias: "library/caddy" }
 *   "ghcr.io/foo/bar:v1" → { server: "https://ghcr.io", alias: "foo/bar:v1" }
 */
export function parseOCIImage(image: string): { server: string; protocol: string; alias: string } {
  const parts = image.split('/');
  if (parts.length === 1) {
    return { server: 'https://docker.io', protocol: 'oci', alias: `library/${image}` };
  }
  const serverPart = parts[0];
  const alias = parts.slice(1).join('/');
  return { server: `https://${serverPart}`, protocol: 'oci', alias };
}

/**
 * Convert the OCI identity persisted by Incus into a pullable image reference.
 * `image.id` is the exact alias/tag used for the running rootfs, while
 * `image.description` preserves its registry. `volatile.base_image` cannot be
 * used for rollback because cached OCI image records can be garbage-collected.
 */
export function resolveOCIImageReference(
  imageId: unknown,
  description: unknown,
): string | null {
  if (typeof imageId !== 'string' || imageId.length === 0) return null;
  if (typeof description !== 'string' || !description.endsWith(' (OCI)')) return null;

  const describedImage = description.slice(0, -' (OCI)'.length);
  const slash = describedImage.indexOf('/');
  if (slash <= 0) return null;
  const registry = describedImage.slice(0, slash);
  if (!registry.includes('.') && registry !== 'localhost') return null;

  const firstPart = imageId.split('/')[0];
  if (firstPart.includes('.') || firstPart.includes(':') || firstPart === 'localhost') {
    return imageId;
  }
  return `${registry}/${imageId}`;
}

export async function getContainerOCIImageReference(name: string): Promise<string | null> {
  try {
    const resp = await incusRequest<Record<string, unknown>>('GET', `/1.0/instances/${name}`);
    const meta = resp.metadata as Record<string, unknown> | undefined;
    const cfg = meta?.config as Record<string, unknown> | undefined;
    if (cfg?.['image.type'] !== 'oci') return null;
    return resolveOCIImageReference(cfg['image.id'], cfg['image.description']);
  } catch {
    return null;
  }
}

export function buildOCIRebuildRequest(image: string) {
  const source = parseOCIImage(image);
  return {
    source: {
      type: 'image',
      mode: 'pull',
      ...source,
    },
  };
}

/**
 * Rebuild an existing container with a new OCI image.
 * Uses Incus 6.x rebuild API — preserves volumes and config.
 * IMPORTANT: Snapshots must be deleted before rebuild (Incus requirement).
 */
export async function rebuildContainer(name: string, image: string): Promise<void> {
  // Rebuilding from an image is repeatable, so brief DNS/registry failures are retried.
  await retryImageFetch(async () => {
    const resp = await incusRequest<Record<string, unknown>>(
      'POST', `/1.0/instances/${name}/rebuild`,
      buildOCIRebuildRequest(image),
      { timeout: 660_000 } // 11 min for image download
    );

    if (resp.error && resp.error !== '') throw new Error(`Rebuild failed: ${resp.error}`);
    if (resp.type === 'async' && resp.operation) await waitForOperation(resp.operation, 600);
  }, { label: `Image fetch for rebuilding ${name}` });
  // The new image may keep its tools elsewhere: what an exec read during the rebuild is not kept.
  forgetExecPath(name);
}

function assertInstanceOperation(
  response: Awaited<ReturnType<typeof incusRequest>>,
  operation: string,
): void {
  if (response.type === 'error' || response.status_code >= 400 || response.error) {
    throw new Error(`${operation} failed: ${response.error || response.status || response.status_code}`);
  }
}

async function instanceExistsStrict(name: string): Promise<boolean> {
  const response = await incusRequest<Record<string, unknown>>('GET', `/1.0/instances/${name}`);
  if (response.status_code === 404 || response.error_code === 404) return false;
  assertInstanceOperation(response, `Observe instance ${name}`);
  return true;
}

export function buildRollbackCopyRequest(sourceName: string, backupName: string) {
  return {
    name: backupName,
    instance_only: true,
    source: { type: 'copy', source: sourceName },
  };
}

export function buildRollbackRenameRequest(canonicalName: string) {
  return { name: canonicalName };
}

/** A stopped, independent rootfs copy that survives rebuilding the source. */
export async function createRollbackInstanceBackup(sourceName: string, backupName: string): Promise<void> {
  if (!/^ye-rollback-[a-f0-9]{12}-\d+$/.test(backupName)) {
    throw new Error('Invalid rollback instance backup name');
  }
  if ((await containerState(sourceName)) === 'Running') {
    throw new Error(`Rollback backup source ${sourceName} must be stopped`);
  }
  const response = await incusRequest<Record<string, unknown>>(
    'POST',
    '/1.0/instances',
    buildRollbackCopyRequest(sourceName, backupName),
    { timeout: 660_000 },
  );
  assertInstanceOperation(response, `Copy ${sourceName} to rollback instance ${backupName}`);
  if (response.type === 'async' && response.operation) await waitForOperation(response.operation, 600);

  const observed = await incusRequest<Record<string, unknown>>('GET', `/1.0/instances/${backupName}`);
  assertInstanceOperation(observed, `Verify rollback instance ${backupName}`);
  if ((await containerState(backupName)) !== 'Stopped') {
    throw new Error(`Rollback instance ${backupName} did not verify as Stopped`);
  }
}

export async function deleteInstance(name: string): Promise<void> {
  if (!(await instanceExistsStrict(name))) return;
  const state = await containerState(name);
  if (state === 'Unknown') throw new Error(`Cannot determine state for existing instance ${name}`);
  // Forced: the instance is deleted right after.
  if (state === 'Running') await forceStopContainer(name);
  const response = await incusRequest<Record<string, unknown>>(
    'DELETE',
    `/1.0/instances/${name}`,
    undefined,
    { timeout: 330_000 },
  );
  assertInstanceOperation(response, `Delete instance ${name}`);
  if (response.type === 'async' && response.operation) await waitForOperation(response.operation, 300);
  if (await instanceExistsStrict(name)) {
    throw new Error(`Instance ${name} remains after deletion`);
  }
}

/**
 * Replace a failed canonical instance by renaming its verified independent
 * rollback copy. The backup remains intact unless canonical deletion succeeds.
 */
export async function restoreRollbackInstanceBackup(
  canonicalName: string,
  backupName: string,
): Promise<void> {
  if (!(await instanceExistsStrict(backupName))) {
    throw new Error(`Rollback instance ${backupName} is missing`);
  }
  await deleteInstance(canonicalName);
  const response = await incusRequest<Record<string, unknown>>(
    'POST',
    `/1.0/instances/${backupName}`,
    buildRollbackRenameRequest(canonicalName),
    { timeout: 330_000 },
  );
  assertInstanceOperation(response, `Restore ${canonicalName} from ${backupName}`);
  if (response.type === 'async' && response.operation) await waitForOperation(response.operation, 300);
  if (!(await instanceExistsStrict(canonicalName))) {
    throw new Error(`Restored instance ${canonicalName} is missing after rename`);
  }
}

// ─── LXD Service Helpers ─────────────────────────────────────────────────────

/**
 * Read the real WorkingDirectory from a systemd unit inside a container.
 * Uses `systemctl show` which handles drop-in overrides correctly.
 */
export async function getServiceWorkingDir(
  containerName: string,
  serviceName: string,
  fallbackDir: string
): Promise<string> {
  try {
    const result = await execShell(
      containerName,
      `systemctl show ${serviceName} -p WorkingDirectory --value`,
      { timeout: 10_000 }
    );
    const resolved = result.stdout?.trim();
    if (resolved && resolved !== '' && resolved !== '(null)') {
      return resolved;
    }
  } catch {
    // systemctl show failed — fall back to configured dir
  }
  return fallbackDir;
}

/**
 * Run apt update + upgrade inside an LXD container.
 * Non-interactive to prevent dpkg prompts blocking.
 */
export async function upgradeContainerOS(containerName: string): Promise<void> {
  await execShell(
    containerName,
    'apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y -q --no-install-recommends',
    { timeout: 300_000 } // 5 min for slow mirrors
  );
}

/**
 * Health check via curl inside a container.
 * Accepts 200, 401 (auth-gated but running), 302 (redirect, app running).
 */
export async function healthCheckViaExec(
  containerName: string,
  port: number,
  endpoint: string,
  maxAttempts: number
): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const result = await execShell(
        containerName,
        `curl -s -o /dev/null -w '%{http_code}' http://localhost:${port}${endpoint}`,
        { timeout: 10_000 }
      );
      const code = result.stdout.trim().replace(/'/g, '');
      if (code === '200' || code === '401' || code === '302') return;
    } catch { /* not ready yet */ }
  }
  throw new Error(`Health check failed after ${maxAttempts} attempts on port ${port}${endpoint}`);
}
