/**
 * Joins Spine's numbers (by container, volume and database) to whose they are: apps, YouEye itself, the people here,
 * what is kept, and what YouEye doesn't know. Pure: `read.ts` reads what it joins.
 *
 * - An app is all its containers, its own volumes and its databases in the shared PostgreSQL.
 * - Household folders, Homes and Time Machine disks are people's, whatever apps use them.
 * - Older versions (snapshots), the copies an update keeps and the data of removed apps are "kept", never an app's.
 * - Everything else on the disk is YouEye's own, so a disk's parts always add up to its size.
 */
import { DEFAULT_PROJECT, containerKey, mainContainer, type ContainerInventory } from '@/lib/containers/inventory';
import type { InstallMetadata } from '@/lib/market/types';
import type { FolderNames } from '@/lib/market/household-dictionary';
import { YOUEYE_GROUP, groupIdOf, isOtherGroup } from './address';
import { fillingOf, mostGrown } from './filling';
import {
  USAGE_SCHEMA, type Series, type SpineUsage, type SpineUsageLines, type SpineUsagePool, type UsageContainer, type UsageDisk,
  type UsageFilling, type UsageGroup, type UsageGrower, type UsageKept, type UsageLines, type UsageNumbers, type UsagePeople, type UsageReport,
} from './types';

/** An Incus custom volume, with the labels YouEye gave it. */
export interface LabelledVolume { project: string; pool: string; name: string; config: Record<string, string>; usedBy: string[] }

export interface UsageOwners {
  inventory: ContainerInventory;
  volumes: LabelledVolume[];
  apps: InstallMetadata[];
  retained: InstallMetadata[];
  /** Household folders' names by group; a group without one is shown by its id. */
  folders: Map<string, Partial<FolderNames>>;
  /** What people call a storage location (an Incus pool); without one a disk is called by its own name. */
  locations?: Map<string, string>;
}

const SHARED_DATABASE = 'youeye-postgres';
const DRIVE = 'youeye-drive';
/** Databases of YouEye's own parts in the shared PostgreSQL. */
const YOUEYE_DATABASES = new Set(['postgres', 'youeye', 'youeye_ui', 'youeye_id', 'pihole', 'pointer']);

/** Whose the bytes of a container's disk, a volume or a database are. */
type Place =
  | { of: 'group'; group: string; container?: string; database?: true }
  | { of: 'folder'; folder: string } | { of: 'homes' } | { of: 'time-machine' }
  | { of: 'removed-app'; app: string } | { of: 'update-copies'; app?: string } | { of: 'unknown' };

