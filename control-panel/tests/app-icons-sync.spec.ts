// The dashboard's icons follow the Market (src/lib/market/app-icons-sync.ts): which icons an installed app gets, and
// what one pass sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { darkIconAddress, iconCalls, installedAppIcons, syncAppIcons, type AppIconsSyncDeps, type AppIconsUpdate, type InstalledAppIcons } from '../src/lib/market/app-icons-sync';
import type { MarketIndexEntry } from '../src/lib/market/market-format';

const file = (letter: string, type = 'svg') => `h/files/${letter.repeat(64)}.${type}`;
const entry = (id: string, icon?: string, dark?: string) => ({ id, name: id, ...(icon ? { icon } : {}), ...(dark ? { icon_dark: dark } : {}) }) as unknown as MarketIndexEntry;

test('which icons an installed app gets', () => {
  const plain = { apps: [entry('vault', file('a')), entry('bare')] };
  const dark = { apps: [entry('vault', file('a'), file('b', 'png')), entry('notes', file('c'))] };
  // The market has icons for dark mode: this app's, or none needed.
  assert.deepEqual(installedAppIcons({ appId: 'vault', sourceId: 'official' }, dark), { sourceId: 'official', icon: file('a'), dark: file('b', 'png') });
  assert.deepEqual(installedAppIcons({ appId: 'notes', sourceId: 'official' }, dark), { sourceId: 'official', icon: file('c'), dark: null });
  // It has none at all: the light tile.
  assert.deepEqual(installedAppIcons({ appId: 'vault', sourceId: 'official' }, plain), { sourceId: 'official', icon: file('a'), dark: 'tile' });
  // From a link or a file, or with the admin's own icon: the icon stays, on a light tile in dark mode.
  for (const app of [{ appId: 'vault', sourceId: 'direct:abc' }, { appId: 'vault', sourceId: 'file:abc' }, { appId: 'vault', sourceId: 'official', customIcon: true as const }]) {
    assert.deepEqual(installedAppIcons(app, dark), { dark: 'tile' });
  }
  // Not in its market any more, listed without a picture, or no copy of the market here: what it has stays.
  assert.equal(installedAppIcons({ appId: 'gone', sourceId: 'official' }, dark), null);
  assert.equal(installedAppIcons({ appId: 'bare', sourceId: 'official' }, plain), null);
  assert.equal(installedAppIcons({ appId: 'vault', sourceId: 'official' }, null), null);
});

test('the address of a dark icon for the screens that ask the Control Panel', () => {
  assert.equal(darkIconAddress({ sourceId: 'official', icon: file('a'), dark: file('b') }), `/api/market/image?source=official&file=${encodeURIComponent(file('b'))}`);
  assert.equal(darkIconAddress({ sourceId: 'official', icon: file('a'), dark: null }), undefined);
  assert.equal(darkIconAddress({ dark: 'tile' }), 'tile');
  assert.equal(darkIconAddress(undefined), 'tile');
});

function world(icons: Record<string, InstalledAppIcons>, pictures: Record<string, Buffer | null>) {
  const sent: AppIconsUpdate[][] = [];
  const read: string[] = [];
  const deps: AppIconsSyncDeps = {
    apps: async () => Object.keys(icons).map((appId) => ({ appId, sourceId: 'official' })),
    icons: async () => new Map(Object.entries(icons)),
    picture: async (_source, path) => { read.push(path); return pictures[path] ?? null; },
    send: async (apps) => { sent.push(apps); },
  };
  return { deps, sent, read };
}
const url = (type: string, bytes: string) => `data:image/${type};base64,${Buffer.from(bytes).toString('base64')}`;

test('one pass sends every icon in one call; the same icons are not read or sent again', async () => {
  const { deps, sent, read } = world({
    vault: { sourceId: 'official', icon: file('a'), dark: file('b', 'png') },
    notes: { sourceId: 'official', icon: file('c'), dark: null },
    mine: { dark: 'tile' },
  }, { [file('a')]: Buffer.from('<svg/>'), [file('b', 'png')]: Buffer.from('png'), [file('c')]: Buffer.from('<svg id="c"/>') });
  const first = await syncAppIcons(deps);
  assert.deepEqual(sent, [[
    { id: 'vault', icon: url('svg+xml', '<svg/>'), icon_dark: url('png', 'png') },
    { id: 'notes', icon: url('svg+xml', '<svg id="c"/>'), icon_dark: null },
    { id: 'mine', icon_dark: 'tile' },
  ]]);
  assert.equal(first.complete, true);
  assert.equal(read.length, 3);
  const second = await syncAppIcons(deps, first.key);
  assert.deepEqual([second.sent, second.complete, sent.length, read.length], [0, true, 1, 3]);
});

test('a picture that cannot be read now leaves the app as it is and asks for another pass', async () => {
  const { deps, sent } = world({
    vault: { sourceId: 'official', icon: file('a'), dark: file('b') },
    notes: { sourceId: 'official', icon: file('c'), dark: 'tile' },
  }, { [file('a')]: Buffer.from('<svg/>'), [file('b')]: null, [file('c')]: Buffer.from('<svg/>') });
  const result = await syncAppIcons(deps);
  assert.equal(result.complete, false);
  assert.deepEqual(sent.map((apps) => apps.map((app) => app.id)), [['notes']], 'never a new icon with the old dark one');
});

test('a picture larger than the dashboard takes: the light tile for the dark one, the stored icon for the app\'s own', async () => {
  const large = Buffer.alloc(512 * 1024 + 1, 1);
  const { deps, sent } = world({
    vault: { sourceId: 'official', icon: file('a'), dark: file('b') },
    notes: { sourceId: 'official', icon: file('b'), dark: null },
  }, { [file('a')]: Buffer.from('<svg/>'), [file('b')]: large });
  assert.equal((await syncAppIcons(deps)).complete, true, 'asking again would not help');
  assert.deepEqual(sent, [[{ id: 'vault', icon: url('svg+xml', '<svg/>'), icon_dark: 'tile' }]]);
});

test('many big pictures go in several calls, each app in one of them', () => {
  const app = (id: string, size: number) => ({ id, icon: 'x'.repeat(size), icon_dark: null });
  assert.deepEqual(iconCalls([app('a', 6), app('b', 4), app('c', 1), app('d', 20), app('e', 1)], 10).map((call) => call.map(({ id }) => id)), [['a', 'b'], ['c'], ['d'], ['e']]);
  assert.deepEqual(iconCalls([]), []);
});

test('a dashboard that does not answer fails the pass, so it runs again', async () => {
  const { deps } = world({ mine: { dark: 'tile' } }, {});
  await assert.rejects(syncAppIcons({ ...deps, send: async () => { throw new Error('503'); } }), /503/);
});
