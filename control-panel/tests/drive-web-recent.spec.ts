/**
 * Drive's Recent, drawn from fixtures: the files grouped by day (Today, Yesterday, This week, Earlier), newest first,
 * each with the folder it is in by the place's own name; a table on a computer and rows on a phone; an empty and an
 * unfinished (partial) answer said in words.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResultList } from '../drive-web/src/results';
import { recentGroups } from '../drive-web/src/search';
import type { Me, SearchEntry } from '../drive-web/src/api';

const me: Me = {
  person: { id: 'p1', username: 'anna', name: 'Anna Miller', admin: false },
  language: 'en', csrf: 'x', site_name: 'The Millers', dashboard: 'https://box.example.test',
  places: [
    { root: 'home', kind: 'home', name: 'Home', used_bytes: 0, limit_bytes: null, mounted: true },
    { root: 'photos', kind: 'shared', name: 'Photos', used_bytes: 0, limit_bytes: null, mounted: true },
  ],
  apps: [], connect: { domain: 'box.example.test', smb: '', windows: '', webdav: '', login: 'anna' },
  trash_days: 30, max_piece: 1 << 20,
};

const now = new Date(2026, 11, 22, 15, 0, 0);
const at = (days: number, hours = 12) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, hours).toISOString();
const files: SearchEntry[] = [
  { root: 'photos', dir: '2026/Summer', name: 'beach.jpg', size: 2_400_000, modified: at(10) },
  { root: 'home', dir: '', name: 'notes.md', size: 300, modified: at(0, 14) },
  { root: 'home', dir: 'Documents', name: 'letter.pdf', size: 51_200, modified: at(1) },
  { root: 'home', dir: 'Documents/Taxes', name: '2026.pdf', size: 90_000, modified: at(3) },
  { root: 'home', dir: '', name: 'list.txt', size: 12, modified: at(0, 9) },
].map(({ root, dir, ...file }) => {
  const folder = `/${root}${dir ? `/${dir}` : ''}`;
  return { ...file, dir: false, place: root === 'photos' ? 'Photos' : 'Home', folder, path: `${folder}/${file.name}` };
});
const draw = (phone: boolean, answer: { files: SearchEntry[]; partial: boolean } | null, error = '') =>
  renderToStaticMarkup(h(ResultList, {
    me, phone, kind: 'recent', query: '', answer: answer ? { entries: answer.files, partial: answer.partial, more: false } : undefined, error, now,
    onMenu: () => {}, onOpen: () => {}, onShow: () => {}, onRemove: () => {}, starred: () => false,
  }));

const order = (html: string, needles: string[]) => {
  const found = needles.map(needle => html.indexOf(needle));
  assert.ok(found.every(index => index >= 0), `all of ${needles.join(', ')}`);
  assert.deepEqual([...found].sort((a, b) => a - b), found, `in the order ${needles.join(', ')}`);
};

test('the days: Today, Yesterday, This week, Earlier, newest first in each', () => {
  const groups = recentGroups(files, now);
  assert.deepEqual(groups.map(group => group.group), ['today', 'yesterday', 'week', 'earlier']);
  assert.deepEqual(groups[0].files.map(file => file.name), ['notes.md', 'list.txt']);
  assert.deepEqual(groups.map(group => group.files.length), [2, 1, 1, 1]);
  // A day with nothing is left out.
  assert.deepEqual(recentGroups([files[0]], now).map(group => group.group), ['earlier']);
});

test('on a computer: a table with the days in it, the folder by the place\'s name, linked to it', () => {
  const html = draw(false, { files, partial: false });
  order(html, ['>Today</th>', 'notes.md', 'list.txt', '>Yesterday</th>', 'letter.pdf', '2026.pdf', '>Earlier</th>', 'beach.jpg']);
  assert.equal((html.match(/<table/g) ?? []).length, 1);
  assert.match(html, /<th>Name<\/th><th>Folder<\/th><th class="c-when">Changed<\/th><th class="r c-size">Size<\/th>/);
  assert.match(html, /<a class="muted lnkq" href="\/files\/home\/Documents\/Taxes">Home \/ Documents \/ Taxes<\/a>/);
  assert.match(html, /<a class="muted lnkq" href="\/files\/photos\/2026\/Summer">Photos \/ 2026 \/ Summer<\/a>/);
  assert.match(html, /aria-label="Actions for beach.jpg" aria-haspopup="menu"/);
  assert.doesNotMatch(html, /class="prows"/);
  assert.doesNotMatch(html, /stopped|searched/i);
});

test('on a phone: rows, each with where it is, when and how big', () => {
  const html = draw(true, { files, partial: false });
  assert.doesNotMatch(html, /<table/);
  assert.equal((html.match(/<ul class="prows">/g) ?? []).length, 4);
  order(html, ['notes.md', 'In Home', 'list.txt', 'letter.pdf', 'In Home / Documents', 'beach.jpg', 'In Photos / 2026 / Summer']);
  assert.match(html, /In Photos \/ 2026 \/ Summer, [^<]+, 2\.\d MB/);
});

test('nothing lately, an unfinished walk, loading and an error are said in words', () => {
  assert.match(draw(false, { files: [], partial: false }), /<div class="empty">.*<p class="muted">[^<]+<\/p><\/div>/);
  const partial = draw(true, { files, partial: true });
  assert.match(partial, /<p role="status" class="small muted foot">Still looking[^<]+<\/p>$/);
  assert.match(draw(false, null), /<p class="muted pad" role="status">Loading/);
  const failed = draw(false, { files: [], partial: true }, 'Drive could not be reached.');
  assert.match(failed, /role="alert">Drive could not be reached.<\/p>/);
  assert.doesNotMatch(failed, /foot/);
});
