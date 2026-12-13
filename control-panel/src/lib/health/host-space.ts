/**
 * Room left on the box's own disks, the Control Panel's side. Spine reads it when asked (`GET /api/appliance/space`,
 * contracts/spine-cp/host-space.json): State (the small partition with YouEye's logs, its earlier versions and the
 * files of System updates), the running System image and Data (the pool with the apps and their data). The health
 * monitor asks every 5 minutes and turns it into two Health issues:
 *  - `host.disk.state`: State below 15% free (warning) or 5% (critical: updates may fail);
 *  - `host.disk.root`: Data 75% used (warning), 90% (error), 95% (critical: app installs, restores and system-container updates wait).
 * An open issue steps down a level, or resolves, only once the area is SPACE_CLEAR_MARGIN points past that level's
 * line; until then it keeps its level with the current numbers.
 * The System image is never an issue: it is read-only and as full as its build made it (the build refuses one over
 * 90%).
 *
 * An older Spine without the route (404) or a Data pool it can't read: Data is measured as before, from inside this
 * container (its root and the data folder, both on the pool). State that can't be read changes nothing: its issue is
 * neither raised nor resolved on no evidence. Admins get a notification only when an issue is new or its level rises
 * (read from the issue store, which outlives the Control Panel).
 */

import { createTranslator } from 'next-intl';
import english from '../../../messages/en.json';
import { mergeMessages } from '../../../../shared/message-catalog';
import { resolvePreferredLocale } from '@/i18n/config';
import type { SpineHostSpace, SpineHostSpaceArea } from '@/lib/spine/client';
import { fullestDiskUsage, WATCHED_DISK_PATHS } from './disk-usage';
import type { HealthIssue, IssueSeverity } from './issues';
import type { NotificationPayload } from './notification-bridge';

export const STATE_SPACE_ISSUE = 'host.disk.state';
export const DATA_SPACE_ISSUE = 'host.disk.root';
export const HOST_SPACE_SOURCE = 'disk-watcher';
export const HOST_SPACE_SCHEMA = 'youeye.host-space.v1';
export const HOST_SPACE_ACTION_URL = '/settings/system/health';

/** State's levels, in percent free. */
export const STATE_WARNING_FREE_PERCENT = 15;
export const STATE_CRITICAL_FREE_PERCENT = 5;
/** Data's levels, in percent used (df's Use%). */
export const DATA_WARNING_USED_PERCENT = 75;
export const DATA_ERROR_USED_PERCENT = 90;
export const DATA_CRITICAL_USED_PERCENT = 95;
/**
 * An open issue steps down a level, or resolves, only once the area is this many points past that level's line
 * (State: critical kept below 7% free, warning below 17%; Data: critical kept from 93% used, error from 88%, warning
 * from 73%), so a box sitting on a line does not flap and notify every 5 minutes.
 */
export const SPACE_CLEAR_MARGIN = 2;

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface HostSpaceDeps {
  /** Spine's report; null when there is none (an older Spine, Spine away). */
  read: () => Promise<SpineHostSpace | null>;
  /** Data's use in percent measured inside this container: the fallback. */
  localDataUsage: () => number | null;
  issues: () => Promise<HealthIssue[]>;
  observe: (input: {
    id: string; severity: IssueSeverity; source: string; title: string; body: string; fixable: boolean; debounce: number;
  }) => Promise<unknown>;
  resolve: (id: string) => Promise<void>;
  notify: (payload: NotificationPayload) => Promise<void>;
  language: () => Promise<unknown>;
  translator: (language: unknown) => Promise<Translate & { locale?: string }>;
}

/** The space copy in the box language (English for what a language lacks). */
export async function hostSpaceTranslator(language: unknown): Promise<Translate & { locale: string }> {
  const locale = resolvePreferredLocale(null, language);
  const selected = locale === 'en' ? english : (await import(`../../../messages/${locale}.json`)).default;
  const t = createTranslator({ locale, messages: { hostSpace: mergeMessages(english, selected).hostSpace as Record<string, string> }, namespace: 'hostSpace' });
  return Object.assign((key: string, values?: Record<string, string | number>) => t(key, values), { locale });
}

/** Spine's report, or null when there is nothing to act on. */
export async function readHostSpace(): Promise<SpineHostSpace | null> {
  const { spineClient } = await import('@/lib/spine/client');
  try {
    return validHostSpace(await spineClient.hostSpace());
  } catch {
    return null; // 404 from an older Spine, or Spine away
  }
}