/** Finds whose something is; the same answers for the numbers now and for the history. */
export function placesOf(owners: UsageOwners) {
  const containers = new Map(owners.inventory.containers.map((entry) => [containerKey(entry.project, entry.name), entry]));
  const labels = new Map(owners.volumes.map((volume) => [`${volume.project}/${volume.pool}/${volume.name}`, volume]));
  const mainOf = new Map(owners.apps.map((meta) => [meta.appId, mainContainer(meta)?.containerName]));
  const recorded = new Map<string, { app: string; container: string }>();
  for (const meta of owners.apps) {
    for (const volume of meta.storageVolumes ?? []) {
      const key = `${volume.pool}/${volume.name}`;
      if (!volume.sharedGroup && !volume.attachmentOnly && !recorded.has(key)) recorded.set(key, { app: meta.appId, container: volume.containerName });
    }
  }
  const databases = new Map(owners.apps.flatMap((meta) => (meta.databaseMode === 'shared' || meta.databaseName
    ? [[meta.databaseName ?? meta.appId, meta.appId] as const] : [])));
  const removedVolumes = new Map(owners.retained.flatMap((meta) => (meta.storageVolumes ?? []).filter((volume) => !volume.sharedGroup)
    .map((volume) => [`${volume.pool}/${volume.name}`, meta.appId] as const)));
  const removedDatabases = new Map(owners.retained.flatMap((meta) => (meta.databaseName ? [[meta.databaseName, meta.appId] as const] : [])));

  function container(project: string, name: string): Place {
    const entry = containers.get(containerKey(project, name));
    if (!entry) return { of: 'unknown' };
    return { of: 'group', group: groupIdOf(entry), container: containerKey(project, name) };
  }

  function volume(project: string, pool: string, name: string): Place {
    const found = labels.get(`${project}/${pool}/${name}`);
    const config = found?.config ?? {};
    const kind = config['user.youeye.kind'];
    if (project === DEFAULT_PROJECT) {
      if (kind === 'home') return { of: 'homes' };
      if (kind === 'timemachine') return { of: 'time-machine' };
      if (kind === 'shared') return { of: 'folder', folder: config['user.youeye.storage_group'] || name.replace(/^ye-shared-/, '') };
      if (kind === 'drive-cache') return { of: 'group', group: YOUEYE_GROUP, container: containerKey(DEFAULT_PROJECT, DRIVE) };
      const app = config['user.youeye.app_id'];
      if (config['user.youeye.update_operation']) return { of: 'update-copies', app: mainOf.has(app) ? app : undefined };
      const owner = recorded.get(`${pool}/${name}`);
      if (owner) {
        // A container the app no longer has: its volume lies with the main one, so an app's containers add up to the app.
        const there = containers.get(containerKey(DEFAULT_PROJECT, owner.container))?.kind === 'app';
        return { of: 'group', group: owner.app, container: containerKey(DEFAULT_PROJECT, (there ? owner.container : mainOf.get(owner.app)) ?? '') };
      }
      const removed = removedVolumes.get(`${pool}/${name}`);
      if (removed) return { of: 'removed-app', app: removed };
      if (kind === 'app' && mainOf.has(app)) return { of: 'group', group: app, container: containerKey(DEFAULT_PROJECT, mainOf.get(app) ?? '') };
    }
    // A volume nobody recorded lies with the container that mounts it, when only one does.
    const users = [...new Set(found?.usedBy ?? [])];
    return users.length === 1 && containers.get(users[0])?.kind === 'unknown'
      ? { of: 'group', group: groupIdOf(containers.get(users[0])!), container: users[0] } : { of: 'unknown' };
  }

  function database(name: string): Place {
    const app = databases.get(name);
    if (app) return { of: 'group', group: app, database: true };
    const removed = removedDatabases.get(name);
    if (removed) return { of: 'removed-app', app: removed };
    // YouEye's own, and what nobody recorded: the shared database's.
    return { of: 'group', group: YOUEYE_GROUP, ...(YOUEYE_DATABASES.has(name) ? { database: true as const } : {}) };
  }
  return { container, volume, database };
}

const add = (a: number | null | undefined, b: number | null | undefined): number | null => (a == null ? b ?? null : b == null ? a : a + b);

/** Two lines added step by step: a step only one of them knows is that one's. */
export function addSeries(a: Series | undefined, b: Series | undefined): Series {
  if (!a || !b) return [...(a ?? b ?? [])];
  return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => add(a[i], b[i]));
}
function subtractSeries(a: Series, b: Series): Series {
  return a.map((value, i) => (value == null ? null : Math.max(0, value - (b[i] ?? 0))));
}

/**
 * How a line changed over its range: its last known value less its first; null when that can't be told. With `counted`
 * (its disk's line), something that began later than the counting did began at 0, and what is gone by now is not told.
 */
export function growthOf(series: Series | undefined, counted?: Series): number | null {
  const at = (series ?? []).flatMap((value, i) => (value == null ? [] : [i]));
  if (!series || !at.length) return null;
  const last = series[at[at.length - 1]]!;
  if (counted && at[at.length - 1] < counted.findLastIndex((value) => value != null)) return null;
  const began = counted?.findIndex((value) => value != null) ?? -1;
  if (began >= 0 && at[0] > began) return last;
  return at.length > 1 ? last - series[at[0]]! : null;
}

