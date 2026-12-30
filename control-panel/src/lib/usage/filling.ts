/**
 * Whether a disk is about to be full (docs/control-panel.md "Usage"): the warning on the Usage page and Health's
 * `host.disk.growth` are this one judgement of the last 24 hourly counts.
 */
import type { Series, UsageGrower } from './types';

const GIB = 1024 ** 3;
export const FILLING_GREW_BYTES = 5 * GIB;
export const FILLING_DAYS = 7;
/** A history shorter than this says nothing about a day. */
const NEEDED_HOURS = 23;
/** Still going on: the last hours have at least a quarter of their share of the day's growth. */
const LAST_HOURS = 6;
const LAST_SHARE = 1 / 4;

/** `used`: the last day, an hour a step, with what was used when it began in front. null: it isn't about to be full. */
export function fillingOf(used: Series, available: number, stepSeconds = 3600): { days: number; grew: number } | null {
  const known = used.flatMap((bytes, i) => (bytes == null ? [] : [{ bytes, hour: i * stepSeconds / 3600 }]));
  const [first, last] = [known[0], known[known.length - 1]];
  if (known.length < 2 || last.hour - first.hour < NEEDED_HOURS) return null;
  const grew = last.bytes - first.bytes;
  if (grew < FILLING_GREW_BYTES) return null;
  const hours = last.hour - first.hour;
  const days = Math.max(0, available) / (grew / hours) / 24;
  if (days > FILLING_DAYS) return null;
  const before = known.filter((count) => count.hour <= last.hour - LAST_HOURS).pop() ?? first;
  return last.bytes - before.bytes >= grew * ((last.hour - before.hour) / hours) * LAST_SHARE ? { days, grew } : null;
}

/** What grew most, if anything did. */
export function mostGrown(growers: UsageGrower[]): UsageGrower | null {
  return growers.reduce<UsageGrower | null>((most, grower) => (grower.grew > (most?.grew ?? 0) ? grower : most), null);
}
