/**
 * Sharing in Drive's pages, drawn from a `/api/me` and a `/api/shares` answer: Share… (who may do what, Everyone at home,
 * Stop sharing), the badge on a shared item, Shared with me's two tabs and its empty page, and what a share the person
 * may only look at offers — no change anywhere.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DriveError, type Entry, type Me, type MyShare, type Place, type SharedItem, type Shares, type TrashItem } from '../drive-web/src/api';
import { codeText, errorText } from '../drive-web/src/errors';
import { catalogs } from '../drive-web/src/i18n';
import { endedAt, endedCount, higher, keepShares, shareAt } from '../drive-web/src/shares';
import { ShareForm, SharedBadge, SharingEnded, StopSharingDialog } from '../drive-web/src/sharing';
import { folderMenu, FolderView, SharedNote, whoDeleted, type ViewProps } from '../drive-web/src/views';
import { SharedView, sharedMenu, type SharedTab } from '../drive-web/src/with-me';

const place = (root: string, more: Partial<Place>): Place => ({ root, kind: 'library', name: root, level: 'edit', mounted: true, ...more });
const me: Me = {
  person: { id: 'p1', username: 'anna', name: 'Anna', admin: false },
  language: 'en', csrf: 'x', site_name: 'The Millers', dashboard: 'https://box.example.test',
  places: [
    place('home', { kind: 'home', name: 'Home', used_bytes: 0, limit_bytes: null }),
    place('with-me', { kind: 'with-me', name: 'Shared with me', level: 'view', items: 3 }),
    place('movies', { id: 'movies', icon: 'film', name: 'Movies' }),
  ],
  apps: [], connect: { domain: 'box.example.test', smb: '', windows: '', webdav: '', login: 'anna' }, trash_days: 30, max_piece: 1 << 20,
};
const people = [{ id: 'p2', name: 'Tom' }, { id: 'p3', name: 'Mia' }, { id: 'p4', name: 'Leo' }];
const day = '2026-03-04T10:00:00Z';
const mine = (id: string, name: string, more: Partial<MyShare> = {}): MyShare => ({
  id, name, path: `/home/${name}`, kind: 'file', everyone: 'none', people: [{ id: 'p2', name: 'Tom', level: 'view' }], state: 'served', changed: day, ...more,
});
const theirs = (id: string, name: string, more: Partial<SharedItem> = {}): SharedItem => ({
  id, name, path: `/with-me/${id}/${name}`, kind: 'file', owner: { id: 'p2', name: 'Tom' }, level: 'view', state: 'served', changed: day, size: 12, modified: day, ...more,
});
const shares: Shares = {
  mine: [
    mine('a1', 'Trip', { kind: 'folder', people: [{ id: 'p2', name: 'Tom', level: 'edit' }, { id: 'p3', name: 'Mia', level: 'view' }] }),
    mine('a2', 'Budget.ods', { everyone: 'view', people: [{ id: 'p2', name: 'Tom', level: 'edit' }] }),
    mine('a3', 'Letter.docx', { state: 'not_found' }),
    mine('a4', 'Recipes.txt', { state: 'not_found', replaced: true }),
    mine('a5', 'Plans', { kind: 'folder', state: 'twice', everyone: 'edit', people: [] }),
    mine('a6', 'Scans', { kind: 'folder', state: 'unavailable' }),
  ],
  with_me: [
    theirs('s1', 'Garden', { kind: 'folder', level: 'edit', items: 2 }),
    theirs('s2', 'Wedding', { kind: 'folder', owner: { id: 'p3', name: 'Mia' } }),
    theirs('s3', 'List.txt', { level: 'edit' }),
    theirs('s4', 'Old', { kind: 'folder', state: 'unavailable' }),
  ],
  people,
};
beforeEach(() => keepShares(shares));

const props = (phone = false): ViewProps => ({ me, phone, go: () => {}, toast: () => {}, tick: 0, onConnect: () => {}, files: { openers: null, open: () => {}, openIn: () => {}, look: () => {}, edit: () => {}, created: () => {} } });
const view = (tab: SharedTab, phone = false) => renderToStaticMarkup(h(SharedView, { ...props(phone), tab }));
const row = (html: string, name: string) => html.match(/<(tr|li)[ >].*?<\/\1>/g)!.find(text => text.includes(`<span class="nm">${name}</span>`)) ?? '';
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const form = (path: string, answer = shares, again?: MyShare) =>
  renderToStaticMarkup(h(ShareForm, { ask: { path, name: path.split('/').at(-1)!, again }, shares: answer, onDone: () => {}, onClose: () => {} }));
/** Each row of the dialog: who, the level shown, and the levels that can't be chosen. */
const levels = (html: string) => html.match(/<li>.*?<\/li>/g)!.map(text => [
  words(text.match(/<label.*?<\/label>/)![0]),
  words(text.match(/<option[^>]*selected=""[^>]*>.*?<\/option>/)![0]),
  (text.match(/<option[^>]*disabled=""[^>]*>.*?<\/option>/g) ?? []).map(words),
]);

