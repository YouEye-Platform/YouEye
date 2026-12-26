/**
 * Automatic updates, the Control Panel's side. Runs at each start and every 10 minutes:
 *  - the box's time zone: once setup is done and none is set, the first admin's profile zone (else UTC);
 *  - the one-time notice that automatic updates are on (then `updates.notice_shown: true`), once the zone it names
 *    is known;
 *  - Spine's nightly System job record and finished System requests become entries of the update history: an
 *    installed update quietly, a failed or rolled-back one with one notice to admins and a Health issue until a
 *    later update installs; an attempt the job tries again the next night (nothing changed) says so;
 *  - an update the job left needing a decision, and an owner's staged update that holds the job, are told once. A
 *    request stopped while still downloading or staging is not: the job cancels it itself.
 */

import { createTranslator } from 'next-intl';
import english from '../../../messages/en.json';
import { mergeMessages } from '../../../../shared/message-catalog';
import { resolvePreferredLocale } from '@/i18n/config';
import { spineClient, type CoreUpdateStatus } from '@/lib/spine/client';
import { displayRelease } from '@/lib/version';
import { fetchAdminUsers, sendNotificationToUI, type AdminUser, type NotificationPayload } from '@/lib/health/notification-bridge';
import { observeIssue, resolveIssue } from '@/lib/health/issues';
import { readCoreUpdateStatus } from '@/lib/updates/core-guard';
import {
  APP_AUTO_UPDATES_AVAILABLE, readAutoUpdateSettings, validTimeZone, writeAutoUpdateSettings, type AutoUpdateSettings,
} from '@/lib/updates/auto-settings';
import { appendUpdateHistory, notifyOnce, readUpdateHistory } from '@/lib/updates/history';
import { unsettledApp } from '@/lib/updates/unsettled-app';
import { readSystemAutoRecord, type SystemAutoAttempt, type SystemAutoRecord } from '@/lib/updates/system-auto';

const INTERVAL_MS = 10 * 60_000;
export const FAILED_ISSUE = 'updates.system-auto.failed';
export const RECOVERY_ISSUE = 'updates.system-auto.needs-recovery';
const SETTINGS_URL = '/settings/updates';

type Translate = (key: string, values?: Record<string, string>) => string;

export interface AutoUpdateWatchDeps {
  config: () => Promise<Record<string, unknown>>;
  settings: () => Promise<AutoUpdateSettings>;
  write: typeof writeAutoUpdateSettings;
  admins: () => Promise<AdminUser[]>;
  notify: (payload: NotificationPayload) => Promise<void>;
  record: () => Promise<SystemAutoRecord | null>;
  status: () => Promise<CoreUpdateStatus | null>;
  observe: typeof observeIssue;
  resolve: typeof resolveIssue;
  translator: (language: unknown) => Promise<Translate>;
  now: () => Date;
  /** An app's name by its id; by its installed manifest when left out. */
  appName?: (appId: string) => Promise<string>;
  log: (message: string) => void;
}

async function boxTranslator(language: unknown): Promise<Translate> {
  const locale = resolvePreferredLocale(null, language);
  const selected = locale === 'en' ? english : (await import(`../../../messages/${locale}.json`)).default;
  const t = createTranslator({ locale, messages: { autoUpdates: mergeMessages(english, selected).autoUpdates as Record<string, string> }, namespace: 'autoUpdates' });
  return (key, values) => t(key, values);
}

export const liveAutoUpdateWatchDeps: AutoUpdateWatchDeps = {
  config: () => spineClient.getConfig(),
  settings: readAutoUpdateSettings,
  write: writeAutoUpdateSettings,
  admins: fetchAdminUsers,
  notify: async (payload) => {
    const result = await sendNotificationToUI(payload);
    if (result.created === 0) throw new Error(result.errors.join('; ') || 'no admin was notified');
  },
  record: readSystemAutoRecord,
  status: () => readCoreUpdateStatus().catch(() => null),
  observe: observeIssue,
  resolve: resolveIssue,
  translator: boxTranslator,
  now: () => new Date(),
  log: (message) => console.log(`[auto-updates] ${message}`),
};

/**
 * The first start of this release on a box set up before it has no zone: take the first admin's profile zone.
 * Nothing is written while YE-UI can't say (it answers again on the next round), and an explicit zone is never
 * replaced.
 */
