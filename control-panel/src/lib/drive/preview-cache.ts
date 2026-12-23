import { incusRequest } from '@/lib/incus/server';
import { waitForIncusOperation } from '@/lib/incus/operations';
import { HOME_POOL } from './constants';
import { parseIncusSize } from './homes';

const name = 'ye-drive-cache';
const volumes = `/1.0/storage-pools/${HOME_POOL}/volumes/custom`;
const config = {
  size: '4GiB',
  'user.youeye.kind': 'drive-cache',
  'user.youeye.backup': 'false',
  'security.shifted': 'true',
  'initial.mode': '0700',
};

type Volume = { config?: Record<string, string> };

async function readCache() {
  const result = await incusRequest<Volume>('GET', `${volumes}/${name}`);
  if (result.type === 'error' && (result.error_code === 404 || result.status_code === 404)) return null;
  if (result.type === 'error' || !result.metadata) throw new Error('Could not read the Drive preview cache');
  return result.metadata;
}

async function makeCache(body: { name: string; config: Record<string, string> }) {
  const result = await incusRequest('POST', volumes, { ...body, type: 'custom', content_type: 'filesystem' });
  if (result.type === 'error') throw new Error('Could not make the Drive preview cache');
  await waitForIncusOperation(result, 60, 'Making the Drive preview cache');
}

/**
 * The cache's device; when it can't be had, none, and Drive goes on without thumbnails: a missing picture must never
 * take people's files away. (A container that has the device already keeps it, see setDriveDevices.)
 */
export async function previewDevices(problem: (text: string) => void = () => undefined,
  cache: () => Promise<Record<string, string>> = previewCacheDevice): Promise<Record<string, Record<string, string>>> {
  try {
    return { previews: await cache() };
  } catch (error) {
    problem(`Drive's thumbnails are off: ${(error as Error).message}`);
    return {};
  }
}

/** Only mount the dedicated, disposable cache. A same-named volume with other data must stay untouched. */
export async function previewCacheDevice(read = readCache, create = makeCache) {
  let volume = await read();
  if (!volume) {
    await create({ name, config });
    volume = await read();
  }
  const actual = volume?.config;
  if (actual?.['user.youeye.kind'] !== 'drive-cache' || actual['user.youeye.backup'] !== 'false'
    || (parseIncusSize(actual.size) ?? 0) < 4 * 1024 ** 3 || actual['security.shifted'] !== 'true') {
    throw new Error('The Drive preview cache did not read back as set');
  }
  return { type: 'disk', pool: HOME_POOL, source: name, path: '/var/cache/youeye-drive' };
}
