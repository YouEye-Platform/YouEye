import { incusRequest } from '@/lib/incus/server';
import { endConnectionDhcpClients, letAppFinish } from '@/lib/incus/snapshot';
import { waitForIncusOperation } from '@/lib/incus/operations';
import { isAppId, isUuid } from '../../../../shared/admission';

export type RetainedRuntimeBinding = {
  appId: string; installationId: string; ownerId: string;
  sourceName: string; retainedName: string; pool: string;
};
/**
 * The runtime or its record is not what the record says it is (identity, ownership tags, root pool, isolation): no
 * retry changes that. Other failures (Incus unreachable, an operation that failed) are transient.
 */
export class RetainedRuntimeMismatchError extends Error {
  readonly retainedMismatch = true;
}
/** Also across module copies (tests load modules in their own contexts): a marker, not `instanceof`. */
export function isRetainedRuntimeMismatch(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { retainedMismatch?: unknown }).retainedMismatch === true;
}

type Instance = {
  name: string; status: string; config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
  expanded_devices: Record<string, Record<string, string>>;
  profiles: string[];
};

function validate(binding: RetainedRuntimeBinding) {
  if (!isAppId(binding.appId) || !isUuid(binding.installationId) || !isUuid(binding.ownerId)
    || ![binding.sourceName, binding.retainedName, binding.pool].every(value =>
      /^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) || binding.sourceName === binding.retainedName) {
    throw new RetainedRuntimeMismatchError('Invalid retained runtime identity');
  }
}
function ownership(binding: RetainedRuntimeBinding) {
  return {
    'user.youeye.app_id': binding.appId,
    'user.youeye.installation_id': binding.installationId,
    'user.youeye.data_owner_id': binding.ownerId,
  };
}
function retentionTags(binding: RetainedRuntimeBinding) {
  return { ...ownership(binding), 'user.youeye.retained_source': binding.sourceName };
}
async function read(name: string): Promise<Instance | null> {
  const result = await incusRequest<Instance>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
  if (result.type === 'error' && result.error_code === 404) return null;
  if (result.type === 'error' || result.metadata?.name !== name) throw new Error('Cannot verify runtime identity');
  return result.metadata;
}
function verifyTags(instance: Instance, expected: Record<string, string>) {
  if (!Object.entries(expected).every(([key, value]) => instance.config?.[key] === value)) {
    throw new RetainedRuntimeMismatchError('Runtime has unknown or foreign data ownership');
  }
}
function rootDevice(instance: Instance, pool: string) {
  const roots = Object.entries(instance.expanded_devices || instance.devices || {})
    .filter(([, device]) => device.type === 'disk' && device.path === '/');
  if (roots.length !== 1 || roots[0][1].pool !== pool) throw new RetainedRuntimeMismatchError('Runtime root pool is mismatched');
  return Object.fromEntries(roots);
}
async function mutate(method: string, path: string, body?: unknown) {
  const result = await incusRequest(method, path, body);
  if (result.type === 'error') throw new Error('Retained runtime operation failed');
  if (result.type === 'async') {
    if (!result.operation) throw new Error('Retained runtime operation has no receipt');
    await waitForIncusOperation(result.operation, 1800);
  }
}

export async function runtimeExists(name: string) {
  return await read(name) !== null;
}

export async function verifyRetainedRuntime(binding: RetainedRuntimeBinding) {
  validate(binding);
  const instance = await read(binding.retainedName);
  if (!instance) throw new Error('Retained runtime is missing');
  verifyTags(instance, retentionTags(binding));
  rootDevice(instance, binding.pool);
  if (instance.status !== 'Stopped' || instance.config['boot.autostart'] !== 'false'
    || instance.profiles?.length !== 0
    || Object.values(instance.expanded_devices || instance.devices || {}).some(device =>
      device.type !== 'disk' || device.path !== '/')) {
    throw new RetainedRuntimeMismatchError('Retained runtime is not isolated and stopped');
  }
}

