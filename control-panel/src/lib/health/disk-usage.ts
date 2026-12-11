import { statfsSync, type StatsFs } from 'node:fs';

/** The folders the disk watcher measures in youeye-control: its own root and the data disk Spine mounts. */
export const WATCHED_DISK_PATHS = ['/', '/var/lib/youeye'] as const;

/**
 * How full the file system holding path is, in percent as df's Use% shows it (used over used plus what is left for
 * ordinary use, rounded up), or null when it can't be read. Read with statfs: the Control Panel's image has no shell
 * or df.
 */
export function diskUsagePercent(path: string, statfs: (path: string) => StatsFs = statfsSync): number | null {
  let stats: StatsFs;
  try {
    stats = statfs(path);
  } catch {
    return null;
  }
  const used = stats.blocks - stats.bfree;
  const usable = used + stats.bavail;
  if (!(usable > 0) || used < 0) return null;
  return Math.ceil((used * 100) / usable);
}

/** The fullest of the watched file systems, or null when none can be read. */
export function fullestDiskUsage(
  paths: readonly string[] = WATCHED_DISK_PATHS,
  statfs: (path: string) => StatsFs = statfsSync,
): number | null {
  let fullest: number | null = null;
  for (const path of paths) {
    const usage = diskUsagePercent(path, statfs);
    if (usage !== null && (fullest === null || usage > fullest)) fullest = usage;
  }
  return fullest;
}
