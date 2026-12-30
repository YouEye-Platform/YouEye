/**
 * Usage: what each app and container takes of the box (docs/control-panel.md "Usage"). `Spine…`: Spine's answers
 * (contracts/spine-cp/usage.json, usage-history.json), by container, volume and database. The rest: those numbers
 * joined to apps, as `GET /api/usage` answers. A number that isn't known is null, never 0; 100 % is the whole box.
 */
import type { FolderNames } from '@/lib/market/household-dictionary';

export const SPINE_USAGE_SCHEMA = 'youeye.usage.v1';
export const USAGE_SCHEMA = 'youeye.usage-by-app.v1';
export const USAGE_RANGES = ['day', 'month', 'year'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
export type Series = Array<number | null>;

export interface SpineUsageContainer {
  project: string; name: string; cpu_percent: number | null; memory_bytes: number | null; swap_bytes: number | null;
  /** Absent: the container has no GPU. */
  gpu_percent?: number | null;
}
export interface SpineUsageLive {
  cores: number;
  box: {
    cpu_percent: number | null; memory_total_bytes: number | null; memory_used_bytes: number | null; zfs_cache_bytes: number | null;
    swap_total_bytes: number | null; swap_used_bytes: number | null; gpu_percent?: number | null;
  };
  gpus?: Array<{ address: string; driver: string; percent: number | null }>;
  containers: SpineUsageContainer[];
}
export interface SpineUsagePool {
  name: string; incus_pools: string[]; main: boolean; used_bytes: number; available_bytes: number;
  reserved_bytes: number; image_bytes: number; other_bytes: number;
}
export interface SpineUsageStorage {
  counted_at: string;
  pools: SpineUsagePool[];
  containers: Array<{ project: string; name: string; pool: string; bytes: number; snapshot_bytes: number }>;
  volumes: Array<{ project: string; pool: string; name: string; bytes: number; snapshot_bytes: number }>;
  /** null: PostgreSQL did not answer; their room is in the main pool's other_bytes then. */
  databases: Array<{ name: string; bytes: number; size_bytes: number }> | null;
  problems?: string[];
}
export interface SpineUsageLines {
  cpu_percent: Series; memory_bytes: Series; gpu_percent?: Series;
  cpu_percent_average: number | null; memory_bytes_average: number | null; gpu_percent_average?: number | null;
}
export interface SpineUsageHistory {
  range: UsageRange; from: string; to: string; step_seconds: number; storage_step_seconds: number;
  box: SpineUsageLines;
  containers: Array<{ project: string; name: string } & SpineUsageLines>;
  /** Every list here has one step more in front: what lay there when the range began. */
  storage: {
    pools: Array<{ name: string; used_bytes: Series; reserved_bytes: Series; other_bytes: Series; image_bytes: Series }>;
    containers: Array<{ project: string; name: string; bytes: Series; snapshot_bytes: Series }>;
    volumes: Array<{ project: string; pool: string; name: string; bytes: Series; snapshot_bytes: Series }>;
    databases: Array<{ name: string; bytes: Series; snapshot_bytes?: Series }>;
  };
}
export interface SpineUsage {
  schema: string;
  read_at: string;
  counting_since?: string;
  live?: SpineUsageLive;
  storage?: SpineUsageStorage;
  history?: SpineUsageHistory;
}

/** What something takes: now, or on average over the range. */
export interface UsageNumbers {
  cpu: number | null;
  memory: number | null;
  /** Bytes at the last hourly count; null when none was made, or it can't be told apart. */
  storage: number | null;
  /** Absent: it has no GPU. */
  gpu?: number | null;
  /** How much more (or less) storage it takes than when the range began; only with a range. */
  grew?: number | null;
}
export interface UsageLines { cpu: Series; memory: Series; gpu?: Series; storage: Series }

export interface UsageContainer extends UsageNumbers { project: string; name: string; lines?: UsageLines }

export type UsageGroupKind = 'app' | 'youeye' | 'kept' | 'unknown';
export interface UsageGroup extends UsageNumbers {
  /** An app's id, `_youeye`, or `_other/<project>/<name>` for a container that is nobody's or kept (address.ts). */
  id: string;
  kind: UsageGroupKind;
  lines?: UsageLines;
  containers: UsageContainer[];
  /** An app's part of the shared database: its room can be told apart, its processor and memory can't. */
  database?: { storage: number; lines?: Pick<UsageLines, 'storage'> };
  /** YouEye itself: what runs and lies outside every container (the system, the images, its own data). */
  underneath?: UsageNumbers & { reserved: number | null; lines?: UsageLines };
}

/** `grew`: how much more it is than when the range began; only with a range. */
interface Held { bytes: number; grew?: number | null }
export interface UsageFolder extends Held { kind: 'folder'; folder: string; names: Partial<FolderNames>; apps: string[] }
export type UsagePeople = UsageFolder | (Held & { kind: 'homes' | 'time-machine' });
export type UsageKept =
  /** Older versions of Homes and household folders. */
  | (Held & { kind: 'versions' })
  | (Held & { kind: 'removed-app'; app: string })
  /** What an update keeps so that it can go back, of these apps. */
  | (Held & { kind: 'update-copies'; apps: string[] });

/** What took most of a disk's growth. */
export type UsageGrower = { grew: number } & (
  | { kind: 'app' | 'removed-app'; app: string }
  | { kind: 'container'; name: string }
  | { kind: 'folder'; folder: string; names: Partial<FolderNames> }
  | { kind: 'homes' | 'time-machine' | 'versions' | 'update-copies' | 'youeye' | 'unknown' });
/** A disk that will be full soon if it goes on as in the last 24 hours. */
export interface UsageFilling {
  /** The ZFS pool: stays when people rename the disk. */
  pool: string;
  disk: string;
  main: boolean;
  days: number;
  grew: number;
  most: UsageGrower | null;
}

/** One disk (a ZFS pool): everything on it, adding up to its size. */
export interface UsageDisk {
  name: string;
  /** The storage locations on it. */
  locations: string[];
  main: boolean;
  total: number;
  used: number;
  free: number;
  people: UsagePeople[];
  apps: number;
  kept: UsageKept[];
  youeye: number;
  unknown: number;
  grew?: number | null;
}

export interface UsageReport {
  schema: typeof USAGE_SCHEMA;
  /** false: this box's Spine doesn't measure yet (it comes with the next System update); everything else is empty then. */
  available: boolean;
  readAt: string | null;
  countingSince: string | null;
  countedAt: string | null;
  cores: number | null;
  box: UsageNumbers & { memoryTotal: number | null; fileCache: number | null; swapped: number | null; lines?: UsageLines };
  groups: UsageGroup[];
  disks: UsageDisk[];
  /** Only with the range `day`: disks that fill up fast, the first one to be full in front (filling.ts). */
  filling?: UsageFilling[];
  /** Only with a range. `steps`: of the processor's, memory's and GPU's lines; storage has its own. */
  range?: { range: UsageRange; from: string; to: string; stepSeconds: number; storageStepSeconds: number };
  /** Parts that could not be read ("databases", an app's record…): their numbers are missing, not 0. */
  problems: string[];
}
