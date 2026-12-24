import { useSyncExternalStore } from 'react';
import { api, keepOwners, type MyShare, type SharePerson, type ShareLevel, type Shares } from './api';
import { names, t } from './i18n';

/**
 * What the person shares and what is shared with them, as last read: Home's badges, Shared with me and a share's header
 * draw from it.
 */

let kept: Shares | null = null;
const listeners = new Set<() => void>();

/** Reads the shares again; everything that shows them follows. */
export async function loadShares(): Promise<Shares> {
  const answer = await api.shares();
  keepShares(answer);
  return answer;
}

export function keepShares(answer: Shares | null) {
  kept = answer;
  if (answer) keepOwners(answer);
  for (const listener of listeners) listener();
}

export function useShares(): Shares | null {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => kept, () => kept);
}

export const rank: Record<ShareLevel, number> = { none: 0, view: 1, edit: 2 };

/** What someone may do: what they were given or what everyone has, whichever is more. */
export function higher(own: ShareLevel | undefined, everyone: ShareLevel): ShareLevel {
  return rank[own ?? 'none'] > rank[everyone] ? own! : everyone;
}

/** Who a share is open to, as words, and how many people that is. */
export function reach(share: Pick<MyShare, 'everyone' | 'people'>, people: SharePerson[]): { count: number; names: string } {
  if (share.everyone !== 'none') return { count: people.length, names: t('everyoneIn') };
  return { count: share.people.length, names: names(share.people.map(person => person.name)) };
}

/** The share that ended because something else has its item's name now: what is at `path` is not shared, though the
 * person may think so (none once that is shared again). */
export function endedAt(shares: Shares | null, path: string): MyShare | undefined {
  if (shareAt(shares, path)) return undefined;
  return shares?.mine.find(share => share.path === path && share.state === 'not_found' && share.replaced);
}

/** How many of the person's shares nobody can open because their item isn't found. */
export function endedCount(shares: Shares | null): number {
  return shares?.mine.filter(share => share.state === 'not_found').length ?? 0;
}

/** The share of an item in the person's Home (none while it can't be found, or can't be told from a copy). */
export function shareAt(shares: Shares | null, path: string): MyShare | undefined {
  return shares?.mine.find(share => share.path === path && (share.state === 'served' || share.state === 'unavailable'));
}
