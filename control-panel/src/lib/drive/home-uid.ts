import { PERSON_UID_MAX, PERSON_UID_MIN } from './constants';

/** The lowest uid no Home has (a person's uid is never shared, also with a kept Home of someone removed). */
export function nextHomeUid(homes: Array<{ uid: number }>): number {
  const taken = new Set(homes.map(home => home.uid));
  for (let uid = PERSON_UID_MIN; uid <= PERSON_UID_MAX; uid += 1) {
    if (!taken.has(uid)) return uid;
  }
  throw new Error('No uid is left for a new Home');
}

/**
 * The uid a Home restored from a backup gets: the person's own uid when they have a Home on this box (their device
 * logins and files carry it), else the backup's when no other Home has it (set aside ones included), else the lowest
 * free one. Drive gives the copy's files to it when it differs from the backup's, so a restore never shares a uid and
 * never has to be refused for one.
 */
export function restoredHomeUid(copy: { person: string; uid: number | null },
  homes: Array<{ person: string; uid: number }>, aside: Array<{ person: string; uid: number | null }> = []): number {
  const own = homes.find(home => home.person === copy.person);
  if (own) return own.uid;
  const taken = [...homes, ...aside.filter(home => home.person !== copy.person && home.uid !== null)] as Array<{ uid: number }>;
  if (copy.uid !== null && !taken.some(home => home.uid === copy.uid)) return copy.uid;
  return nextHomeUid(taken);
}
