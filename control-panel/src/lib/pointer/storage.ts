import { mkdir, chmod } from 'node:fs/promises';
import { incusRequest } from '@/lib/incus/server';

/** Pointer's state on the host (the engine's files and the kept UI archives), at /var/lib/pointer in its container. */
export const POINTER_STORAGE = '/var/lib/youeye/pointer/runtime';

export async function preparePointerStorage() {
  await mkdir(POINTER_STORAGE, { recursive: true, mode: 0o700 });
  await chmod(POINTER_STORAGE, 0o700);
}

/** The folder exists, and the container mounts it writable at /var/lib/pointer (its manifest, runtime.ts, does). */
export async function ensurePointerStorage() {
  await preparePointerStorage();
  const read = await incusRequest<{ devices: Record<string, Record<string, string>>; expanded_devices?: Record<string, Record<string, string>> }>('GET', '/1.0/instances/youeye-pointer');
  if (read.error || !read.metadata) throw new Error('Pointer storage inspection failed');
  const existing = Object.values(read.metadata.expanded_devices ?? read.metadata.devices).find(device => device.path === '/var/lib/pointer');
  if (!existing || existing.type !== 'disk' || existing.source !== POINTER_STORAGE || existing.readonly === 'true') {
    throw new Error('Pointer storage is not the expected persistent volume');
  }
}
