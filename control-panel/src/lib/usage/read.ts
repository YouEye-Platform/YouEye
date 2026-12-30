/** What `GET /api/usage` answers: Spine's numbers joined to the containers, volumes and apps of this box (join.ts). */
import { readInventory } from '@/lib/containers/read';
import { incusRequest } from '@/lib/incus/server';
import { readHouseholdRecord } from '@/lib/market/household-folders';
import { plainNames } from '@/lib/market/household-lines';
import type { FolderNames } from '@/lib/market/household-dictionary';
import { remember } from '@/lib/remember';
import { SpineAPIError, spineClient } from '@/lib/spine/client';
import { joinUsage, usageUnavailable, type LabelledVolume } from './join';
import { SPINE_USAGE_SCHEMA, USAGE_RANGES, type SpineUsage, type UsageRange, type UsageReport } from './types';

interface IncusVolume { name: string; project?: string; config?: Record<string, string>; used_by?: string[] }

/** `/1.0/instances/<name>[?project=<project>]` as `<project>/<name>`; anything else (an image, a profile) is no container. */
export function userOf(url: string): string | null {
  const match = /^\/1\.0\/instances\/([^/?]+)(?:\?(.*))?$/.exec(url);
  return match ? `${new URLSearchParams(match[2] ?? '').get('project') ?? 'default'}/${decodeURIComponent(match[1])}` : null;
}

/** Every custom volume of the box, with the labels YouEye gave it. */
export const readVolumes = remember('usage.volumes', 60_000, async (): Promise<LabelledVolume[]> => {
  const pools = await incusRequest<string[]>('GET', '/1.0/storage-pools');
  if (pools.type === 'error' || !Array.isArray(pools.metadata)) throw new Error('storage locations are unavailable');
  const lists = await Promise.all(pools.metadata.map(async (url) => {
    const pool = decodeURIComponent(url.split('/').pop() ?? '');
    const response = await incusRequest<IncusVolume[]>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom?recursion=1&all-projects=true`);
    // A drive that is unplugged doesn't list its volumes: nothing of it is counted either.
    if (response.type === 'error' || !Array.isArray(response.metadata)) return [];
    return response.metadata.map((volume): LabelledVolume => ({
      project: volume.project || 'default', pool, name: volume.name, config: volume.config ?? {},
      usedBy: (volume.used_by ?? []).flatMap((url) => userOf(url) ?? []) }));
  }));
  return lists.flat();
});

/** Household folders' own names (the names of its spaces, not of the kinds inside them). */
const readFolders = remember('usage.folders', 60_000, async (): Promise<Map<string, Partial<FolderNames>>> => new Map(
  Object.entries((await readHouseholdRecord()).spaces).map(([space, recorded]) => [space, recorded.names ?? plainNames(space)])));

/** What people called their extra drives (lib/market/storage.ts writes it on the pool). */
const readLocations = remember('usage.locations', 60_000, async (): Promise<Map<string, string>> => {
  const response = await incusRequest<Array<{ name: string; description?: string }>>('GET', '/1.0/storage-pools?recursion=1');
  if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error(response.error || 'the storage locations are unavailable');
  return new Map(response.metadata.flatMap(({ name, description }) => (description?.trim() ? [[name, description.trim()] as const] : [])));
});

const histories = Object.fromEntries(USAGE_RANGES.map((range) => [range, remember(`usage.${range}`, 60_000, () => spineClient.usage(range))])) as
  Record<UsageRange, () => Promise<SpineUsage>>;
/** Spine measures when asked: two people looking at once are one measurement. */
export const readSpineNow = remember('usage.live', 2_000, () => spineClient.usage());

export async function readUsage(range?: UsageRange, whole?: string): Promise<UsageReport> {
  let spine: SpineUsage;
  try {
    const [now, past] = await Promise.all([readSpineNow(), range ? histories[range]() : undefined]);
    spine = past ? { ...past, live: now.live } : now;
  } catch (error) {
    // An older Spine has no such route: this box doesn't measure yet.
    if (error instanceof SpineAPIError && error.statusCode === 404) return usageUnavailable();
    throw error;
  }
  if (spine.schema !== SPINE_USAGE_SCHEMA) return usageUnavailable();
  const problems: string[] = [];
  const orElse = <T>(what: string, value: T) => (error: unknown): T => {
    console.warn(`[usage] ${what} not read:`, error);
    problems.push(what);
    return value;
  };
  const [{ inventory, apps, retained }, volumes, folders, locations] = await Promise.all([
    readInventory(), readVolumes().catch(orElse<LabelledVolume[]>('volumes', [])), readFolders().catch(orElse('folders', new Map<string, Partial<FolderNames>>())),
    (spine.storage?.pools.length ?? 0) > 1 ? readLocations().catch(() => undefined) : undefined]);
  return joinUsage(spine, { inventory, volumes, apps, retained, folders, locations }, { whole, problems });
}