test('Share…: everyone first, then each person of the household, with No access, View or Can edit', () => {
  const html = form('/home/New.txt');
  assert.deepEqual(levels(html), [
    ['Everyone at home Also people added later', 'No access', []], ['T Tom', 'No access', []], ['M Mia', 'No access', []], ['L Leo', 'No access', []],
  ]);
  assert.equal(html.match(/<option/g)!.length, 12);
  assert.doesNotMatch(html, /Anna|Stop sharing/);
  // Nobody chosen yet: nothing to share.
  assert.match(html, /<button type="button" class="btn primary" disabled="">Share<\/button>/);
});

test('a shared item starts from what it is; nobody is shown with less than everyone has', () => {
  assert.deepEqual(levels(form('/home/Trip')).map(entry => entry[1]), ['No access', 'Can edit', 'View', 'No access']);
  const html = form('/home/Budget.ods');
  assert.deepEqual(levels(html).slice(1), [['T Tom', 'Can edit', ['No access']], ['M Mia', 'View', ['No access']], ['L Leo', 'View', ['No access']]]);
  assert.match(html, /Stop sharing<\/button>.*Cancel<\/button>.*<button type="button" class="btn primary">Save<\/button>/);
  assert.deepEqual([higher('view', 'edit'), higher('edit', 'view'), higher(undefined, 'none'), higher('none', 'view')], ['edit', 'edit', 'none', 'view']);
  // Share again: a new share, with who had the old one.
  const again = form('/home/Recipes.txt', shares, shares.mine[3]);
  assert.deepEqual(levels(again).map(entry => entry[1]), ['No access', 'View', 'No access', 'No access']);
  assert.doesNotMatch(again, /Stop sharing/);
  assert.match(form('/home/New.txt', { ...shares, people: [] }), /There is nobody else in Drive yet/);
});

test('Stop sharing says who loses access', () => {
  const stop = (share: MyShare) => words(renderToStaticMarkup(h(StopSharingDialog, { share, people, onStopped: () => {}, onClose: () => {} })));
  assert.match(stop(shares.mine[0]), /These people lose access to “Trip” at once: Tom and Mia\. It stays in your Home\./);
  assert.match(stop(shares.mine[1]), /lose access to “Budget\.ods” at once: everyone at home/);
  for (const share of shares.mine.slice(2)) assert.doesNotMatch(stop(share), /lose access/, share.name);
});

test('the badge on a shared item: how many people, their names on hover', () => {
  const badge = (share: MyShare) => renderToStaticMarkup(h(SharedBadge, { share, people }));
  assert.match(badge(shares.mine[0]), /title="Shared with Tom and Mia".*aria-hidden="true">2<\/span><span class="sr">Shared with Tom and Mia</);
  assert.match(badge(shares.mine[1]), /title="Shared with everyone at home".*>3</);
  assert.equal(shareAt(shares, '/home/Trip')?.id, 'a1');
  // Not on what has a lost share's name, nor on either of two copies.
  for (const name of ['Recipes.txt', 'Plans', 'Trip/Photos']) assert.equal(shareAt(shares, `/home/${name}`), undefined, name);
});

test('With me: whose it is, what the person may do, since when; one that is away can\'t be opened', () => {
  const html = view('with-me');
  assert.match(html, /<h1 class="h">Shared with me<\/h1>/);
  assert.match(html, /role="tab" aria-selected="true"[^>]*>With me<\/button><button[^>]*aria-selected="false"[^>]*>By me</);
  assert.match(words(row(html, 'Garden')), /^Garden T Tom Can edit \S/);
  assert.match(words(row(html, 'Wedding')), /^Wedding M Mia View only \S/);
  for (const phone of [false, true]) {
    const all = view('with-me', phone);
    assert.match(row(all, 'Old'), /<button[^>]*disabled="".*Unavailable/);
    assert.doesNotMatch(row(all, 'Old'), /aria-haspopup|chevron-right/);
    assert.match(row(all, 'Garden'), /aria-label="Actions for Garden"/);
  }
  assert.match(words(row(view('with-me', true), 'Garden')), /^Garden Shared by Tom Can edit \S/);
});

