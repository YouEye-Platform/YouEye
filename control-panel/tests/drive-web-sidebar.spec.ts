/**
 * Drive's sidebar: each person's own order over the usual one, the branches that open in place (read when opened, true
 * after every change made in the page), and what its rows are for a screen reader. Dragging, the keyboard and the menus
 * are in drive-new-sidebar.browser.mjs.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { api, type Me, type Place, type SidebarOrder } from '../drive-web/src/api';
import { keptOrder, movedTo, ordered, sidebarLists } from '../drive-web/src/sidebar';
import { Sidebar } from '../drive-web/src/side';
import { BRANCH_MAX, branchFolders, onTree, readBranch, setOpen, startTree, treeState, wayTo } from '../drive-web/src/tree';
import type { Route } from '../drive-web/src/views';

const place = (root: string, more: Partial<Place>): Place => ({ root, kind: 'library', id: root, name: root, level: 'edit', mounted: true, ...more });
const me = {
  person: { id: 'p1', username: 'anna', name: 'Anna', admin: false }, language: 'en', csrf: 'x', dashboard: 'https://box.example.test',
  places: [
    place('home', { kind: 'home', id: undefined, name: 'Home' }), place('with-me', { kind: 'with-me', id: undefined, name: 'Shared with me' }),
    place('movies', { name: 'Movies' }), place('music', { name: 'Music' }), place('books', { name: 'Books', mounted: false, unavailable: true }),
    place('family', { kind: 'shared', id: undefined, name: 'Family' }),
  ],
  apps_root: 'apps',
  apps: [
    { id: 'cloud', name: 'Cloud', roots: [], files: { folder: 'Cloud', view: 'files' } }, { id: 'album', name: 'Album', roots: [], files: { folder: 'Album', view: 'photos' } },
    { id: 'player', name: 'Player', roots: ['movies'] },
  ],
  connect: { domain: '', smb: '', windows: '', webdav: '', login: '' }, trash_days: 30, max_piece: 1,
} as unknown as Me;
const draw = (route: Route, order?: SidebarOrder, who = me) =>
  renderToStaticMarkup(h(Sidebar, { me: who, route, go: () => {}, order, onOrder: () => {}, onConnect: () => {} }));
const names = (html: string) => [...html.matchAll(/<a class="nav[^"]*" href="[^"]*" title="([^"]*)"/g)].map(match => match[1]);

// The box: folders by path, and what the pages asked for.
const box: { folders: Record<string, string[]>; asked: string[]; down: boolean; results: unknown } = { folders: {}, asked: [], down: false, results: {} };
globalThis.fetch = (async (url: string) => {
  const at = new URL(url, 'https://drive.example.test');
  if (at.searchParams.get('folders') !== '1') {
    const results = box.results;
    if (hold) await new Promise<void>(done => { held.push(done); });
    return Response.json(results);
  }
  const path = at.searchParams.get('path')!;
  box.asked.push(path);
  if (box.down) return Response.json({ error: 'busy' }, { status: 503 });
  const names = box.folders[path];
  if (hold) await new Promise<void>(done => { held.push(done); });
  return names ? Response.json({ path, folders: names.map(name => ({ name })) }) : Response.json({ error: 'not_found' }, { status: 404 });
}) as typeof fetch;
/** Answers held back, by path: each waits until its turn is called. */
const held: Array<() => void> = [];
let hold = false;
const settled = () => new Promise(done => setTimeout(done, 5));
const branch = (path: string) => treeState().branches.get(path);

