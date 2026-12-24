/**
 * Open with in Drive's pages: which apps a file's menu offers, what opening it does (the person's app, the only app, a
 * question, or Drive itself), the types Default apps lists, and the address of a file open in an app.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DriveError, type Me, type Opener, type Openers, type TrashItem } from '../drive-web/src/api';
import { routeOf, Sidebar, whereOf } from '../drive-web/src/app';
import { DefaultAppsDialog, openerNote, OpenWithDialog } from '../drive-web/src/opendialogs';
import { choiceFor, editOf, editURL, openersOf, readOfficeMessage, startingApp, typeRows } from '../drive-web/src/openwith';
import { Reopening } from '../drive-web/src/reopen';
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
  // Whether it could open the file.
  const gaveUp = JSON.stringify({ MessageId: 'Action_Load_Resp', Values: { errorType: 'websocketstorageunavailable', success: false } });
  assert.equal(readOfficeMessage({ origin, data: gaveUp }, origin, true), 'gave_up');
  assert.equal(readOfficeMessage({ origin, data: { MessageId: 'Action_Load_Resp', Values: { success: true } } }, origin, true), 'loaded');
  assert.equal(readOfficeMessage({ origin, data: { MessageId: 'Action_Load_Resp', Values: null } }, origin, true), null);
  assert.equal(readOfficeMessage({ origin: 'https://other.example.test', data: gaveUp }, origin, true), null);
  assert.equal(readOfficeMessage({ origin, data: gaveUp }, origin, false), null);
});

/** A Reopening with a Drive that answers what `drive` says (a run, or a status it fails with), and what it did. */
function reopening(run = 'run-1') {
  const did: string[] = [];
  let waits: { run: () => void; ms: number } | undefined;
  const drive: { says: string | number } = { says: run };
  const office = new Reopening(run, {
    alive: async () => {
      did.push('ask');
      if (typeof drive.says === 'number') throw new DriveError('other', drive.says);
      return drive.says;
    },
    frame: () => did.push('frame'), fresh: () => did.push('fresh'), note: note => did.push(`note:${note}`),
    later: (next, ms) => (waits = { run: next, ms }), forget: timer => { if (timer === waits) waits = undefined; },
  });
  /** What it did since the last look. */
  const since = async () => { await new Promise(done => setImmediate(done)); return did.splice(0); };
  /** Lets the pause pass, and says how long it was (0: it waits for nothing). */
  const wait = () => { const now = waits; waits = undefined; now?.run(); return now?.ms ?? 0; };
  return { office, drive, since, wait };
}

test('an app that gave up is opened again once, when Drive answers', async () => {
  const { office, drive, since, wait } = reopening();
  office.take('loaded');
  drive.says = 502;
  office.take('gave_up');
  assert.deepEqual(await since(), ['note:', 'ask', 'note:waiting']);
  office.take('gave_up'); // (said twice)
  assert.ok(wait() > 0);
  assert.deepEqual(await since(), ['ask', 'note:waiting']);
  drive.says = 'run-2';
  wait();
  assert.deepEqual(await since(), ['ask', 'frame']);
  office.take('loaded');
  assert.deepEqual(await since(), ['note:']);
  assert.equal(wait(), 0);
  // Again: the person is asked, and nothing opens by itself.
  office.take('gave_up');
  office.answered('run-3');
  assert.deepEqual(await since(), ['note:gave_up']);
  assert.equal(wait(), 0);
  office.openAgain();
  assert.deepEqual(await since(), ['note:', 'ask', 'frame']);
});

test('an app that can\'t reach Drive yet, or isn\'t there yet, is tried again for a few minutes', async () => {
  const { office, since, wait } = reopening();
  office.take('loaded');
  office.take('gave_up');
  assert.deepEqual(await since(), ['note:', 'ask', 'frame']);
  let waited = 0;
  // Its doorway to Drive is not there yet.
  office.heard();
  office.take('gave_up');
  waited += wait();
  assert.deepEqual(await since(), ['note:waiting', 'ask', 'frame']);
  // It says nothing at all: it is still starting.
  let last: string[] = [];
  for (let i = 0; i < 40; i++) {
    const ms = wait();
    if (!ms) break;
    waited += ms;
    last = await since();
  }
  assert.deepEqual(last, ['note:gave_up']);
  assert.ok(waited > 120_000 && waited < 360_000, String(waited));
  office.take('gave_up');
  assert.deepEqual(await since(), ['note:gave_up']);
});

