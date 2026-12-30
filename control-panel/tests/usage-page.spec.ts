import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { usageBox, type Situation } from './helpers/usage-box';
import { groupViews, inOrder, sharedScale, sorted, steadyOrder, underName, groupCell, partCell } from '../src/components/usage/model';
import { UsageCharts } from '../src/components/usage/charts';
import { ContainerSummary } from '../src/components/usage/container-tabs';
import { FRESH, pastKey, sampleOf, settleRestarts, type UsageState } from '../src/components/usage/store';
import { growerOf } from '../src/components/usage/disk-parts';
import { limitSize, moment, niceTop, size, timeTicks, type Translate } from '../src/components/usage/format';
import { restartWarning, sharingApps } from '../src/components/usage/restart';
import { careOf, stateOf, subjectOf, UsageDetail } from '../src/components/usage/usage-detail';
import { UsageStart } from '../src/components/usage/usage-start';
import { layoutFor } from '../src/components/usage/usage-table';
import type { ContainerDetails } from '../src/lib/containers/details';
import type { ContainerInventory } from '../src/lib/containers/inventory';

// Midday: just after midnight "a few minutes ago" is yesterday, and the page says the date with it.
mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 16, 12, 0) });

const messages = (locale: string) => JSON.parse(readFileSync(join(import.meta.dirname, `../messages/${locale}.json`), 'utf8'));
const EN = messages('en');
const t = createTranslator({ locale: 'en', messages: EN, namespace: 'usage', timeZone: 'UTC' }) as unknown as Translate;
const GB = 1024 ** 3;
const actions = { choosePeriod() {}, chooseSort() {}, fold() {}, keepOrder() {}, refresh() {} };

function stateFor(situation: Situation, change: Partial<UsageState> = {}, group?: string): UsageState {
  const box = usageBox(situation);
  const past = Object.fromEntries((['day', 'month', 'year'] as const).flatMap((range) => [
    [pastKey(range), box.report(range)], ...(group ? [[pastKey(range, group), box.report(range, group)]] : [])]));
  return { ...FRESH, live: box.report(), inventory: box.inventory, past, readAt: Date.now(), ...change };
}
const page = (element: Parameters<typeof renderToStaticMarkup>[0], locale = 'en') => renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: locale === 'en' ? EN : messages(locale), timeZone: 'UTC' } as never, element));
/** What a reader gets: no marks, sentences and cells apart. */
const plain = (html: string) => html.replace(/<(?:svg|style)[\s\S]*?<\/(?:svg|style)>/g, '').replace(/<\/?(?:td|th|tr|p|h\d|li|div|section|button|caption)[^>]*>/g, ' | ').replace(/<[^>]+>/g, '')
  .replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\u00a0/g, ' ').replace(/(?:\s*\|\s*)+/g, ' | ');
const start = (state: UsageState, width = 1000, locale = 'en') => page(createElement(UsageStart, { state, actions, width, siteName: 'Millhouse', gpuName: 'Intel UHD Graphics 630' }), locale);
const detail = (state: UsageState, group: string, container?: string) => page(createElement(UsageDetail, { state, actions, restart() {}, group, container }));
const rowOf = (html: string, name: string) => plain(html.split('<tr').slice(1).find((row) => row.includes(`>${name}<`)) ?? '');
const heads = (html: string) => [...html.matchAll(/<th scope="col"[^>]*aria-sort="(\w+)"[^>]*>.*?<button[^>]*>([^<]+)/g)].map((match) => `${match[2]} ${match[1]}`);