/** At most `points` steps, each the average of those it stands for (storage: the last one). */
export function thin(series: Series, points: number, last = false): Series {
  if (series.length <= points) return series;
  const size = Math.ceil(series.length / points);
  const thinned: Series = [];
  // From the end, so the newest step is always a whole one.
  for (let end = series.length; end > 0; end -= size) {
    const known = series.slice(Math.max(0, end - size), end).filter((value): value is number => value != null);
    thinned.unshift(!known.length ? null : last ? known[known.length - 1] : known.reduce((sum, value) => sum + value, 0) / known.length);
  }
  return thinned;
}
/** Steps of a small line in the table. */
export const SMALL_LINE_STEPS = 48;
function thinLines(lines: UsageLines): UsageLines {
  return { cpu: thin(lines.cpu, SMALL_LINE_STEPS), memory: thin(lines.memory, SMALL_LINE_STEPS), storage: thin(lines.storage, SMALL_LINE_STEPS, true),
    ...(lines.gpu ? { gpu: thin(lines.gpu, SMALL_LINE_STEPS) } : {}) };
}

const noLines = (): UsageLines => ({ cpu: [], memory: [], storage: [] });
const linesOf = (from: SpineUsageLines): UsageLines => ({ cpu: from.cpu_percent, memory: from.memory_bytes, storage: [],
  ...(from.gpu_percent ? { gpu: from.gpu_percent } : {}) });

/** The shared PostgreSQL's room is told by database, in the apps; YouEye's own part of it is under what lies outside the containers. */
const isSharedDatabase = (group: Pick<UsageGroup, 'kind'>, container: UsageContainer) => group.kind === 'youeye' && container.name === SHARED_DATABASE;

interface Building extends UsageGroup { byKey: Map<string, UsageContainer> }

/**
 * The report. With a range (`spine.history`) every processor, memory and GPU number is the range's average and each
 * entry has its lines; `whole` names one group that keeps every step of them, for its page.
 */
