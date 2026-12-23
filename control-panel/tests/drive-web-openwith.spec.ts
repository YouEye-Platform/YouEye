/**
 * Open with in Drive's pages: which apps a file's menu offers, what opening it does (the person's app, the only app, a
 * question, or Drive itself), the types Default apps lists, and the address of a file open in an app.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Me, Opener, Openers, TrashItem } from '../drive-web/src/api';
import { routeOf, Sidebar, whereOf } from '../drive-web/src/app';
import { DefaultAppsDialog, openerNote, OpenWithDialog } from '../drive-web/src/opendialogs';
import { choiceFor, editOf, editURL, openersOf, readOfficeMessage, startingApp, typeRows } from '../drive-web/src/openwith';
import { Menu, type MenuItem } from '../drive-web/src/ui';
import { openItems, whoDeleted, type FileOpening } from '../drive-web/src/views';

const app = (id: string, name: string, types: Opener['types'], ready = true): Opener => ({ app: id, name, types, ready });
const writer = app('writer', 'Writer', { docx: { write: true }, odt: { write: true }, pdf: { write: false }, png: { write: false }, wps: { write: true },
  xls: { write: true }, ppt: { write: true }, vsd: { write: false }, abw: { write: true } });
const office = app('office', 'Office', { docx: { write: true }, xlsx: { write: true }, pdf: { write: false } });
const draw = app('draw', 'Drawings', { drawio: { write: true, name: 'Diagram' } });
const all: Openers = { apps: [draw, office, writer], defaults: {} };
const withDefaults = (defaults: Record<string, string>): Openers => ({ ...all, defaults });

const me = {
  person: { id: 'p1', username: 'anna', name: 'Anna', admin: false }, language: 'en', csrf: 'x', dashboard: 'https://box.example.test/',
  places: [
    { root: 'home', kind: 'home', name: 'Home', used_bytes: 0, limit_bytes: null, mounted: true },
    { root: 'with-me', kind: 'with-me', name: 'Shared with me', used_bytes: null, limit_bytes: null, mounted: true },
    { root: 'photos', kind: 'library', name: 'Photos', used_bytes: 0, limit_bytes: null, mounted: true },
  ],
  apps: [], connect: { domain: '', smb: '', windows: '', webdav: '', login: '' }, trash_days: 30, max_piece: 1,
} as Me;

test('opening: the only app, a question between several, Drive itself for what no app opens', () => {
  assert.deepEqual(choiceFor(all, 'Budget.XLSX'), { by: 'app', app: 'office' });
  assert.deepEqual(choiceFor(all, 'Letter.docx'), { by: 'ask', apps: [office, writer] });
  assert.deepEqual(choiceFor(all, 'song.mp3'), { by: 'drive' });
  assert.deepEqual(choiceFor(all, 'README'), { by: 'drive' });
  assert.deepEqual(choiceFor(all, '.docx'), { by: 'drive' });
  assert.deepEqual(choiceFor(null, 'Letter.docx'), { by: 'drive' });
  // A name an object has by itself is no type.
  assert.deepEqual(openersOf(all, 'x.constructor'), []);
  assert.deepEqual(choiceFor(all, 'x.constructor'), { by: 'drive' });
});

test('opening: the person\'s app for the type comes first, and "ask" asks even for one app', () => {
  assert.deepEqual(choiceFor(withDefaults({ docx: 'writer' }), 'Letter.docx'), { by: 'app', app: 'writer' });
  assert.deepEqual(choiceFor(withDefaults({ xlsx: 'ask' }), 'Budget.xlsx'), { by: 'ask', apps: [office] });
  // An app that is gone, or no longer opens the type, is not used.
  assert.deepEqual(choiceFor(withDefaults({ xlsx: 'gone' }), 'Budget.xlsx'), { by: 'app', app: 'office' });
  assert.deepEqual(choiceFor(withDefaults({ xlsx: 'draw' }), 'Budget.xlsx'), { by: 'app', app: 'office' });
  assert.deepEqual(choiceFor({ apps: [], defaults: { docx: 'ask' } }, 'Letter.docx'), { by: 'drive' });
});

test('a picture stays Drive\'s until the person picks an app for it', () => {
  assert.deepEqual(choiceFor(all, 'cat.png'), { by: 'drive' });
  assert.deepEqual(choiceFor(withDefaults({ png: 'writer' }), 'cat.png'), { by: 'app', app: 'writer' });
  assert.deepEqual(choiceFor(withDefaults({ png: 'ask' }), 'cat.png'), { by: 'ask', apps: [writer] });
});

test('what Drive shows itself stays Drive\'s, though an app opens it too; its menu has the app', () => {
  const shows: Openers = { apps: [app('office', 'Office', { csv: { write: true }, txt: { write: true }, docx: { write: true } }), app('player', 'Player', { mp4: { write: false }, flac: { write: false } })], defaults: {} };
  const files: FileOpening = { openers: shows, open: () => {}, openIn: () => {}, look: () => {} };
  for (const name of ['list.csv', 'notes.TXT', 'film.mp4', 'song.flac']) {
    assert.deepEqual(choiceFor(shows, name), { by: 'drive' }, name);
    assert.equal(openItems(files, me, `/home/${name}`, name)[0].label, 'Open with', name);
  }
  assert.deepEqual(choiceFor({ ...shows, defaults: { csv: 'office' } }, 'list.csv'), { by: 'app', app: 'office' });
  assert.deepEqual(typeRows(shows).filter(row => row.own).map(row => row.type), ['csv', 'flac', 'mp4', 'txt']);
  // No app for it, but Drive shows it: the menu doesn't say that nothing opens it.
  assert.deepEqual(openItems({ ...files, openers: { apps: [draw], defaults: {} } }, me, '/home/list.csv', 'list.csv'), []);
});

test('a file lies in its folder; one shared by itself in Shared with me, whose address has no folder for it', () => {
  assert.deepEqual(whereOf('/home/a/b.docx', me), { view: 'files', path: '/home/a', select: 'b.docx' });
  assert.deepEqual(whereOf('/with-me/s1/Garden/b.docx', me), { view: 'files', path: '/with-me/s1/Garden', select: 'b.docx' });
  assert.deepEqual(whereOf('/with-me/s2/b.docx', me), { view: 'with-me' });
  assert.deepEqual(routeOf({ pathname: '/edit/with-me/s2/b.docx', search: '' }, me), { view: 'with-me' });
});

test('an earlier version in the trash is nobody\'s delete', () => {
  const item: TrashItem = { id: '1', name: 'a.docx', path: '/photos/a.docx', dir: false, size: 1, deleted: '', expires: '', mine: false, by: 'Ben' };
  assert.equal(whoDeleted(item), 'Deleted by Ben');
  assert.equal(whoDeleted({ ...item, replaced: true }), '');
});

test('an app that is starting: still the person\'s choice, and said for a document only it may open', () => {
  const starting: Openers = { apps: [app('office', 'Office', {}, false)], defaults: { docx: 'office' } };
  assert.deepEqual(choiceFor(starting, 'Letter.docx'), { by: 'app', app: 'office' });
  assert.equal(startingApp(starting, 'Letter.docx')?.app, 'office');
  assert.equal(startingApp(starting, 'song.mp3'), undefined);
  assert.equal(startingApp(all, 'Letter.docx'), undefined);
});

test('a file\'s menu: Open with its apps; for a document no app opens, where to get one', () => {
  const opened: string[] = [];
  const files = (openers: Openers | null): FileOpening => ({ openers, open: () => {}, openIn: (full, id) => opened.push(`${full} ${id}`), look: () => {} });
  const names = (item: MenuItem) => item.items?.map(entry => entry === 'separator' ? '-' : `${entry.label}${entry.hint ? ` (${entry.hint})` : ''}`);
  const [docx] = openItems(files(all), me, '/home/Letter.docx', 'Letter.docx');
  assert.equal(docx.label, 'Open with');
  assert.deepEqual(names(docx), ['Office', 'Writer']);
  (docx.items![1] as MenuItem).onSelect!();
  assert.deepEqual(opened, ['/home/Letter.docx writer']);
  assert.deepEqual(names(openItems(files(all), me, '/home/a.pdf', 'a.pdf')[0]), ['Office (View only)', 'Writer (View only)']);
  assert.deepEqual(names(openItems(files(all), me, '/home/a.drawio', 'a.drawio')[0]), ['Drawings (Diagram)']);
  assert.deepEqual(openItems(files(all), me, '/home/a.mp3', 'a.mp3'), []);
  // Not known yet: nothing is claimed.
  assert.deepEqual(openItems(files(null), me, '/home/a.docx', 'a.docx'), []);

  const note = (openers: Openers, name: string) => renderToStaticMarkup(openItems(files(openers), me, `/home/${name}`, name)[0].note as ReactElement);
  // An app that opens other files is no office app: the way to the Market shows all the same.
  assert.match(note({ apps: [draw], defaults: {} }, 'Letter.docx'), /No installed app opens this document.*href="https:\/\/box\.example\.test\/market\?q=office"/);
  assert.equal(openItems(files({ apps: [app('office', 'Office', {}, false)], defaults: {} }), me, '/home/a.docx', 'a.docx')[0].note, "Office isn't ready yet. Try again in a moment.");
});

test('the menu shows Open with as one row that opens a menu', () => {
  const html = renderToStaticMarkup(h(Menu, { anchor: {} as HTMLElement, label: 'Actions', onClose: () => {},
    items: [{ label: 'Open with', items: [{ label: 'Office' }] }, { label: 'Rename' }] }));
  assert.match(html, /aria-haspopup="menu"[^>]*>.*Open with/);
  assert.doesNotMatch(html, /Office/);
});

test('the question lists each app and offers to keep the answer; a picture can stay Drive\'s', () => {
  const draws = (name: string, apps: Opener[]) => renderToStaticMarkup(h(OpenWithDialog, { name, apps, onPick: () => {}, onClose: () => {} }));
  const html = draws('Letter.docx', [office, writer]);
  assert.match(html, /Open “Letter\.docx” with/);
  assert.match(html, /Office.*Writer/);
  assert.match(html, /type="checkbox"\/><span>Always use for \.docx files/);
  assert.doesNotMatch(html, />Drive</);
  assert.match(draws('cat.png', [writer]), />Drive</);
  assert.equal(openerNote(writer, 'docx'), '');
});

test('Default apps: every type with what opens it now, the usual ones first', () => {
  const rows = typeRows(withDefaults({ docx: 'writer', vsd: 'ask' }));
  const row = (type: string) => rows.find(entry => entry.type === type)!;
  assert.deepEqual(rows.map(entry => entry.type), ['abw', 'docx', 'drawio', 'odt', 'pdf', 'png', 'ppt', 'vsd', 'wps', 'xls', 'xlsx']);
  assert.deepEqual([row('docx').value, row('pdf').value, row('xlsx').value, row('png').value, row('vsd').value], ['writer', 'ask', 'office', '', 'ask']);
  assert.deepEqual(rows.filter(entry => entry.main).map(entry => entry.type), ['docx', 'drawio', 'odt', 'pdf', 'ppt', 'vsd', 'xls', 'xlsx']);
  const html = renderToStaticMarkup(h(DefaultAppsDialog, { openers: withDefaults({ docx: 'writer' }), onChanged: () => {}, onClose: () => {} }));
  assert.match(html, /aria-label="App for \.docx files"><option value="office">Office<\/option><option value="writer" selected="">Writer<\/option><option value="ask">Ask every time/);
  assert.match(html, /Show all 11 types/);
  assert.doesNotMatch(html, /\.png</);
});

test('Default apps is in Drive\'s menu only while an app opens files', () => {
  const side = (onDefaults?: () => void) => renderToStaticMarkup(h(Sidebar, { me, route: { view: 'recent' }, go: () => {}, onConnect: () => {}, onDefaults }));
  assert.match(side(() => {}), /Default apps/);
  assert.doesNotMatch(side(), /Default apps/);
});

test('a file open in an app has an address of its own, which a reload opens again', () => {
  const url = editURL('/photos/2026/Trip #1 & 100%.docx', 'office');
  assert.equal(url, '/edit/photos/2026/Trip%20%231%20%26%20100%25.docx?app=office');
  const at = new URL(url, 'https://drive.example.test');
  assert.deepEqual(editOf(at.pathname, at.search), { path: '/photos/2026/Trip #1 & 100%.docx', app: 'office' });
  assert.deepEqual(routeOf(at, me), { view: 'edit', path: '/photos/2026/Trip #1 & 100%.docx', app: 'office' });
  assert.deepEqual(routeOf({ pathname: '/edit/home/a.docx', search: '' }, me), { view: 'files', path: '/home', select: 'a.docx' });
  for (const wrong of ['/edit/home', '/edit/', '/edit/home/%2e%2e/a.docx', '/edit/home/a%2fb.docx', '/files/home/a.docx']) assert.equal(editOf(wrong, '?app=office'), null, wrong);
});

test('an office app\'s messages count only from its own frame and address', () => {
  const origin = 'https://office.example.test';
  const close = JSON.stringify({ MessageId: 'UI_Close', SendTime: 1, Values: { EverModified: true } });
  assert.equal(readOfficeMessage({ origin, data: close }, origin, true), 'close');
  assert.equal(readOfficeMessage({ origin, data: { MessageId: 'UI_Close' } }, origin, true), 'close');
  assert.equal(readOfficeMessage({ origin, data: { MessageId: 'App_LoadingStatus', Values: { Status: 'Frame_Ready' } } }, origin, true), 'ready');
  assert.equal(readOfficeMessage({ origin: 'https://other.example.test', data: close }, origin, true), null);
  assert.equal(readOfficeMessage({ origin, data: close }, origin, false), null);
  for (const data of ['not json', 'null', null, 3, { MessageId: 'Doc_ModifiedStatus' }]) assert.equal(readOfficeMessage({ origin, data }, origin, true), null);
});