test('a usual day: the whole box, every app and YouEye itself with their numbers and one line, highest first', () => {
  const html = start(stateFor('usual'));
  const said = plain(html);
  const names = [...html.matchAll(/<tr[^>]*class="border-t">.*?<a [^>]*>([^<]+)<\/a>/g)].map((match) => match[1]);
  assert.deepEqual(names, ['Immich', 'YouEye itself', 'Nextcloud', 'Jellyfin', 'Paperless-ngx', 'Home Assistant', 'Vaultwarden']);
  assert.match(said, /Millhouse, all of it/);
  assert.match(rowOf(html, 'Immich'), /9% \| 3\.1 GB \| 46\.2 GB \| 14%/);
  assert.match(rowOf(html, 'Nextcloud'), /3% \| 1\.2 GB \| 38\.4 GB \| 0%/);
  assert.match(rowOf(html, 'Vaultwarden'), /under 1%/);
  assert.match(said, /Now, every 5 seconds\. The lines show the last 24 hours/);
  assert.match(said, /The lines of all apps share one scale/);
  assert.deepEqual(heads(html), ['Processor descending'], 'only the sorted column says so');
  assert.deepEqual(heads(start(stateFor('usual', { sort: 'name' }))), ['App ascending']);
  assert.equal(html.split('<svg class="inline-block').length - 1, 8, 'one line per row and one for the box');
  assert.match(said, /The disk \| .*Your files.*Apps.*Kept for later.*YouEye itself.*Free/);
  assert.doesNotMatch(said, /Not known to YouEye|Kept from an update|Turned off|problem|if this goes on/, 'nothing is said about what is as usual');
});

test('Storage says it is counted once an hour, and people\'s files are listed apart from the apps', () => {
  const said = plain(start(stateFor('usual', { sort: 'storage' })));
  assert.match(said, /Counted once an hour/);
  assert.match(said, /Your files \| They belong to the people here.*Photos \| Household folder\. Immich uses it\. \| 212 GB/);
  assert.match(said, /Kept from plants/);
});

test('a disk that fills: the warning is on top and leads to the app that grows', () => {
  const html = start(stateFor('filling'));
  const said = plain(html);
  assert.match(said, /^[^]*The disk is full in about 4 days if this goes on\. Nextcloud grew by 84\.0 GB in the last 24 hours\.[^]*Millhouse, all of it/);
  assert.match(html, /href="\/settings\/system\/usage\/nextcloud"[^>]*>Nextcloud<\/a> grew by/);
});

test('a fresh box: the numbers now, since when it counts, and no line', () => {
  const html = start(stateFor('fresh', { period: 'month' }));
  assert.match(plain(html), /Now; counting since \d\d:\d\d/);
  assert.match(rowOf(html, 'Immich'), /9% \| 3\.1 GB/);
  assert.doesNotMatch(html, /stroke="var\(--usage-1\)"/);
  const own = plain(detail(stateFor('fresh', { period: 'month' }, 'immich'), 'immich'));
  assert.match(own, /The history starts \d\d:\d\d/);
});

test('no GPU: no column, no total, no chart', () => {
  assert.doesNotMatch(plain(start(stateFor('nogpu'))), /GPU/);
  assert.doesNotMatch(plain(detail(stateFor('nogpu', {}, 'jellyfin'), 'jellyfin')), /GPU/);
  assert.match(plain(start(stateFor('nogpu', { sort: 'gpu' }))), /100% is the whole processor/, 'sorted by the GPU before it went');
});

test('an app that is off: empty cells and never 0, its storage stays', () => {
  const html = start(stateFor('off', { open: new Set(['paperless-ngx']) }));
  assert.match(rowOf(html, 'Paperless-ngx'), /Paperless-ngxTurned off \| 4\.3 GB/);
  const parts = html.slice(html.indexOf('Paperless-ngx</a>'));
  assert.match(rowOf(parts, 'Main app'), /Main app \| 4\.1 GB/);
  assert.match(rowOf(parts, 'Cache'), /Cache \| 100 MB/);
});