export async function ensureBoxTimezone(deps: AutoUpdateWatchDeps, settings: AutoUpdateSettings): Promise<AutoUpdateSettings> {
  if (settings.timezoneSet) return settings;
  const admins = await deps.admins();
  // An older UI does not send the zone: wait for the one that does.
  if (admins.length > 0 && admins.every(admin => !('timezone' in admin))) return settings;
  const first = [...admins]
    .filter(admin => validTimeZone(admin.timezone))
    .sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? '') || a.id.localeCompare(b.id))[0];
  const zone = first?.timezone ?? 'UTC';
  deps.log(`the box's time zone is now ${zone} (${first ? "the first admin's profile" : 'no admin has one set'})`);
  return deps.write({ timezone: zone });
}

/**
 * "Automatic updates are on …", once on every box (new and updated alike). It names the box's zone, so it waits
 * until one is set (an older UI during the update does not say the admins' zone yet).
 */
export async function sendAutomaticUpdatesNotice(deps: AutoUpdateWatchDeps, settings: AutoUpdateSettings, t: Translate): Promise<void> {
  if (settings.noticeShown || !settings.timezoneSet) return;
  const apps = settings.apps && APP_AUTO_UPDATES_AVAILABLE;
  if (settings.system || apps) {
    const values = { start: settings.window.start, end: settings.window.end, zone: settings.timezone.replace(/_/g, ' ') };
    await notifyOnce('automatic-updates-on', () => deps.notify({
      title: t('noticeTitle'),
      message: t(settings.system && apps ? 'noticeBoth' : settings.system ? 'noticeSystem' : 'noticeApps', values),
      type: 'info', source: 'system', userId: null, actionUrl: SETTINGS_URL,
    }));
  }
  await deps.write({ noticeShown: true });
}

const failed = (attempt: SystemAutoAttempt) => attempt.result === 'rolled-back' || attempt.result === 'failed';

/** The notice and issue text for a failed attempt: tried again the next night, or not again. */
async function failureText(deps: AutoUpdateWatchDeps, attempt: SystemAutoAttempt, t: Translate): Promise<{ title: string; body: string }> {
  const values = { version: displayRelease(attempt.target_version), from: displayRelease(attempt.from_version), reason: attempt.reason?.trim() || t('noReason') };
  if (attempt.result === 'failed' && attempt.retry) {
    const app = await unsettledApp(attempt.reason, deps.appName);
    if (app) return { title: t('retryTitle'), body: t('retryAppBody', { ...values, app }) };
    const space = attempt.step === 'checkpoint' && /space|capacity/i.test(values.reason);
    return { title: t('retryTitle'), body: t(space ? 'retrySpaceBody' : 'retryBody', values) };
  }
  return { title: t('failedTitle'), body: t(attempt.result === 'rolled-back' ? 'rolledBackBody' : 'failedBody', values) };
}

/** The job's finished attempts as history entries, and one notice and an open issue for a failure. */
export async function recordSystemAttempts(deps: AutoUpdateWatchDeps, record: SystemAutoRecord, status: CoreUpdateStatus | null, t: Translate): Promise<void> {
  for (const attempt of record.attempts) {
    if (attempt.result !== 'installed' && !failed(attempt)) continue; // deferred, cancelled, unknown: nothing changed
    const reason = attempt.reason?.trim() || undefined;
    await appendUpdateHistory({
      id: attempt.request_id, kind: 'system', from: attempt.from_version || null, to: attempt.target_version,
      at: attempt.finished_at ?? attempt.started_at, result: attempt.result as 'installed' | 'failed' | 'rolled-back', automatic: true,
      ...(reason && failed(attempt) ? { reason } : {}),
      ...(attempt.retry && attempt.result === 'failed' ? { retry: true } : {}),
    });
    if (!failed(attempt)) continue;
    const { title, body } = await failureText(deps, attempt, t);
    // Once per release and outcome: a release refused for the same reason night after night is said once.
    const outcome = attempt.retry && attempt.result === 'failed' ? 'retry' : attempt.result;
    await notifyOnce(`system-auto-failed:${attempt.target_version}:${outcome}:${reason ?? ''}`, () => deps.notify({
      title, message: body, type: 'warning', source: 'system', userId: null, actionUrl: SETTINGS_URL,
    }));
  }
  // The issue stays open while the newest attempt that changed anything failed and the box still runs what it ran then.
  const latest = [...record.attempts].reverse().find(attempt => attempt.result === 'installed' || failed(attempt));
  const installed = status?.installed?.release.version;
  if (latest && failed(latest) && (!installed || installed === latest.from_version)) {
    const { title, body } = await failureText(deps, latest, t);
    await deps.observe({ id: FAILED_ISSUE, severity: 'warning', source: 'updates', title, body, learnMore: SETTINGS_URL, debounce: 1 });
  } else {
    await deps.resolve(FAILED_ISSUE);
  }
}