/** The report when it is one this Control Panel reads, else null. */
export function validHostSpace(report: unknown): SpineHostSpace | null {
  if (!report || typeof report !== 'object') return null;
  const r = report as SpineHostSpace;
  if (r.schema !== HOST_SPACE_SCHEMA || !Array.isArray(r.areas)) return null;
  return r;
}

/** The named area when Spine could read it and its numbers make sense. */
export function readableArea(report: SpineHostSpace | null, name: string): SpineHostSpaceArea | null {
  const area = report?.areas.find((candidate) => candidate?.name === name);
  if (!area || area.error) return null;
  const numbers = [area.total_bytes, area.used_bytes, area.free_bytes, area.available_bytes];
  if (!numbers.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) || !(area.total_bytes > 0)) return null;
  if (area.free_bytes > area.total_bytes || area.available_bytes > area.free_bytes) return null;
  return area;
}

/** Percent free, rounded down (14.9% free is below 15%). */
export function freePercent(area: SpineHostSpaceArea): number {
  return Math.floor((area.free_bytes * 100) / area.total_bytes);
}

/** Percent used as df's Use% shows it: used over used plus what is left for ordinary use, rounded up. */
export function usedPercent(area: SpineHostSpaceArea): number {
  const usable = area.used_bytes + area.available_bytes;
  if (!(usable > 0)) return 100;
  return Math.ceil((area.used_bytes * 100) / usable);
}

export function stateLevel(percentFree: number): IssueSeverity | null {
  if (percentFree < STATE_CRITICAL_FREE_PERCENT) return 'critical';
  if (percentFree < STATE_WARNING_FREE_PERCENT) return 'warning';
  return null;
}

export function dataLevel(percentUsed: number): IssueSeverity | null {
  if (percentUsed >= DATA_CRITICAL_USED_PERCENT) return 'critical';
  if (percentUsed >= DATA_ERROR_USED_PERCENT) return 'error';
  if (percentUsed >= DATA_WARNING_USED_PERCENT) return 'warning';
  return null;
}

/** A size in the box language: "590 MB", "3.4 GB" (1024-based, as the rest of Settings shows sizes). */
export function formatSize(bytes: number, locale = 'en'): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) {
    return new Intl.NumberFormat(locale, { style: 'unit', unit: 'gigabyte', maximumFractionDigits: 1 }).format(gib);
  }
  return new Intl.NumberFormat(locale, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 0 }).format(bytes / 1024 ** 2);
}

interface WantedIssue { severity: IssueSeverity; title: string; body: string }

const RANK: Record<IssueSeverity, number> = { info: 0, warning: 1, error: 2, critical: 3 };
const higher = (a: IssueSeverity | null, b: IssueSeverity | null) => (!a ? b : !b ? a : RANK[b] > RANK[a] ? b : a);

/**
 * The level an open issue keeps (SPACE_CLEAR_MARGIN): the highest level up to the open one whose line the area is
 * less than the margin past. `past(line)` says whether the area is at least the margin past that level's line.
 */
function keptLevel(open: IssueSeverity | undefined, lines: [IssueSeverity, number][], past: (line: number) => boolean): IssueSeverity | null {
  if (!open) return null;
  return lines.find(([severity, line]) => RANK[severity] <= RANK[open] && !past(line))?.[0] ?? null;
}

/**
 * The issues the numbers ask for, by id, and which ids the numbers speak for (an issue of an id not in `known` is
 * left as it is). An open issue (`open`: its severity by id) moves to a lower level, or resolves, only once the area
 * is SPACE_CLEAR_MARGIN points past that level's line; until then it keeps the level with today's numbers, so a box
 * on a line neither flaps nor notifies every 5 minutes. A box that has freed room past the line steps down: a
 * critical Data issue at 74% used is a warning, which no gate holds an install for.
 */
