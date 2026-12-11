import { incusRequest } from '../incus/server';
import { installedProductProjection, parseProductRelease, verifyInstalledProductReceipt, type InstalledProductReceipt } from './product-release';

/**
 * Where a runtime's installed release is published: a key of the instance's own configuration (0.8.0 on), so it needs
 * no shell in the container (YouEye AI's image has none) and goes with the instance, never with a replacement. Earlier
 * releases wrote /etc/youeye/installed-release.json inside the container.
 */
export const PROJECTION_KEY = 'user.youeye.installed-release';

const CONTAINER = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_PROJECTION_BYTES = 16384;

/** Platform-owned metadata outside the immutable application tree. */
export function productProjection(receipt: InstalledProductReceipt) {
  // Parse only to identify the separately scoped trust lookup, then authenticate.
  const { release } = parseProductRelease(Buffer.from(receipt.manifestBase64,'base64'));
  return installedProductProjection(verifyInstalledProductReceipt(receipt, {product:release.product}));
}

/** The projection's text for a runtime: one line of JSON. */
export function projectionText(receipt: InstalledProductReceipt, runtimeUUID: string): string {
  const text = JSON.stringify({...productProjection(receipt),runtime_uuid:runtimeUUID});
  if (Buffer.byteLength(text) >= MAX_PROJECTION_BYTES) throw new Error('Installed product projection is too large');
  return text;
}

async function readInstance(container: string): Promise<Record<string,string>> {
  if (!CONTAINER.test(container)) throw new Error('Invalid product runtime identity');
  const result = await incusRequest<{config:Record<string,string>}>('GET',`/1.0/instances/${encodeURIComponent(container)}`);
  if (result.type === 'error' || !result.metadata?.config) throw new Error('Product runtime identity is unavailable');
  return result.metadata.config;
}

function runtimeUUIDOf(config: Record<string,string>): string {
  const uuid = config['volatile.uuid'];
  if (!uuid || !/^[a-f0-9-]{36}$/i.test(uuid)) throw new Error('Product runtime identity is unavailable');
  return uuid;
}

export async function productRuntimeIdentity(container: string): Promise<string> {
  return runtimeUUIDOf(await readInstance(container));
}

export async function publishProductProjection(container: string, receipt: InstalledProductReceipt): Promise<string> {
  const runtimeUUID = runtimeUUIDOf(await readInstance(container));
  const text = projectionText(receipt, runtimeUUID);
  const result = await incusRequest('PATCH',`/1.0/instances/${encodeURIComponent(container)}`,{config:{[PROJECTION_KEY]:text}});
  if (result.type === 'error') throw new Error('Installed product projection did not converge');
  if (result.type === 'async' && result.operation) {
    const settled = await incusRequest<{status?:string}>('GET',`${result.operation}/wait?timeout=30`,undefined,{timeout:45_000});
    if (settled.type === 'error' || settled.metadata?.status !== 'Success') throw new Error('Installed product projection did not converge');
  }
  const after = await readInstance(container);
  if (runtimeUUIDOf(after) !== runtimeUUID) throw new Error('Product runtime changed during projection publication');
  if (after[PROJECTION_KEY] !== text) throw new Error('Installed product projection did not converge');
  return runtimeUUID;
}

export async function verifyProductProjection(container: string, receipt: InstalledProductReceipt, runtimeUUID: string): Promise<void> {
  const config = await readInstance(container);
  if (runtimeUUIDOf(config) !== runtimeUUID) throw new Error('Installed product runtime was replaced');
  if (config[PROJECTION_KEY] !== projectionText(receipt, runtimeUUID)) throw new Error('Installed product receipt does not match runtime projection');
}