/** Steps that only download and check: nothing on the box has changed, and the job cancels such a request itself. */
const PREPARATION_STEPS: ReadonlySet<string> = new Set(['verify-members', 'stage-host']);

/** The job's own request stopped where a person must decide; an owner's staged update holds the job. */
export async function reportWaitingUpdates(deps: AutoUpdateWatchDeps, record: SystemAutoRecord, status: CoreUpdateStatus | null, settings: AutoUpdateSettings, t: Translate): Promise<void> {
  const transaction = status?.transaction;
  const own = record.current && transaction && transaction.request_id === record.current.request_id ? transaction : undefined;
  const preparationOnly = !!own && own.steps.some(step => PREPARATION_STEPS.has(step.name) && step.state !== 'pending')
    && own.steps.every(step => step.state === 'pending' || PREPARATION_STEPS.has(step.name));
  if (own && !own.complete && own.phase === 'needs-recovery' && !preparationOnly) {
    const values = { version: displayRelease(own.target_version) };
    await notifyOnce(`system-auto-recovery:${own.request_id}`, () => deps.notify({
      title: t('recoveryTitle'), message: t('recoveryBody', values), type: 'error', source: 'system', userId: null, actionUrl: '/settings/system',
    }));
    await deps.observe({ id: RECOVERY_ISSUE, severity: 'error', source: 'updates', title: t('recoveryTitle'), body: t('recoveryBody', values), learnMore: '/settings/system', debounce: 1 });
  } else {
    await deps.resolve(RECOVERY_ISSUE);
  }
  const held = record.held;
  if (settings.system && held?.code === 'owner-request-awaiting-restart' && transaction && !transaction.complete && transaction.phase === 'awaiting-restart') {
    await notifyOnce(`system-awaiting-restart:${transaction.request_id}`, () => deps.notify({
      title: t('awaitingRestartTitle'), message: t('awaitingRestartBody', { version: displayRelease(transaction.target_version) }),
      type: 'info', source: 'system', userId: null, actionUrl: '/settings/system',
    }));
  }
}

/** A System update someone started in Settings or the CLI, once it has finished, is an entry too. */
export async function recordManualUpdate(deps: AutoUpdateWatchDeps, status: CoreUpdateStatus | null): Promise<void> {
  const transaction = status?.transaction;
  if (!transaction?.complete || transaction.request_id.startsWith('auto-')) return;
  if (transaction.phase !== 'committed' && transaction.phase !== 'rolled-back') return;
  const history = await readUpdateHistory();
  if (history.some(entry => entry.id === transaction.request_id)) return;
  const previous = history.find(entry => entry.kind === 'system' && entry.result === 'installed');
  // A request that installed what was already there changes nothing.
  if (transaction.phase === 'committed' && previous?.to === transaction.target_version) return;
  const reason = transaction.stopped_step?.evidence?.trim();
  await appendUpdateHistory({
    id: transaction.request_id, kind: 'system', from: transaction.from_version || previous?.to || null, to: transaction.target_version,
    at: transaction.phase === 'committed' && status?.installed?.accepted_at ? status.installed.accepted_at : deps.now().toISOString(),
    result: transaction.phase === 'committed' ? 'installed' : 'rolled-back', automatic: false,
    ...(reason && transaction.phase === 'rolled-back' ? { reason } : {}),
  });
}

export async function syncAutomaticUpdates(deps: AutoUpdateWatchDeps = liveAutoUpdateWatchDeps): Promise<void> {
  const config = await deps.config();
  if (config.setup_completed !== true) return; // the setup wizard sets the zone; the notice waits for the box's admins
  const t = await deps.translator(config.language);
  let settings = await deps.settings();
  try {
    settings = await ensureBoxTimezone(deps, settings);
  } catch (error) {
    deps.log(`the box's time zone could not be set yet: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await sendAutomaticUpdatesNotice(deps, settings, t);
  } catch (error) {
    deps.log(`the automatic updates notice could not be sent yet: ${error instanceof Error ? error.message : String(error)}`);
  }
  const [record, status] = await Promise.all([deps.record(), deps.status()]);
  await recordManualUpdate(deps, status);
  if (!record) return;
  await recordSystemAttempts(deps, record, status, t);
  await reportWaitingUpdates(deps, record, status, settings, t);
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function startAutomaticUpdatesWatch(): void {
  if (timer) return;
  const run = () => {
    if (running) return;
    running = true;
    void syncAutomaticUpdates()
      .catch(error => console.warn(`[auto-updates] ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { running = false; });
  };
  setTimeout(run, 30_000);
  timer = setInterval(run, INTERVAL_MS);
}
