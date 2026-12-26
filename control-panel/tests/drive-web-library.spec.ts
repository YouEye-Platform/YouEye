/**
 * The Library in Drive's pages, drawn from a `/api/me` answer: its page (each folder, who can see it, the apps that use
 * it, View only and Unavailable in words, an admin's whole spaces last), and what a folder lets the person do — one they
 * may only look in offers no change anywhere: not in its buttons, not in a row's menu, not as a place to put files.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppsView, folderMenu, FolderView, LibraryView, trashPlace, type ViewProps } from '../drive-web/src/views';
import { folderRules, libraryPlaces, takesFiles } from '../drive-web/src/places';
import { catalogs } from '../drive-web/src/i18n';
import { codeText } from '../drive-web/src/errors';
import type { Entry, Me, Place, TrashItem } from '../drive-web/src/api';

const anna = { id: 'p1', name: 'Anna', me: true };
const tom = { id: 'p2', name: 'Tom' };
const place = (root: string, more: Partial<Place>): Place => ({ root, kind: 'library', name: root, level: 'edit', mounted: true, members: [anna, tom], ...more });
const places: Place[] = [
  place('home', { kind: 'home', name: 'Home', used_bytes: 0, limit_bytes: null, members: undefined }),
  place('with-me', { kind: 'with-me', name: 'Shared with me', level: 'view', items: 0, members: undefined }),
  place('movies', { id: 'movies', icon: 'film', name: 'Movies' }),
  place('downloads', { id: 'downloads', icon: 'download', name: 'Downloads', level: 'view' }),
  place('books', { id: 'books', icon: 'book', name: 'Books', mounted: false, unavailable: true, members: [anna] }),
  place('photos', { id: 'photos', icon: 'image', name: 'Photos', parts: [{ id: 'albums', name: 'Albums' }, { id: 'phone', name: 'Phone' }] }),
  place('media', { kind: 'space', name: 'Media', level: 'view', used_bytes: 5_000_000_000 }),
  place('family', { kind: 'shared', name: 'Family', used_bytes: 1_000_000 }),
];
const me: Me = {
  person: { id: 'p1', username: 'anna', name: 'Anna', admin: true },
  language: 'en', csrf: 'x', site_name: 'The Millers', dashboard: 'https://box.example.test', places,
  apps: [
    { id: 'player', name: 'Player', roots: ['movies'] },
    { id: 'fetcher', name: 'Fetcher', roots: ['movies', 'downloads'] },
  ],
  office: [], connect: { domain: 'box.example.test', smb: '', windows: '', webdav: '', login: 'anna' }, trash_days: 30, max_piece: 1 << 20,
};
const props = (who: Me = me, phone = false): ViewProps => ({ me: who, phone, go: () => {}, toast: () => {}, tick: 0, onConnect: () => {}, files: { openers: null, open: () => {}, openIn: () => {}, look: () => {}, edit: () => {}, created: () => {} } });
const library = (who?: Me, phone?: boolean) => renderToStaticMarkup(h(LibraryView, props(who, phone)));
const folder = (path: string, phone = false) => renderToStaticMarkup(h(FolderView, { ...props(me, phone), path }));
const row = (html: string, name: string) => html.match(/<(tr|li)>.*?<\/\1>/g)!.find(text => text.includes(`<span class="nm">${name}</span>`)) ?? '';

test('the Library page: each folder, who can see it, the apps that use it; a whole space last', () => {
  const html = library();
  const at = ['Movies', 'Downloads', 'Books', 'Photos', 'Family', 'Everything in Media'].map(name => html.indexOf(`<span class="nm">${name}</span>`));
  assert.ok(at.every(index => index > 0), String(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(html, /<h1 class="h">Library<\/h1>/);
  assert.match(html, /<th>Name<\/th><th>Who can see it<\/th><th>Used by<\/th>/);
  assert.match(row(html, 'Movies'), /lucide-film.*Anna and Tom.*Player and Fetcher/);
  assert.match(row(html, 'Photos'), /No apps/);
  // Home and what others share are places of their own.
  assert.doesNotMatch(html, /<span class="nm">(Home|Shared with me)<\/span>/);
  assert.match(html, /href="https:\/\/box\.example\.test\/settings\/drive"/);
  assert.doesNotMatch(html, /household|shared folder/i);
});

test('the Apps page has the apps\' own files alone; without any it says where the folders apps use are', () => {
  const apps = (who: Me) => renderToStaticMarkup(h(AppsView, props(who)));
  const none = apps(me);
  assert.ok(none.includes(catalogs.en.appsNone), none);
  assert.match(none, /The folders your apps use are in the <a class="lnk" href="\/library">Library<\/a>\./);
  assert.doesNotMatch(none, /Movies|Downloads|<table/, 'a shared folder is not listed here a second time');
  assert.doesNotMatch(apps({ ...me, apps: [] }), /href="\/library"/);
  const cloud = { id: 'cloud', name: 'Cloud', roots: [], files: { folder: 'Cloud', kind: 'webdav', view: 'files', write: true, upload: true } };
  const one = apps({ ...me, apps: [...me.apps, cloud as unknown as Me['apps'][number]] });
  assert.match(one, /<span class="nm">Cloud<\/span>/);
  assert.ok(!one.includes(catalogs.en.appsNone));
  assert.doesNotMatch(one, /Movies|Downloads/);
});

test('View only and Unavailable are said in words, where they are so', () => {
  for (const phone of [false, true]) {
    const html = library(me, phone);
    assert.match(row(html, 'Downloads'), /View only/);
    assert.match(row(html, 'Books'), /Unavailable/);
    assert.match(row(html, 'Everything in Media'), /View only/);
    for (const name of ['Movies', 'Photos', 'Family']) assert.doesNotMatch(row(html, name), /View only|Unavailable/, name);
  }
  assert.match(row(library(me, true), 'Movies'), /Who can see it: .*Anna and Tom.*Used by Player and Fetcher/);
  // Everything in a space is the admins', whoever its folders are for.
  for (const phone of [false, true]) assert.match(row(library(me, phone), 'Everything in Media'), /Admins only(?!.*Tom)/);
});

test('someone who is no admin has no whole space and no way to Settings; an empty Library says why', () => {
  const who = { ...me, person: { ...me.person, admin: false }, places: places.filter(entry => entry.kind !== 'space' && entry.kind !== 'shared') };
  const html = library(who);
  assert.doesNotMatch(html, /Everything in|settings\/drive/);
  // A Library folder's size isn't known: with nothing that has one there is no column for it.
  assert.doesNotMatch(html, /<th class="r">Size/);
  assert.match(library({ ...who, places: who.places.slice(0, 2) }), /There are no folders for you here yet/);
});

test('a folder the person may only look in offers no change', () => {
  for (const phone of [false, true]) {
    const html = folder('/downloads', phone);
    assert.match(html, /View only/);
    assert.match(html, /Who can see it: Anna and Tom/);
    assert.doesNotMatch(html, /<button[^>]*>(<svg.*?<\/svg>)?(Upload|New)(<svg.*?<\/svg>)?<\/button>|Take a photo/);
  }
  const mine = folder('/movies');
  assert.doesNotMatch(mine, /View only/);
  assert.match(mine, /New<svg[^>]*lucide-chevron-down.*?<\/svg><\/button>.*Upload<\/button>/);
  // One made of several folders: its top holds only them, in them it is as any other.
  assert.doesNotMatch(folder('/photos'), /New<svg|Upload<\/button>|View only/);
  assert.match(folder('/photos/Albums'), /New<svg[^>]*lucide-chevron-down.*?<\/svg><\/button>.*Upload<\/button>/);
});

const file: Entry = { name: 'Letter.docx', dir: false, size: 12, modified: '2026-12-22T10:00:00Z' };
const menu = (change: boolean, entry = file) => folderMenu(entry, {
  path: '/downloads', change, openWith: [{ label: 'Open with', items: [] }], targets: [{ id: 'cloud', name: 'Cloud', roots: [] }], open: () => {},
  saveToHome: async () => {}, ask: () => {}, sendTo: async () => {}, remove: async () => {},
}).flatMap(item => item === 'separator' || !item.label ? [] : [item.label]);

test('a row\'s menu: every change where it is allowed, none where the person may only look', () => {
  assert.deepEqual(menu(true), ['Open with', 'Download', 'Rename', 'Move to…', 'Copy to…', 'Send to Cloud', 'Delete']);
  assert.deepEqual(menu(false), ['Open with', 'Download', 'Save a copy to Home', 'Copy to…', 'Send to Cloud']);
  assert.deepEqual(menu(false, { ...file, name: 'Films', dir: true }), ['Open', 'Download as a zip', 'Save a copy to Home', 'Copy to…']);
});

test('what a folder takes: Drive\'s own answer counts below the top, and the reason is said in words', () => {
  const by = (root: string) => places.find(entry => entry.root === root);
  assert.deepEqual(folderRules(by('movies'), '/movies'), { change: true, refusal: '' });
  assert.deepEqual(folderRules(by('movies'), '/movies/old', false), { change: false, refusal: 'view_only' });
  assert.deepEqual(folderRules(by('downloads'), '/downloads/x', true), { change: false, refusal: 'view_only' });
  assert.deepEqual(folderRules(by('photos'), '/photos', false), { change: false, refusal: 'pick_folder' });
  assert.deepEqual(folderRules(by('photos'), '/photos/Albums', true), { change: true, refusal: '' });
  // One of its parts is away: the others go on.
  const halved = { ...by('photos')!, parts: [{ id: 'albums', name: 'Albums' }, { id: 'phone', name: 'Phone', unavailable: true }] };
  assert.deepEqual(folderRules(halved, '/photos/Albums/2025', true), { change: true, refusal: '' });
  assert.deepEqual(folderRules(halved, '/photos/Phone'), { change: false, refusal: 'storage_missing' });
  assert.deepEqual(folderRules(by('books'), '/books'), { change: false, refusal: 'storage_missing' });
  assert.deepEqual(folderRules(by('with-me'), '/with-me/1/Notes'), { change: false, refusal: '' });
  assert.deepEqual(folderRules(by('with-me'), '/with-me/1/Notes', true), { change: true, refusal: '' });
  for (const code of ['view_only', 'pick_folder', 'storage_missing']) assert.notEqual(codeText(code), codeText('other'), code);
  // Moving and copying: never into a place the person may only look in, nor one that isn't there.
  assert.deepEqual(places.filter(takesFiles).map(entry => entry.root), ['home', 'movies', 'photos', 'family']);
  assert.deepEqual(libraryPlaces(me).map(entry => entry.root), ['movies', 'downloads', 'books', 'photos', 'family', 'media']);
});

test('Trash says where something was in the names people see', () => {
  const was = (path: string, more: Partial<TrashItem> = {}) =>
    trashPlace({ id: '1', name: 'a', path, dir: false, size: 1, deleted: '', expires: '', mine: true, ...more }, places);
  assert.equal(was('/movies/old/a'), 'Movies / old');
  // Beside a space's folders, for an admin who sees the space whole.
  assert.equal(was('/media/Holiday'), 'Everything in Media');
  // A folder that isn't shown now, by the name Drive sends with the item.
  assert.equal(was('/comics/a', { place: 'Comics and manga' }), 'Comics and manga');
  assert.equal(was('/with-me/s1/Notes/a'), 'Shared with me / Notes');
});

test('the Library\'s words are there in every language', () => {
  for (const [language, words] of Object.entries(catalogs)) {
    for (const key of ['library', 'libraryHint', 'libraryNone', 'whoSees', 'whoSeesLine', 'usedByLine', 'viewOnly', 'adminsOnly', 'unavailable', 'everythingIn']) {
      assert.ok(typeof words[key] === 'string' && words[key], `${language}: ${key}`);
      if (language !== 'en') assert.notEqual(words[key], catalogs.en[key], `${language}: ${key}`);
    }
  }
});
