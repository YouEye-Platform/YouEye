/** Reads what one container's page shows (details.ts), and its log. Only a container the inventory has is ever asked about. */
import { incusRequest } from '@/lib/incus/server';
import { boxAddress } from '@/lib/market/app-ports';
import { emptyHouseholdRecord, readHouseholdRecord } from '@/lib/market/household-folders';
import { SpineAPIError, spineClient } from '@/lib/spine/client';
import { readSpineNow, readVolumes } from '@/lib/usage/read';
import { detailsOf, type ContainerDetails, type DetailInput, type RawSnapshot } from './details';
import { DEFAULT_PROJECT } from './inventory';
import { readInventory } from './read';

async function find(project: string, name: string, fresh = false) {
  const { inventory, apps } = await readInventory(fresh);
  const entry = inventory.containers.find((container) => container.project === project && container.name === name);
  return entry ? { entry, app: apps.find((meta) => meta.appId === entry.appId) } : null;
}

async function incus<T>(path: string): Promise<T | null> {
  const response = await incusRequest<T>('GET', path);
  if (response.type === 'error') {
    if (response.error_code === 404) return null;
    throw new Error(response.error || `Incus did not answer ${path}`);
  }
  return response.metadata ?? null;
}

/** null: the box has no such container. */
export async function readContainer(project: string, name: string): Promise<ContainerDetails | null> {
  const found = await find(project, name);
  if (!found) return null;
  const { entry, app } = found;
  const [household, storage] = await Promise.all([
    readHouseholdRecord().catch(emptyHouseholdRecord), readSpineNow().then((spine) => spine.storage, () => undefined)]);
  const input: DetailInput = {
    entry, app, household, boxAddress: boxAddress(), instance: {}, state: null, snapshots: [], volumes: new Map(),
    bytes: {
      root: storage?.containers.find((counted) => counted.project === project && counted.name === name)?.bytes ?? null,
      volume: (pool, volume) => storage?.volumes.find((counted) => counted.pool === pool && counted.name === volume)?.bytes ?? null,
    },
  };
  if (entry.state === 'missing') return detailsOf(input);
  const at = `/1.0/instances/${encodeURIComponent(entry.name)}`;
  const of = `project=${encodeURIComponent(entry.project)}`;
  const [instance, state, snapshots, volumes] = await Promise.all([
    incus<DetailInput['instance']>(`${at}?${of}`),
    entry.state === 'running' ? incus<DetailInput['state'] & object>(`${at}/state?${of}`).catch(() => null) : null,
    incus<RawSnapshot[]>(`${at}/snapshots?recursion=1&${of}`).catch(() => null), readVolumes()]);
  if (!instance) return null; // it went away meanwhile
  const mine = new Set(Object.values(instance.expanded_devices ?? {}).flatMap((device) => (
    device.type === 'disk' && typeof device.pool === 'string' && typeof device.source === 'string' ? [`${device.pool}/${device.source.split('/')[0]}`] : [])));
  await Promise.all(volumes.filter((volume) => mine.has(`${volume.pool}/${volume.name}`)).map(async ({ project: owner, pool, name: volume, config }) => {
    const kind = config['user.youeye.kind'];
    const list = kind === 'home' || kind === 'shared' || kind === 'timemachine' ? null : await incus<RawSnapshot[]>(
      `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(volume)}/snapshots?recursion=1&project=${encodeURIComponent(owner)}`).catch(() => null);
    input.volumes.set(`${pool}/${volume}`, { kind, folder: config['user.youeye.storage_group'], snapshots: list ?? [] });
  }));
  return detailsOf({ ...input, instance, state, snapshots: snapshots ?? [] });
}

export const CONTAINER_LOG_SCHEMA = 'youeye.container-log.v1';
export const CONTAINER_LOG_LINES = 500;

export interface ContainerLogAnswer {
  schema: typeof CONTAINER_LOG_SCHEMA;
  /** false: this box's Spine can't read it yet (it comes with the next System update). */
  available: boolean;
  text: string;
  /** Why there is no text. */
  reason?: 'no-log' | 'stopped' | 'unreadable';
}

/** What a terminal would do with it is no part of a log: colour and cursor codes, and the other control characters. */
export function plainLog(text: string): string {
  return text
     
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[[(][0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_a-z]/g, '')
    .replace(/\r\n/g, '\n')
    // A progress line written over and over: its last state.
    .replace(/^.*\r(?=[^\n])/gm, '')
     
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

/** The newest lines as plain text, passwords and keys already taken out by Spine. null: no such container. */
export async function readContainerLog(project: string, name: string): Promise<ContainerLogAnswer | null> {
  const found = await find(project, name);
  if (!found) return null;
  const answer = (more: Omit<ContainerLogAnswer, 'schema'>): ContainerLogAnswer => ({ schema: CONTAINER_LOG_SCHEMA, ...more });
  // Somebody's own containers live in projects of their own: YouEye doesn't look into those.
  if (project !== DEFAULT_PROJECT || found.entry.state === 'missing') return answer({ available: true, text: '', reason: 'no-log' });
  try {
    const log = await spineClient.containerLogs(found.entry.name, CONTAINER_LOG_LINES);
    const { reason } = log;
    return answer({ available: true, text: plainLog(log.text), ...(reason ? { reason } : {}) });
  } catch (error) {
    if (error instanceof SpineAPIError && error.statusCode === 404) {
      // Gone in this moment, or a Spine without the route.
      return await find(project, name, true) ? answer({ available: false, text: '' }) : null;
    }
    throw error;
  }
}