export function wantedSpaceIssues(
  report: SpineHostSpace | null,
  localDataUsage: number | null,
  t: Translate,
  locale = 'en',
  open: ReadonlyMap<string, IssueSeverity> = new Map(),
): { wanted: Map<string, WantedIssue>; known: Set<string> } {
  const wanted = new Map<string, WantedIssue>();
  const known = new Set<string>();

  const state = readableArea(report, 'state');
  if (state) {
    known.add(STATE_SPACE_ISSUE);
    const percent = freePercent(state);
    const severity = higher(stateLevel(percent), keptLevel(open.get(STATE_SPACE_ISSUE),
      [['critical', STATE_CRITICAL_FREE_PERCENT], ['warning', STATE_WARNING_FREE_PERCENT]],
      (line) => percent >= line + SPACE_CLEAR_MARGIN));
    if (severity) {
      const body = [
        t('stateBody', { free: formatSize(state.free_bytes, locale), total: formatSize(state.total_bytes, locale), percent }),
        t('stateAdvice'),
      ].join(' ');
      wanted.set(STATE_SPACE_ISSUE, { severity, title: t(severity === 'critical' ? 'stateCriticalTitle' : 'stateWarningTitle'), body });
    }
  }

  const data = readableArea(report, 'data');
  const percent = data ? usedPercent(data) : localDataUsage;
  if (percent !== null) {
    known.add(DATA_SPACE_ISSUE);
    const judged = higher(dataLevel(percent), keptLevel(open.get(DATA_SPACE_ISSUE),
      [['critical', DATA_CRITICAL_USED_PERCENT], ['error', DATA_ERROR_USED_PERCENT], ['warning', DATA_WARNING_USED_PERCENT]],
      (line) => percent < line - SPACE_CLEAR_MARGIN));
    // Without Spine's reading of the pool (its zfs list failed or ran out of time), the Control Panel's own reading
    // (statfs of its paths) counts the unused part of the system reserve as free (storage.OutsideReserve), a few points
    // below Spine's: it may raise an open Data issue or keep it, never lower or clear it.
    const severity = data ? judged : higher(judged, open.get(DATA_SPACE_ISSUE) ?? null);
    if (severity) {
      const first = data
        ? t('dataBody', { percent, free: formatSize(data.available_bytes, locale), total: formatSize(data.total_bytes, locale) })
        : t('dataBodyPercent', { percent });
      const title = t(severity === 'critical' ? 'dataCriticalTitle' : severity === 'error' ? 'dataErrorTitle' : 'dataWarningTitle');
      const advice = t(severity === 'critical' ? 'dataAdviceCritical' : 'dataAdvice');
      wanted.set(DATA_SPACE_ISSUE, { severity, title, body: `${first} ${advice}` });
    }
  }
  return { wanted, known };
}

/**
 * Raises, updates and resolves the space issues; notifies on a new issue or a higher level (a level kept or lowered
 * never notifies). False when there was nothing to act on (no report and no local reading).
 */
export async function syncHostSpace(deps: HostSpaceDeps = liveDeps): Promise<boolean> {
  const report = validHostSpace(await deps.read().catch(() => null));
  const local = readableArea(report, 'data') ? null : deps.localDataUsage();
  const t = await deps.translator(await deps.language().catch(() => undefined));
  const open = (await deps.issues()).filter((issue) => issue.state !== 'resolved'
    && (issue.id === STATE_SPACE_ISSUE || issue.id === DATA_SPACE_ISSUE));
  const { wanted, known } = wantedSpaceIssues(report, local, t, t.locale ?? 'en',
    new Map(open.map((issue) => [issue.id, issue.severity])));
  if (known.size === 0) return false;
  for (const [id, issue] of wanted) {
    const before = open.find((existing) => existing.id === id);
    await deps.observe({ id, ...issue, source: HOST_SPACE_SOURCE, fixable: false, debounce: 1 });
    if (!before || RANK[issue.severity] > RANK[before.severity]) {
      try {
        await deps.notify({
          title: issue.title, message: issue.body, type: issue.severity === 'warning' ? 'warning' : 'error',
          source: 'system', userId: null, actionUrl: HOST_SPACE_ACTION_URL,
        });
      } catch (error) {
        console.error('[host-space] notification failed:', error);
      }
    }
  }
  for (const issue of open) {
    if (known.has(issue.id) && !wanted.has(issue.id)) await deps.resolve(issue.id);
  }
  return true;
}

const liveDeps: HostSpaceDeps = {
  read: readHostSpace,
  localDataUsage: () => fullestDiskUsage(WATCHED_DISK_PATHS),
  issues: async () => (await import('./issues')).listIssues(false),
  observe: async (input) => (await import('./issues')).observeIssue(input),
  resolve: async (id) => (await import('./issues')).resolveIssue(id),
  notify: async (payload) => {
    const { sendNotificationToUI } = await import('./notification-bridge');
    // The bridge answers its failures instead of throwing them: make them reach the log.
    const result = await sendNotificationToUI(payload);
    if (result.created === 0) throw new Error(result.errors.join('; ') || 'no admin was notified');
  },
  language: async () => {
    const { spineClient } = await import('@/lib/spine/client');
    return (await spineClient.getConfig()).language;
  },
  translator: hostSpaceTranslator,
};
