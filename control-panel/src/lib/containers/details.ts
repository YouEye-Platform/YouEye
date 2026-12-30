/**
 * One container's details for its page (docs/control-panel.md "Usage"): its network, disks, copies, image and limits.
 *
 * An allow list: every field of the answer is named here and made from a checked value. A container's `config`,
 * `environment.*`, `cloud-init.*`, `user.*` and device options are never passed on: apps keep passwords and keys there.
 */
import type { FolderNames } from '@/lib/market/household-dictionary';
import type { HouseholdRecord } from '@/lib/market/household-folders';
import { plainNames } from '@/lib/market/household-lines';
import { appHosts } from '@/lib/market/app-routes';
import type { InstallMetadata } from '@/lib/market/types';
import type { ContainerEntry } from './inventory';

export const CONTAINER_SCHEMA = 'youeye.container.v1';

export interface ContainerAddress { address: string; family: 4 | 6; network: 'box' | 'home' }
export interface ContainerPort { protocol: 'tcp' | 'udp'; port: number }
/** Who gets to it, and how. */
export type ContainerReach =
  | { by: 'address'; addresses: string[] }
  /** Every page of the box goes through it (Caddy). */
  | { by: 'every-page' }
  /** Devices at home ask it for names (Pi-hole). */
  | { by: 'names' }
  | { by: 'own-app' }
  | { by: 'youeye' }
  | { by: 'nobody' };
export type ContainerDisk =
  /** The container itself. */
  | { kind: 'root'; bytes: number | null }
  | { kind: 'volume'; name: string; path: string; readOnly: boolean; bytes: number | null }
  /** People's: named, never counted here. */
  | { kind: 'folder'; folder: string; names: Partial<FolderNames>; path: string; readOnly: boolean }
  | { kind: 'homes' | 'time-machine'; path: string; readOnly: boolean }
  /** A folder or a file of the box itself. */
  | { kind: 'host'; path: string; readOnly: boolean };
export interface ContainerSnapshot { name: string; at: string | null; why: 'before-update' | null }

export interface ContainerDetails {
  schema: typeof CONTAINER_SCHEMA;
  container: ContainerEntry;
  addresses: ContainerAddress[];
  /** Open on the home network. */
  ports: ContainerPort[];
  reach: ContainerReach;
  disks: ContainerDisk[];
  snapshots: ContainerSnapshot[];
  /** Absent: it may use the whole box. */
  limits: { memoryBytes?: number; cores?: number };
}

type Device = Record<string, unknown>;
export interface DetailInput {
  entry: ContainerEntry;
  /** `GET /1.0/instances/<name>`. */
  instance: { expanded_devices?: Record<string, Device>; devices?: Record<string, Device>; config?: Record<string, string>; expanded_config?: Record<string, string> };
  /** `GET /1.0/instances/<name>/state`. */
  state: { network?: Record<string, { addresses?: Array<{ family?: string; address?: string; scope?: string }> }> | null } | null;
  snapshots: RawSnapshot[];
  /** The kinds of this box's volumes (`<pool>/<name>`), by the label YouEye gave them. */
  volumes: Map<string, { kind?: string; folder?: string; snapshots?: RawSnapshot[] }>;
  /** What each volume holds, and the container itself, at the last hourly count. */
  bytes: { root: number | null; volume: (pool: string, name: string) => number | null };
  app?: InstallMetadata;
  household: Pick<HouseholdRecord, 'spaces' | 'folders'>;
  boxAddress: string | null;
}
export interface RawSnapshot { name?: string; created_at?: string; description?: string }

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV6 = /^[0-9a-f:]{2,45}$/i;
const VOLUME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PATH = /^\/[^\0\n\r]{0,1023}$/;
/** The NIC a container has on the home network itself (lib/incus/app-network.ts). */
const HOME_NIC = 'lan0';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function detailsOf(input: DetailInput): ContainerDetails {
  const devices = Object.values(input.instance.expanded_devices ?? input.instance.devices ?? {});
  return {
    schema: CONTAINER_SCHEMA, container: input.entry, addresses: addressesOf(input.state), ports: portsOf(devices, input.boxAddress),
    reach: reachOf(input.entry, input.app), disks: disksOf(devices, input), snapshots: snapshotsOf(devices, input),
    limits: limitsOf(input.instance.expanded_config ?? input.instance.config ?? {}),
  };
}

function addressesOf(state: DetailInput['state']): ContainerAddress[] {
  return Object.entries(state?.network ?? {}).filter(([nic]) => nic !== 'lo').flatMap(([nic, { addresses }]) => (addresses ?? []).flatMap((entry): ContainerAddress[] => {
    const address = text(entry.address);
    if (entry.scope !== 'global' || !(entry.family === 'inet6' ? IPV6 : IPV4).test(address)) return [];
    return [{ address, family: entry.family === 'inet6' ? 6 : 4, network: nic === HOME_NIC ? 'home' : 'box' }];
  })).sort((a, b) => a.family - b.family);
}

