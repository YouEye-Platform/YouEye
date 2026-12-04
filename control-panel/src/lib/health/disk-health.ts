/**
 * The disk's health, the Control Panel's side. Spine reads the pool and its disks at its start and then hourly
 * (`GET /api/appliance/disk`); the health monitor asks at its first tick and then hourly, and turns what Spine says
 * into Health issues (without a report it asks again after 5 minutes):
 *  - `host.pool.state`: the pool is not ONLINE, has damaged data or I/O errors, or its last scrub repaired data;
 *  - `host.disk.health.<disk>`: a disk whose own readings say it needs attention or is failing.
 * Each says what to do (keep the backup up to date, back up now, replace the disk) and is resolved when clear.
 *
 * Admins get a notification only when an issue is new or its level rises. That is read from the issue store, which
 * outlives the Control Panel, so a restart never notifies again. A Spine that can't be asked, an older one without
 * the route (404), one that has not read the disks yet (503) or could not read the pool changes nothing: issues are
 * neither raised nor resolved on no evidence. A disk whose health can't be read is never a warning.
 */

import { createTranslator } from 'next-intl';
import english from '../../../messages/en.json';
import { mergeMessages } from '../../../../shared/message-catalog';
import { resolvePreferredLocale } from '@/i18n/config';
import type { SpineDiskHealth, SpineDiskLevel, SpineDiskReason } from '@/lib/spine/client';
import type { HealthIssue, IssueSeverity } from './issues';
import type { NotificationPayload } from './notification-bridge';

export const POOL_ISSUE = 'host.pool.state';
export const DISK_ISSUE_PREFIX = 'host.disk.health.';
export const DISK_HEALTH_SOURCE = 'disk-watcher';
export const DISK_HEALTH_SCHEMA = 'youeye.disk-health.v1';
/** Where a disk notification leads: backing up is the first thing to do. */
export const DISK_HEALTH_ACTION_URL = '/settings/backup';
const CHECK_EVERY_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface DiskHealthDeps {
  /** Spine's report; null when there is none to act on (older Spine, not read yet, Spine away). */
  read: () => Promise<SpineDiskHealth | null>;
  issues: () => Promise<HealthIssue[]>;
  observe: (input: {
    id: string; severity: IssueSeverity; source: string; title: string; body: string; fixable: boolean; debounce: number;
  }) => Promise<unknown>;
  resolve: (id: string) => Promise<void>;
  notify: (payload: NotificationPayload) => Promise<void>;
  language: () => Promise<unknown>;
  translator: (language: unknown) => Promise<Translate>;
}

/** The disk health copy in the box language (English for what a language lacks). */
export async function diskHealthTranslator(language: unknown): Promise<Translate> {
  const locale = resolvePreferredLocale(null, language);
  const selected = locale === 'en' ? english : (await import(`../../../messages/${locale}.json`)).default;
  const t = createTranslator({ locale, messages: { diskHealth: mergeMessages(english, selected).diskHealth as Record<string, string> }, namespace: 'diskHealth' });
  return (key, values) => t(key, values);
}

/** Spine's report, or null when there is nothing to act on. */
export async function readDiskHealth(): Promise<SpineDiskHealth | null> {
  const { spineClient } = await import('@/lib/spine/client');
  try {
    return validDiskHealth(await spineClient.diskHealth());
  } catch {
    return null; // 404 from an older Spine, 503 before its first read, or Spine away
  }
}

/** The report when it is one this Control Panel reads and the pool was read, else null. */
export function validDiskHealth(report: unknown): SpineDiskHealth | null {
  if (!report || typeof report !== 'object') return null;
  const r = report as SpineDiskHealth;
  if (r.schema !== DISK_HEALTH_SCHEMA || r.error || !r.pool || typeof r.pool.state !== 'string' || r.pool.state === '' || !Array.isArray(r.disks)) {
    return null;
  }
  return r;
}

const liveDeps: DiskHealthDeps = {
  read: readDiskHealth,
  issues: async () => (await import('./issues')).listIssues(false),
  observe: async (input) => (await import('./issues')).observeIssue(input),
  resolve: async (id) => (await import('./issues')).resolveIssue(id),
  notify: async (payload) => {
    const { sendNotificationToUI } = await import('./notification-bridge');
    await sendNotificationToUI(payload);
  },
  language: async () => {
    const { spineClient } = await import('@/lib/spine/client');
    return (await spineClient.getConfig()).language;
  },
  translator: diskHealthTranslator,
};

