import { chmod, cp, lstat, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

/** YouEye AI's data on the host, one volume of a core backup. */
export const POINTER_VOLUME = '/var/lib/youeye/pointer';
/** Its configuration folder inside that volume (lib/pointer/runtime.ts POINTER_ETC), the box's own. */
export const POINTER_ETC_NAME = 'etc';

/**
 * A restore puts YouEye AI's volume back whole, but its `etc` folder (the env file with this box's database password
 * and secrets, and the trust bundle with this box's Caddy root) belongs to the box, not to the backup: a backup from
 * another box carries that box's, and one from before 0.8.0 has none, so `youeye-pointer` (which mounts it) could not
 * start. Before the volumes are applied, the staged copy's `etc` is replaced with this box's own (or left out when the
 * box has none). The restore then writes it again from the restored settings (`configurePointerForPlatform`).
 */
export async function keepBoxPointerFolder(coreStagingDir: string, boxFolder = path.join(POINTER_VOLUME, POINTER_ETC_NAME)): Promise<void> {
  const document = JSON.parse(await readFile(path.join(coreStagingDir, 'volume-map.json'), 'utf8')) as { volumes?: unknown };
  const volumes = Array.isArray(document.volumes) ? document.volumes as Array<{ source?: unknown; archive_path?: unknown }> : [];
  const mapping = volumes.find(volume => typeof volume?.source === 'string'
    && path.posix.normalize(volume.source.replace(/\/$/, '')) === POINTER_VOLUME);
  if (!mapping) return;
  if (typeof mapping.archive_path !== 'string') throw new Error('Core backup contains an invalid volume map');
  const staged = path.resolve(coreStagingDir, mapping.archive_path);
  if (!staged.startsWith(path.resolve(coreStagingDir) + path.sep)) throw new Error('Core backup contains an invalid volume map');
  if (!(await lstat(staged)).isDirectory()) throw new Error("Core backup's YouEye AI volume is not a folder");
  const stagedEtc = path.join(staged, POINTER_ETC_NAME);
  await rm(stagedEtc, { recursive: true, force: true });
  const box = await lstat(boxFolder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!box) return;
  if (!box.isDirectory()) throw new Error("This box's YouEye AI configuration is not a folder");
  await cp(boxFolder, stagedEtc, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  await chmod(stagedEtc, 0o700);
}
