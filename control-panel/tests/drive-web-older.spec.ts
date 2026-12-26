/**
 * Older versions in Drive's pages: where they are offered, a file's list, and a folder as it was, which offers nothing
 * but looking, downloading and bringing back; and what is said about them in the Trash and in Connect your computer.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { folderMenu, FolderView, olderURL, TrashView, type ViewProps } from '../drive-web/src/views';
import { OlderCrumbs, OlderList, OlderTimes, OlderView } from '../drive-web/src/older';
import { ConnectDialog, OlderVersionsList, restoredText } from '../drive-web/src/dialogs';
import { keepsVersions } from '../drive-web/src/places';
import { moment } from '../drive-web/src/format';
import { catalogs } from '../drive-web/src/i18n';
import { codeText } from '../drive-web/src/errors';
import type { Entry, Me, Place, Version } from '../drive-web/src/api';

const place = (root: string, more: Partial<Place>): Place => ({ root, kind: 'library', name: root, level: 'edit', mounted: true, versions: true, ...more });
const places: Place[] = [
  place('home', { kind: 'home', name: 'Home' }),
  place('with-me', { kind: 'with-me', name: 'Shared with me', versions: undefined }),
  place('books', { name: 'Books', level: 'view' }),
  place('downloads', { name: 'Downloads', versions: undefined }),
  place('photos', { name: 'Photos', parts: [{ id: 'albums', name: 'Albums' }] }),
  place('films', { name: 'Films', unavailable: true }),
];
const me: Me = {
  person: { id: 'p1', username: 'anna', name: 'Anna', admin: false }, language: 'en', csrf: 'x', dashboard: 'https://box.example.test', places,
  apps: [], connect: { domain: 'box.example.test', smb: '', windows: '', webdav: '', login: 'anna' }, trash_days: 30, max_piece: 1,
};
const none: Me = { ...me, places: places.map(entry => ({ ...entry, versions: undefined })) };
const props = (who: Me = me, phone = false): ViewProps => ({ me: who, phone, go: () => {}, toast: () => {}, tick: 0, onConnect: () => {}, files: { openers: null, open: () => {}, openIn: () => {}, look: () => {}, edit: () => {}, created: () => {} } });
const file: Entry = { name: 'Letter.txt', dir: false, size: 1200, modified: '2026-12-02T10:00:00Z' };
const dir: Entry = { name: 'Trips', dir: true, size: 0, modified: '2026-12-02T10:00:00Z', items: 3 };
const version = (at: string, more: Partial<Version> = {}): Version => ({ at, time: '2026-12-02T11:00:00Z', dir: false, size: 900, modified: '2026-12-01T09:30:00Z', ...more });

test('older versions are offered where Drive has some, never at the top of a folder made of several', () => {
  const has = (path: string) => keepsVersions(me, path);
  for (const path of ['/home', '/home/a/b', '/books', '/photos/Albums']) assert.equal(has(path), true, path);
  for (const path of ['/with-me/s1', '/downloads', '/photos', '/films', '/nowhere']) assert.equal(has(path), false, path);
  for (const phone of [false, true]) {
    // (The phone has it in More, which is there even where the person may only look.)
    const offered = (path: string, who = me) => new RegExp(phone ? 'aria-label="More"' : 'aria-label="See as it was"').test(renderToStaticMarkup(h(FolderView, { ...props(who, phone), path })));
    assert.equal(offered('/books'), true);
    assert.equal(offered('/books', none), false);
    assert.equal(offered('/photos'), false);
  }
});

test('a row\'s menu: a file has Older versions, a folder See as it was, also where the person may only look', () => {
  const asked: string[] = [];
  const menu = (entry: Entry, change: boolean, older: boolean) => folderMenu(entry, {
    path: '/home', change, older, openWith: [], targets: [], open: () => {},
    ask: (kind, about) => asked.push(`${kind} ${about.name}`), sendTo: async () => {}, remove: async () => {},
  }).flatMap(item => item === 'separator' || !item.label ? [] : [item]);
  const labels = (...args: Parameters<typeof menu>) => menu(...args).map(item => item.label);
  assert.deepEqual(labels(file, true, true), ['Download', 'Rename', 'Move to…', 'Copy to…', 'Older versions', 'Delete']);
  assert.deepEqual(labels(dir, false, true), ['Open', 'Download as a zip', 'Copy to…', 'See as it was']);
  assert.ok(!labels(file, true, false).includes('Older versions'));
  menu(file, true, true).find(item => item.label === 'Older versions')!.onSelect!();
  assert.deepEqual(asked, ['older Letter.txt']);
});

test('a file\'s older versions: when each was saved, its size, Download and Restore; no Restore for who may only look', () => {
  const versions = [version('drive-20261202-1100'), version('drive-20261130-0005', { modified: '2026-11-29T20:15:00Z', size: 2_000_000 })];
  const list = (change: boolean, busy = '') => renderToStaticMarkup(h(OlderVersionsList, { path: '/home/a & b.txt', versions, change, busy, onRestore: () => {} }));
  const html = list(true);
  assert.equal(html.match(/<li>/g)?.length, 2);
  assert.ok(html.includes(moment(versions[0].modified)) && html.includes('2 MB'));
  assert.match(html, /href="\/api\/versions\/download\?path=%2Fhome%2Fa%20%26%20b\.txt&amp;at=drive-20261202-1100"/);
  assert.equal(html.match(/>Restore<\/button>/g)?.length, 2);
  assert.match(html, /The one there now goes to the trash/);
  assert.doesNotMatch(list(false), /<button/);
  assert.match(list(false), /only be downloaded/);
  // While one is brought back, no other can be asked for.
  assert.equal(list(true, versions[1].at).match(/<button[^>]*disabled=""/g)?.length, 2);
  assert.match(list(true, versions[1].at), /Restoring…/);
  assert.match(renderToStaticMarkup(h(OlderVersionsList, { path: '/home/a', versions: [], change: true, onRestore: () => {} })), /No older versions of this file.*30 days/);
});

test('a folder as it was: what is gone since is said, each item can be brought back, nothing else changes it', () => {
  const list = (change: boolean, phone: boolean, now: { names: Set<string> } | null = { names: new Set(['Trips']) }) => renderToStaticMarkup(h(OlderList, {
    entries: [dir, file], now, change, phone, path: '/home', at: 'drive-20261202-1100', onOpen: () => {}, onRestore: () => {}, onMenu: () => {},
  }));
  for (const phone of [false, true]) {
    const html = list(true, phone);
    const row = (name: string) => html.match(/<(tr|li)>.*?<\/\1>/g)!.find(text => text.includes(`<span class="nm">${name}</span>`))!;
    assert.match(row('Letter.txt'), /Not in this folder now/);
    assert.doesNotMatch(row('Trips'), /Not in this folder now/);
    assert.match(row('Letter.txt'), /<a class="(fn|prow-main)" href="\/api\/versions\/download\?path=%2Fhome%2FLetter\.txt&amp;at=drive-20261202-1100"/);
    // While the folder as it is now can't be read, nothing is said to be gone.
    assert.doesNotMatch(list(true, phone, null), /Not in this folder now/);
    assert.doesNotMatch(html, /Rename|Move|Delete|Upload|New(<svg| folder)/);
  }
  assert.equal(list(true, false).match(/Restore<\/button>/g)?.length, 2);
  assert.doesNotMatch(list(false, false), /Restore/);
});

test('the times: one step earlier and later, none past the ends', () => {
  const versions = [version('c'), version('b'), version('a')];
  const steps = (at: string) => [...renderToStaticMarkup(h(OlderTimes, { versions, at, onPick: () => {} }))
    .matchAll(/<button[^>]*aria-label="(\w+)"([^>]*)>/g)].map(([, label, rest]) => `${label}${rest.includes('aria-disabled="true"') ? ' off' : ''}`);
  assert.deepEqual(steps('c'), ['Earlier', 'Later off']);
  assert.deepEqual(steps('b'), ['Earlier', 'Later']);
  assert.deepEqual(steps('a'), ['Earlier off', 'Later']);
});

test('the way to a folder as it was stays at that time; a folder made of several opens as it is now', () => {
  assert.equal(olderURL('/home/a b', 'drive-20261202-1100'), '/versions/home/a%20b?at=drive-20261202-1100');
  assert.equal(olderURL('/home'), '/versions/home');
  const crumbs = (path: string) => renderToStaticMarkup(h(OlderCrumbs, { path, at: 'x', place: places.find(entry => entry.root === path.split('/')[1]), go: () => {} }));
  assert.match(crumbs('/home/a/b'), /href="\/versions\/home\?at=x">Home<.*href="\/versions\/home\/a\?at=x">a<.*<h1[^>]*>b</);
  assert.match(crumbs('/photos/Albums'), /href="\/files\/photos">Photos</);
  assert.match(renderToStaticMarkup(h(OlderView, { ...props(), path: '/books/a' })), /to look at and download from/);
});

test('the Trash and Connect your computer say it, where there are older versions', () => {
  const trash = (who: Me) => renderToStaticMarkup(h(TrashView, props(who)));
  assert.match(trash(me), /stay here 30 days.*See as it was/);
  assert.doesNotMatch(trash(none), /See as it was/);
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const connect = (who: Me, userAgent: string) => {
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
    try { return renderToStaticMarkup(h(ConnectDialog, { me: who, onClose: () => {} })); } finally {
      if (own) Object.defineProperty(globalThis, 'navigator', own);
    }
  };
  assert.match(connect(me, 'Windows NT 10.0'), /<b>Previous Versions<\/b>/);
  assert.doesNotMatch(connect(none, 'Windows NT 10.0'), /Previous Versions/);
  assert.doesNotMatch(connect(me, 'Macintosh'), /Previous Versions/);
});

test('the words are there in every language', () => {
  for (const code of ['no_versions', 'no_version']) assert.notEqual(codeText(code), codeText('other'), code);
  const keys = Object.keys(catalogs.en).filter(key => /(?<!f)older|asItWas|ToNow$|restoring|restoredBeside|versionRestored|notThereNow|winVersions|(download|restore)From/i.test(key));
  assert.ok(keys.length > 20);
  for (const [language, words] of Object.entries(catalogs)) {
    for (const key of keys) {
      assert.ok(typeof words[key] === 'string' && words[key], `${language}: ${key}`);
      if (language !== 'en') assert.notEqual(words[key], catalogs.en[key], `${language}: ${key}`);
    }
  }
});

test('what a restore says follows what it did: in place of a file, back where nothing was, or beside what is there', () => {
  assert.equal(restoredText('a.txt', { path: '/home/a.txt', replaced: true }), '“a.txt” is back as it was. The one before is in the trash.');
  assert.doesNotMatch(restoredText('a.txt', { path: '/home/a.txt', replaced: false }), /trash|beside/);
  assert.equal(restoredText('Docs', { path: '/home/Docs (2)', replaced: false }), '“Docs” is back as “Docs (2)”, beside the one there now.');
});
