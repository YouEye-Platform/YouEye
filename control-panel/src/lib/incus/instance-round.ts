import { incusRequest } from './server';
import type { InstanceRecord } from './container-ip';

/**
 * A pass over many apps reads every container at once (`GET /1.0/instances?recursion=1`), when it first needs one, and
 * again when that list is older than INSTANCE_ROUND_FRESH_MS (a slow app in between). So an app more on the box is no
 * read more. Only for looking: a change to a container starts from a read of its own.
 */
export type ListedInstance = InstanceRecord & { name: string };
export interface InstanceRound {
  at?: number;
  list?: Promise<Map<string, ListedInstance> | null>;
}
export const INSTANCE_ROUND_FRESH_MS = 5_000;

/** Every container by its name; null when Incus could not say. */
export async function listInstancesByName(): Promise<Map<string, ListedInstance> | null> {
  try {
    const listed = await incusRequest<ListedInstance[]>('GET', '/1.0/instances?recursion=1');
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) return null;
    return new Map(listed.metadata
      .filter((record) => record && typeof record.name === 'string')
      .map((record) => [record.name, record]));
  } catch {
    return null;
  }
}

/** The round's record of `name`; undefined when the list does not show it or could not be had: read it on its own. */
export async function instanceInRound(round: InstanceRound, name: string): Promise<ListedInstance | undefined> {
  const now = Date.now();
  if (!round.list || round.at === undefined || now - round.at > INSTANCE_ROUND_FRESH_MS || now < round.at) {
    round.at = now;
    round.list = listInstancesByName();
  }
  return (await round.list)?.get(name);
}
