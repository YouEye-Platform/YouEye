import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Me, SearchEntry, SearchResult } from '../drive-web/src/api';
import { CollectionTabs, ResultList } from '../drive-web/src/results';
import { starredPaths } from '../drive-web/src/stars';
import { locationOf, matching, recentGroups, recentPath, resultNotes, searchPath, type Collection } from '../drive-web/src/search';
import { folderMenu } from '../drive-web/src/views';
import { sharedMenu, WithMeList } from '../drive-web/src/with-me';

const now = new Date(2026, 5, 20, 12);
const at = (days: number) => new Date(2026, 5, 20 - days, 10).toISOString();
const places: Me['places'] = [
  { root: 'home', kind: 'home', name: 'Home', mounted: true },
  { root: 'with-me', kind: 'with-me', name: 'Shared with me', mounted: true },
  { root: 'photos', kind: 'library', name: 'Family photos', mounted: true },
  { root: 'media', kind: 'space', name: 'Media', mounted: true },
];
const photo: SearchEntry = {
  name: 'Café.jpg', dir: false, place: 'Family photos', path: '/photos/Trips/Café.jpg',
  folder: '/photos/Trips', size: 2570, modified: at(75), changed: at(0),
};
function draw(kind: Collection | 'search', answer: SearchResult, phone = false) {
  return renderToStaticMarkup(h(ResultList, { me: { places }, kind, answer, phone, now, query: 'cafe',
    onMenu: () => {}, onRemove: () => {}, onOpen: () => {}, onShow: () => {}, starred: () => kind === 'starred' }));
}

test('results distinguish equal names, show paths, and explain both limits', () => {
  const home = { ...photo, folder: '/home', path: '/home/Café.jpg', place: 'Home' };
  const answer = { entries: [photo, home], more: true, partial: true };
  assert.equal(locationOf(photo, places), 'Family photos / Trips');
  assert.equal(locationOf(home, places), 'Home');
  for (const phone of [true, false]) {
    const html = draw('search', answer, phone);
    assert.match(html, /Family photos \/ Trips/);
    assert.match(html, /Home/);
    assert.match(html, /Still looking through your files/);
    assert.match(html, /200 matches/);
    assert.equal(html.split('Actions for Café.jpg').length, 3);
  }
  assert.doesNotMatch(draw('search', { ...answer, entries: [] }), /Nothing here/);
});

test('Recent uses the arrival time, local days, and the selected scope', () => {
  assert.equal(recentPath(true), '/api/recent?in=/home');
  assert.equal(recentPath(false), '/api/recent');
  const entries = [15, 3, 1, 0].map(days => ({ ...photo, changed: at(days) }));
  assert.deepEqual(recentGroups(entries, now).map(row => row.group), ['today', 'yesterday', 'week', 'earlier']);
  const desktop = draw('recent', { entries, more: false, partial: false });
  assert.equal(desktop.match(/<thead>/g)?.length, 1);
  assert.equal(desktop.match(/scope="rowgroup"/g)?.length, 4);
  assert.match(resultNotes({ entries, partial: false, more: true }, 'recent')[0], /100/);
  assert.match(draw('recent', { entries: [], partial: false, more: false }), /Nothing changed in the last 30 days/);
});

test('a missing star retains its place and Remove, without a link or file actions', () => {
  for (const phone of [true, false]) {
    const html = draw('starred', { entries: [{ ...photo, missing: true }], more: false, partial: false }, phone);
    assert.match(html, /Café.jpg/);
    assert.match(html, /Family photos \/ Trips/);
    assert.match(html, /no longer be shared/);
    assert.match(html, />Remove</);
    assert.doesNotMatch(html, /href=|Actions for/);
  }
  assert.match(draw('starred', { entries: [], partial: false, more: false }), /Nothing starred yet/);
});

test('a place says its own name, and what others share never shows its id', () => {
  const at = (folder: string, place = 'x') => locationOf({ ...photo, folder, place }, places);
  assert.equal(at('/with-me/9f3c/Garden/2026'), 'Shared with me / Garden / 2026');
  assert.equal(at('/with-me'), 'Shared with me');
  assert.equal(at('/media/music'), 'Everything in Media / music');
  // A place that went meanwhile keeps the name Drive gave it.
  assert.equal(at('/movies/New', 'Movies'), 'Movies / New');
  const top = { ...photo, name: 'Garden', dir: true, top: true, folder: '/with-me', path: '/with-me/9f3c/Garden' };
  assert.match(draw('search', { entries: [top], more: false, partial: false }), /href="\/shared-with-me">Shared with me<\/a>/);
});