export function joinUsage(spine: SpineUsage, owners: UsageOwners, options: { whole?: string; problems?: string[] } = {}): UsageReport {
  const { live, storage, history } = spine;
  const places = placesOf(owners);
  const entries = new Map(owners.inventory.containers.map((entry) => [containerKey(entry.project, entry.name), entry]));
  const groups = new Map<string, Building>();
  const group = (id: string, kind: UsageGroup['kind']): Building => {
    const existing = groups.get(id);
    if (existing) return existing;
    const made: Building = { id, kind, cpu: null, memory: null, storage: null, containers: [], byKey: new Map(), ...(history ? { lines: noLines() } : {}) };
    groups.set(id, made);
    return made;
  };
  // Every container there is has its place, whether or not anything was measured of it.
  for (const app of owners.apps) group(app.appId, 'app');
  group(YOUEYE_GROUP, 'youeye');
  for (const entry of owners.inventory.containers) {
    const key = containerKey(entry.project, entry.name);
    const place = places.container(entry.project, entry.name);
    if (place.of !== 'group') continue;
    const in_ = group(place.group, entry.kind);
    const container: UsageContainer = { project: entry.project, name: entry.name, cpu: null, memory: null, storage: null, ...(history ? { lines: noLines() } : {}) };
    in_.byKey.set(key, container);
    in_.containers.push(container);
  }
  const containerAt = (place: Place): UsageContainer | undefined => (place.of === 'group' && place.container
    ? groups.get(place.group)?.byKey.get(place.container) : undefined);

  // Processor, memory and GPU.
  if (history) {
    for (const measured of history.containers) {
      const container = containerAt(places.container(measured.project, measured.name));
      if (!container) continue; // a container that is gone: it is in the box's line only
      Object.assign(container, { cpu: measured.cpu_percent_average, memory: measured.memory_bytes_average },
        measured.gpu_percent ? { gpu: measured.gpu_percent_average ?? null } : {});
      container.lines = linesOf(measured);
    }
  } else {
    for (const measured of live?.containers ?? []) {
      const container = containerAt(places.container(measured.project, measured.name));
      if (!container) continue;
      Object.assign(container, { cpu: measured.cpu_percent, memory: add(measured.memory_bytes, measured.memory_bytes == null ? null : measured.swap_bytes) },
        measured.gpu_percent !== undefined ? { gpu: measured.gpu_percent } : {});
    }
  }

  // Storage: every byte of each disk goes to exactly one place.
  const poolOf = new Map((storage?.pools ?? []).flatMap((pool) => pool.incus_pools.map((name) => [name, pool.name] as const)));
  const main = storage?.pools.find((pool) => pool.main) ?? storage?.pools[0];
  const tallies = new Map((storage?.pools ?? []).map((pool) => [pool.name, tallyOf(pool)]));
  const mainTally = main && tallies.get(main.name);
  const tally = (incusPool: string) => tallies.get(poolOf.get(incusPool) ?? '');
  /** A kept container's line on its disk: what a removed app left, or a copy an update keeps. */
  const keptOf = (in_: { kind: UsageGroup['kind'] }, place: { container?: string }): string | null => {
    if (in_.kind !== 'kept') return null;
    const entry = place.container ? entries.get(place.container) : undefined;
    return entry?.kept === 'removed-app' && entry.appId ? `removed:${entry.appId}` : 'update-copies';
  };
  const put = (place: Place, on: Tally | undefined, bytes: number, snapshots: number) => {
    if (place.of === 'group') {
      const in_ = groups.get(place.group)!;
      const container = containerAt(place);
      const kept = in_.kind === 'app' && snapshots > 0;
      const own = bytes + (kept ? 0 : snapshots);
      if (place.database) {
        if (in_.kind === 'app') in_.database = { storage: (in_.database?.storage ?? 0) + own };
        else under.storage = add(under.storage, own);
      } else if (container && !isSharedDatabase(in_, container)) container.storage = add(container.storage, own);
      else if (in_.kind === 'youeye') under.storage = add(under.storage, own);
      in_.storage = add(in_.storage, own);
      const of = place.container ? entries.get(place.container)?.appId : undefined;
      if (keptOf(in_, place)?.startsWith('removed:')) on?.removed(of!, own);
      else if (in_.kind === 'kept') on?.copies(of, own);
      else on?.group(in_.kind, own);
      if (kept) on?.copies(in_.id, snapshots);
    } else if (place.of === 'folder' || place.of === 'homes' || place.of === 'time-machine') {
      on?.people(place, bytes);
      on?.versions(snapshots);
    } else if (place.of === 'removed-app') on?.removed(place.app, bytes + snapshots);
    else if (place.of === 'update-copies') on?.copies(place.app, bytes + snapshots);
    else on?.unknown(bytes + snapshots);
  };
  const under: NonNullable<UsageGroup['underneath']> = { cpu: null, memory: null, storage: null, reserved: null, ...(history ? { lines: noLines() } : {}) };
  for (const container of storage?.containers ?? []) put(places.container(container.project, container.name), tally(container.pool), container.bytes, container.snapshot_bytes);
  for (const volume of storage?.volumes ?? []) put(places.volume(volume.project, volume.pool, volume.name), tally(volume.pool), volume.bytes, volume.snapshot_bytes);
  for (const database of storage?.databases ?? []) put(places.database(database.name), mainTally, database.bytes, 0);
  const youeye = groups.get(YOUEYE_GROUP)!;
  for (const pool of storage?.pools ?? []) {
    const own = pool.reserved_bytes + pool.image_bytes + pool.other_bytes;
    under.storage = add(under.storage, own);
    under.reserved = add(under.reserved, pool.reserved_bytes);
    youeye.storage = add(youeye.storage, own);
    tallies.get(pool.name)!.group('youeye', own);
  }

  // The storage's history, by the same places.
  if (history) {
    const put = (place: Place, on: Tally | undefined, bytes: Series, snapshots: Series | undefined) => {
      if (place.of !== 'group') {
        const people = place.of === 'folder' || place.of === 'homes' || place.of === 'time-machine';
        on?.line(lineOf(place), people ? bytes : addSeries(bytes, snapshots));
        if (people && snapshots) on?.line('versions', snapshots);
        return;
      }
      const in_ = groups.get(place.group)!;
      on?.line(keptOf(in_, place) ?? `group:${place.group}`, in_.kind === 'app' ? bytes : addSeries(bytes, snapshots));
      if (in_.kind === 'app' && snapshots) on?.line('update-copies', snapshots);
      const own = in_.kind === 'app' ? bytes : addSeries(bytes, snapshots);
      const container = containerAt(place);
      in_.lines!.storage = addSeries(in_.lines!.storage.length ? in_.lines!.storage : undefined, own);
      if (place.database && in_.kind === 'app' && in_.database) in_.database.lines = { storage: addSeries(in_.database.lines?.storage, own) };
      else if (container && !isSharedDatabase(in_, container)) container.lines!.storage = addSeries(container.lines!.storage.length ? container.lines!.storage : undefined, own);
      else if (in_.kind === 'youeye') under.lines!.storage = addSeries(under.lines!.storage.length ? under.lines!.storage : undefined, own);
    };
    // The history doesn't say where a container's disk lies: where it lies now.
    const poolsNow = new Map((storage?.containers ?? []).map((container) => [containerKey(container.project, container.name), container.pool]));
    for (const container of history.storage.containers) put(places.container(container.project, container.name), tally(poolsNow.get(containerKey(container.project, container.name)) ?? '') ?? mainTally, container.bytes, container.snapshot_bytes);
    for (const volume of history.storage.volumes) put(places.volume(volume.project, volume.pool, volume.name), tally(volume.pool), volume.bytes, volume.snapshot_bytes);
    for (const database of history.storage.databases) put(places.database(database.name), mainTally, database.bytes, undefined);
    for (const pool of history.storage.pools) {
      const on = tallies.get(pool.name);
      put({ of: 'group', group: YOUEYE_GROUP }, on, addSeries(addSeries(pool.reserved_bytes, pool.image_bytes), pool.other_bytes), undefined);
      on?.line('used', pool.used_bytes);
    }
  }

  // Each group is the sum of its containers; YouEye itself also takes what runs outside every one of them.
  const boxNow: UsageReport['box'] = history
    ? { cpu: history.box.cpu_percent_average, memory: history.box.memory_bytes_average, storage: null,
      ...(history.box.gpu_percent ? { gpu: history.box.gpu_percent_average ?? null } : {}),
      memoryTotal: live?.box.memory_total_bytes ?? null, fileCache: live?.box.zfs_cache_bytes ?? null, swapped: live?.box.swap_used_bytes ?? null,
      lines: { ...linesOf(history.box), storage: main ? history.storage.pools.find((pool) => pool.name === main.name)?.used_bytes ?? [] : [] } }
    : { cpu: live?.box.cpu_percent ?? null, memory: add(live?.box.memory_used_bytes, live?.box.memory_used_bytes == null ? null : live.box.swap_used_bytes), storage: null,
      ...(live?.box.gpu_percent !== undefined ? { gpu: live.box.gpu_percent } : {}),
      memoryTotal: live?.box.memory_total_bytes ?? null, fileCache: live?.box.zfs_cache_bytes ?? null, swapped: live?.box.swap_used_bytes ?? null };
  boxNow.storage = main?.used_bytes ?? null;
  for (const in_ of groups.values()) {
    for (const container of in_.containers) {
      sumInto(in_, container);
      if (in_.lines && container.lines) sumLines(in_.lines, container.lines);
    }
  }
  const measured = [...groups.values()].reduce<UsageNumbers>((sum, in_) => sumInto(sum, in_), { cpu: null, memory: null, storage: null });
  under.cpu = boxNow.cpu == null ? null : Math.max(0, boxNow.cpu - (measured.cpu ?? 0));
  under.memory = boxNow.memory == null ? null : Math.max(0, boxNow.memory - (measured.memory ?? 0));
  if (under.lines && boxNow.lines) {
    const all = noLines();
    for (const in_ of groups.values()) sumLines(all, in_.lines!);
    under.lines.cpu = subtractSeries(boxNow.lines.cpu, all.cpu);
    under.lines.memory = subtractSeries(boxNow.lines.memory, all.memory);
    sumLines(youeye.lines!, { ...under.lines, storage: [] });
  }
  sumInto(youeye, under);
  youeye.underneath = under;

  const counted = history?.storage.pools.find((pool) => pool.name === main?.name)?.used_bytes;
  const finished = [...groups.values()].map((building): UsageGroup => {
    const in_: UsageGroup & { byKey?: unknown } = building;
    delete in_.byKey;
    if (!history) return in_;
    const whole = options.whole === in_.id;
    const lined: Array<{ lines?: UsageLines; grew?: number | null }> = [in_, ...in_.containers, ...(in_.underneath ? [in_.underneath] : [])];
    for (const entry of lined) {
      entry.grew = growthOf(entry.lines?.storage, counted);
      if (entry.lines && !whole) entry.lines = thinLines(entry.lines);
    }
    return in_;
  });
  if (boxNow.lines) {
    boxNow.grew = growthOf(boxNow.lines.storage);
    boxNow.lines = thinLines(boxNow.lines);
  }

  const filling = history?.range === 'day' ? [...tallies.values()].flatMap((entry) => entry.filling(owners, history.storage_step_seconds)) : [];

  return {
    schema: USAGE_SCHEMA, available: true, readAt: spine.read_at, countingSince: spine.counting_since ?? null, countedAt: storage?.counted_at ?? null,
    cores: live?.cores ?? null, box: boxNow, groups: finished, disks: [...tallies.values()].map((entry) => entry.disk(owners)),
    ...(history?.range === 'day' ? { filling: filling.sort((a, b) => a.days - b.days) } : {}),
    ...(history ? { range: { range: history.range, from: history.from, to: history.to, stepSeconds: history.step_seconds, storageStepSeconds: history.storage_step_seconds } } : {}),
    problems: [...(options.problems ?? []), ...(storage?.problems ?? []), ...owners.inventory.damaged.map((app) => `record:${app}`)],
  };
}

