/**
 * `host.disk.growth`: one Health warning a disk, and one notification, when it will be full within a week if it goes on
 * as in the last 24 hours (filling.ts). It names what grew most, leads to Settings → System → Usage, and goes by itself.
 */
import { createTranslator } from 'next-intl';
import english from '../../../messages/en.json';
import { mergeMessages } from '../../../../shared/message-catalog';
import { resolvePreferredLocale } from '@/i18n/config';
import { formatSize } from '@/lib/health/host-space';
import type { HealthIssue, IssueSeverity } from '@/lib/health/issues';
import type { NotificationPayload } from '@/lib/health/notification-bridge';
import { folderName } from '@/lib/market/household-dictionary';
import { USAGE_PAGE } from './address';
import type { UsageFilling, UsageGrower } from './types';

export const DISK_GROWTH_ISSUE = 'host.disk.growth';
/** Each disk has its own: the box's `host.disk.growth`, another one's with its pool behind it. */
export const growthIssueOf = (filling: Pick<UsageFilling, 'pool' | 'main'>) => (filling.main ? DISK_GROWTH_ISSUE : `${DISK_GROWTH_ISSUE}.${filling.pool}`);
/** Raised, but nobody could be told yet (the dashboard was away): said at the next look. */
const untold = new Set<string>();
/** One that ended less than this ago and comes back is the same one: Health shows it again, nobody is notified again. */
const SAME_WARNING_MS = 3 * 86_400_000;

type Translate = ((key: string, values?: Record<string, string | number>) => string) & { locale: string };

export interface DiskGrowthDeps {
  /** The disks about to be full (the usage report of the last day); null: not known now. */
  read: () => Promise<{ filling: UsageFilling[]; appNames: Map<string, string> } | null>;
  /** With the resolved ones. */
  issues: () => Promise<HealthIssue[]>;
  observe: (input: { id: string; severity: IssueSeverity; source: string; title: string; body: string; fixable: boolean; debounce: number }) => Promise<unknown>;
  resolve: (id: string) => Promise<void>;
  notify: (payload: NotificationPayload) => Promise<void>;
  language: () => Promise<unknown>;
  translator: (language: unknown) => Promise<Translate>;
  now: () => number;
}

export async function diskGrowthTranslator(language: unknown): Promise<Translate> {
  const locale = resolvePreferredLocale(null, language);
  const selected = locale === 'en' ? english : (await import(`../../../messages/${locale}.json`)).default;
  const t = createTranslator({ locale, messages: { diskGrowth: mergeMessages(english, selected).diskGrowth as Record<string, string> }, namespace: 'diskGrowth' });
  return Object.assign((key: string, values?: Record<string, string | number>) => t(key, values), { locale });
}

/** What grew most, by the name people know it by. */
export function growerName(most: UsageGrower, t: Translate, appNames: Map<string, string>): string {
  const app = (id: string) => appNames.get(id) ?? id;
  switch (most.kind) {
    case 'app': return app(most.app);
    case 'removed-app': return t('kept', { app: app(most.app) });
    case 'container': return most.name;
    case 'folder': return t('folder', { folder: folderName(most.names, t.locale, most.folder) });
    case 'homes': return t('homes');
    case 'time-machine': return t('timeMachine');
    case 'versions': return t('versions');
    case 'update-copies': return t('updateCopies');
    case 'unknown': return t('unknown');
    default: return t('youeye');
  }
}

export function growthTexts(filling: UsageFilling, t: Translate, appNames: Map<string, string>): { title: string; body: string } {
  const days = Math.round(filling.days);
  const title = filling.main ? t(days < 1 ? 'titleToday' : 'title', { days }) : t(days < 1 ? 'titleDiskToday' : 'titleDisk', { days, disk: filling.disk });
  const grew = t('grew', { size: formatSize(filling.grew, t.locale) });
  const most = filling.most ? ` ${t('most', { name: growerName(filling.most, t, appNames), size: formatSize(filling.most.grew, t.locale) })}` : '';
  return { title, body: `${grew}${most} ${t('advice')}` };
}

/** Raises, updates or ends each disk's warning. False: nothing could be said. */
export async function syncDiskGrowth(deps: DiskGrowthDeps = liveDeps): Promise<boolean> {
  const report = await deps.read();
  if (!report) return false;
  const known = new Map((await deps.issues()).map((issue) => [issue.id, issue]));
  const filling = new Map(report.filling.map((disk) => [growthIssueOf(disk), disk]));
  for (const [id, issue] of known) {
    if ((id !== DISK_GROWTH_ISSUE && !id.startsWith(`${DISK_GROWTH_ISSUE}.`)) || filling.has(id) || issue.state === 'resolved') continue;
    untold.delete(id);
    await deps.resolve(id);
  }
  if (!filling.size) return true;
  const t = await deps.translator(await deps.language().catch(() => undefined));
  for (const [id, disk] of filling) {
    const { title, body } = growthTexts(disk, t, report.appNames);
    const before = known.get(id);
    await deps.observe({ id, severity: 'warning', source: 'disk-watcher', title, body, fixable: false, debounce: 1 });
    if (!before || (before.state === 'resolved' && deps.now() - Date.parse(before.lastSeen) > SAME_WARNING_MS)) untold.add(id);
    if (!untold.has(id) || before?.state === 'ignored') continue;
    try {
      await deps.notify({ title, message: body, type: 'warning', source: 'system', userId: null, actionUrl: USAGE_PAGE });
      untold.delete(id);
    } catch (error) {
      console.error('[disk-growth] notification failed, trying again at the next look:', error);
    }
  }
  return true;
}

/** Storage is counted once an hour: looking at each health check would measure the box for nothing. */
const EVERY_MS = 15 * 60_000;
let lookedAt = -EVERY_MS;
export async function checkDiskGrowth(now = performance.now()): Promise<void> {
  if (now - lookedAt < EVERY_MS) return;
  lookedAt = now;
  await syncDiskGrowth();
}

const liveDeps: DiskGrowthDeps = {
  read: async () => {
    const [{ readUsage }, { readInventory }] = await Promise.all([import('./read'), import('@/lib/containers/read')]);
    const report = await readUsage('day');
    if (!report.available || !report.filling) return null;
    const { inventory } = await readInventory();
    return { filling: report.filling, appNames: new Map(inventory.apps.map((app) => [app.id, app.name])) };
  },
  issues: async () => (await import('@/lib/health/issues')).listIssues(true),
  observe: async (input) => (await import('@/lib/health/issues')).observeIssue(input),
  resolve: async (id) => (await import('@/lib/health/issues')).resolveIssue(id),
  notify: async (payload) => {
    const { sendNotificationToUI } = await import('@/lib/health/notification-bridge');
    const result = await sendNotificationToUI(payload);
    if (result.created === 0) throw new Error(result.errors.join('; ') || 'no admin was notified');
  },
  language: async () => (await (await import('@/lib/spine/client')).spineClient.getConfig()).language,
  translator: diskGrowthTranslator,
  now: Date.now,
};
