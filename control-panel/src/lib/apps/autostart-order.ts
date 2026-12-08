/**
 * The order Incus starts the box's containers in at boot.
 *
 * Incus starts every container with `boot.autostart` once it is up: first those with neither
 * `boot.autostart.priority` nor `boot.autostart.delay` (a few at a time, in no given order), then the others one by
 * one, highest priority first, ties by name. With no priorities an app could start before the database it uses and
 * exit (an app before the shared PostgreSQL, an app's main container before its own database), until the Control
 * Panel started it again.
 *
 * So: an app's database and cache containers carry no priority (Incus starts them first); then the shared
 * PostgreSQL (100); the dashboard, Pointer and Caddy (90); an app's sidecars (30), workers (20) and main containers
 * (10). Priorities mean the same on every Incus a box can have, so they are safe before and after a System update and
 * after a rollback. Spine starts the containers it held for a System update in the same order (its own copy of this
 * rule). The deployers write the priority when they create a container; `reconcileAutostartOrder` writes it once on
 * containers created before.
 */
import type { ContainerMeta } from '@/lib/market/types';
import { containerTargets, type ContainerRole } from './container-order';

export const AUTOSTART_PRIORITY_KEY = 'boot.autostart.priority';

const PLATFORM_PRIORITY: Record<string, number> = {
  'youeye-postgres': 100,
  'youeye-ui': 90,
  'youeye-pointer': 90,
  'youeye-caddy': 90,
};

const ROLE_PRIORITY: Record<ContainerRole, number | null> = {
  database: null,
  cache: null,
  sidecar: 30,
  worker: 20,
  app: 10,
};

/** The priority of a platform container (null: none, Incus starts it with the first group, or Spine starts it). */
export function platformAutostartPriority(containerName: string): number | null {
  return PLATFORM_PRIORITY[containerName] ?? null;
}

/** The priority of an app container with this role (null for a database or a cache: started first). */
export function appAutostartPriority(role: ContainerRole | undefined): number | null {
  return role ? ROLE_PRIORITY[role] : null;
}

/** The instance config entry for a priority (none for null). */
export function autostartPriorityConfig(priority: number | null | undefined): Record<string, string> {
  return priority === null || priority === undefined ? {} : { [AUTOSTART_PRIORITY_KEY]: String(priority) };
}

/** The priority every known container should carry: the platform's by name, each app's containers by role. */
export function wantedAutostartPriorities(apps: Array<{ containers?: ContainerMeta[] }>): Map<string, number> {
  const wanted = new Map<string, number>();
  for (const [name, priority] of Object.entries(PLATFORM_PRIORITY)) wanted.set(name, priority);
  for (const app of apps) {
    for (const target of containerTargets(app.containers)) {
      const priority = appAutostartPriority(target.role);
      if (priority !== null) wanted.set(target.name, priority);
    }
  }
  return wanted;
}

export interface AutostartOrderIO {
  instances(): Promise<Array<{ name: string; config?: Record<string, string> | null }>>;
  apps(): Promise<Array<{ containers?: ContainerMeta[] }>>;
  setPriority(name: string, priority: string): Promise<void>;
  log(line: string): void;
}

const defaultIO: AutostartOrderIO = {
  instances: async () => {
    const { incusRequest } = await import('@/lib/incus/server');
    const listed = await incusRequest<Array<{ name: string; config?: Record<string, string> }>>('GET', '/1.0/instances?recursion=1');
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) throw new Error(listed.error || 'Incus instances unreadable');
    return listed.metadata;
  },
  apps: async () => (await import('@/lib/market/metadata')).listReadableInstalledApps(),
  setPriority: async (name, priority) => {
    const { incusRequest } = await import('@/lib/incus/server');
    const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(name)}`,
      { config: { [AUTOSTART_PRIORITY_KEY]: priority } });
    if (patched.type === 'error') throw new Error(patched.error || 'Incus refused the change');
    if (patched.type === 'async' && patched.operation) {
      const settled = await incusRequest<{ status?: string; err?: string }>('GET', `${patched.operation}/wait?timeout=60`,
        undefined, { timeout: 90_000 });
      if (settled.type === 'error' || settled.metadata?.status !== 'Success') {
        throw new Error(settled.error || settled.metadata?.err || 'Incus did not finish the change');
      }
    }
  },
  log: line => console.log(`[autostart-order] ${line}`),
};

/**
 * Write the start priority on every existing container that lacks it or carries another (the start-up
 * reconciliation; safe on every Incus, before and after a System update commits). A container no record names keeps
 * its own. Returns the containers it wrote; one that fails is logged and tried again at the next start.
 */
export async function reconcileAutostartOrder(io: AutostartOrderIO = defaultIO): Promise<string[]> {
  const [instances, apps] = await Promise.all([io.instances(), io.apps()]);
  const wanted = wantedAutostartPriorities(apps);
  const written: string[] = [];
  for (const instance of [...instances].sort((a, b) => a.name.localeCompare(b.name))) {
    const priority = wanted.get(instance.name);
    if (priority === undefined || instance.config?.[AUTOSTART_PRIORITY_KEY] === String(priority)) continue;
    try {
      await io.setPriority(instance.name, String(priority));
      written.push(instance.name);
    } catch (error) {
      io.log(`${instance.name}: the start priority could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (written.length > 0) io.log(`start priorities written: ${written.map(name => `${name}=${wanted.get(name)}`).join(', ')}`);
  return written;
}
