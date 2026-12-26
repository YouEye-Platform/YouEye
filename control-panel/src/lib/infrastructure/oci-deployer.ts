/**
 * OCI container deployment via Incus REST API.
 * Ported from Spine's internal/app/deploy.go → DeployOCIApp().
 */

import { incusRequest } from '../incus/server';
import { waitForIncusOperation } from '../incus/operations';
import { restartContainer, stopTimeoutSec } from '../incus/snapshot';
import { applyStaticIP } from '../incus/static-ips';
import type { OCIManifest } from './types';
import { ownershipConfig, type InstanceOwner } from '../market/instance-ownership';
import { retryImageFetch } from './image-fetch-retry';
import { EarlierOperationError, imageOrCreate, inDeployPhase, markDeployPhase } from './deploy-error';
import { AUTOSTART_PRIORITY_KEY, autostartPriorityConfig, platformAutostartPriority } from '../apps/autostart-order';
import { autorestartConfig } from '../incus/platform-autorestart';

/**
 * Parse an OCI image reference into server URL and alias.
 * "docker.io/library/caddy"            → { server: "https://docker.io", alias: "library/caddy" }
 * "ghcr.io/example/app:1.0"             → { server: "https://ghcr.io", alias: "example/app:1.0" }
 */
export function parseOCIImage(image: string): { server: string; alias: string } {
  const firstSlash = image.indexOf('/');
  if (firstSlash === -1) {
    return { server: 'https://docker.io', alias: 'library/' + image };
  }
  const serverPart = image.substring(0, firstSlash);
  const alias = image.substring(firstSlash + 1);
  return { server: `https://${serverPart}`, alias };
}

/** Check if an Incus container exists. */
export async function containerExists(name: string): Promise<boolean> {
  try {
    const resp = await incusRequest('GET', `/1.0/instances/${name}`);
    if (resp.status_code === 200) return true;
    if (resp.error && resp.error.includes('not found')) return false;
    return !!resp.metadata;
  } catch {
    return false;
  }
}

/**
 * Whether an Incus container exists, for a choice that must not take an Incus error for "gone" (containerExists
 * answers false then): true or false when Incus says so, else it throws.
 */
export async function containerPresent(name: string): Promise<boolean> {
  const resp = await incusRequest('GET', `/1.0/instances/${name}`);
  if (resp.status_code === 200) return true;
  // Only Incus's own 404 is "not there": another error that says "not found" (a storage pool's) is no answer.
  if ((resp as { error_code?: number }).error_code === 404) return false;
  throw new Error(`Incus did not say whether ${name} exists${resp.error ? `: ${resp.error}` : ''}`);
}

/**
 * Stop and delete a platform system container before it is recreated, and wait until it is really gone. Incus
 * reports errors in the response instead of throwing; ignoring them (a stop that hadn't finished, an operation still
 * running after a hard reset) made the recreate fail with "already exists" on every retry.
 */
