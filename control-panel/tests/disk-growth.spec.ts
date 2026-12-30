/** The warning before a disk is full (docs/control-panel.md "Usage"): when it comes, what it says, once, and that it goes. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HealthIssue } from '../src/lib/health/issues';
import type { NotificationPayload } from '../src/lib/health/notification-bridge';
import { fillingOf } from '../src/lib/usage/filling';
import { DISK_GROWTH_ISSUE, diskGrowthTranslator, growthTexts, syncDiskGrowth, type DiskGrowthDeps } from '../src/lib/usage/growth';
import type { UsageFilling } from '../src/lib/usage/types';

const GB = 1024 ** 3;
const hours = (at: (hour: number) => number | null) => Array.from({ length: 25 }, (_, hour) => { const value = at(hour); return value == null ? null : value * GB; });

test('steady, fast, stopped, a short history and a small disk', () => {
  const steady = hours((hour) => 100 + hour * 0.05); // 1.2 GB a day
  assert.equal(fillingOf(steady, 2 * GB), null, 'under 5 GB a day it is Health\'s other warnings\' business');
  const fast = hours((hour) => 100 + hour); // 24 GB a day
  const soon = fillingOf(fast, 72 * GB)!;
  assert.deepEqual([Math.round(soon.days), Math.round(soon.grew / GB)], [3, 24]);
  assert.equal(fillingOf(fast, 400 * GB), null, 'full in more than a week');
  assert.ok(fillingOf(fast, 24 * 7 * GB), 'full in a week');
  assert.equal(fillingOf(hours((hour) => 100 + Math.min(hour, 12) * 5), 100 * GB), null, 'it stopped twelve hours ago');
  assert.equal(fillingOf(hours((hour) => 160 - hour), 100 * GB), null, 'it shrinks');
  assert.equal(fillingOf(hours((hour) => (hour < 12 ? null : hour * 5)), 10 * GB), null, 'half a day says nothing about a day');
  assert.equal(fillingOf([], 10 * GB), null);
  assert.equal(fillingOf(hours(() => null), 10 * GB), null);
  assert.ok(fillingOf(hours((hour) => (hour > 5 && hour < 15 ? null : 100 + hour)), 72 * GB), 'hours without a count in between');
  assert.ok(Math.abs(fillingOf(fast, 0)!.days) < 1e-9, 'full already');
});

const filling = (more: Partial<UsageFilling> = {}): UsageFilling => ({ pool: 'default', disk: 'default', main: true, days: 3.1, grew: 90 * GB, most: { kind: 'app', app: 'files', grew: 84 * GB }, ...more });

function box() {
  const state = { filling: [] as UsageFilling[] | null, now: Date.parse('2027-01-30T10:00:00Z'), issues: new Map<string, HealthIssue>(), notices: [] as NotificationPayload[], away: false };
  const deps: DiskGrowthDeps = {
    read: async () => (state.filling ? { filling: state.filling, appNames: new Map([['files', 'Files of home']]) } : null),
    issues: async () => [...state.issues.values()],
    observe: async (input) => {
      const before = state.issues.get(input.id);
      state.issues.set(input.id, { ...input, count: 1, firstSeen: '', lastSeen: new Date(state.now).toISOString(), state: before?.state === 'ignored' ? 'ignored' : 'open' });
    },
    resolve: async (id) => { state.issues.set(id, { ...state.issues.get(id)!, state: 'resolved' }); },
    notify: async (payload) => { if (state.away) throw new Error('the dashboard restarts'); state.notices.push(payload); },
    language: async () => 'en', translator: diskGrowthTranslator, now: () => state.now,
  };
  const later = async (days: number, next: UsageFilling[] | null) => { state.now += days * 86_400_000; state.filling = next; return syncDiskGrowth(deps); };
  return { state, later };
}

test('it comes once, names what grew most, and goes away by itself', async () => {
  const { state, later } = box();
  await later(0, []);
  assert.deepEqual([state.issues.size, state.notices.length], [0, 0]);
  await later(0, [filling()]);
  await later(0.1, [filling({ days: 2.6 })]);
  assert.equal(state.notices.length, 1);
  assert.deepEqual([state.notices[0].type, state.notices[0].actionUrl], ['warning', '/settings/system/usage']);
  assert.equal(state.notices[0].title, 'The disk is full in about 3 days if this goes on');
  assert.equal(state.notices[0].message, '90 GB more than 24 hours ago. Most of it: Files of home, 84 GB. Settings → System → Usage shows what takes the space.');
  const issue = () => state.issues.get(DISK_GROWTH_ISSUE)!;
  assert.deepEqual([issue().severity, issue().state], ['warning', 'open']);
  // Nothing known now: it neither comes nor goes.
  assert.equal(await later(0, null), false);
  assert.equal(issue().state, 'open');
  await later(0.2, []);
  assert.equal(issue().state, 'resolved');
  // Every night's download is one warning, not one a night; months later it is a new one.
  await later(0.8, [filling()]);
  assert.deepEqual([issue().state, state.notices.length], ['open', 1]);
  await later(0.2, []);
  await later(60, [filling()]);
  assert.equal(state.notices.length, 2);
});

test('nobody could be told: said at the next look, once', async () => {
  const { state, later } = box();
  state.away = true;
  await later(0, [filling()]);
  assert.deepEqual([state.issues.get(DISK_GROWTH_ISSUE)?.state, state.notices.length], ['open', 0]);
  state.away = false;
  await later(0.01, [filling()]);
  await later(0.01, [filling()]);
  assert.equal(state.notices.length, 1);
  // It ended before anybody could be told: nothing is said.
  state.away = true;
  await later(5, []);
  await later(5, [filling()]);
  await later(0.01, []);
  state.away = false;
  await later(0.01, []);
  assert.equal(state.notices.length, 1);
});

test('each disk has its own warning and its own notification', async () => {
  const { state, later } = box();
  const films = filling({ pool: 'usb-1', disk: 'Films', main: false, days: 5 });
  await later(0, [filling()]);
  await later(0.1, [filling(), films]);
  assert.deepEqual(state.notices.map((notice) => notice.title), ['The disk is full in about 3 days if this goes on', 'The disk Films is full in about 5 days if this goes on']);
  await later(0.1, [films]);
  assert.deepEqual([...state.issues].map(([id, issue]) => [id, issue.state]), [[DISK_GROWTH_ISSUE, 'resolved'], [`${DISK_GROWTH_ISSUE}.usb-1`, 'open']]);
  assert.equal(state.notices.length, 2);
});

test('an ignored one stays quiet', async () => {
  const { state, later } = box();
  await later(0, [filling()]);
  state.issues.set(DISK_GROWTH_ISSUE, { ...state.issues.get(DISK_GROWTH_ISSUE)!, state: 'ignored' });
  await later(5, [filling()]);
  assert.equal(state.notices.length, 1);
});

test('every language says it, for this disk and another one', async () => {
  const names = { en: 'Films', de: 'Filme', es: 'Películas', fr: 'Films', ru: 'Фильмы' };
  for (const language of ['en', 'de', 'es', 'fr', 'ru']) {
    const t = await diskGrowthTranslator(language);
    for (const days of [0.2, 1, 3]) {
      for (const main of [true, false]) {
        const { title, body } = growthTexts(filling({ days, main, disk: 'archive', most: { kind: 'folder', folder: 'films', names, grew: 9 * GB } }), t, new Map());
        assert.ok(!/diskGrowth|[{}]/.test(title + body), title + body);
        assert.equal(title.includes('archive'), !main);
        assert.ok(body.includes(names[language as 'en']), body);
      }
    }
  }
});