test('By me: with whom, and what is wrong when nobody can open it, with the way out in the row', () => {
  for (const phone of [false, true]) {
    const html = view('by-me', phone);
    assert.match(words(row(html, 'Trip')), /Tom: can edit Mia: view/);
    assert.match(words(row(html, 'Budget.ods')), /Everyone at home: view Tom: can edit/);
    assert.doesNotMatch(row(html, 'Trip'), /Stop sharing|Share again/);
    const found = (name: string) => words(row(html, name));
    assert.match(found('Letter.docx'), /Moved out of your Home or deleted/);
    assert.match(found('Recipes.txt'), /Something else has this name now/);
    assert.match(found('Plans'), /There is a copy of it/);
    assert.match(found('Scans'), /Unavailable/);
    for (const name of ['Letter.docx', 'Recipes.txt', 'Plans', 'Scans']) assert.match(found(name), /Stop sharing/, name);
    for (const name of ['Recipes.txt', 'Plans']) assert.match(found(name), /Share again/, name);
    for (const name of ['Letter.docx', 'Scans']) assert.doesNotMatch(found(name), /Share again/, name);
  }
});

test('something else has a shared thing\'s name: it is no longer shared, until it is shared again or stopped', () => {
  // Replaced; only gone; served; and replaced but shared again since (its old share not stopped yet).
  assert.equal(endedAt(shares, '/home/Recipes.txt')?.id, 'a4');
  for (const name of ['Letter.docx', 'Trip', 'Plans', 'Scans', 'New.txt']) assert.equal(endedAt(shares, `/home/${name}`), undefined, name);
  assert.equal(endedAt({ ...shares, mine: [...shares.mine, mine('a9', 'Recipes.txt')] }, '/home/Recipes.txt'), undefined);
  assert.equal(endedAt(null, '/home/Recipes.txt'), undefined);
  const line = renderToStaticMarkup(h(SharingEnded, { name: 'Recipes.txt', onAgain: () => {} }));
  // Several such lines in one list: each button is called by its file.
  assert.match(line, /<button[^>]* id="([^"]+)" aria-labelledby="\1 \1-name"[^>]*>Share again<\/button><span id="\1-name" hidden="">Recipes\.txt</);
  // By me counts those whose item isn't found, replaced or not; with none, no count.
  assert.deepEqual([endedCount(shares), endedCount(null)], [2, 0]);
  for (const tab of ['with-me', 'by-me'] as const) assert.match(words(view(tab)), /With me By me 2 2 no longer shared/);
  keepShares({ ...shares, mine: shares.mine.filter(share => share.state !== 'not_found') });
  assert.match(view('by-me'), />By me<\/button>/);
  assert.doesNotMatch(view('by-me'), /no longer shared/);
});

