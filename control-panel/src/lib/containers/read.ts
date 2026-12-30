/** Reads what the container inventory joins (inventory.ts), kept a few seconds: the Usage page asks every 5. */
import { listIssues, type HealthIssue } from '@/lib/health/issues';
import { incusRequest } from '@/lib/incus/server';
import { isContainerMaintenanceActive } from '@/lib/maintenance/container-maintenance';
import { listRetainedApps, scanInstalledApps } from '@/lib/market/metadata';
import type { InstallMetadata } from '@/lib/market/types';
import { remember } from '@/lib/remember';
import { buildInventory, type ContainerApp, type ContainerInventory, type IncusInstance } from './inventory';

/** Incus did not answer, so nothing can be said about any container. */
export class ContainersUnreadableError extends Error {
  constructor(cause: unknown) {
    super(`Incus did not list the containers: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'ContainersUnreadableError';
  }
}

async function readInstances(): Promise<IncusInstance[]> {
  try {
    const response = await incusRequest<IncusInstance[]>('GET', '/1.0/instances?recursion=1&all-projects=true');
    if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error(response.error || 'no list');
    return response.metadata;
  } catch (error) {
    throw new ContainersUnreadableError(error);
  }
}

type AppFace = Pick<ContainerApp, 'name' | 'icon' | 'iconDark' | 'category'>;
const FACES_MS = 5 * 60_000;
const faces = new Map<string, { at: number; face: AppFace }>();

/** Names and pictures as the app list has them (api/apps/unified): the Market's, else the installed copy. */
async function readFaces(apps: InstallMetadata[]): Promise<Map<string, AppFace>> {
  const key = (meta: InstallMetadata) => `${meta.appId}\n${meta.manifestDigest ?? ''}\n${meta.sourceId ?? ''}`;
  const now = Date.now();
  const missing = apps.filter((meta) => !(now - (faces.get(key(meta))?.at ?? -FACES_MS) < FACES_MS));
  if (missing.length) {
    const [{ fetchManifest }, { readInstalledAppManifest }, { darkIconAddress, iconsOfInstalled }] = await Promise.all([
      import('@/lib/market/catalog'), import('@/lib/market/frozen-manifest'), import('@/lib/market/app-icons-sync')]);
    const icons = await iconsOfInstalled(missing).catch(() => new Map<string, never>());
    await Promise.all(missing.map(async (meta) => {
      const manifest = await fetchManifest(meta.appId).catch(() => readInstalledAppManifest(meta.appId)).catch(() => null);
      if (!manifest) return;
      const dark = darkIconAddress(icons.get(meta.appId));
      faces.set(key(meta), { at: now, face: {
        name: manifest.metadata.name || meta.appId, icon: manifest.metadata.iconUrl || manifest.metadata.icon || null,
        ...(dark ? { iconDark: dark } : {}), ...(manifest.metadata.category ? { category: manifest.metadata.category } : {}) } });
    }));
    for (const [name, { at }] of faces) if (now - at > 2 * FACES_MS) faces.delete(name);
  }
  return new Map(apps.flatMap((meta) => {
    const known = faces.get(key(meta));
    return known ? [[meta.appId, known.face] as const] : [];
  }));
}

/** Health's findings are read from PostgreSQL. One that can't be read leaves the containers' own states. */
const readIssues = remember('containers.issues', 15_000, () => listIssues().catch((error): HealthIssue[] => {
  console.warn('[containers] health issues not read:', error);
  return [];
}));

export interface InventorySources { inventory: ContainerInventory; apps: InstallMetadata[]; retained: InstallMetadata[] }

/** The inventory with the records it was made from (Usage joins its numbers to the same ones). */
export const readInventory = remember('containers.inventory', 2_000, async (): Promise<InventorySources> => {
  const [instances, installed, retained, issues] = await Promise.all([
    readInstances(), scanInstalledApps(), readRetained(), readIssues()]);
  const names = await readFaces([...installed.apps, ...retained.apps]);
  const damaged = [...new Set([...installed.damaged, ...retained.damaged])];
  return {
    inventory: buildInventory({ instances, apps: installed.apps, damaged, retained: retained.apps, issues, held: isContainerMaintenanceActive, names }),
    apps: installed.apps, retained: retained.apps,
  };
});

/** Removed apps whose data is kept. The whole list is refused when one record is damaged; that one is named then. */
async function readRetained(): Promise<{ apps: InstallMetadata[]; damaged: string[] }> {
  try {
    return { apps: await listRetainedApps(), damaged: [] };
  } catch (error) {
    const damaged = (error as { appIds?: unknown }).appIds;
    if (!Array.isArray(damaged)) throw error;
    return { apps: [], damaged: damaged.map(String) };
  }
}