test('In this folder finds what Everywhere finds: no capitals or accents, each word anywhere, in any order', () => {
  const names = ['Café budget.txt', 'Straße.txt', 'ΟΔΟΣ.pdf', 'Notes.md'].map(name => ({ name }));
  const found = (query: string) => matching(names, query).map(file => file.name);
  for (const query of ['cafe', 'CAFÉ', 'budget cafe', ' caf  budg ']) assert.deepEqual(found(query), ['Café budget.txt'], query);
  for (const query of ['straße', 'strasse', 'STRASSE', 'STRAẞE']) assert.deepEqual(found(query), ['Straße.txt'], query);
  for (const query of ['οδος', 'οδοσ', 'ΟΔΟΣ']) assert.deepEqual(found(query), ['ΟΔΟΣ.pdf'], query);
  assert.deepEqual(found('budget tea'), []);
  assert.equal(found('  ').length, names.length);
});

test('a search has at most ten words', () => {
  assert.equal(searchPath(' café & co '), '/api/search?q=caf%C3%A9%20%26%20co');
  assert.equal(searchPath('  '), '');
  assert.notEqual(searchPath('1 2 3 4 5 6 7 8 9 10'), null);
  assert.equal(searchPath('1 2 3 4 5 6 7 8 9 10 11'), null);
});

test('a result has the usual menu, with its folder and its star; what may only be looked at offers no change', () => {
  const none = () => {};
  const menu = (change: boolean, on = false) => folderMenu(photo, {
    path: photo.folder, change, openWith: [{ label: 'Open with', items: [] }], targets: [], open: none, show: none, star: { on, toggle: none },
    saveToHome: async () => {}, ask: none, sendTo: async () => {}, remove: async () => {},
  }).map(item => item === 'separator' ? '-' : item.label);
  assert.deepEqual(menu(true), ['Open with', 'Show in folder', 'Star', 'Download', '-', 'Rename', 'Move to…', 'Copy to…', '-', 'Delete']);
  assert.deepEqual(menu(false, true), ['Open with', 'Show in folder', 'Unstar', 'Download', '-', 'Save a copy to Home', 'Copy to…']);
});

test('Shared with me: a star in the menu and beside the name', () => {
  const item = { id: 's1', name: 'Garden', kind: 'folder', level: 'view', path: '/with-me/s1/Garden', owner: { id: 'p2', name: 'Ben' }, changed: at(1), size: 0 } as const;
  const labels = sharedMenu(item as never, { open: () => {}, replace: () => {}, copy: () => {}, star: { on: false, toggle: () => {} } }).map(entry => entry === 'separator' ? '-' : entry.label);
  assert.equal(labels[1], 'Star');
  for (const phone of [true, false]) {
    const list = (on: boolean) => renderToStaticMarkup(h(WithMeList, { items: [item as never], phone, starred: () => on, onOpen: () => {}, onMenu: () => {} }));
    assert.match(list(true), /class="lucide lucide-star star-mark"/);
    assert.doesNotMatch(list(false), /star-mark/);
  }
});

test('on a phone Starred is a switch in Recent', () => {
  const html = renderToStaticMarkup(h(CollectionTabs, { kind: 'starred', onKind: () => {} }));
  assert.match(html, /^<div class="seg tabs" role="tablist" aria-label="Recent">/);
  assert.match(html, /<button id="collection-tab-recent" type="button" role="tab" aria-selected="false" aria-controls="collection-panel" tabindex="-1" class="">Recent<\/button>/);
  assert.match(html, /<button id="collection-tab-starred" type="button" role="tab" aria-selected="true"[^>]*tabindex="0" class="on">Starred<\/button>/);
});

test('what is starred is marked wherever the person sees it', () => {
  const paths = starredPaths({ entries: [{ ...photo, also: ['/media/Photos/Trips/Café.jpg'] }, { ...photo, path: '/home/a.txt' }], more: false, partial: false });
  assert.deepEqual([...paths], [photo.path, '/media/Photos/Trips/Café.jpg', '/home/a.txt']);
  assert.equal(starredPaths(undefined).size, 0);
});
