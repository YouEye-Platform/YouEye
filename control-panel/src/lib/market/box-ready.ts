import { autostartPending } from '../incus/readiness';

type Instances = Parameters<typeof autostartPending>[0];

const DATABASE = 'youeye-postgres';
/** One look at the box takes at most this long; it never waits for the box. */
const LOOK_MS = 5_000;

export interface BoxParts {
  instances(): Promise<Instances>;
  proxyAnswers(): Promise<boolean>;
  databaseAnswers(): Promise<boolean>;
}

const parts: BoxParts = {
  instances: async () => {
    const { incusRequest } = await import('../incus/server');
    const listed = await incusRequest<Instances>('GET', '/1.0/instances?recursion=1', undefined, { timeout: LOOK_MS, deadlineMs: LOOK_MS });
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) throw new Error('Incus instances unreadable');
    return listed.metadata;
  },
  proxyAnswers: async () => (await import('../caddy/client')).adminAnswers(LOOK_MS),
  databaseAnswers: async () => {
    const { execCommand } = await import('../incus/server');
    return (await execCommand(DATABASE, ['/usr/local/bin/pg_isready', '-U', 'youeye'], { timeout: LOOK_MS })).exitCode === 0;
  },
};

/** The containers Incus has yet to start by itself (also those it could not start). */
export async function pendingStarts(box: Pick<BoxParts, 'instances'> = parts): Promise<string[]> {
  return autostartPending(await box.instances());
}

/**
 * Whether what an app's recovery needs is up, seen in one quick look: Incus answers and has started its containers, the
 * web server's admin address answers, and the platform database, where there is one, takes connections. Anything that
 * fails or does not answer in time means no.
 */
export async function boxReady(box: BoxParts = parts, lookMs = LOOK_MS): Promise<boolean> {
  const look = async () => {
    const proxy = box.proxyAnswers().catch(() => false);
    const instances = await box.instances();
    if (autostartPending(instances).length > 0) return false;
    const database = instances.find(instance => instance.name === DATABASE);
    if (database && (database.status !== 'Running' || !await box.databaseAnswers())) return false;
    return proxy;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([look(), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), lookMs); })]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