const RANK: Record<IssueSeverity, number> = { info: 0, warning: 1, error: 2, critical: 3 };

const KNOWN_REASONS = new Set(Object.keys(english.diskHealth.reasons));

/** Words one of Spine's reasons; a code this Control Panel does not know yet (a newer Spine) keeps Spine's English. */
export function reasonText(reason: SpineDiskReason, t: Translate): string {
  if (!KNOWN_REASONS.has(reason.code)) return reason.text;
  return t(`reasons.${reason.code}`, { value: reason.value ?? 0, state: reason.state ?? '' });
}

function advice(level: SpineDiskLevel, t: Translate): string {
  return t(level === 'warning' ? 'adviceWarning' : 'adviceFailing');
}

function issueBody(reasons: SpineDiskReason[], level: SpineDiskLevel, t: Translate): string {
  const lines = reasons.map((reason) => reasonText(reason, t));
  return [...lines, advice(level, t), t('issueDetails')].join(' ');
}

interface WantedIssue { severity: IssueSeverity; title: string; body: string }

/** The issues the report asks for, by id. */
export function wantedDiskIssues(report: SpineDiskHealth, t: Translate): Map<string, WantedIssue> {
  const wanted = new Map<string, WantedIssue>();
  const pool = report.pool;
  if (pool.level !== 'ok') {
    const title = pool.level === 'critical' ? t('poolIssueCritical', { state: pool.state })
      : pool.level === 'error' ? t('poolIssueError') : t('poolIssueWarning');
    wanted.set(POOL_ISSUE, { severity: pool.level, title, body: issueBody(pool.reasons, pool.level, t) });
  }
  for (const disk of report.disks) {
    if (!disk.readable || disk.level === 'ok') continue;
    const model = disk.model?.trim() || disk.name;
    const title = t(disk.level === 'warning' ? 'diskIssueWarning' : 'diskIssueFailing', { model });
    wanted.set(DISK_ISSUE_PREFIX + disk.name, { severity: disk.level, title, body: issueBody(disk.reasons, disk.level, t) });
  }
  return wanted;
}

const isDiskIssue = (id: string) => id === POOL_ISSUE || id.startsWith(DISK_ISSUE_PREFIX);

/**
 * Raises, updates and resolves the disk issues from Spine's report; notifies on a new issue or a higher level.
 * False when there was no report to act on (nothing changed).
 */
export async function syncDiskHealth(deps: DiskHealthDeps = liveDeps): Promise<boolean> {
  const report = validDiskHealth(await deps.read().catch(() => null));
  if (!report) return false;
  const t = await deps.translator(await deps.language().catch(() => undefined));
  const open = (await deps.issues()).filter((issue) => issue.state !== 'resolved' && isDiskIssue(issue.id));
  const wanted = wantedDiskIssues(report, t);
  for (const [id, issue] of wanted) {
    const before = open.find((existing) => existing.id === id);
    await deps.observe({ id, ...issue, source: DISK_HEALTH_SOURCE, fixable: false, debounce: 1 });
    if (!before || RANK[issue.severity] > RANK[before.severity]) {
      try {
        await deps.notify({
          title: issue.title, message: issue.body, type: issue.severity === 'warning' ? 'warning' : 'error',
          source: 'system', userId: null, actionUrl: DISK_HEALTH_ACTION_URL,
        });
      } catch (error) {
        console.error('[disk-health] notification failed:', error);
      }
    }
  }
  for (const issue of open) {
    if (!wanted.has(issue.id)) await deps.resolve(issue.id);
  }
  return true;
}

let nextCheck = 0;

/**
 * The health monitor's hook, called every tick: at its first tick, then hourly. Without a report (Spine still
 * starting, or older than the disk health) it asks again after 5 minutes.
 */
export async function checkDiskHealth(now = Date.now(), deps: DiskHealthDeps = liveDeps): Promise<void> {
  if (now < nextCheck) return;
  nextCheck = now + RETRY_MS;
  try {
    if (await syncDiskHealth(deps)) nextCheck = now + CHECK_EVERY_MS;
  } catch (error) {
    console.error('[disk-health] check failed:', error);
  }
}

/** Tests: start again as at the Control Panel's start. */
export function resetDiskHealthCheck(): void {
  nextCheck = 0;
}
