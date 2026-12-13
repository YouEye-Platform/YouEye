import { statfs } from 'node:fs/promises';
import { spineClient } from './client';

/**
 * The space YouEye's own staging may use at a folder on Data (a shared folder's backup or restore, an app update's
 * recovery copy, an uploaded app file): what Spine counts as free outside the system reserve, the room ZFS keeps for
 * the running box. The Control Panel's own statfs counts the reserve's unused part as free, so staging checked
 * against it could use the reserve up and then fail, leaving Data full. When Spine can't say (a Spine before the
 * reserve answers 404 and keeps none), statfs stands. The folder must exist.
 */
export async function stagingFreeBytes(folder: string,
  ask: (path: string) => Promise<{ free_bytes: number }> = path => spineClient.freeSpace(path)): Promise<number> {
  const stats = await statfs(folder);
  const local = Number(stats.bavail) * Number(stats.bsize);
  try {
    const { free_bytes: free } = await ask(folder);
    return typeof free === 'number' && Number.isFinite(free) && free >= 0 ? Math.min(local, free) : local;
  } catch {
    return local;
  }
}
