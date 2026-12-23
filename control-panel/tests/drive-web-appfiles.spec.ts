/**
 * An app's own files in Drive's pages (drive-web/src/appfiles.ts): a read-only app offers no change, a writable app
 * offers what it takes, and each state an app's folder can be in says what it is and where the person goes about it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppPlace, Entry, Me, MeApp } from '../drive-web/src/api';
import { appAbilities, appKindText, appOfPath, keysPage, sendTargets, stateNote, stateOf } from '../drive-web/src/appfiles';

const file = (write: boolean): Entry => ({ name: 'Scan.pdf', dir: false, size: 3, modified: '2026-12-01T09:00:00Z', write } as Entry);
const cloud: MeApp = { id: 'nextcloud', name: 'Nextcloud', url: 'https://cloud.example.com/', files: { folder: 'Nextcloud', kind: 'webdav', view: 'files', write: true, upload: true } } as MeApp;
const photos: MeApp = { id: 'immich', name: 'Immich', url: 'https://photos.example.com/', files: { folder: 'Immich', kind: 'tree', view: 'photos', write: false, upload: false } } as MeApp;
const docs: MeApp = { id: 'paperless', name: 'Paperless-ngx', files: { folder: 'Paperless-ngx', kind: 'tree', view: 'documents', write: true, upload: true } } as MeApp;
const me = { dashboard: 'https://home.example.com/', apps_root: 'apps', apps: [cloud, photos, docs, { id: 'notes', name: 'Notes' }] } as unknown as Me;

test('a read-only app offers no change actions, whatever its entries say', () => {
  const can = appAbilities({ id: 'immich', view: 'photos', kind: 'tree', write: false, upload: false } as AppPlace);
  assert.deepEqual([can.upload, can.mkdir, can.rename, can.move, can.remove(file(true)), can.remove(file(false))], [false, false, false, false, false, false]);
  const none = appAbilities(undefined);
  assert.deepEqual([none.upload, none.mkdir, none.rename, none.move, none.remove(file(true))], [false, false, false, false, false]);
});

test('a writable WebDAV app takes uploads, folders, renames, moves and deletes', () => {
  const can = appAbilities({ id: 'nextcloud', view: 'files', kind: 'webdav', write: true, upload: true } as AppPlace);
  assert.deepEqual([can.upload, can.mkdir, can.rename, can.move, can.remove(file(true))], [true, true, true, true, true]);
  // A folder inside it that takes no new files: no upload, no new folder, still renames.
  const shut = appAbilities({ id: 'nextcloud', view: 'files', kind: 'webdav', write: true, upload: false } as AppPlace);
  assert.deepEqual([shut.upload, shut.mkdir, shut.rename], [false, false, true]);
});

test('a writable tree app takes uploads and deletes of what it marks, never folders, renames or moves', () => {
  const can = appAbilities({ id: 'paperless', view: 'documents', kind: 'tree', write: true, upload: true } as AppPlace);
  assert.deepEqual([can.upload, can.mkdir, can.rename, can.move], [true, false, false, false]);
  assert.equal(can.remove(file(true)), true);
  assert.equal(can.remove(file(false)), false);
});

test('a state comes from a listing code or an entry state, and nothing else is a state', () => {
  for (const state of ['no_key', 'add_key', 'refused', 'busy', 'unreachable', 'gone'] as const) {
    assert.equal(stateOf(`app_${state}`), state);
    assert.equal(stateOf(state), state);
  }
  assert.equal(stateOf('not_installed'), 'gone');
  for (const code of ['', undefined, 'app_failed', 'not_found', 'read_only', 'app_refused_file']) assert.equal(stateOf(code), '');
});

test('each state says what it is, with the app link and Keys and access where the person goes about it', () => {
  assert.equal(keysPage(me), 'https://home.example.com/settings/keys');
  assert.equal(stateNote('', cloud, me), null);

  const noKey = stateNote('no_key', cloud, me)!;
  assert.equal(noKey.text, 'Your Nextcloud key is made when you open this.');
  assert.deepEqual(noKey.actions, []);

  const addKey = stateNote('add_key', cloud, me)!;
  assert.equal(addKey.text, 'Open Nextcloud once, then come back.');
  assert.deepEqual(addKey.actions, [
    { label: 'Open Nextcloud', href: 'https://cloud.example.com/' },
    { label: 'Add key', href: 'https://home.example.com/settings/keys' },
  ]);
  // An app without a link of its own still offers Add key.
  assert.deepEqual(stateNote('add_key', docs, me)!.actions.map(action => action.label), ['Add key']);

  const refused = stateNote('refused', photos, me)!;
  assert.equal(refused.text, 'Immich no longer takes your key.');
  assert.deepEqual(refused.actions, [{ label: 'Make a new one', href: 'https://home.example.com/settings/keys' }]);

  for (const state of ['busy', 'unreachable'] as const) {
    const note = stateNote(state, docs, me)!;
    assert.equal(note.text, "Paperless-ngx isn't answering. Try again in a moment.");
    assert.deepEqual(note.actions, []);
  }
  assert.equal(stateNote('gone', docs, me)!.text, "Paperless-ngx isn't installed any more.");
});

test('the apps place: which app a path is in, what each holds, and where Home can send files', () => {
  assert.equal(appOfPath(me, '/apps/Nextcloud/Work')?.id, 'nextcloud');
  assert.equal(appOfPath(me, '/apps/Immich'), photos);
  assert.equal(appOfPath(me, '/apps'), undefined);
  assert.equal(appOfPath(me, '/home/Nextcloud'), undefined);
  assert.equal(appOfPath({ ...me, apps_root: undefined } as Me, '/apps/Nextcloud'), undefined);
  assert.equal(appKindText(cloud.files!), 'Files');
  assert.equal(appKindText(photos.files!), 'Photos and albums, read only');
  assert.equal(appKindText(docs.files!), 'Documents');
  assert.deepEqual(sendTargets(me).map(app => app.id), ['nextcloud', 'paperless']);
  // An app that takes deletes and no new files is nothing to send to.
  const shut = { ...docs, files: { ...docs.files!, upload: false } } as MeApp;
  assert.deepEqual(sendTargets({ ...me, apps: [cloud, shut] } as Me).map(app => app.id), ['nextcloud']);
  assert.deepEqual(sendTargets({ ...me, apps_root: undefined } as Me), []);
});
