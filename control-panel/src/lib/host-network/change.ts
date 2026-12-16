/** A change of the box's network setting: when it is under way, and the time left to press Keep. */
import type { SpineNetworkChange } from '@/lib/spine/client';

const FINAL_PHASES: ReadonlySet<SpineNetworkChange['phase']> = new Set(['kept', 'undone', 'failed']);

/** How often the card and the Settings line look again while a change is under way. */
export const NETWORK_CHANGE_POLL_MS = 5_000;

export function changeInProgress(change: SpineNetworkChange | undefined): boolean {
  return Boolean(change && !FINAL_PHASES.has(change.phase));
}

/** Seconds left to press Keep on the box's clock, or null when that is not known. */
export function keepSecondsLeft(change: SpineNetworkChange | undefined, boxNow: number): number | null {
  if (change?.phase !== 'waiting_keep' || !change.keep_by || !boxNow) return null;
  const keepBy = Date.parse(change.keep_by);
  return Number.isNaN(keepBy) ? null : Math.max(0, Math.ceil((keepBy - boxNow) / 1000));
}

/** m:ss */
export function minutesSeconds(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