/** Adds processor, memory and GPU; storage is added where its bytes are placed. */
function sumInto<T extends UsageNumbers>(sum: T, part: UsageNumbers): T {
  sum.cpu = add(sum.cpu, part.cpu);
  sum.memory = add(sum.memory, part.memory);
  if (part.gpu !== undefined) sum.gpu = part.gpu == null ? sum.gpu ?? null : Math.min(100, (sum.gpu ?? 0) + part.gpu);
  return sum;
}
function sumLines(sum: UsageLines, part: UsageLines): void {
  if (part.cpu.length) sum.cpu = addSeries(sum.cpu.length ? sum.cpu : undefined, part.cpu);
  if (part.memory.length) sum.memory = addSeries(sum.memory.length ? sum.memory : undefined, part.memory);
  if (part.gpu) sum.gpu = addSeries(sum.gpu, part.gpu).map((value) => (value == null ? null : Math.min(100, value)));
}

/** The name of a place's line in its disk's history. */
function lineOf(place: Exclude<Place, { of: 'group' }>): string {
  return place.of === 'folder' ? `folder:${place.folder}` : place.of === 'removed-app' ? `removed:${place.app}` : place.of;
}

interface Tally {
  group(kind: 'app' | 'youeye' | 'unknown', bytes: number): void;
  people(place: { of: 'folder'; folder: string } | { of: 'homes' } | { of: 'time-machine' }, bytes: number): void;
  versions(bytes: number): void;
  removed(app: string, bytes: number): void;
  copies(app: string | undefined, bytes: number): void;
  unknown(bytes: number): void;
  /** Adds to the history of one place on this disk. */
  line(place: string, bytes: Series): void;
  disk(owners: UsageOwners): UsageDisk;
  filling(owners: UsageOwners, stepSeconds: number): UsageFilling[];
}

