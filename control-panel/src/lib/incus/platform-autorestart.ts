/**
 * Incus restarts the platform's crashed system containers itself (`boot.autorestart`): Caddy, Drive, Pi-hole, Pointer and
 * the shared PostgreSQL. Incus starts such a container again a few seconds after it exits by itself, up to 10 times a
 * minute, and leaves it stopped after a stop through its API (an update, the owner's stop, a restart route). Spine
 * sets the same key on its core parts (the Control Panel, the dashboard, YouEye ID).
 *
 * Each of these stops cleanly on Incus's own stop (PostgreSQL's shutdown checkpoint, Pi-hole's FTL, Pointer's
 * drain), which a System update's checkpoint uses for a container with the key. Apps never get it: their starts
 * follow the reconcile queue's rules (start order, storage, the owner's stop, update reservations).
 *
 * The deployer writes the key when it creates one of them (`autorestart` in its manifest); `reconcilePlatformAutorestart`
 * writes it once at Control Panel start on containers made before.
 */

export const AUTORESTART_KEY = 'boot.autorestart';

/** The system containers the Control Panel makes that Incus restarts after a crash. */
export const PLATFORM_AUTORESTART: readonly string[] = ['youeye-caddy', 'youeye-drive', 'youeye-pihole', 'youeye-pointer', 'youeye-postgres'];

/** The instance config entry a manifest's `autorestart` asks for. Only the platform's own containers may carry it. */
export function autorestartConfig(containerName: string, autorestart: boolean | undefined): Record<string, string> {
  if (!autorestart) return {};
  if (!PLATFORM_AUTORESTART.includes(containerName)) {
    throw new Error(`${containerName} is not a platform container: Incus does not restart it by itself`);
  }
  return { [AUTORESTART_KEY]: 'true' };
}

export interface PlatformAutorestartIO {
  instances(): Promise<Array<{ name: string; config?: Record<string, string> | null }>>;
  setAutorestart(name: string): Promise<void>;
  log(line: string): void;
}

const defaultIO: PlatformAutorestartIO = {
  instances: async () => {
    const { incusRequest } = await import('./server');
    const listed = await incusRequest<Array<{ name: string; config?: Record<string, string> }>>('GET', '/1.0/instances?recursion=1');
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) throw new Error(listed.error || 'Incus instances unreadable');
    return listed.metadata;
  },
  setAutorestart: async (name) => {
    const { incusRequest } = await import('./server');
    const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(name)}`, { config: { [AUTORESTART_KEY]: 'true' } });
    if (patched.type === 'error') throw new Error(patched.error || 'Incus refused the change');
    const { waitForIncusOperation } = await import('./operations');
    await waitForIncusOperation(patched, 60, `Automatic restart of ${name}`);
  },
  log: line => console.log(`[autorestart] ${line}`),
};

/**
 * Set `boot.autorestart` on each platform container that exists without it (the start-up reconciliation). A missing
 * container is skipped (its deploy writes the key), one that has the key either way is left alone (someone chose), apps
 * are never touched. One that fails is logged and tried again at the next start. Returns the containers it wrote.
 */
export async function reconcilePlatformAutorestart(io: PlatformAutorestartIO = defaultIO): Promise<string[]> {
  const instances = new Map((await io.instances()).map(instance => [instance.name, instance]));
  const written: string[] = [];
  for (const name of PLATFORM_AUTORESTART) {
    const instance = instances.get(name);
    if (!instance || instance.config?.[AUTORESTART_KEY] !== undefined) continue;
    try {
      await io.setAutorestart(name);
      written.push(name);
    } catch (error) {
      io.log(`${name}: automatic restart could not be turned on: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (written.length > 0) io.log(`Incus now restarts ${written.join(', ')} after a crash`);
  return written;
}