test('the person\'s order goes over the usual one: something new at its usual place, something gone left out', () => {
  assert.deepEqual(ordered(['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(ordered(['a', 'b', 'c'], ['c', 'a', 'b']), ['c', 'a', 'b']);
  assert.deepEqual(ordered(['a', 'new', 'b'], ['b', 'a']), ['b', 'a', 'new']);
  assert.deepEqual(ordered(['new', 'a', 'b'], ['b', 'a', 'gone', 'b']), ['new', 'b', 'a']);
  assert.deepEqual(movedTo(['a', 'b', 'c'], 'a', 'c', true), ['b', 'c', 'a']);
  assert.deepEqual(movedTo(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
  assert.deepEqual(movedTo(['a', 'b', 'c'], 'b', 'b', true), ['a', 'b', 'c']);
  // A folder whose drive is unplugged keeps its place in what is kept.
  assert.deepEqual(keptOrder(['c', 'a'], ['a', 'gone', 'c']), ['c', 'a', 'gone']);
  // Drive takes 500 names: what is gone goes first.
  const gone = Array.from({ length: 500 }, (_, at) => `gone ${at}`);
  assert.deepEqual(keptOrder(['c', 'a'], ['a', ...gone, 'c']), ['c', 'a']);
});

test('a Library folder is kept by its kind, a space by its address: a name in another language changes nothing', () => {
  const lists = sidebarLists(me, { entries: ['trash', 'home'], library: ['shared:family', 'music'] });
  assert.deepEqual(lists.entries, ['trash', 'home', 'with-me', 'recent', 'starred', 'apps', 'library']);
  // (Movies and Books are not in what was kept: each at its usual place.)
  assert.deepEqual(lists.library.map(entry => entry.root), ['movies', 'family', 'music', 'books']);
  const noHome = { ...me, places: me.places.filter(entry => entry.kind !== 'home') };
  assert.ok(!sidebarLists(noHome, { entries: ['home'], library: [] }).entries.includes('home'));
});

test('the sidebar in the person\'s order; the usual one is unchanged', () => {
  assert.deepEqual(names(draw({ view: 'recent' })), ['Home', 'Shared with me', 'Recent', 'Starred', 'Apps', 'Library', 'Movies', 'Music', 'Books', 'Family', 'Trash']);
  assert.deepEqual(names(draw({ view: 'recent' }, { entries: ['trash', 'library', 'home'], library: ['music', 'books', 'family', 'movies'] })).slice(0, 6), ['Trash', 'Library', 'Music', 'Books', 'Family', 'Movies']);
  // The order /api/me brought counts until it is changed here.
  assert.equal(names(draw({ view: 'recent' }, undefined, { ...me, sidebar: { entries: ['starred', 'home'], library: [] } }))[0], 'Starred');
});

test('arrows: Home, Apps, the Library and its folders have one with its state; what holds no folders here has none', () => {
  const html = draw({ view: 'recent' });
  for (const name of ['Home', 'Apps', 'Movies', 'Family']) assert.match(html, new RegExp(`<button[^>]*class="twist" aria-expanded="false" aria-label="Folders in ${name}"`), name);
  assert.match(html, /aria-expanded="true" aria-label="Folders in Library"/);
  for (const name of ['Recent', 'Starred', 'Trash', 'Shared with me', 'Books']) assert.doesNotMatch(html, new RegExp(`Folders in ${name}`), name);
});

test('an app\'s folder opens in place only when it holds folders; its albums or documents stay a link', () => {
  const html = draw({ view: 'files', path: '/apps/Cloud/Notes' });
  assert.match(html, /aria-label="Folders in Cloud"/);
  assert.doesNotMatch(html, /Folders in Album/);
  assert.ok(names(html).includes('Album'));
});

test('the way to the open folder is open and marked, once', async () => {
  startTree('p1');
  box.folders = { '/home': ['Docs', 'Trips'], '/home/Docs': ['2026'], '/home/Docs/2026': [] };
  await readBranch('/home');
  await readBranch('/home/Docs');
  const html = draw({ view: 'files', path: '/home/Docs/2026' });
  assert.match(html, /<a class="nav in on" href="\/files\/home\/Docs\/2026" title="2026" aria-current="page">/);
  assert.equal(html.match(/aria-current=/g)?.length, 1);
  assert.ok(!treeState().open.has('/home'), 'only for now: nothing is remembered');
  // Before its branch is read, the nearest row stands for it.
  assert.match(draw({ view: 'files', path: '/home/Trips/Rome/Day 1' }), /href="\/files\/home\/Trips" title="Trips" aria-current="true">/);
  assert.deepEqual(wayTo('/home/a/b'), ['/home', '/home/a']);
});

test('a branch that can\'t be read says so in its place, with Try again, and works again', async () => {
  startTree('p2');
  setOpen('/home', true);
  box.down = true;
  await readBranch('/home');
  const html = draw({ view: 'recent' }, undefined, { ...me, person: { ...me.person, id: 'p2' } });
  assert.match(html, /class="side-note small"[^>]*role="alert"><span>[^<]+<\/span> <button type="button"[^>]*>Try again<\/button>/);
  box.down = false;
  await readBranch('/home');
  assert.deepEqual(branch('/home')?.folders, ['Docs', 'Trips']);
});

test('more than 200 folders: the first 200, the one on the way, and a link to them all', async () => {
  const many = Array.from({ length: BRANCH_MAX + 5 }, (_, at) => `f${String(at).padStart(3, '0')}`);
  assert.equal(branchFolders(many).length, BRANCH_MAX);
  assert.deepEqual(branchFolders(many, 'f203').slice(-1), ['f203']);
  startTree('p3');
  setOpen('/home', true);
  box.folders['/home'] = many.slice(0, BRANCH_MAX + 1);
  await readBranch('/home');
  const html = draw({ view: 'recent' }, undefined, { ...me, person: { ...me.person, id: 'p3' } });
  assert.match(html, /href="\/files\/home\/f199"/);
  assert.doesNotMatch(html, /f200/);
  assert.match(html, /<a class="lnk" href="\/files\/home">Show all 201 folders<\/a>/);
});

test('a folder made, renamed, moved or deleted in the page is so in the sidebar; an open one stays open', async () => {
  startTree('p4');
  box.folders = { '/home': ['Docs'], '/home/Docs': ['2026'], '/movies': [] };
  for (const path of ['/home', '/home/Docs', '/movies']) { setOpen(path, true); await readBranch(path); }
  const change = async (folders: Record<string, string[]>, run: () => Promise<unknown>, results: unknown = {}) => {
    box.folders = folders;
    box.results = results;
    box.asked = [];
    await run();
    await settled();
    return box.asked.sort();
  };
  assert.deepEqual(await change({ ...box.folders, '/home': ['Docs', 'New'] }, () => api.mkdir('/home/New'), { path: '/home/New' }), ['/home']);
  assert.deepEqual(branch('/home')?.folders, ['Docs', 'New']);
  await change({ '/home': ['New', 'Papers'], '/home/Papers': ['2026'], '/movies': [] }, () => api.rename('/home/Docs', 'Papers'), { path: '/home/Papers' });
  assert.deepEqual(branch('/home')?.folders, ['New', 'Papers']);
  assert.ok(treeState().open.has('/home/Papers') && !treeState().open.has('/home/Docs'));
  assert.deepEqual(branch('/home/Papers')?.folders, ['2026']);
  await change({ '/home': ['New'], '/movies': ['Papers'], '/movies/Papers': ['2026'] }, () => api.move(['/home/Papers'], '/movies'),
    { results: [{ path: '/home/Papers', to: '/movies/Papers' }] });
  assert.deepEqual([branch('/home')?.folders, branch('/movies')?.folders], [['New'], ['Papers']]);
  await change({ '/home': [], '/movies': ['Papers'], '/movies/Papers': ['2026'] }, () => api.remove(['/home/New']), { results: [{ path: '/home/New' }] });
  assert.deepEqual(branch('/home')?.folders, []);
});

test('of two reads of a branch the later one counts, and listeners hear of it', async () => {
  startTree('p5');
  let told = 0;
  const off = onTree(() => { told++; });
  box.folders = { '/home': ['old'] };
  hold = true;
  const first = readBranch('/home');
  box.folders = { '/home': ['new'] };
  const second = readBranch('/home');
  // The first one's answer comes last.
  held[1]();
  await second;
  held[0]();
  await first;
  hold = false;
  held.length = 0;
  off();
  assert.deepEqual(branch('/home')?.folders, ['new']);
  assert.ok(told > 0);
});

test('a folder\'s own list keeps its branch true, but one asked for before the branch was read says nothing', async () => {
  startTree('p6');
  const list = (...names: string[]) => ({ path: '/home', entries: names.map(name => ({ name, dir: true, size: 0, modified: '' })) });
  box.folders = { '/home': ['old'] };
  await readBranch('/home');
  box.results = list('listed');
  await api.list('/home');
  assert.deepEqual(branch('/home')?.folders, ['listed']);
  // Asked for first, answered last; and answered while the branch is still being read.
  for (const listFirst of [false, true]) {
    hold = true;
    box.results = list('old');
    const listing = api.list('/home');
    box.folders = { '/home': [`new ${listFirst}`] };
    const reading = readBranch('/home');
    const [listed, read] = held.splice(0);
    if (listFirst) { listed(); await listing; read(); await reading; } else { read(); await reading; listed(); await listing; }
    hold = false;
    assert.deepEqual(branch('/home')?.folders, [`new ${listFirst}`]);
  }
});

test('Apps has one picture everywhere: the squares it had elsewhere are gone', () => {
  const src = join(import.meta.dirname, '../drive-web/src');
  for (const file of readdirSync(src)) assert.doesNotMatch(readFileSync(join(src, file), 'utf8'), /Grid3x3|DotsIcon/, file);
});