/** Copy only after stopping. Never delete the source until provider readback passes. */
export async function retainRuntime(binding: RetainedRuntimeBinding, checkpoint?: string, stagedOperation?: string): Promise<void> {
  validate(binding);
  const existing = await read(binding.retainedName);
  if (existing) {
    if (checkpoint && existing.status === 'Stopped' && existing.config['user.youeye.update_source'] === binding.sourceName) {
      // A crash after POST can leave the copy with the checkpoint's devices
      // and labels. Only resume isolation for this installation and source.
      verifyTags(existing, retentionTags(binding));
      const source = await read(checkpoint);
      if (!source || source.status !== 'Stopped' || !source.config['user.youeye.update_operation']
        || source.config['user.youeye.update_operation'] !== existing.config['user.youeye.update_operation']
        || source.config['user.youeye.update_source'] !== binding.sourceName) {
        throw new RetainedRuntimeMismatchError('Retained checkpoint source changed');
      }
      verifyTags(source, ownership(binding));
      rootDevice(existing, binding.pool);
      return isolateRetainedRoot(binding, existing, rootDevice(source, binding.pool), true);
    }
    // An interruption after POST can also leave the canonical source's
    // devices on the copy. Never touch a foreign or running instance.
    if (!checkpoint && existing.status === 'Stopped' && existing.config['boot.autostart'] === 'false'
      && !existing.config['user.youeye.update_operation']
      && (existing.profiles.length || Object.keys(existing.expanded_devices).length > 1)) {
      verifyTags(existing, retentionTags(binding));
      const source = await read(binding.sourceName);
      if (!source || source.status !== 'Stopped') throw new RetainedRuntimeMismatchError('Retained source changed');
      verifyTags(source, ownership(binding));
      rootDevice(existing, binding.pool);
      return isolateRetainedRoot(binding, existing, rootDevice(source, binding.pool), false);
    }
    await verifyRetainedRuntime(binding);
    if (checkpoint) {
      const source = await read(checkpoint);
      if (!source || source.status !== 'Stopped' || source.config['user.youeye.update_source'] !== binding.sourceName
        || !source.config['user.youeye.update_operation']) throw new RetainedRuntimeMismatchError('Checkpoint source changed');
      verifyTags(source, ownership(binding));
      rootDevice(source, binding.pool);
      if (source.config['volatile.base_image'] !== existing.config['volatile.base_image']
        || source.config['image.id'] !== existing.config['image.id']) {
        // An older pending delete could stage the failed release. Only
        // replace a temporary copy under the same operation, never a
        // published root. The verified source survives an interrupted copy.
        if (source.config['user.youeye.update_operation'] !== stagedOperation) {
          throw new RetainedRuntimeMismatchError('Kept runtime differs from the recovery checkpoint');
        }
        await deleteRetainedRuntime(binding);
        return retainRuntime(binding, checkpoint);
      }
    }
    return;
  }
  const sourceName = checkpoint ?? binding.sourceName;
  const source = await read(sourceName);
  if (!source) throw new Error('Source runtime is missing before retention');
  verifyTags(source, ownership(binding));
  const root = rootDevice(source, binding.pool);
  if (checkpoint && (source.status !== 'Stopped' || source.config['user.youeye.update_source'] !== binding.sourceName)) {
    throw new RetainedRuntimeMismatchError('Recovery checkpoint is no longer safe to retain');
  }
  if (source.status !== 'Stopped') {
    // A connection NIC's DHCP client would keep it running past the stop's 30 s.
    await endConnectionDhcpClients(binding.sourceName);
    // The app's own stop first (an OCI database checkpoints), so the copy kept is a clean one.
    if (await letAppFinish(binding.sourceName, 30) !== 'stopped') {
      await mutate('PUT', `/1.0/instances/${binding.sourceName}/state`, { action: 'stop', timeout: 30 });
    }
    const stopped = await read(binding.sourceName);
    if (!stopped || stopped.status !== 'Stopped') throw new Error('Source runtime did not stop');
    verifyTags(stopped, ownership(binding));
  }
  await mutate('POST', '/1.0/instances', {
    name: binding.retainedName, instance_only: true,
    source: { type: 'copy', source: sourceName },
    config: { ...retentionTags(binding), 'boot.autostart': 'false' },
    profiles: [], devices: root, ephemeral: false,
  });
  const copied = await read(binding.retainedName);
  if (!copied || copied.status !== 'Stopped') throw new Error('Retained copy did not remain stopped');
  verifyTags(copied, retentionTags(binding));
  await isolateRetainedRoot(binding, copied, root, !!checkpoint);
}

async function isolateRetainedRoot(binding: RetainedRuntimeBinding, copied: Instance, root: Instance['devices'], checkpoint: boolean) {
  // Incus copy can inherit source devices. Replace them explicitly rather than
  // treating the copy request's overrides as evidence of network isolation.
  const config: Record<string, string> = { ...copied.config, ...retentionTags(binding), 'boot.autostart': 'false' };
  if (checkpoint) {
    for (const key of ['update_operation', 'update_source', 'update_restored']) delete config[`user.youeye.${key}`];
  }
  await mutate('PUT', `/1.0/instances/${binding.retainedName}`, {
    config,
    devices: root, profiles: [], ephemeral: false,
  });
  await verifyRetainedRuntime(binding);
}

/** Reinstall copies the offline root; failed installs cannot destroy the retained original. */
export async function copyRetainedRuntime(
  binding: RetainedRuntimeBinding,
  options: { config?: Record<string, string>; devices?: Record<string, Record<string, string>> } = {},
) {
  await verifyRetainedRuntime(binding);
  if (await read(binding.sourceName)) throw new Error('Adoption target already exists');
  const retained = (await read(binding.retainedName))!;
  await mutate('POST', '/1.0/instances', {
    name: binding.sourceName, instance_only: true,
    source: { type: 'copy', source: binding.retainedName },
    config: { ...options.config, ...ownership(binding), 'boot.autostart': 'false' },
    profiles: [], devices: { ...options.devices, ...rootDevice(retained, binding.pool) }, ephemeral: false,
  });
  const copied = await read(binding.sourceName);
  if (!copied || copied.status !== 'Stopped') throw new Error('Adopted runtime did not remain stopped');
  verifyTags(copied, ownership(binding));
  rootDevice(copied, binding.pool);
}

/** Used only after successful adoption or an explicit delete-data operation. */
export async function deleteRetainedRuntime(binding: RetainedRuntimeBinding) {
  validate(binding);
  if (!await read(binding.retainedName)) return;
  await verifyRetainedRuntime(binding);
  await mutate('DELETE', `/1.0/instances/${binding.retainedName}`);
  if (await read(binding.retainedName)) throw new Error('Retained runtime cleanup did not converge');
}

export async function runtimeRootPool(name: string): Promise<string> {
  const instance = await read(name);
  if (!instance) throw new Error('Runtime root is missing');
  const roots = Object.values(instance.expanded_devices || instance.devices || {})
    .filter(device => device.type === 'disk' && device.path === '/');
  if (roots.length !== 1 || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(roots[0].pool || '')) {
    throw new Error('Runtime root pool is unresolved');
  }
  return roots[0].pool;
}