export async function removePlatformInstance(name: string, attempts = 3): Promise<void> {
  let lastError = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      // Forced: the instance is deleted right after.
      const stop = await incusRequest('PUT', `/1.0/instances/${name}/state`, { action: 'stop', force: true, timeout: 30 });
      if (stop.type === 'async' && stop.operation) await waitForIncusOperation(stop.operation, 40, `Stopping ${name}`);
    } catch { /* may already be stopped */ }
    const deleted = await incusRequest('DELETE', `/1.0/instances/${name}`);
    if (deleted.error && !deleted.error.includes('not found')) {
      lastError = deleted.error;
    } else if (deleted.type === 'async' && deleted.operation) {
      try {
        await waitForIncusOperation(deleted.operation, 60, `Deleting ${name}`);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    for (let i = 0; i < 30; i++) {
      if (!(await containerExists(name))) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw new Error(`The old ${name} container could not be removed${lastError ? `: ${lastError}` : ''}`);
}

/**
 * Select devices added after the base OCI manifest was deployed.
 *
 * Per-app NAT doorways live on the system container they connect to (`app-*`),
 * while Caddy joins app bridges through `net-*` NICs. Recreating a system
 * container from only its base manifest must not silently discard either set.
 */
export function selectRuntimeExtensionDevices(
  devices: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(devices).filter(([name]) => name.startsWith('app-') || name.startsWith('net-')),
  );
}

async function readRuntimeExtensionDevices(
  containerName: string,
): Promise<Record<string, Record<string, string>>> {
  const response = await incusRequest<{
    devices?: Record<string, Record<string, string>>;
  }>('GET', `/1.0/instances/${containerName}`);
  return selectRuntimeExtensionDevices(response.metadata?.devices || {});
}

/** Get IPv4 address of a container. Uses static IPs for system containers. */
export { getContainerIP } from '../incus/container-ip';

export async function waitForContainerRunning(containerName: string, timeoutSeconds = 60): Promise<void> {
  for (let i = 0; i < timeoutSeconds; i++) {
    const state = await incusRequest<Record<string, unknown>>(
      'GET',
      `/1.0/instances/${containerName}/state`
    );
    const meta = state.metadata as Record<string, unknown> | undefined;
    if (meta && (meta.status as string) === 'Running') return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  throw new Error(`Container ${containerName} did not reach Running state`);
}

/**
 * Restart a running container and wait until it runs again. The stop is clean, with the role's timeout (a database
 * gets longer); only after that timeout is it forced, with a logged warning.
 */
export async function restartContainerAndWait(
  containerName: string,
  timeoutSeconds = 60,
  options: { role?: string; reason?: string } = {},
): Promise<void> {
  // `restartContainer` repairs the default route after its start (`lib/incus/snapshot.ts`).
  await restartContainer(containerName, { timeoutSec: stopTimeoutSec(options.role), reason: options.reason });
  await waitForContainerRunning(containerName, timeoutSeconds);
}

export async function startOCIContainer(containerName: string, timeoutSeconds = 60, reason = 'start'): Promise<void> {
  await inDeployPhase('start', async () => {
    const startResult = await incusRequest<Record<string, unknown>>(
      'PUT',
      `/1.0/instances/${containerName}/state`,
      { action: 'start' }
    );
    if (startResult.type === 'error') throw new Error(`Container ${containerName} could not start: ${startResult.error || startResult.status}`);

    await waitForIncusOperation(startResult, timeoutSeconds, `Starting ${containerName}`);

    await waitForContainerRunning(containerName, timeoutSeconds);
  });
  await repairRouteAfterStart(containerName, reason);
}

/**
 * Wait out the Incus operations still running on `name` (`lib/incus/operations.ts`, bounded, then cancelled). One that
 * runs on after that refuses the create; operations that cannot be listed are logged and the create goes ahead (it
 * fails on its own if the name is busy).
 */
export async function waitOutEarlierOperations(name: string): Promise<void> {
  let remaining: string[] = [];
  try {
    const { waitOutInstanceOperations } = await import('../incus/operations');
    const waited = await waitOutInstanceOperations([name], { timeoutSec: 300 });
    if (waited.ended.length || waited.cancelled.length) {
      console.warn(`[oci-deployer] ${name}: waited for ${waited.ended.length + waited.cancelled.length} earlier Incus operation(s) before its create`
        + (waited.cancelled.length ? ` (${waited.cancelled.length} cancelled)` : ''));
    }
    remaining = waited.remaining;
  } catch (error) {
    console.warn(`[oci-deployer] ${name}: Incus operations could not be checked before its create: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (remaining.length) throw new EarlierOperationError(name);
}

/** The default route after a start, as `lib/incus/snapshot.ts` does after its own starts. */
async function repairRouteAfterStart(name: string, reason: string): Promise<void> {
  try {
    const { repairDefaultRouteAfterStart } = await import('../incus/default-route-repair');
    await repairDefaultRouteAfterStart(name, reason);
  } catch (error) {
    console.warn(`[default-route] default route check of ${name} failed (${reason}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Deploy an OCI container from a manifest.
 *
 * App containers (`owner` set) are created with the installation's ownership tags and never
 * replace an existing instance: a same-name instance is refused and left untouched. Only the
 * platform's own `youeye-*` system containers are replaced (stopped and deleted) on redeploy.
 */
export async function deployOCIContainer(...args: Parameters<typeof deployContainer>): Promise<void> {
  // Its parts mark themselves; whatever else fails here is the create's.
  await inDeployPhase('create', () => deployContainer(...args));
}

async function deployContainer(
  manifest: OCIManifest,
  hostIP: string,
  nicDevices?: Record<string, Record<string, string>>,
  options?: { start?: boolean; owner?: InstanceOwner; signal?: AbortSignal;
    /** More creation-time config (`user.*` tags), e.g. a job's (`app-jobs.ts`). */
    config?: Record<string, string>;
    retainedRuntime?: {
    appId: string; installationId: string; ownerId: string;
    sourceName: string; retainedName: string; pool: string;
  } },
): Promise<void> {
  let runtimeExtensionDevices: Record<string, Record<string, string>> = {};
  // Refused before anything is removed: only the platform's own containers restart by themselves.
  const autorestart = autorestartConfig(manifest.containerName, manifest.autorestart);

  // A box set up from an offline installer has the platform's own images (PostgreSQL, Caddy, Pi-hole) among its
  // files: use them, so first deployment needs no registry. Any other image, or a failed load, comes from its registry
  // as before.
  if (!manifest.imageFingerprint && !options?.owner && !options?.retainedRuntime) {
    try {
      const { offlineImageFingerprint } = await import('@/lib/releases/offline');
      const fingerprint = await offlineImageFingerprint(manifest.image);
      if (fingerprint) manifest = { ...manifest, imageFingerprint: fingerprint };
    } catch (error) {
      console.warn(`[oci-deployer] ${manifest.containerName}: the offline installer's image could not be used `
        + `(${(error as Error).message}); reading ${manifest.image} from its registry`);
    }
  }

  // An app's create waits out what still runs in Incus on its name first: an earlier install cut by a Control Panel
  // restart goes on creating it, and a second create would fail "Instance is busy running a "create" operation".
  if (options?.owner) await waitOutEarlierOperations(manifest.containerName);

  if (options?.retainedRuntime && await containerExists(manifest.containerName)) {
    throw new Error('Retained adoption cannot replace an existing runtime');
  }
  if (!options?.retainedRuntime && (options?.owner || !/^youeye-[a-z0-9-]+$/.test(manifest.containerName))
    && await containerExists(manifest.containerName)) {
    throw new Error(`An Incus instance named ${manifest.containerName} already exists; refusing to replace it`);
  }
  if (!options?.retainedRuntime && await containerExists(manifest.containerName)) {
    // Platform system container redeploy.
    // Capture only known Control Panel-managed extension devices before the
    // instance is deleted. Base eth0/root/volume/proxy devices are rebuilt from
    // the current manifest and are intentionally not carried forward.
    runtimeExtensionDevices = await readRuntimeExtensionDevices(manifest.containerName);

    await removePlatformInstance(manifest.containerName);
  }

  const remoteImage = manifest.imageFingerprint ? null : parseOCIImage(manifest.image);

  // Build Incus config (environment + limits + boot).
  // Manifests can override boot.autostart by setting `autostart: false`.
  // Currently only pihole opts out — see piholeManifest in manifests.ts
  // and YE-Wiki/spine/host-ip-migration.md for why.
  // The start order at boot: databases before the apps that use them (apps/autostart-order.ts).
  const config: Record<string, string> = {
    'boot.autostart': manifest.autostart === false ? 'false' : 'true',
    ...autostartPriorityConfig(manifest.autostartPriority ?? platformAutostartPriority(manifest.containerName)),
    // Incus restarts a crashed system container itself; the watchdog acts only once Incus gave up.
    ...autorestart,
    ...(options?.owner ? ownershipConfig(options.owner) : {}),
    ...(options?.config ?? {}),
  };
  for (const [key, value] of Object.entries(manifest.environment)) {
    config[`environment.${key}`] = value;
  }
  if (manifest.command) config['oci.entrypoint'] = manifest.command;

  // Build devices (port proxies + volume mounts)
  const devices: Record<string, Record<string, string>> = {};

  for (let i = 0; i < manifest.ports.length; i++) {
    const port = manifest.ports[i];
    const protocol = port.protocol || 'tcp';

    // Pi-Hole DNS: bind to host IP to avoid Incus dnsmasq conflict
    let listenAddr = `${protocol}:0.0.0.0:${port.host}`;
    if (manifest.name === 'pihole' && port.host === 53 && hostIP) {
      listenAddr = `${protocol}:${hostIP}:${port.host}`;
    }

    devices[`proxy${i}`] = {
      type: 'proxy',
      listen: listenAddr,
      connect: `${protocol}:127.0.0.1:${port.container}`,
    };
  }

  for (let i = 0; i < manifest.volumes.length; i++) {
    const vol = manifest.volumes[i];
    devices[`volume${i}`] = vol.kind === 'custom'
      ? {
          type: 'disk',
          pool: vol.pool,
          source: vol.source,
          path: vol.container,
          ...(vol.readOnly ? { readonly: 'true' } : {}),
        }
      : {
          type: 'disk',
          source: vol.host,
          path: vol.container,
          shift: 'true',
          ...(vol.readOnly ? { readonly: 'true' } : {}),
        };
  }

  Object.assign(devices, runtimeExtensionDevices);

  // Merge per-app bridge NIC devices if provided (overrides default profile NIC)
  if (nicDevices) {
    Object.assign(devices, nicDevices);
  }

  // An image VOLUME above a data mount (PostgreSQL 18 declares /var/lib/postgresql, the data is mounted below it)
  // gets an empty tmpfs device of its own, or Incus's tmpfs for that VOLUME covers the mount. A registry image is read
  // from its registry; an image already on the box (an app backup's runtime image, on restore) from its Incus metadata,
  // so a restore needs no registry, and from the registry only when that metadata cannot be read.
  {
    const { diskMountPaths, imageVolumeDevicesFor, localImageVolumes } = await import('@/lib/incus/oci-image-volumes');
    const mountPaths = diskMountPaths(devices);
    if (remoteImage) {
      Object.assign(devices, await inDeployPhase('image', () => imageVolumeDevicesFor(manifest.image, mountPaths)));
    } else if (manifest.imageFingerprint) {
      const fingerprint = manifest.imageFingerprint;
      let wanted: Record<string, Record<string, string>>;
      try {
        wanted = await imageVolumeDevicesFor(fingerprint, mountPaths, localImageVolumes);
      } catch (localError) {
        console.warn(`[oci-deployer] ${manifest.containerName}: the local image's metadata could not be read `
          + `(${(localError as Error).message}); reading ${manifest.image} from its registry`);
        try {
          wanted = await imageVolumeDevicesFor(manifest.image, mountPaths);
        } catch (registryError) {
          throw markDeployPhase('image', new Error(`The image volumes of ${manifest.containerName} could not be read: `
            + `${(localError as Error).message}; ${(registryError as Error).message}`));
        }
      }
      Object.assign(devices, wanted);
    }
  }

  if (options?.retainedRuntime) {
    const { copyRetainedRuntime } = await import('@/lib/admission/retained-runtime');
    if (options.retainedRuntime.sourceName !== manifest.containerName) throw new Error('Retained runtime target mismatch');
    await copyRetainedRuntime(options.retainedRuntime, { config, devices });
    // The adopted copy is Stopped and may never have started on this Incus (a runtime from before 0.6.20): replace
    // its symlinked network files before it first starts, as a fresh app container gets.
    const { replaceSymlinkedNetworkFiles } = await import('./oci-network-files');
    await replaceSymlinkedNetworkFiles(manifest.containerName);
    if (config['boot.autostart'] !== 'false') {
      const boot = await incusRequest('PATCH', `/1.0/instances/${manifest.containerName}`,
        { config: { 'boot.autostart': config['boot.autostart'],
          ...(config[AUTOSTART_PRIORITY_KEY] ? { [AUTOSTART_PRIORITY_KEY]: config[AUTOSTART_PRIORITY_KEY] } : {}) } });
      if (boot.type === 'error') throw new Error('Adopted runtime boot policy failed');
      await waitForIncusOperation(boot, 60, 'Adopted runtime boot policy');
      const applied = await incusRequest<{ config: Record<string, string> }>('GET', `/1.0/instances/${manifest.containerName}`);
      if (applied.type === 'error' || applied.metadata?.config?.['boot.autostart'] !== config['boot.autostart']) {
        throw markDeployPhase('read-back', new Error('Adopted runtime boot policy did not read back'));
      }
    }
    await applyStaticIP(manifest.containerName, { oci: true });
    if (options.start !== false) await startOCIContainer(manifest.containerName);
    return;
  }

  // Create container via Incus REST API
  // NOTE: Do NOT include "type": "container" — causes "Bad custom instance type"
  // with ghcr.io OCI images. Incus auto-detects the correct type.
  const createPayload = {
    name: manifest.containerName,
    source: manifest.imageFingerprint
      ? { type: 'image', fingerprint: manifest.imageFingerprint }
      : {
          type: 'image',
          server: remoteImage!.server,
          protocol: 'oci',
          alias: remoteImage!.alias,
        },
    config,
    devices,
  };

  // A remote image fetch fails on brief DNS/registry hiccups; retry those. Incus
  // fetches the image before it records the instance, so a failed fetch leaves
  // nothing behind. If an instance does appear, never retry over it.
  await inDeployPhase(imageOrCreate(Boolean(remoteImage)), async () => {
    await retryImageFetch(async () => {
      const result = await incusRequest<Record<string, unknown>>(
        'POST',
        '/1.0/instances',
        createPayload,
        { timeout: 660_000 } // 11 min — image downloads can be slow
      );

      if (result.error && result.error !== '') {
        throw new Error(`Incus API error: ${result.error}`);
      }

      // Wait for async operation (image download + container creation): up to 30 minutes for a large image.
      await waitForIncusOperation(result, 1800, 'Operation');
    }, {
      signal: options?.signal,
      label: `Image fetch for ${manifest.containerName}`,
      beforeRetry: async () => !remoteImage ? false : !(await containerExists(manifest.containerName)),
    });
  });

  // Set static IP for system containers before starting (so first DHCP gives the right IP)
  try {
    await applyStaticIP(manifest.containerName, { oci: true });
  } catch (err) {
    console.warn(`[oci-deployer] Could not apply static IP to ${manifest.containerName}:`, err);
  }

  // An app image may link the network files Incus mounts over (Collabora CODE): replace those links before the
  // first start. The platform's own images have regular files.
  if (options?.owner) {
    const { replaceSymlinkedNetworkFiles } = await import('./oci-network-files');
    await inDeployPhase('configure', () => replaceSymlinkedNetworkFiles(manifest.containerName));
  }

  if (options?.start === false) return;

  await startOCIContainer(manifest.containerName);
}