test('trouble shows under the name while the row is folded, and on the container when it is not', () => {
  const folded = start(stateFor('problem'));
  assert.match(rowOf(folded, 'Immich'), /Machine learning keeps stopping/);
  assert.match(rowOf(folded, 'YouEye itself'), /Pi-hole doesn't answer/);
  assert.doesNotMatch(plain(folded), /Keeps stopping/);
  const open = start(stateFor('problem', { open: new Set(['immich', '_youeye']) }));
  assert.match(rowOf(open, 'Machine learning'), /Keeps stopping \| 6\.1 GB/, 'what does not run has empty cells');
  assert.match(rowOf(open, 'Pi-hole'), /Doesn't answer/);

  const { inventory } = usageBox('problem');
  Object.assign(inventory.containers.find((entry) => entry.name === 'app-immich-cache')!, { trouble: { code: 'stopped', since: null }, state: 'stopped' });
  const immich = groupViews(null, inventory, t).find((view) => view.id === 'immich')!;
  assert.deepEqual(underName(immich, t), { text: '2 containers have a problem', sign: true });
  assert.deepEqual(immich.troubles.map((trouble) => trouble.full).sort(), ['Cache has stopped', 'Machine learning keeps stopping']);
});

test('on a phone the sign is a row of its own that leads to the container it is about', () => {
  const html = start(stateFor('problem'), 358);
  assert.match(html, /<td colSpan="3"[^>]*><a [^>]*href="\/settings\/system\/usage\/immich\/app-immich-machine-learning"[^>]*>.*?Machine learning keeps stopping/i);
});

test('what YouEye does not know and what an update kept have rows of their own, only when there are any', () => {
  const html = start(stateFor('unknown'));
  const said = plain(html);
  assert.match(rowOf(html, 'test-debian'), /test-debianNot known to YouEye \| under 1% \| 200 MB \| 1\.3 GB/);
  assert.match(rowOf(html, 'Paperless-ngx, before its update'), /Kept from an update \| 1\.9 GB/);
  assert.ok(said.indexOf('System updates wait for test-debian.') < said.indexOf('Millhouse, all of it'), 'the notice is on top');
  assert.match(html, /wait for <a [^>]*href="\/settings\/system\/usage\/_other\/default\/test-debian"/);
  assert.match(said, /Not known to YouEye1\.3 GB/, 'a part of the disk bar');

  const other = usageBox('unknown');
  other.inventory.containers.push({ ...other.inventory.containers.find((entry) => entry.name === 'test-debian')!, name: 'second' });
  assert.match(plain(start(stateFor('unknown', { inventory: other.inventory }))), /System updates wait for test-debian and 1 more container\./);
  Object.assign(other.inventory.containers.find((entry) => entry.name === 'second')!, { project: 'theirs', holdsUpdates: undefined });
  Object.assign(other.inventory.containers.find((entry) => entry.name === 'test-debian')!, { project: 'theirs', holdsUpdates: undefined });
  assert.doesNotMatch(plain(start(stateFor('unknown', { inventory: other.inventory }))), /System updates wait/, 'in a project of its own it holds nothing back');
});

test('two copies of one app kept by one update carry their own names', () => {
  const { inventory } = usageBox('unknown');
  const copy = inventory.containers.find((entry) => entry.kind === 'kept')!;
  inventory.containers.push({ ...copy, name: 'app-paperless-ngx-cache-before-update' });
  assert.deepEqual(groupViews(null, inventory, t).filter((view) => view.kind === 'kept').map((view) => view.name).sort(),
    ['Paperless-ngx, before its update (app-paperless-ngx-cache-before-update)', 'Paperless-ngx, before its update (app-paperless-ngx-main-before-update)']);
});

test('a Spine without the numbers: the containers are listed and the page says when the numbers come', () => {
  const said = plain(start(stateFor('old-spine')));
  assert.match(said, /This box doesn't measure yet\. The numbers come with the next System update/);
  assert.match(said, /Immich/);
  assert.doesNotMatch(said, /The disk \||once an hour|0%/);
  const own = plain(detail(stateFor('old-spine', {}, 'jellyfin'), 'jellyfin'));
  assert.match(own, /This box doesn't measure yet/);
  assert.match(own, /Restart/);
});

test('a reading that failed: said with a way to try again, or beside the last numbers', () => {
  const never = plain(start({ ...FRESH, failed: true }));
  assert.match(never, /The numbers can't be read right now\. This page tries again by itself\. \| Try again/);
  assert.match(plain(detail({ ...FRESH, failed: true }, 'immich')), /Try again/);
  const later = plain(start(stateFor('usual', { failed: true })));
  assert.match(later, /These are from \d\d:\d\d/);
  assert.match(later, /Immich/);
  assert.match(plain(start(FRESH)), /Reading the numbers/);
  const { live } = stateFor('usual');
  assert.match(plain(start(stateFor('usual', { live: { ...live!, problems: ['volumes'] } as never }))), /a few numbers are missing/);
});

test('sorting: highest first, names from A to Z, what has no number last', () => {
  const views = groupViews(usageBox('off').report(), usageBox('off').inventory, t);
  const ids = (sort: Parameters<typeof sorted>[1]) => sorted(views, sort, 'en').map((view) => view.id);
  assert.deepEqual(ids('storage').slice(0, 3), ['immich', 'nextcloud', '_youeye']);
  assert.equal(ids('cpu').at(-1), 'paperless-ngx');
  assert.deepEqual(ids('name'), ['home-assistant', 'immich', 'jellyfin', 'nextcloud', 'paperless-ngx', 'vaultwarden', '_youeye']);
  assert.deepEqual(ids('gpu').slice(0, 2), ['immich', 'jellyfin']);
});

test('rows keep their places while the numbers move, until another column or period is chosen', () => {
  const views = groupViews(usageBox().report(), usageBox().inventory, t);
  const first = steadyOrder(null, 'cpu live', sorted(views, 'cpu', 'en'));
  const other = [...views].reverse();
  assert.equal(steadyOrder(first, 'cpu live', other), first);
  assert.deepEqual(inOrder(other, first).map((view) => view.id), first.ids);
  const without = other.filter((view) => view.id !== 'immich');
  const added = [{ ...views[0], id: 'new' }, ...without];
  assert.deepEqual(steadyOrder(first, 'cpu live', added).ids, [...first.ids.filter((id) => id !== 'immich'), 'new'], 'what went leaves, what came is last');
  assert.deepEqual(steadyOrder(first, 'memory live', other).ids, other.map((view) => view.id));
});

test('all apps\' lines share one scale: the highest of any app, never below 5%, half a GB of memory, 1 GB of storage', () => {
  const report = usageBox().report('day');
  const views = groupViews(report, usageBox().inventory, t);
  const highest = Math.max(...report.groups.flatMap((group) => group.lines!.storage.map((value) => value ?? 0)));
  assert.equal(sharedScale(views, 'storage'), highest);
  assert.deepEqual((['cpu', 'memory', 'storage', 'gpu'] as const).map((measure) => sharedScale([], measure)), [5, GB / 2, GB, 5]);
});

test('the layout follows the width of the content', () => {
  assert.deepEqual([358, 639, 640, 799, 800].map(layoutFor), ['one', 'one', 'table', 'table', 'wide']);
  const phone = start(stateFor('usual'), 358);
  assert.match(phone, /aria-pressed="true"[^>]*>(?:<[^>]+>)*Processor/);
  assert.match(rowOf(phone, 'Immich'), /Immich \| 9%/);
  assert.doesNotMatch(rowOf(phone, 'Immich'), /3\.1 GB/);
  const table = start(stateFor('usual'), 700);
  assert.match(rowOf(table, 'Immich'), /9% \| 3\.1 GB \| 46\.2 GB/);
  assert.doesNotMatch(table, /<svg class="inline-block/);
  assert.doesNotMatch(plain(table), /The lines/, 'no word about lines where there are none');
});

test('a row folds out to its containers; the shared database is said in the apps, its processor by nobody', () => {
  const html = start(stateFor('usual', { open: new Set(['paperless-ngx', '_youeye']) }));
  assert.match(html, /aria-expanded="true"[^>]*aria-label="Containers of Paperless-ngx"|aria-label="Containers of Paperless-ngx"[^>]*aria-expanded="true"/);
  assert.match(rowOf(html, 'Its part of the shared database'), /Can't be told apart \| —Can't be told apart \| 100 MB/);
  assert.match(rowOf(html, 'Shared database'), /in the apps/);
  assert.doesNotMatch(html, /aria-label="Containers of Vaultwarden"/, 'one container has nothing to fold out');
});

test('an app with several containers: its state, its settings, charts, containers and household folders', () => {
  const said = plain(detail(stateFor('usual', { period: 'day' }, 'immich'), 'immich'));
  assert.match(said, /Immich \| All 4 containers are running \| Immich settings/);
  assert.match(said, /Processor \| 9% now, \d+% on average/);
  assert.match(said, /Storage \| 46\.2 GB, \+610 MB in the last 24 hours/);
  assert.match(said, /GPU \| 14% now/);
  assert.match(said, /Containers \| Now\. Choose one.*Main app \|.*Machine learning \|.*Its database \|.*Cache/);
  assert.match(said, /Household folders \| Immich uses this folder, but the files are your household's, so they are not in the numbers above\. \| Photos \| 212 GB/);
  assert.doesNotMatch(said, /Restart|Summary/, 'a restart is a container\'s');
});

test('an app with one container carries its tabs, id and restart itself', () => {
  const html = detail(stateFor('usual', {}, 'jellyfin'), 'jellyfin');
  assert.match(plain(html), /Jellyfin \| app-jellyfin \| Running for 3 days \| Restart \| Jellyfin settings/);
  assert.deepEqual([...html.matchAll(/role="tab"[^>]*>([^<]+)/g)].map((match) => match[1]), ['Summary', 'Network', 'Log']);
  assert.doesNotMatch(plain(html), /Choose one/);
});

test('an app on the shared database: a dash for what can not be told apart, and the reason', () => {
  const html = detail(stateFor('usual', {}, 'nextcloud'), 'nextcloud');
  assert.match(rowOf(html, 'Its part of the shared database'), /—Can't be told apart \| —Can't be told apart \| 1\.1 GB/);
  assert.match(plain(html), /Its space can be told apart, its processor and memory can't\./);
});

test('an app that is off keeps its storage and history and has no restart', () => {
  const said = plain(detail(stateFor('off', { period: 'day' }, 'paperless-ngx'), 'paperless-ngx'));
  assert.match(said, /Turned off, since .* \| Paperless-ngx settings \| It uses only storage while it is turned off\. Turn it on in its settings\./);
  assert.match(said, /Processor \| Turned off/);
  assert.match(said, /Storage \| 4\.3 GB, no change in the last 24 hours/);
  assert.doesNotMatch(said, /[Rr]estart/);
});

test('an app with a container that keeps stopping says which and leads to it', () => {
  const html = detail(stateFor('problem', {}, 'immich'), 'immich');
  assert.match(html, /href="\/settings\/system\/usage\/immich\/app-immich-machine-learning"[^>]*>Machine learning keeps stopping/);
  assert.match(plain(html), /Immich settings/);
});

test('YouEye itself has a page: every part, the shared database counted in the apps, no settings', () => {
  const said = plain(detail(stateFor('usual', {}, '_youeye'), '_youeye'));
  assert.match(said, /What it is made of .*Dashboard \|.*Shared database \| under 1% \| \d+ MB \| in the apps.*The system underneath/);
  assert.doesNotMatch(said, /settings \||Restart/);
});

test('what an address leads to: a page, one that is gone, or one that never was', () => {
  const { inventory } = usageBox();
  const views = groupViews(null, inventory, t);
  assert.equal(subjectOf(views, 'nothing', undefined, t), undefined);
  assert.equal(subjectOf(views, 'immich', 'app-jellyfin', t), undefined, 'a container of another app');
  assert.equal(subjectOf(views, 'immich', 'app-immich-cache', t)!.title, 'Immich: Cache');
  assert.equal(subjectOf(views, 'jellyfin', 'app-jellyfin', t)!.within, false);
  assert.match(plain(detail(stateFor('usual'), 'nothing')), /There is no such page\. The app or container may be gone\. \| Go to Usage/);
});

test('a container\'s page: an app\'s, YouEye\'s, one that is gone from the numbers', () => {
  const app = plain(detail(stateFor('usual', { period: 'day' }, 'immich'), 'immich', 'app-immich-main'));
  assert.match(app, /Immich: Main app \| app-immich-main \| Running for 3 days \| Restart \| Immich settings \| YouEye looks after this container, so there is nothing to change here\. \| Summary \| Network \| Log/);
  assert.match(app, /Storage \| 22\.9 GB/);
  const part = plain(detail(stateFor('usual', {}, '_youeye'), '_youeye', 'youeye-postgres'));
  assert.match(part, /Shared database \| Part of YouEye \| youeye-postgres/);
  assert.match(part, /Storage \| Counted in the apps that use it\./);
  const self = plain(detail(stateFor('usual', {}, '_youeye'), '_youeye', 'youeye-drive'));
  assert.match(self, /YouEye restarts this part itself when it needs to\./);
  assert.doesNotMatch(self, /Restart \|/);

  const state = stateFor('usual', {}, 'immich');
  const unmeasured = { ...state, live: { ...state.live!, groups: state.live!.groups.map((group) => ({ ...group, containers: group.containers.filter((container) => container.name !== 'app-immich-cache') })) } };
  assert.match(plain(detail(unmeasured, 'immich', 'app-immich-cache')), /Processor \| — now \| Memory \| — now/, 'a dash and never 0');
});

test('a stopped container, one that does not answer and one that is missing say so and what YouEye does', () => {
  const stopping = plain(detail(stateFor('problem', {}, 'immich'), 'immich', 'app-immich-machine-learning'));
  assert.match(stopping, /Keeps stopping, since \d.* \| Immich settings \| YouEye starts it again by itself, at most every 10 minutes while it keeps stopping\. The log says what it did last\./);
  assert.match(stopping, /Processor \| Stopped \| Memory \| Stopped/);
  assert.doesNotMatch(stopping, /Restart/);
  const silent = plain(detail(stateFor('problem', {}, '_youeye'), '_youeye', 'youeye-pihole'));
  assert.match(silent, /Running, but it hasn't answered since .* \| Restart \| YouEye doesn't restart Pi-hole by itself\./);

  const { inventory } = usageBox();
  const cache = inventory.containers.find((entry) => entry.name === 'app-immich-cache')!;
  const as = (change: object) => { Object.assign(cache, change); return subjectOf(groupViews(null, inventory, t), 'immich', cache.name, t)!; };
  const stopped = as({ state: 'stopped', since: null, trouble: { code: 'stopped', since: null } });
  assert.equal(stateOf(cache, stopped.view, 'en', t).text, 'Stopped');
  assert.equal(careOf(stopped, 'Immich', t), 'YouEye starts it again by itself. The log says what it did last.');
  const missing = as({ state: 'missing', trouble: { code: 'missing', since: null } });
  assert.match(stateOf(cache, missing.view, 'en', t).text, /^It is missing/);
  assert.equal(careOf(missing, 'Immich', t), "YouEye can't start what isn't there. Restoring Immich from a backup brings it back.");
  const gone = plain(detail(stateFor('usual', { inventory }, 'immich'), 'immich', cache.name));
  assert.doesNotMatch(gone, /Network|Log \|/, 'nothing to look into');
});

test('an unknown container\'s page and a kept copy\'s: why it is there and what removes it, for each kind', () => {
  const unknown = plain(detail(stateFor('unknown', {}, '_other/default/test-debian'), '_other/default/test-debian'));
  assert.match(unknown, /test-debian \| Not made by YouEye or an app\. \| Running for 3 days \| YouEye doesn't look after this container: it isn't backed up, updated or restarted, and System updates wait while it is here\./);
  const kept = plain(detail(stateFor('unknown', {}, '_other/default/app-paperless-ngx-main-before-update'), '_other/default/app-paperless-ngx-main-before-update'));
  assert.match(kept, /Stopped, kept from an update \| The update keeps this copy so it can go back, and removes it by itself\. Paperless-ngx runs in its new container\./);
  assert.match(kept, /Storage \| 1\.9 GB/);
  assert.doesNotMatch(kept, /Processor|Memory|Restart/, 'only its storage');

  const { inventory } = usageBox('unknown');
  const copy = inventory.containers.find((entry) => entry.kind === 'kept')!;
  const says = (change: object) => { Object.assign(copy, change); const id = `_other/default/${copy.name}`; return careOf(subjectOf(groupViews(null, inventory, t), id, undefined, t)!, 'Plants', t)!; };
  assert.match(says({ kept: 'part-update', youeye: 'caddy' }), /old container until the new one has proven itself, and removes it by itself/);
  assert.match(says({ kept: 'ai-update', youeye: 'ai' }), /at the latest with the next update/);
  assert.match(says({ kept: 'removed-app', youeye: undefined, appId: 'plants' }), /You removed Plants and kept its data.*comes back when you install Plants again/);
  const stranger = inventory.containers.find((entry) => entry.kind === 'unknown')!;
  Object.assign(stranger, { project: 'theirs', holdsUpdates: undefined });
  assert.equal(careOf(subjectOf(groupViews(null, inventory, t), '_other/theirs/test-debian', undefined, t)!, '', t), "YouEye doesn't look after this container: it isn't backed up, updated or restarted.");
});

test('before a restart: who notices, by name', () => {
  const box = usageBox();
  const views = groupViews(box.report(), box.inventory, t);
  const names = new Map(box.inventory.apps.map((app) => [app.id, app]));
  const warn = (name: string) => { const entry = box.find(name); const view = views.find((one) => one.entries.includes(entry))!; return restartWarning(entry, view, sharingApps(names.values()), 'en', t); };
  assert.equal(warn('youeye-postgres'), 'YouEye, Nextcloud, and Paperless-ngx stop working for about a minute.');
  assert.equal(warn('youeye-caddy'), 'No page of this box opens for a few seconds.');
  assert.match(warn('youeye-pihole'), /no internet for a few seconds/);
  assert.match(warn('app-immich-main'), /^Immich is away for a moment/);
  assert.match(warn('app-immich-cache'), /^Immich may stop working/);
  // An app that is off notices nothing; a box whose Spine doesn't measure yet knows its apps all the same.
  assert.deepEqual(sharingApps(usageBox('off').inventory.apps), ['Nextcloud']);
  assert.deepEqual(sharingApps(usageBox('old-spine').inventory.apps), ['Nextcloud', 'Paperless-ngx']);
  for (const part of ['youeye-ui', 'youeye-control', 'youeye-id', 'youeye-pointer']) assert.doesNotMatch(warn(part), /^usage\./);
});

test('a restart is over when its container runs again, and slow after three minutes', () => {
  const { containers } = usageBox().inventory as ContainerInventory;
  const entry = containers[0];
  const key = `${entry.project}/${entry.name}`;
  const asked = { [key]: { state: 'running' as const, since: entry.since, at: 1000 } };
  assert.equal(settleRestarts(asked, containers, 2000), asked, 'the same start as before');
  const slow = settleRestarts(asked, containers, 1000 + 3 * 60_000 + 1);
  assert.deepEqual(slow, { [key]: { state: 'slow', since: entry.since } });
  assert.equal(settleRestarts(slow, containers, 9e9), slow, 'still not back');
  assert.deepEqual(settleRestarts(slow, [{ ...entry, since: new Date().toISOString() }], 9e9), {}, 'back after all: nothing is said any more');
  assert.deepEqual(settleRestarts(asked, [{ ...entry, since: new Date().toISOString() }], 2000), {});
  const failed = { [key]: { state: 'failed' as const, reason: 'x' } };
  assert.equal(settleRestarts(failed, containers, 9e9), failed);
});

test('what fills a disk has a name in every case', () => {
  const box = usageBox();
  const apps = new Map(box.inventory.apps.map((app) => [app.id, app]));
  const name = (most: Parameters<typeof growerOf>[0]) => growerOf(most, box.report('day'), apps, 'en', t).name;
  assert.deepEqual([name({ kind: 'app', app: 'immich', grew: 1 }), name({ kind: 'youeye', grew: 1 }), name({ kind: 'homes', grew: 1 }), name({ kind: 'versions', grew: 1 }), name({ kind: 'time-machine', grew: 1 })],
    ['Immich', 'YouEye itself', 'Homes', 'Earlier versions of files', 'Time Machine']);
});

test('numbers and times read well in every language', () => {
  const at = Date.UTC(2026, 0, 5, 9, 0);
  for (const locale of ['en', 'de', 'es', 'fr', 'ru']) {
    assert.ok(size(212 * GB, locale).startsWith('212'), locale);
    const ticks = timeTicks('day', at - 86_400_000, at, locale);
    assert.equal(ticks.length, 4, locale);
    assert.ok(moment(at - 86_400_000, locale, at).length > 5);
    const html = start(stateFor('problem', { open: new Set(['immich', '_youeye']) }), 1000, locale);
    assert.doesNotMatch(plain(html), /usage\.|\{|undefined|NaN/, locale);
  }
  assert.deepEqual([niceTop('cpu', 9), niceTop('cpu', 11), niceTop('cpu', 140), niceTop('memory', 3.1 * GB) / GB], [10, 20, 200, 4]);
});

test('a cell: nothing for what is stopped, a dash for what was not measured', () => {
  const box = usageBox('problem');
  const immich = groupViews(null, box.inventory, t).find((view) => view.id === 'immich')!;
  assert.deepEqual(groupCell(immich, 'cpu'), { kind: 'dash', why: 'unmeasured' });
  const part = immich.parts.find((one) => one.entry!.name === 'app-immich-machine-learning')!;
  assert.deepEqual([partCell(part, immich, 'memory'), partCell(part, immich, 'storage')], [{ kind: 'empty' }, { kind: 'dash', why: 'unmeasured' }]);
});

test('Usage is an admin\'s: anyone else is led away before anything is read, and gets no row for it', () => {
  const source = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');
  const body = source('app/settings/(shell)/system/usage/[[...path]]/page.tsx').split('export default')[1];
  assert.match(body, /const session = await getSession\(\);\s+if \(!session\?\.isAdmin\) redirect\("\/settings"\);/);
  assert.ok(body.indexOf('isAdmin') < body.indexOf('settingsService'));
});

const charts = (more: Partial<Parameters<typeof UsageCharts>[0]>) => {
  const box = usageBox();
  const report = box.report();
  const immich = report.groups.find((group) => group.id === 'immich')!;
  return page(createElement(UsageCharts, { measured: { key: 'immich', name: 'Immich', now: immich, resting: null, measures: ['storage', 'memory'] }, period: 'day', past: undefined, day: box.report('day', 'immich'),
    find: (past) => past.groups.find((group) => group.id === 'immich'), samples: [], live: report, ...more }));
};

test('while a year is read, the day\'s growth is not called the year\'s', () => {
  assert.match(plain(charts({ period: 'year' })), /Storage \| 46\.2 GB \|/);
  assert.match(plain(charts({ period: 'live' })), /Storage \| 46\.2 GB, \+610 MB in the last 24 hours/, 'Live shows the last day of storage');
  assert.match(plain(charts({ period: 'year', past: usageBox().report('year', 'immich') })), /in the last 12 months/);
});

test('a live line has a gap where the page was hidden', () => {
  const report = usageBox().report();
  const lines = (times: number[]) => (charts({ period: 'live', samples: times.map((at) => sampleOf(report, at * 1000)) }).match(/<path[^>]*stroke="var\(--usage-line\)|<path[^>]*fill="none"/g) ?? []).length;
  assert.equal(lines([0, 5, 10, 200, 205, 210]), lines([0, 5, 10]) + 1);
  assert.equal(lines([0, 30, 60, 90]), lines([0, 5, 10]), 'every half minute is what the page reads over a day');
});

test('a limit is said as it was set', () => {
  assert.deepEqual([512 * 1024 ** 2, 256 * 1024 ** 2, 1.5 * GB, 2 * GB].map((bytes) => limitSize(bytes, 'en').replace('\u00a0', ' ')), ['512 MB', '256 MB', '1.5 GB', '2 GB']);
});

test('an app\'s own page says how much lies in a household folder it uses, a container\'s only where it is', () => {
  const details = { container: usageBox().find('app-jellyfin'), addresses: [], ports: [], reach: { by: 'nobody' }, snapshots: [], limits: {}, disks: [{ kind: 'folder', folder: 'films', names: { en: 'Films' }, path: '/films', readOnly: true }] } as unknown as ContainerDetails;
  const summary = (folderBytes?: (folder: string) => number | undefined) => plain(page(createElement(ContainerSummary, { loaded: { state: 'read', details }, folderBytes })));
  assert.match(summary((folder) => (folder === 'films' ? 640 * GB : undefined)), /Films .*640 GB/);
  assert.doesNotMatch(summary(), /GB/);
});