test('an app that is there, but never says whether it has the file, is tried again after a minute', async () => {
  const { office, since, wait } = reopening();
  office.take('loaded');
  office.take('gave_up');
  assert.deepEqual(await since(), ['note:', 'ask', 'frame']);
  let last: string[] = [];
  let tries = 0;
  for (; tries < 20; tries++) {
    // It starts to open the file and goes away at that moment. What else it says gives it no more time.
    office.heard();
    const ms = wait();
    if (!ms) break;
    assert.equal(ms, 60_000);
    last = await since();
    if (last.includes('note:gave_up')) break;
    office.heard(); // (what comes late from the old frame)
    assert.ok(wait() < 60_000);
    assert.deepEqual(await since(), ['ask', 'frame']);
  }
  assert.deepEqual(last, ['note:gave_up']);
  assert.equal(wait(), 0);

  // One that takes its time and then has the file is left alone.
  const slow = reopening();
  slow.office.take('loaded');
  slow.office.take('gave_up');
  await slow.since();
  slow.office.heard();
  slow.office.take('loaded');
  assert.deepEqual(await slow.since(), ['note:']);
  assert.equal(slow.wait(), 0);
});

test('an app that has the file after all is left alone, whatever was about to happen', async () => {
  // It could not get the file, then said nothing for a while, and had it during the pause before the next try.
  const late = reopening();
  late.office.take('loaded');
  late.office.take('gave_up');
  assert.deepEqual(await late.since(), ['note:', 'ask', 'frame']);
  assert.equal(late.wait(), 15_000);
  assert.deepEqual(await late.since(), ['note:waiting']);
  late.office.heard();
  late.office.take('loaded');
  assert.deepEqual(await late.since(), ['note:']);
  assert.equal(late.wait(), 0);
  assert.deepEqual(await late.since(), []);
  // Its next time is the person's to decide, as after any opening by itself.
  late.office.take('gave_up');
  assert.deepEqual(await late.since(), ['note:gave_up']);

  // The same while Drive is being asked: the answer opens nothing, whatever it is.
  for (const says of ['run-1', 'run-2', 404, 502]) {
    const asked = reopening();
    asked.office.take('loaded');
    asked.office.take('gave_up');
    await asked.since();
    asked.wait();
    await asked.since();
    asked.drive.says = says;
    asked.wait();
    asked.office.take('loaded');
    assert.deepEqual(await asked.since(), ['ask', 'note:'], String(says));
    assert.equal(asked.wait(), 0);
  }

  // Every try was used up, and it has the file then: the line goes.
  const spent = reopening();
  spent.office.take('loaded');
  spent.office.take('gave_up');
  await spent.since();
  let last: string[] = [];
  for (let i = 0; i < 40 && spent.wait(); i++) last = await spent.since();
  assert.deepEqual(last, ['note:gave_up']);
  spent.office.take('loaded');
  assert.deepEqual(await spent.since(), ['note:']);
  assert.equal(spent.wait(), 0);
});

test('an app that still works is never opened again, and one that says nothing gets a line after Drive was away', async () => {
  const telling = reopening();
  telling.office.take('loaded');
  telling.office.unanswered();
  telling.office.answered('run-2');
  assert.deepEqual(await telling.since(), []);

  const silent = reopening();
  silent.office.answered('run-1');
  silent.office.unanswered(); // (the network, not Drive)
  silent.office.answered('run-1');
  assert.deepEqual(await silent.since(), []);
  silent.office.answered('run-2');
  silent.office.answered('run-2');
  assert.deepEqual(await silent.since(), ['note:away']);
  // Opened again by the person: it may never say whether it could, so it is not tried again.
  silent.office.openAgain();
  assert.deepEqual(await silent.since(), ['note:', 'ask', 'frame']);
  assert.equal(silent.wait(), 0);
});

test('a file that never opened is the app\'s to explain, unless Drive was away', async () => {
  const { office, since } = reopening();
  office.take('gave_up');
  office.answered('run-1');
  assert.deepEqual(await since(), []);
  office.answered('run-2');
  assert.deepEqual(await since(), ['note:', 'ask', 'frame']);
});

test('opening again after the file\'s token ended takes a new one, and nothing happens once the page is gone', async () => {
  const ended = reopening();
  ended.office.take('loaded');
  ended.drive.says = 404;
  ended.office.take('gave_up');
  assert.deepEqual(await ended.since(), ['note:', 'ask', 'fresh']);

  const gone = reopening();
  gone.office.take('loaded');
  gone.office.take('gave_up');
  gone.office.stop();
  gone.office.openAgain();
  assert.deepEqual(await gone.since(), ['note:', 'ask']);
  assert.equal(gone.wait(), 0);
});