test('nothing shared: said plainly, with how to share from Home', () => {
  keepShares({ mine: [], with_me: [], people });
  assert.match(words(view('with-me')), /Nothing is shared with you yet To share something of yours, open its menu in Home and choose “Share…”\./);
  assert.match(words(view('by-me')), /You don't share anything yet To share something/);
  keepShares(null);
  assert.match(words(view('with-me')), /Loading…/);
});

const labels = (items: ReturnType<typeof sharedMenu>) => items.flatMap(item => item === 'separator' || !item.label ? [] : [item.label]);
const own = { open: () => {}, replace: () => {}, saveToHome: () => {}, copy: () => {} };
const file: Entry = { name: 'Letter.docx', dir: false, size: 12, modified: day };
const inFolder = (change: boolean, share: boolean) => labels(folderMenu(file, {
  path: '/x', change, share, openWith: [], targets: [], open: () => {}, saveToHome: async () => {}, ask: () => {}, sendTo: async () => {}, remove: async () => {},
}));

test('what may only be looked at offers no change; Share… is Home\'s alone', () => {
  assert.deepEqual(labels(sharedMenu(shares.with_me[1], own)), ['Open', 'Download as a zip', 'Save a copy to Home', 'Copy to…']);
  assert.deepEqual(labels(sharedMenu(theirs('s9', 'List.txt'), own)), ['Download', 'Save a copy to Home', 'Copy to…']);
  // An app that opens the file is offered here too: it gets the file with what the person may do.
  const openWith = [{ label: 'Open with', items: [] }];
  assert.deepEqual(labels(sharedMenu(theirs('s9', 'List.docx'), { ...own, openWith })), ['Open with', 'Download', 'Save a copy to Home', 'Copy to…']);
  assert.ok(!labels(sharedMenu(shares.with_me[1], { ...own, openWith })).includes('Open with'), 'a folder opens in Drive');
  assert.deepEqual(labels(sharedMenu(shares.with_me[2], own)), ['Download', 'Replace with a new version', 'Save a copy to Home', 'Copy to…']);
  assert.deepEqual(inFolder(true, true), ['Download', 'Share…', 'Rename', 'Move to…', 'Copy to…', 'Delete']);
  assert.deepEqual(inFolder(true, false), ['Download', 'Rename', 'Move to…', 'Copy to…', 'Delete']);
  assert.deepEqual(inFolder(false, false), ['Download', 'Save a copy to Home', 'Copy to…']);
});

test('a folder others share: under Shared with me, never its id; whose it is; nothing to change on View', () => {
  for (const phone of [false, true]) {
    const html = renderToStaticMarkup(h(FolderView, { ...props(phone), path: '/with-me/s2/Wedding' }));
    assert.match(html, /href="\/shared-with-me"[^>]*>Shared with me<\/a>.*Wedding/);
    assert.match(html, /Shared by Mia/);
    assert.doesNotMatch(words(html), /s2|with-me/);
    assert.doesNotMatch(html, /<button[^>]*>(<svg.*?<\/svg>)?(Upload|New)(<svg.*?<\/svg>)?<\/button>|Take a photo/);
  }
  assert.match(words(renderToStaticMarkup(h(SharedNote, { owner: 'Mia', viewOnly: true }))), /Shared by Mia View only/);
});

test('errors name the person whose it is; the trash says who deleted something', () => {
  assert.equal(codeText('owner_full', '/with-me/s1/Garden'), 'Tom\'s Home is full.');
  assert.equal(errorText(new DriveError('not_shared', 404, { path: '/with-me/s2/Wedding/a' })), 'Mia stopped sharing this.');
  // Once it ended the list no longer has it; whose it was is still known. Never known: the same, without a name.
  keepShares({ mine: [], with_me: [], people });
  assert.equal(codeText('not_shared', '/with-me/s1/Garden'), 'Tom stopped sharing this.');
  assert.notEqual(codeText('not_shared', '/with-me/other/x'), codeText('other'));
  for (const code of ['owner_full', 'link', 'no_one', 'no_person', 'too_many_shares']) assert.notEqual(codeText(code), codeText('other'), code);
  const deleted = (more: Partial<TrashItem>) => whoDeleted({ id: '1', name: 'a', path: '/home/a', dir: false, size: 1, deleted: day, expires: day, mine: true, ...more });
  assert.equal(deleted({ by: 'Tom' }), 'Deleted by Tom');
  assert.equal(deleted({}), '');
  assert.equal(deleted({ mine: false, path: '/with-me/s1/Garden/a' }), '');
});

test('every word the pages ask for is in the catalog', () => {
  const source = path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'drive-web/src');
  for (const file of readdirSync(source).filter(name => /\.tsx?$/.test(name))) {
    for (const [, key] of readFileSync(path.join(source, file), 'utf8').matchAll(/\bt\('([\w.]+)'/g)) {
      const text = key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], catalogs.en);
      // (Or its forms for a number.)
      assert.ok(typeof text === 'string' || text && typeof (text as { other?: unknown }).other === 'string', `${file}: ${key}`);
    }
  }
});

test('sharing\'s words are there in every language', () => {
  const same = new Set(['peopleView', 'peopleEdit']);
  for (const [language, catalog] of Object.entries(catalogs)) {
    for (const key of ['withMe', 'withMeTab', 'byMeTab', 'withMeNone', 'byMeNone', 'shareHow', 'shareWith', 'everyone', 'noAccess', 'canEdit',
      'stopSharing', 'stopSharingConfirm', 'shareNotFound', 'shareReplaced', 'shareTwice', 'shareAgain', 'noLongerShared', 'replaceFile', 'replaceConfirm', 'deletedBy', 'peopleView', 'peopleEdit']) {
      const text = catalog[key];
      assert.ok(typeof text === 'string' && text, `${language}: ${key}`);
      if (language !== 'en') assert.notEqual(text, catalogs.en[key], `${language}: ${key}`);
      if (same.has(key)) assert.match(text, /\{people\}/);
    }
  }
});
