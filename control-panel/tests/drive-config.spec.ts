/**
 * The household folders in Drive's config (src/lib/drive/config.ts): one entry for each folder the box has recorded,
 * with its place, its people's access and the apps that use it, also after the last of them is gone; and the names of
 * the spaces they are in.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildDriveConfig, driveHousehold, type DriveAppUse } from '../src/lib/drive/config';
import { emptyDriveSettings } from '../src/lib/drive/settings';
import type { HouseholdRecord } from '../src/lib/market/household-folders';

const names = (en: string) => ({ en, ru: `${en} ru`, es: `${en} es`, de: `${en} de`, fr: `${en} fr` });
const seen = { firstSeen: '2026-12-22T10:00:00.000Z', firstApp: 'jellyfin' };
const RECORD: Pick<HouseholdRecord, 'spaces' | 'folders'> = {
  spaces: { media: { names: names('Media'), firstSeen: seen.firstSeen }, personal: { names: names('Personal'), private: true, firstSeen: seen.firstSeen } },
  folders: {
    photos: { space: 'personal', at: 'photos', names: names('Photos'), icon: 'image', people: 'edit', ...seen },
    movies: { space: 'media', at: 'media/movies', names: names('Movies'), icon: 'film', ...seen },
    downloads: { space: 'media', names: names('Downloads'), icon: 'download', people: 'read', working: true, ...seen,
      parts: [{ id: 'torrents', names: names('Torrents'), at: 'torrents' }, { id: 'usenet', names: names('Usenet'), at: 'usenet' }] },
  },
};
const APPS: DriveAppUse[] = [
  { id: 'qbittorrent', name: 'qBittorrent', folders: ['media'], household: [{ kind: 'downloads', access: 'whole' }], whole: ['media'] },
  { id: 'jellyfin', name: 'Jellyfin', folders: ['media'], household: [{ kind: 'movies', access: 'read' }] },
  // Two containers of one app, one of them writing: the app writes.
  { id: 'immich', name: 'Immich', folders: ['personal'], household: [{ kind: 'photos', access: 'read' }, { kind: 'photos', access: 'write' }] },
];

test('each recorded folder is one entry: its place or parts, its people\'s access, and every app with how it uses it', () => {
  assert.deepEqual(driveHousehold(RECORD, APPS), [
    { id: 'downloads', names: names('Downloads'), icon: 'download', space: 'media', access: 'read', working: true, state: 'in-use',
      parts: [{ id: 'torrents', names: names('Torrents'), at: 'torrents' }, { id: 'usenet', names: names('Usenet'), at: 'usenet' }],
      usedBy: [{ app: 'qbittorrent', name: 'qBittorrent', access: 'whole' }] },
    // An app with the whole space uses each folder in it, also one it did not name.
    { id: 'movies', names: names('Movies'), icon: 'film', space: 'media', at: 'media/movies', access: 'edit', state: 'in-use',
      usedBy: [{ app: 'jellyfin', name: 'Jellyfin', access: 'read' }, { app: 'qbittorrent', name: 'qBittorrent', access: 'whole' }] },
    { id: 'photos', names: names('Photos'), icon: 'image', space: 'personal', at: 'photos', access: 'edit', state: 'in-use',
      usedBy: [{ app: 'immich', name: 'Immich', access: 'write' }] },
  ]);
});

test('a folder stays when the last app that used it is removed, as unused', () => {
  const left = driveHousehold(RECORD, APPS.filter(app => app.id !== 'immich'));
  assert.deepEqual(left.map(({ id, state, usedBy }) => [id, state, usedBy.length]),
    [['downloads', 'in-use', 1], ['movies', 'in-use', 2], ['photos', 'unused', 0]]);
  assert.deepEqual(driveHousehold(RECORD, []).map(folder => folder.state), ['unused', 'unused', 'unused']);
});

test('the spaces carry their names and whether they are private; a plain shared folder carries neither', () => {
  const input = { people: [], homes: [], mountedHomes: new Set<string>(), mountedShared: ['media', 'books', 'personal'],
    folders: [{ group: 'media', pool: 'default' }, { group: 'books', pool: 'tank' }, { group: 'personal', pool: 'default' }],
    settings: emptyDriveSettings(), apps: APPS };
  const config = buildDriveConfig({ ...input, household: RECORD });
  assert.deepEqual(config.shared, [
    { group: 'books', members: [], pool: 'tank', available: true },
    { group: 'media', members: [], pool: 'default', available: true, names: names('Media') },
    { group: 'personal', members: [], pool: 'default', available: true, names: names('Personal'), private: true },
  ]);
  assert.equal(config.household?.length, 3);
  // Drive's apps hold only what its server reads: the folders an app uses are in the entries above.
  assert.deepEqual(config.apps?.find(app => app.id === 'jellyfin'), { id: 'jellyfin', name: 'Jellyfin', folders: ['media'] });
  for (const household of [undefined, null, { spaces: {}, folders: {} }]) {
    assert.equal('household' in buildDriveConfig({ ...input, household }), false, 'a box without household folders: as before');
  }
});

test('the door is named for an office app too, and for no app that opens files itself', () => {
  const input = { people: [], homes: [], mountedHomes: new Set<string>(), mountedShared: [], folders: [], settings: emptyDriveSettings(), apps: [],
    door: 'http://10.0.0.16:3000' };
  const app = { app: 'office', name: 'Office', origin: 'https://office.example.com', people: [] };
  const wopi = { discovery: 'http://10.76.0.5:9980/hosting/discovery', gateway: '10.76.0.1', clients: '10.76.0.0/27' };
  assert.equal(buildDriveConfig({ ...input, handlers: [{ ...app, wopi }] }).door, input.door);
  assert.equal(buildDriveConfig({ ...input, handlers: [{ ...app, files: [{ types: ['txt'], url: '/', write: false, by: 'link' }] }] }).door, undefined);
  assert.equal(buildDriveConfig(input).door, undefined);
});

test('a name or icon Drive would refuse is made one it takes, never a config it refuses whole', () => {
  const odd = { spaces: {}, folders: { movies: { ...RECORD.folders.movies, icon: 'Film Reel',
    names: { en: '\u00a0Movies\ufffd', ru: 'a:b', es: 'Pel.', de: '...', fr: 'Films' } } } };
  const [folder] = driveHousehold(odd, []);
  assert.deepEqual(folder.names, { en: 'Movies', ru: 'a-b', es: 'Pel', de: 'movies', fr: 'Films' });
  assert.equal(folder.icon, 'folder');
});

test('a space with folders is, as a whole, for the people who may change every one of them', () => {
  const [ann, ben, cat] = ['a', 'b', 'c'].map(letter => `${letter.repeat(8)}-0000-4000-8000-000000000000`);
  const people = [ann, ben, cat].map((id, index) => ({ id, username: `user${index}`, is_active: true, is_admin: id === ann })) as Parameters<typeof buildDriveConfig>[0]['people'];
  const homes = [ann, ben, cat].map((id, index) => ({ person: id, uid: 20001 + index, pool: 'default' })) as Parameters<typeof buildDriveConfig>[0]['homes'];
  const members = (folders: ReturnType<typeof emptyDriveSettings>['folders']) => {
    const config = buildDriveConfig({ people, homes, mountedHomes: new Set([ann, ben, cat]), mountedShared: ['media', 'books'], folders: [],
      settings: { ...emptyDriveSettings(), folders }, apps: APPS, household: RECORD });
    return Object.fromEntries(config.shared.map(space => [space.group, space.members]));
  };
  // Downloads are to look at, but for admins: an earlier Drive, which serves a space whole, serves it to no one else.
  assert.deepEqual(members({}), { books: [ann, ben, cat], media: [ann] });
  assert.deepEqual(members({ downloads: { level: 'edit' } }).media, [ann, ben, cat]);
  assert.deepEqual(members({ downloads: { level: 'edit' }, movies: { members: [ben] } }).media, [ben]);
  assert.deepEqual(members({ downloads: { level: 'edit' }, movies: { members: 'admins' } }).media, [ann]);
});