/** Ports the box itself listens on for it; not the doorways between containers. */
function portsOf(devices: Device[], boxAddress: string | null): ContainerPort[] {
  const ports = new Map<string, ContainerPort>();
  for (const device of devices) {
    if (device.type !== 'proxy' || device.bind === 'instance' || device.bind === 'guest') continue;
    const match = /^(tcp|udp):(.+):(\d{1,5}(?:[-,]\d{1,5})*)$/.exec(text(device.listen));
    if (!match || ![boxAddress, '0.0.0.0', '[::]', '::'].includes(match[2])) continue;
    for (const range of match[3].split(',')) {
      const [first, last = first] = range.split('-').map(Number);
      for (let port = first; port <= last && port < 65_536 && ports.size < 200; port += 1) ports.set(`${match[1]}:${port}`, { protocol: match[1] as 'tcp' | 'udp', port });
    }
  }
  return [...ports.values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

function reachOf(entry: ContainerEntry, app: InstallMetadata | undefined): ContainerReach {
  if (entry.kind === 'app') {
    const addresses = entry.role === 'main' && app ? appHosts(app) : [];
    return addresses.length ? { by: 'address', addresses } : { by: 'own-app' };
  }
  if (entry.kind !== 'youeye') return { by: 'nobody' };
  if (entry.youeye === 'caddy') return { by: 'every-page' };
  return { by: entry.youeye === 'pihole' ? 'names' : 'youeye' };
}

function disksOf(devices: Device[], input: DetailInput): ContainerDisk[] {
  const disks: ContainerDisk[] = [];
  for (const device of devices) {
    if (device.type !== 'disk') continue;
    const path = text(device.path);
    if (path === '/') {
      disks.push({ kind: 'root', bytes: input.bytes.root });
      continue;
    }
    if (!PATH.test(path)) continue;
    const readOnly = device.readonly === 'true' || device.readonly === true;
    const [name, ...rest] = text(device.source).split('/');
    const pool = text(device.pool);
    if (!pool || !VOLUME.test(name)) {
      disks.push({ kind: 'host', path, readOnly });
      continue;
    }
    const volume = input.volumes.get(`${pool}/${name}`);
    if (volume?.kind === 'home') disks.push({ kind: 'homes', path, readOnly });
    else if (volume?.kind === 'timemachine') disks.push({ kind: 'time-machine', path, readOnly });
    else if (volume?.kind === 'shared') disks.push({ kind: 'folder', ...folderOf(volume.folder || name.replace(/^ye-shared-/, ''), rest.join('/'), input.household), path, readOnly });
    else disks.push({ kind: 'volume', name, path, readOnly, bytes: input.bytes.volume(pool, name) });
  }
  const order = ['root', 'volume', 'folder', 'homes', 'time-machine', 'host'];
  return disks.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || ('path' in a && 'path' in b ? a.path.localeCompare(b.path) : 0));
}

/** The household folder at `at` of a space (Films, in Media), else the space itself. */
function folderOf(space: string, at: string, household: DetailInput['household']): { folder: string; names: Partial<FolderNames> } {
  if (at) {
    for (const [kind, folder] of Object.entries(household.folders)) {
      if (folder.space !== space) continue;
      if (folder.at === at) return { folder: kind, names: folder.names };
      const part = folder.parts?.find((candidate) => candidate.at === at);
      if (part) return { folder: `${kind}/${part.id}`, names: part.names };
    }
  }
  return { folder: space, names: household.spaces[space]?.names ?? plainNames(space) };
}

/** Its own and those of its volumes; an update takes one of each volume at the same moment, said once. */
function snapshotsOf(devices: Device[], input: DetailInput): ContainerSnapshot[] {
  const own = devices.flatMap((device) => (device.type === 'disk' && device.path !== '/' && text(device.pool)
    ? input.volumes.get(`${text(device.pool)}/${text(device.source).split('/')[0]}`) ?? [] : []))
    .filter((volume) => volume.kind !== 'home' && volume.kind !== 'timemachine' && volume.kind !== 'shared');
  const found = new Map<string, ContainerSnapshot>();
  for (const snapshot of [...input.snapshots, ...own.flatMap((volume) => volume.snapshots ?? [])]) {
    // Incus names them "<volume>/<snapshot>".
    const name = text(snapshot.name).split('/').pop() ?? '';
    if (!VOLUME.test(name) || found.has(name)) continue;
    const at = Date.parse(text(snapshot.created_at));
    found.set(name, { name, at: Number.isFinite(at) && at > 86_400_000 ? new Date(at).toISOString() : null,
      why: name.startsWith('update-') || text(snapshot.description).startsWith('youeye-app-update:') ? 'before-update' : null });
  }
  return [...found.values()].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.name.localeCompare(b.name));
}

const UNITS: Record<string, number> = { '': 1, B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, TiB: 2 ** 40 };

function limitsOf(config: Record<string, string>): ContainerDetails['limits'] {
  const limits: ContainerDetails['limits'] = {};
  const memory = /^(\d{1,15})(B|[kK]B|[MGT]B|[KMGT]iB)?$/.exec(text(config['limits.memory']));
  // A soft limit is Health's own, for as long as the box runs short of memory.
  if (memory && config['limits.memory.enforce'] !== 'soft') limits.memoryBytes = Number(memory[1]) * UNITS[memory[2] ?? ''];
  const cores = text(config['limits.cpu']);
  if (/^\d{1,4}$/.test(cores)) limits.cores = Number(cores);
  else if (/^\d{1,4}(-\d{1,4})?(,\d{1,4}(-\d{1,4})?)*$/.test(cores)) {
    limits.cores = cores.split(',').reduce((sum, range) => { const [first, last = first] = range.split('-').map(Number); return sum + Math.max(0, last - first + 1); }, 0);
  }
  return limits;
}