const diskName = (pool: SpineUsagePool, owners: UsageOwners) => pool.incus_pools.map((name) => owners.locations?.get(name)).find(Boolean) ?? pool.name;

function tallyOf(pool: SpineUsagePool): Tally {
  const sums = { apps: 0, youeye: 0, unknown: 0, versions: 0, copies: 0, homes: null as number | null, timeMachine: null as number | null };
  const folders = new Map<string, number>();
  const removed = new Map<string, number>();
  const copied = new Set<string>();
  const lines = new Map<string, Series>();
  /** Nothing without a range; null when it can't be told. */
  const grew = (place: string) => (lines.has('used') ? { grew: growthOf(lines.get(place), lines.get('used')) } : {});
  return {
    line(place, bytes) { lines.set(place, addSeries(lines.get(place), bytes)); },
    filling(owners, stepSeconds) {
      const soon = fillingOf(lines.get('used') ?? [], pool.available_bytes, stepSeconds);
      if (!soon) return [];
      const growers = [...lines].flatMap(([place, series]): UsageGrower[] => {
        const more = { grew: growthOf(series, lines.get('used')) ?? 0 };
        if (place === 'used') return [];
        const id = place.slice(place.indexOf(':') + 1);
        if (place === `group:${YOUEYE_GROUP}`) return [{ kind: 'youeye', ...more }];
        if (isOtherGroup(id) && place.startsWith('group:')) return [{ kind: 'container', name: id.split('/').pop() ?? id, ...more }];
        if (place.startsWith('group:')) return [{ kind: 'app', app: id, ...more }];
        if (place.startsWith('removed:')) return [{ kind: 'removed-app', app: id, ...more }];
        if (place.startsWith('folder:')) return [{ kind: 'folder', folder: id, names: owners.folders.get(id) ?? {}, ...more }];
        return [{ kind: place as 'homes' | 'time-machine' | 'versions' | 'update-copies' | 'unknown', ...more }];
      });
      return [{ pool: pool.name, disk: diskName(pool, owners), main: pool.main, ...soon, most: mostGrown(growers) }];
    },
    group(kind, bytes) {
      if (kind === 'app') sums.apps += bytes;
      else sums[kind] += bytes;
    },
    people(place, bytes) {
      if (place.of === 'folder') folders.set(place.folder, (folders.get(place.folder) ?? 0) + bytes);
      else if (place.of === 'homes') sums.homes = (sums.homes ?? 0) + bytes;
      else sums.timeMachine = (sums.timeMachine ?? 0) + bytes;
    },
    versions(bytes) { sums.versions += bytes; },
    removed(app, bytes) { removed.set(app, (removed.get(app) ?? 0) + bytes); },
    copies(app, bytes) { sums.copies += bytes; if (app) copied.add(app); },
    unknown(bytes) { sums.unknown += bytes; },
    disk(owners) {
      const uses = (folder: string) => owners.apps.filter((meta) => meta.sharedFolders?.includes(folder)
        || meta.storageVolumes?.some((volume) => volume.sharedGroup === folder)
        || meta.householdFolders?.some((entry) => entry.space === folder)).map((meta) => meta.appId);
      const people: UsagePeople[] = [...folders].map(([folder, bytes]): UsagePeople => ({
        kind: 'folder', folder, names: owners.folders.get(folder) ?? {}, bytes, apps: uses(folder), ...grew(`folder:${folder}`) }));
      if (sums.homes != null) people.push({ kind: 'homes', bytes: sums.homes, ...grew('homes') });
      if (sums.timeMachine != null) people.push({ kind: 'time-machine', bytes: sums.timeMachine, ...grew('time-machine') });
      const kept: UsageKept[] = [...removed].map(([app, bytes]): UsageKept => ({ kind: 'removed-app', app, bytes, ...grew(`removed:${app}`) }));
      if (sums.copies) kept.push({ kind: 'update-copies', apps: [...copied].sort(), bytes: sums.copies, ...grew('update-copies') });
      if (sums.versions) kept.push({ kind: 'versions', bytes: sums.versions, ...grew('versions') });
      return {
        name: diskName(pool, owners), locations: pool.incus_pools, main: pool.main, total: pool.used_bytes + pool.available_bytes, used: pool.used_bytes, free: pool.available_bytes,
        people: people.sort((a, b) => b.bytes - a.bytes), apps: sums.apps, kept: kept.sort((a, b) => b.bytes - a.bytes), youeye: sums.youeye, unknown: sums.unknown, ...grew('used'),
      };
    },
  };
}

/** The report of a box whose Spine doesn't measure yet. */
export function usageUnavailable(): UsageReport {
  return { schema: USAGE_SCHEMA, available: false, readAt: null, countingSince: null, countedAt: null, cores: null,
    box: { cpu: null, memory: null, storage: null, memoryTotal: null, fileCache: null, swapped: null }, groups: [], disks: [], problems: [] };
}
