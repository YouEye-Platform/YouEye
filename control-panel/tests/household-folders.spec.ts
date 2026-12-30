// Household folders on a box (src/lib/market/household-folders.ts): the record of the folders installed apps declared,
// how an app's kinds resolve to places in their space's volume, the places Spine makes, and the start pass.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';
import { stringify } from 'yaml';

import type { HouseholdDictionary } from '../src/lib/market/household-dictionary';
import {
  emptyHouseholdRecord, forgetSpace, keptHouseholdFolders, placesToMake, planHouseholdFolders, rebuildHouseholdRecord, recordedPlaces,
  refreshRecordedNames, resolveHouseholdFolders, resolveInstalledFolders, type HouseholdRecord,
} from '../src/lib/market/household-folders';
import { HouseholdPlaceRefusedError, refusedPlaceView } from '../src/lib/market/household-folders';
import { buildDriveConfig } from '../src/lib/drive/config';
import { emptyDriveSettings } from '../src/lib/drive/settings';
import { householdFoldersAtStart, type HouseholdStartDeps } from '../src/lib/market/household-folders-start';
import * as householdLines from '../src/lib/market/household-lines';
import * as containerOrder from '../src/lib/apps/container-order';
import { loadApp } from '../src/lib/market/app-format/compile';
import { appDocument } from './fixtures/app-format';
import { withRealOperations } from './fixtures/update-provider-harness';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);

function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)(withRealOperations((name: string): any => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:')) return nodeRequire(name);
    if (name === './household-lines') return householdLines;
    // Where Homes and shared folders are; no record on this machine unless a test makes one.
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }), exports);
  return exports;
}

const names = (en: string) => ({ en, ru: `${en} (ru)`, es: en, de: en, fr: en });
const DICTIONARY: HouseholdDictionary = {
  spaces: { media: { names: names('Media'), whole: ['qbittorrent'] }, personal: { names: names('Personal'), private: true } },
  folders: {
    movies: { names: names('Movies'), icon: 'film', space: 'media', at: 'media/movies' },
    tv: { names: names('TV shows'), icon: 'tv', space: 'media', at: 'media/tv' },
    downloads: { names: names('Downloads'), icon: 'download', space: 'media',
      parts: { torrents: { names: names('Torrents'), at: 'torrents' }, usenet: { names: names('Usenet'), at: 'usenet' } }, working: true },
    photos: { names: names('Photos'), icon: 'image', space: 'personal', at: 'photos', people: 'edit' },
  },
};
const AT = '2026-12-22T10:00:00.000Z';
const IMAGE = 'redis@sha256:' + '1'.repeat(64);

function manifestOf(options: Record<string, unknown>): any {
  return loadApp({ manifest: stringify(appDocument(options)) });
}

test('the first app that declares a folder records it with its place; a second app finds it where it is', () => {
  const jellyfin = manifestOf({ id: 'jellyfin', folders: { movies: '/movies', tv: { path: '/tv', write: true } } });
  const first = planHouseholdFolders(jellyfin, DICTIONARY, emptyHouseholdRecord(), AT);
  assert.deepEqual(first.problems, []);
  assert.equal(first.changed, true);
  assert.deepEqual(Object.keys(first.record.spaces), ['media']);
  assert.deepEqual(first.record.folders.movies, { space: 'media', at: 'media/movies', names: names('Movies'), icon: 'film',
    firstSeen: AT, firstApp: 'jellyfin' });
  assert.deepEqual(first.installed, [
    { kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies' },
    { kind: 'tv', container: 'main', access: 'write', space: 'media', at: 'media/tv' },
  ]);

  // The Market later moves Movies: this box keeps the place it has.
  const moved: HouseholdDictionary = structuredClone(DICTIONARY);
  moved.folders.movies.at = 'films';
  const radarr = manifestOf({ id: 'radarr', folders: { movies: { path: '/movies', write: true } } });
  const second = planHouseholdFolders(radarr, moved, first.record, AT);
  assert.deepEqual(second.problems, []);
  assert.equal(second.changed, false);
  assert.deepEqual(second.installed, [{ kind: 'movies', container: 'main', access: 'write', space: 'media', at: 'media/movies' }]);
});

test('an install is refused with its sentences: an unknown kind, a whole private space, a whole space not granted, a clash on the box', () => {
  const unknown = planHouseholdFolders(manifestOf({ id: 'reader', folders: { comics: '/comics' } }), DICTIONARY, emptyHouseholdRecord(), AT);
  assert.deepEqual(unknown.problems, ["Uses a folder the Market doesn't know yet: comics"]);
  assert.deepEqual(unknown.installed, []);
  assert.equal(unknown.changed, false);

  const privateWhole = planHouseholdFolders(manifestOf({ id: 'immich', shared: { personal: '/data' } }), DICTIONARY, emptyHouseholdRecord(), AT);
  assert.deepEqual(privateWhole.problems, ['No app may change all of Personal']);

  const notGranted = planHouseholdFolders(manifestOf({ id: 'sonarr', shared: { media: '/data' } }), DICTIONARY, emptyHouseholdRecord(), AT);
  assert.deepEqual(notGranted.problems, ['Only apps the Market lets change all of Media may use it whole']);

  // The box has Films where the Market now puts Movies.
  const record: HouseholdRecord = emptyHouseholdRecord();
  record.spaces.media = { names: names('Media'), firstSeen: AT };
  record.folders.films = { space: 'media', at: 'media/movies', names: names('Films'), icon: 'film', firstSeen: AT, firstApp: 'other' };
  const clash = planHouseholdFolders(manifestOf({ id: 'jellyfin', folders: { movies: '/movies' } }), DICTIONARY, record, AT);
  assert.deepEqual(clash.problems, ['Movies would be media/movies on this box, where Films is media/movies']);
  assert.equal(clash.record, record, 'a refusal leaves the record as it is');
  // The same with codes and every language's names, for a screen's own words.
  assert.deepEqual(clash.refusals, [{ code: 'place-taken', folder: names('Movies'), at: 'media/movies', other: names('Films'), otherAt: 'media/movies' }]);
  assert.deepEqual(unknown.refusals, [{ code: 'unknown-folder', kind: 'comics' }]);
  assert.deepEqual(privateWhole.refusals, [{ code: 'private-whole', space: names('Personal') }]);
  assert.deepEqual(notGranted.refusals, [{ code: 'whole-not-granted', space: names('Media') }]);

  // What the app has whole already it keeps, whatever its market grants now; never a private space.
  const keeps = planHouseholdFolders(manifestOf({ id: 'sonarr', shared: { media: '/data' } }), DICTIONARY, emptyHouseholdRecord(), AT, ['media']);
  assert.deepEqual([keeps.problems, keeps.whole], [[], ['media']]);
  assert.deepEqual(planHouseholdFolders(manifestOf({ id: 'immich', shared: { personal: '/data' } }), DICTIONARY, emptyHouseholdRecord(), AT, ['personal']).problems,
    ['No app may change all of Personal']);
});

test('a whole space with the grant is recorded, and the folders inside it are the whole mount\'s', () => {
  const qbittorrent = manifestOf({ id: 'qbittorrent', shared: { media: '/data' }, folders: { downloads: {} } });
  const plan = planHouseholdFolders(qbittorrent, DICTIONARY, emptyHouseholdRecord(), AT);
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(plan.installed, [{ kind: 'downloads', container: 'main', access: 'whole', space: 'media',
    parts: [{ id: 'torrents', at: 'torrents' }, { id: 'usenet', at: 'usenet' }] }]);
  assert.deepEqual(plan.record.folders.downloads.parts?.map(part => part.names.en), ['Torrents', 'Usenet']);
  assert.equal(plan.record.folders.downloads.working, true);
  assert.deepEqual(recordedPlaces(plan.record.folders.downloads), ['torrents', 'usenet']);
});

test('each path folder mounts its place of its space\'s volume, read-only unless it writes; parts mount one each', () => {
  const sonarr = manifestOf({ id: 'sonarr', folders: { tv: { path: '/tv', write: true }, movies: '/movies', downloads: '/downloads' },
    sidecars: [{ name: 'viewer', image: IMAGE, folders: { photos: '/photos' } }] });
  const plan = planHouseholdFolders(sonarr, DICTIONARY, emptyHouseholdRecord(), AT);
  assert.deepEqual(plan.problems, []);
  const resolved = resolveHouseholdFolders(sonarr, (kind) => {
    const folder = plan.record.folders[kind];
    return folder && { space: folder.space, at: folder.at, parts: folder.parts?.map(({ id, at }) => ({ id, at })) };
  });
  const mounts = (container: string) => resolved.containers.find((entry: any) => entry.name === container).volumes
    .filter((volume: any) => volume.householdFolder)
    .map((volume: any) => [volume.container, volume.storageGroup, volume.sourcePath, volume.read_only]);
  assert.deepEqual(mounts('main').sort(), [
    ['/downloads/torrents', 'media', 'torrents', true],
    ['/downloads/usenet', 'media', 'usenet', true],
    ['/movies', 'media', 'media/movies', true],
    ['/tv', 'media', 'media/tv', false],
  ]);
  assert.deepEqual(mounts('viewer'), [['/photos', 'personal', 'photos', true]]);
  // The volume names stay apart (parts get their id), so each is its own device.
  const main = resolved.containers.find((entry: any) => entry.name === 'main');
  const volumeNames = main.volumes.map((volume: any) => volume.name);
  assert.equal(new Set(volumeNames).size, volumeNames.length);
  // Resolving again changes nothing; a kind without a place is refused.
  assert.deepEqual(resolveHouseholdFolders(structuredClone(resolved), () => undefined), resolved);
  assert.throws(() => resolveHouseholdFolders(manifestOf({ id: 'x', folders: { movies: '/m' } }), () => undefined),
    /Uses a folder the Market doesn't know yet: movies/);
});

test('a frozen manifest resolves through its install record first, then the box\'s record', () => {
  const frozen = () => manifestOf({ id: 'jellyfin', folders: { movies: '/movies', tv: '/tv' } });
  const record = emptyHouseholdRecord();
  record.folders.tv = { space: 'media', at: 'shows', names: names('TV shows'), icon: 'tv', firstSeen: AT, firstApp: 'jellyfin' };
  const resolved = resolveInstalledFolders(frozen(), [{ kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'films' }], record);
  assert.deepEqual(resolved.containers[0].volumes.filter((volume: any) => volume.householdFolder)
    .map((volume: any) => [volume.householdFolder, volume.sourcePath]).sort(), [['movies', 'films'], ['tv', 'shows']]);
  assert.throws(() => resolveInstalledFolders(frozen(), [], emptyHouseholdRecord()), /doesn't know yet/);
});

test('the places to make: one request per space\'s volume; whole-only spaces are marked as such', () => {
  const installed = [
    { kind: 'movies', container: 'main', access: 'read' as const, space: 'media', at: 'media/movies' },
    { kind: 'tv', container: 'main', access: 'write' as const, space: 'media', at: 'media/tv' },
    { kind: 'downloads', container: 'main', access: 'whole' as const, space: 'books', parts: [{ id: 'torrents', at: 'torrents' }] },
    { kind: 'photos', container: 'viewer', access: 'read' as const, space: 'personal', at: 'photos' },
  ];
  const volumes = [
    { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-x', containerPath: '/movies' },
    { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-x', containerPath: '/tv' },
    { pool: 'tank', name: 'ye-shared-books', sharedGroup: 'books', containerName: 'app-x', containerPath: '/data' },
  ] as any[];
  assert.deepEqual(placesToMake(installed, volumes), [
    { pool: 'default', volume: 'ye-shared-media', places: ['media/movies', 'media/tv'], pathFolder: true },
    { pool: 'tank', volume: 'ye-shared-books', places: ['torrents'], pathFolder: false },
  ], 'personal has no volume in this list: nothing asked');
  // One space with both: what a container mounts alone first, what only the whole mount shows after it, once each.
  assert.deepEqual(placesToMake([installed[0], { ...installed[1], access: 'whole' as const }, { ...installed[0], access: 'whole' as const }], volumes), [
    { pool: 'default', volume: 'ye-shared-media', places: ['media/movies'], pathFolder: true },
    { pool: 'default', volume: 'ye-shared-media', places: ['media/tv'], pathFolder: false },
  ]);
});

test('Spine makes the places; a Spine without the route refuses a path folder and never stops an app over a folder only its whole mount shows', async () => {
  class SpineAPIError extends Error { constructor(message: string, public statusCode: number) { super(message); } }
  const calls: string[] = [];
  let answer: 'ok' | '404' | '409' = 'ok';
  let linked = 'movies';
  const folders = load('src/lib/market/household-folders.ts', {
    './household-dictionary': await import('../src/lib/market/household-dictionary'),
    '@/lib/spine/client': {
      SpineAPIError,
      spineClient: { makeSharedFolderPlaces: async (pool: string, volume: string, places: string[]) => {
        calls.push(`${pool}/${volume}: ${places.join(' ')}`);
        if (answer === '404') throw new SpineAPIError('404 page not found', 404);
        if (answer === '409' && places.includes('media/movies')) throw new SpineAPIError(`${linked} in media/movies is a link, not a folder`, 409);
        return { made: places };
      } },
    },
  });
  const volumes = [{ pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-x', containerPath: '/m' }];
  const path = [{ kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies' }];
  const whole = [{ kind: 'movies', container: 'main', access: 'whole', space: 'media', at: 'media/movies' }];
  await folders.makeHouseholdPlaces(path, volumes);
  assert.deepEqual(calls, ['default/ye-shared-media: media/movies']);
  // Spine takes 64 places a request: more go in several.
  calls.length = 0;
  const many = [{ kind: 'many', container: 'main', access: 'read', space: 'media', parts: Array.from({ length: 70 }, (_, i) => ({ id: `p${i}`, at: `many/p${i}` })) }];
  await folders.makeHouseholdPlaces(many, volumes);
  assert.deepEqual(calls.map((call) => call.split(' ').length - 1), [64, 6]);
  answer = '404';
  await assert.rejects(folders.makeHouseholdPlaces(path, volumes), /^NeedsNewerYouEyeError: This app needs a newer YouEye$/);
  await folders.makeHouseholdPlaces(whole, volumes);
  answer = '409';
  await assert.rejects(folders.makeHouseholdPlaces(path, volumes), (error: any) => error.name === 'HouseholdPlaceRefusedError'
    && error.message === 'movies in media/movies is a link, not a folder'
    && JSON.stringify(error.refused) === JSON.stringify({ space: 'media', place: 'media/movies', kind: 'movies' }));
  // What is in the way may be a part before the last: that is what has to be moved.
  linked = 'media';
  await assert.rejects(folders.makeHouseholdPlaces(path, volumes), (error: any) => error.refused.place === 'media' && error.refused.kind === 'movies');
  linked = 'movies';
  // The space's root is mounted, whatever is at a kind's place: the app runs, and the other places are still made.
  calls.length = 0;
  await folders.makeHouseholdPlaces([...whole, { ...whole[0], kind: 'tv', at: 'media/tv' }], volumes);
  assert.deepEqual(calls, ['default/ye-shared-media: media/movies', 'default/ye-shared-media: media/tv']);
  // The same kind also mounted alone by another container refuses.
  await assert.rejects(folders.makeHouseholdPlaces([...whole, { ...path[0], container: 'viewer' }], volumes), /is a link, not a folder/);
});

test('the install step: refused before anything is written; recorded once, the file kept private; a restore keeps its places', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'household-'));
  const file = path.join(dir, 'config', 'household-folders.json');
  process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH = file;
  try {
    const asked: Array<string | null> = [];
    const folders = load('src/lib/market/household-folders.ts', {
      './household-dictionary': await import('../src/lib/market/household-dictionary'),
      './catalog': { householdDictionaryFor: async (source: string | null) => { asked.push(source); return DICTIONARY; } },
    });
    // An app without household folders or shared folders never reads the dictionary.
    assert.deepEqual((await folders.prepareHouseholdFolders(manifestOf({ id: 'memos' }), 'official')).installed, []);
    assert.deepEqual(asked, []);

    await assert.rejects(folders.prepareHouseholdFolders(manifestOf({ id: 'reader', folders: { comics: '/c' } }), 'official'),
      /doesn't know yet: comics/);
    assert.throws(() => statSync(file), /ENOENT/, 'a refusal writes nothing');

    const jellyfin = manifestOf({ id: 'jellyfin', folders: { movies: '/movies' } });
    const install = await folders.prepareHouseholdFolders(jellyfin, 'official');
    assert.throws(() => statSync(file), /ENOENT/, 'the record waits until nothing refuses the install any more');
    await install.record();
    assert.deepEqual(install.installed, [{ kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies' }]);
    assert.equal(jellyfin.containers[0].volumes.find((volume: any) => volume.householdFolder).sourcePath, 'media/movies');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const record = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(record.schema, 'youeye.household-folders.v1');
    assert.deepEqual(Object.keys(record.folders), ['movies']);

    // A restore onto a box that has no TV shows yet keeps the place the backup had.
    const restored = manifestOf({ id: 'sonarr', folders: { tv: '/tv' } });
    const kept = await folders.prepareHouseholdFolders(restored, 'official',
      { folders: [{ kind: 'tv', container: 'main', access: 'read', space: 'media', at: 'shows' }] });
    await kept.record();
    assert.deepEqual(kept.installed, [{ kind: 'tv', container: 'main', access: 'read', space: 'media', at: 'shows' }]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).folders.tv.at, 'shows');

    // A record this YouEye can't read is never overwritten.
    writeFileSync(file, '{"schema":"youeye.household-folders.v9"}');
    await assert.rejects(folders.prepareHouseholdFolders(manifestOf({ id: 'radarr', folders: { movies: '/m' } }), 'official'),
      /not one this YouEye reads/);
    assert.equal(readFileSync(file, 'utf8'), '{"schema":"youeye.household-folders.v9"}');
  } finally {
    delete process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH;
  }
});

test('the record at a start: rebuilt from install records without removing anything; names follow the Market, places never', () => {
  const record = emptyHouseholdRecord();
  record.spaces.media = { names: names('Media'), firstSeen: AT };
  record.folders.movies = { space: 'media', at: 'media/movies', names: names('Movies'), icon: 'film', firstSeen: AT, firstApp: 'jellyfin' };
  const rebuilt = rebuildHouseholdRecord(record, [
    { appId: 'jellyfin', householdFolders: [{ kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'elsewhere' }] },
    { appId: 'immich', installedAt: '2026-01-01T00:00:00.000Z',
      householdFolders: [{ kind: 'photos', container: 'main', access: 'write', space: 'personal', at: 'photos' }] },
    { appId: 'old', householdFolders: [{ kind: 'gone-kind', container: 'main', access: 'read', space: 'media', at: 'gone' }] },
  ], DICTIONARY, AT);
  assert.ok(rebuilt);
  assert.equal(rebuilt.folders.movies.at, 'media/movies', 'a recorded place stays');
  assert.equal(rebuilt.spaces.personal.private, true);
  assert.equal(rebuilt.folders.photos.firstSeen, '2026-01-01T00:00:00.000Z');
  assert.equal(rebuilt.folders['gone-kind'].names.en, 'Gone kind', 'a kind no dictionary names keeps its id as its name');
  assert.equal(rebuildHouseholdRecord(rebuilt, [], DICTIONARY, AT), null);
  // Rebuilt while no Market can be read: what the app's own record says is private stays private.
  const blind = rebuildHouseholdRecord(emptyHouseholdRecord(), [{ appId: 'immich',
    householdFolders: [{ kind: 'photos', container: 'main', access: 'write', space: 'personal', at: 'photos', private: true }] }],
  { spaces: {}, folders: {} }, AT);
  assert.equal(blind?.spaces.personal.private, true);
  assert.equal(refreshRecordedNames(blind!, DICTIONARY)?.folders.photos.names.en, 'Photos');

  const renamed: HouseholdDictionary = structuredClone(DICTIONARY);
  renamed.folders.movies = { ...renamed.folders.movies, names: names('Films'), icon: 'clapperboard', at: 'films', people: 'read' };
  const named = refreshRecordedNames(rebuilt, renamed);
  assert.ok(named);
  assert.equal(named.folders.movies.names.en, 'Films');
  assert.equal(named.folders.movies.icon, 'clapperboard');
  assert.equal(named.folders.movies.people, 'read');
  assert.equal(named.folders.movies.at, 'media/movies');
  assert.equal(refreshRecordedNames(named, renamed), null);
  // A kind the Market moved to another space is not renamed: it is another folder now.
  const otherSpace: HouseholdDictionary = structuredClone(renamed);
  otherSpace.folders.photos.space = 'media';
  otherSpace.folders.photos.names = names('Pictures');
  assert.equal(refreshRecordedNames(named, otherSpace), null);

  const forgotten = forgetSpace(named, 'personal');
  assert.deepEqual(Object.keys(forgotten.spaces), ['media']);
  assert.equal(forgotten.folders.photos, undefined);
  assert.ok(named.folders.photos, 'forgetSpace leaves its input as it is');
});

test('the start pass: places made again, an app whose place became a link is stopped, one that should run is started', async () => {
  const lines: string[] = [];
  const stopped: unknown[] = [];
  const started: string[] = [];
  const refused = { space: 'media', place: 'media/movies', kind: 'movies' };
  const folder = [{ kind: 'movies', container: 'main', access: 'read' as const, space: 'media', at: 'media/movies' }];
  // The records as they are when the pass gets to them: two apps were turned off after it listed them.
  const now: Record<string, unknown> = { 'turned-off': { desiredState: 'stopped', enabled: false }, 'broken-turned-off': { desiredState: 'stopped' },
    'broken-off': { enabled: false, desiredState: 'stopped' } };
  const held: string[] = [];
  const deps: HouseholdStartDeps = {
    apps: async () => [
      { appId: 'jellyfin', householdFolders: folder },
      { appId: 'radarr', householdFolders: folder },
      { appId: 'sonarr', householdFolders: folder, desiredState: 'stopped' },
      { appId: 'broken', householdFolders: folder },
      { appId: 'broken-off', householdFolders: folder, enabled: false, desiredState: 'stopped' },
      { appId: 'unreachable', householdFolders: folder },
      { appId: 'turned-off', householdFolders: folder },
      { appId: 'removed', householdFolders: folder },
      { appId: 'broken-turned-off', householdFolders: folder },
      { appId: 'installing', householdFolders: folder, lifecycleState: 'installing' },
      { appId: 'memos' },
    ] as any,
    places: async (app) => {
      if (app.appId === 'installing' || app.appId === 'memos') throw new Error('never asked');
      if (app.appId.startsWith('broken')) throw new HouseholdPlaceRefusedError('movies in media/movies is a link, not a folder', refused);
      if (app.appId === 'unreachable') throw new Error('Spine did not answer');
    },
    current: async (appId) => {
      assert.equal(held.at(-1), appId, 'read while the app is held');
      return appId === 'removed' ? null : { appId, ...(now[appId] as object ?? {}) } as any;
    },
    hold: async (appId, work) => { held.push(appId); await work(); },
    status: async (appId) => ['radarr', 'turned-off', 'removed'].includes(appId) ? 'stopped' : 'running',
    start: async (appId) => { started.push(appId); },
    stop: async (appId, place) => { stopped.push([appId, place]); },
    record: async () => { throw new Error('read-only file system'); },
    boxReady: async () => true,
    pendingStarts: async () => { throw new Error('never asked on a ready box'); },
    sleep: async () => { throw new Error('never waits on a ready box'); },
    log: (line) => { lines.push(line); },
  };
  assert.deepEqual(await householdFoldersAtStart(deps), { jellyfin: 'made', radarr: 'started', sonarr: 'made', broken: 'stopped', 'broken-off': 'failed',
    unreachable: 'failed', 'turned-off': 'made', removed: 'made', 'broken-turned-off': 'failed' });
  assert.deepEqual(started, ['radarr']);
  assert.deepEqual(stopped, [['broken', refused]], 'with the reason for Settings; one its owner turned off stays as it is');
  assert.ok(lines.some(line => /record could not be rebuilt: read-only/.test(line)));
  assert.ok(lines.some(line => /^broken stopped: movies in media\/movies is a link/.test(line)));
});

test('the start pass waits for the box before it starts or stops an app, not before it makes the places', async () => {
  const refused = { space: 'media', place: 'media/movies', kind: 'movies' };
  const run = async (box: { ready: (look: number) => boolean; pending?: (look: number) => string[]; none?: boolean }) => {
    const did: string[] = [];
    let looks = 0;
    let incusStarted = false;
    const result = await householdFoldersAtStart({
      apps: async () => ['broken', 'radarr', 'memos'].map(appId => ({ appId, ...(appId === 'memos' || box.none ? {} : { householdFolders: [{}] }) })) as any,
      places: async (app) => { did.push(`places ${app.appId}`); if (app.appId === 'broken') throw new HouseholdPlaceRefusedError('a link', refused); },
      current: async (appId) => ({ appId }) as any,
      hold: async (_appId, work) => { await work(); },
      status: async () => incusStarted ? 'running' : 'stopped',
      start: async (appId) => { did.push(`start ${appId}`); },
      stop: async (appId) => { did.push(`stop ${appId}`); },
      record: async () => { did.push('record'); },
      boxReady: async () => { looks++; incusStarted = box.ready(looks) && !box.pending; if (looks === 1) throw new Error('Incus does not answer yet'); return box.ready(looks); },
      pendingStarts: async () => box.pending?.(looks) ?? [],
      sleep: async (ms) => { did.push(`wait ${ms}`); },
      log: () => undefined,
    });
    return { result, did: did.filter(line => !line.startsWith('wait')), waited: did.filter(line => line.startsWith('wait')).length, order: did };
  };
  const made = ['record', 'places broken', 'places radarr'];

  // Incus starts the app itself meanwhile: nothing is asked of it.
  const booting = await run({ ready: look => look >= 4 });
  assert.deepEqual(booting.did, [...made, 'stop broken']);
  assert.deepEqual(booting.order.slice(0, 6), [...made, 'wait 5000', 'wait 5000', 'wait 5000']);

  // The app itself is what Incus could not start: the wait ends a minute after Incus's last progress.
  const failed = await run({ ready: () => false, pending: look => look < 10 ? [`app-${look}`, 'app-radarr'] : ['app-radarr'] });
  assert.deepEqual(failed.did, [...made, 'stop broken', 'start radarr']);
  assert.equal(failed.waited, 21);

  // Another part never comes up: 15 minutes at most.
  const never = await run({ ready: () => false });
  assert.deepEqual(never.did, [...made, 'stop broken', 'start radarr']);
  assert.equal(never.waited, 180);

  assert.deepEqual((await run({ ready: () => false, none: true })).order, ['record'], 'no app to act on: no wait');
});

test('the storage plan: a path folder is its space\'s volume at its place; the first Personal folder makes Personal', async () => {
  const volumes = new Map<string, { pool: string; config: Record<string, string> }>([
    ['ye-shared-media', { pool: 'default', config: { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media', 'user.youeye.app_id': '' } }],
  ]);
  const incusRequest = async (method: string, url: string, body?: any) => {
    if (url === '/1.0/storage-pools?recursion=1') return { type: 'sync', metadata: [{ name: 'default', status: 'Created', driver: 'zfs', config: {} }] };
    if (/^\/1\.0\/storage-pools\/[^/]+\/resources$/.test(url)) return { type: 'sync', metadata: { space: { total: 100, used: 10 } } };
    if (method === 'POST' && url === '/1.0/storage-pools/default/volumes/custom') {
      volumes.set(body.name, { pool: 'default', config: { ...body.config } });
      return { type: 'sync', metadata: {} };
    }
    const custom = /^\/1\.0\/storage-pools\/default\/volumes\/custom\/([^/?]+)$/.exec(url);
    const volume = custom && volumes.get(decodeURIComponent(custom[1]));
    if (method === 'GET' && custom && volume) {
      return { type: 'sync', metadata: { name: decodeURIComponent(custom[1]), type: 'custom', content_type: 'filesystem', description: '',
        used_by: [], config: volume.config } };
    }
    return { type: 'error', error_code: 404 };
  };
  const storage = load('src/lib/market/storage.ts', {
    '../incus/server': { incusRequest, waitForOperation: async () => undefined },
    './update-admission': { withAppLifecycle: (_id: string, work: () => unknown) => work() },
  });
  const manifest = manifestOf({ id: 'immich', folders: { movies: '/movies', photos: { path: '/photos', write: true } } });
  // Not resolved yet: refused before anything is made.
  await assert.rejects(storage.ensureAppStorage(structuredClone(manifest), {}), /The folder (movies|photos) has no place on this box yet/);
  assert.deepEqual([...volumes.keys()], ['ye-shared-media']);
  resolveHouseholdFolders(manifest, (kind) => kind === 'movies' ? { space: 'media', at: 'media/movies' } : { space: 'personal', at: 'photos' });
  const planned = await storage.ensureAppStorage(manifest, {});
  const folders = planned.filter((volume: any) => volume.sharedGroup)
    .map((volume: any) => [volume.containerPath, volume.name, volume.sourcePath, volume.readOnly, volume.created]);
  assert.deepEqual(folders, [
    ['/movies', 'ye-shared-media', 'media/movies', true, false],
    ['/photos', 'ye-shared-personal', 'photos', false, true],
  ]);
  assert.equal(volumes.get('ye-shared-personal')?.config['user.youeye.kind'], 'shared');
});

test('a backup\'s folders are read strictly: a bad entry is left out, never trusted', () => {
  assert.equal(keptHouseholdFolders(undefined), undefined);
  assert.equal(keptHouseholdFolders('movies'), undefined);
  assert.deepEqual(keptHouseholdFolders([
    { kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies', extra: 1, private: 'yes' },
    { kind: 'photos', container: 'main', access: 'read', space: 'personal', at: 'photos', private: true },
    { kind: 'tv', container: 'main', access: 'write', space: 'media', at: '../etc' },
    { kind: 'Bad', container: 'main', access: 'read', space: 'media', at: 'x' },
    { kind: 'x', container: 'main', access: 'admin', space: 'media', at: 'x' },
    { kind: 'downloads', container: 'main', access: 'whole', space: 'media', parts: [{ id: 'torrents', at: 'torrents' }, { id: 'u', at: '/abs' }] },
    { kind: 'both', container: 'main', access: 'read', space: 'media', at: 'a', parts: [{ id: 'b', at: 'b' }] },
    null,
  ]), [
    { kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies' },
    { kind: 'photos', container: 'main', access: 'read', space: 'personal', at: 'photos', private: true },
    { kind: 'downloads', container: 'main', access: 'whole', space: 'media', parts: [{ id: 'torrents', at: 'torrents' }] },
  ]);
});

test('a restore never keeps a place on, inside or above a folder the box has: the kind takes its market\'s place', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'household-'));
  const file = path.join(dir, 'household-folders.json');
  process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH = file;
  try {
    const folders = load('src/lib/market/household-folders.ts', {
      './household-dictionary': await import('../src/lib/market/household-dictionary'),
      './catalog': { householdDictionaryFor: async () => DICTIONARY },
    });
    await (await folders.prepareHouseholdFolders(manifestOf({ id: 'jellyfin', folders: { movies: '/movies' } }), 'official')).record();
    const { installed } = await folders.prepareHouseholdFolders(manifestOf({ id: 'sonarr', folders: { tv: '/tv' } }), 'official',
      { folders: [{ kind: 'tv', container: 'main', access: 'read', space: 'media', at: 'media/movies/tv' }] });
    assert.deepEqual(installed, [{ kind: 'tv', container: 'main', access: 'read', space: 'media', at: 'media/tv' }]);
  } finally {
    delete process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH;
  }
});

test('an update: narrowing goes through; a private folder, a folder it now changes or a whole space waits for the admin', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'household-'));
  process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH = path.join(dir, 'household-folders.json');
  try {
    const folders = load('src/lib/market/household-folders.ts', {
      './household-dictionary': await import('../src/lib/market/household-dictionary'),
      './catalog': { householdDictionaryFor: async () => DICTIONARY },
    });
    const wholeVolume = { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-jellyfin', containerPath: '/data' };
    const movies = { kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies' };
    const plan = (manifest: any, meta: any) => folders.planUpdateHouseholdFolders(manifest, 'official', meta);

    // Nothing household before or after: the update has nothing to ask.
    assert.equal(await plan(manifestOf({ id: 'memos' }), {}), null);

    // The whole of Media becomes two read-only folders: narrower, no question.
    const narrowed = manifestOf({ id: 'jellyfin', folders: { movies: '/data/media/movies', tv: '/data/media/tv' } });
    const narrow = await plan(narrowed, { storageVolumes: [wholeVolume] });
    assert.deepEqual([narrow.problems, narrow.widens, narrow.added], [[], false, { folders: [], whole: [] }]);
    assert.deepEqual(narrow.installed.map((folder: any) => `${folder.kind}:${folder.access}`), ['movies:read', 'tv:read']);
    assert.deepEqual(narrowed.containers[0].volumes.filter((volume: any) => volume.householdFolder).map((volume: any) => [volume.sourcePath, volume.read_only]),
      [['media/movies', true], ['media/tv', true]]);
    assert.throws(() => statSync(process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH!), /ENOENT/, 'planning writes nothing');
    await narrow.record();
    assert.deepEqual(Object.keys((await folders.readHouseholdRecord()).folders), ['movies', 'tv']);

    // Another read-only folder of Media: said, not asked.
    const more = await plan(manifestOf({ id: 'jellyfin', folders: { movies: '/m', tv: '/t' } }), { householdFolders: [movies] });
    assert.equal(more.widens, false);
    assert.deepEqual(more.added.folders.map((folder: any) => folder.kind), ['tv']);

    // Each widening waits.
    const photos = await plan(manifestOf({ id: 'jellyfin', folders: { movies: '/m', photos: '/p' } }), { householdFolders: [movies] });
    assert.equal(photos.widens, true);
    assert.deepEqual(photos.widening.folders.map((folder: any) => [folder.kind, folder.private]), [['photos', true]]);
    const writes = await plan(manifestOf({ id: 'jellyfin', folders: { movies: { path: '/m', write: true } } }), { householdFolders: [movies] });
    assert.deepEqual([writes.widens, writes.widening.folders[0].access], [true, 'write']);
    const whole = await plan(manifestOf({ id: 'qbittorrent', shared: { media: '/data' }, folders: { movies: {} } }), { householdFolders: [movies] });
    assert.deepEqual([whole.problems, whole.widens, whole.widening.whole.map((space: any) => space.space)], [[], true, ['media']]);

    // A whole mount the market does not grant is refused, unless the app has it already.
    const greedy = () => manifestOf({ id: 'jellyfin', shared: { media: '/data' } });
    assert.match((await plan(greedy(), { householdFolders: [movies] })).problems.join(), /Only apps the Market lets change all of Media/);
    assert.deepEqual((await plan(greedy(), { storageVolumes: [wholeVolume] })).problems, []);

    // A dropped declaration changes nothing for the admin and leaves the folder recorded.
    const dropped = await plan(manifestOf({ id: 'jellyfin' }), { householdFolders: [movies] });
    assert.deepEqual([dropped.widens, dropped.installed], [false, []]);
    await dropped.record();
    assert.ok((await folders.readHouseholdRecord()).folders.movies);
  } finally {
    delete process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH;
  }
});

/** household-folders.ts with a record of its own, a dictionary the test changes, and the box's install records. */
async function onBox(run: (box: { folders: Record<string, any>; forgotten: string[][]; file: string; set(dictionary: HouseholdDictionary): void;
  apps: any[]; retained: Record<string, any>; limited: { folders: Record<string, { people: string }> | null } }) => Promise<void>) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'household-')), 'household-folders.json');
  process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH = file;
  let dictionary = DICTIONARY;
  const apps: any[] = [];
  const retained: Record<string, any> = {};
  const forgotten: string[][] = [];
  // Who may see a folder, as Drive's settings have it (`null`: they can't be read).
  const limited: { folders: Record<string, { people: string }> | null } = { folders: {} };
  try {
    await run({ file, forgotten, apps, retained, limited, set: (next) => { dictionary = next; }, folders: load('src/lib/market/household-folders.ts', {
      './household-dictionary': await import('../src/lib/market/household-dictionary'),
      './catalog': { householdDictionaryFor: async () => dictionary },
      './metadata': { listInstalledApps: async () => apps, readRetainedInstallMetadata: async (appId: string) => retained[appId] ?? null },
      '../drive/service': { forgetLibraryFolders: async (ids: string[]) => {
        forgotten.push(ids);
        for (const id of ids) delete limited.folders?.[id];
      } },
      '../drive/settings': { readDriveSettings: async () => {
        if (!limited.folders) throw new Error('The Drive settings are damaged');
        return { folders: structuredClone(limited.folders) };
      } },
    }) });
  } finally {
    delete process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH;
  }
}
const NONE: HouseholdDictionary = { spaces: {}, folders: {} };
const photos = { kind: 'photos', container: 'main', access: 'write', space: 'personal', at: 'photos', private: true };
const mediaVolume = { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-qbittorrent', containerPath: '/data' };

test('a restore, and an update, keep what the app had while no Market can be read or grants it', async () => {
  await onBox(async ({ folders, set }) => {
    const qbittorrent = () => manifestOf({ id: 'qbittorrent', shared: { media: '/data' }, folders: { downloads: {} } });
    await (await folders.prepareHouseholdFolders(qbittorrent(), 'official')).record();
    const downloads = [{ kind: 'downloads', container: 'main', access: 'whole', space: 'media',
      parts: [{ id: 'torrents', at: 'torrents' }, { id: 'usenet', at: 'usenet' }] }];
    set(NONE);
    // The record names Media, and nothing grants it: a fresh install is refused, what the app had is kept.
    await assert.rejects(folders.prepareHouseholdFolders(qbittorrent(), 'official'), /Only apps the Market lets change all of Media/);
    await assert.rejects(folders.assertHouseholdFoldersFit(qbittorrent(), 'official', {}), /Only apps the Market lets change all of Media/);
    const kept = { folders: downloads, whole: ['media'] };
    await folders.assertHouseholdFoldersFit(qbittorrent(), 'official', kept);
    assert.deepEqual((await folders.prepareHouseholdFolders(qbittorrent(), 'official', kept)).installed, downloads);
    const update = await folders.planUpdateHouseholdFolders(qbittorrent(), 'official', { householdFolders: downloads, storageVolumes: [mediaVolume] });
    assert.deepEqual([update.problems, update.widens], [[], false]);
  });
});

test('a private folder restored onto a fresh box with no Market comes back at its place, in a private space', async () => {
  await onBox(async ({ folders, set }) => {
    set(NONE);
    const immich = manifestOf({ id: 'immich', folders: { photos: { path: '/photos', write: true } } });
    await assert.rejects(folders.prepareHouseholdFolders(structuredClone(immich), 'official'), /doesn't know yet: photos/);
    const restored = await folders.prepareHouseholdFolders(immich, 'official', { folders: [{ ...photos, at: 'old/photos' }] });
    assert.deepEqual(restored.installed, [{ ...photos, at: 'old/photos' }]);
    await restored.record();
    const record = await folders.readHouseholdRecord();
    assert.equal(record.spaces.personal.private, true);
    assert.deepEqual([record.folders.photos.at, record.folders.photos.names.en], ['old/photos', 'Photos']);
    // With the Market back, the record takes its names and what people may do; the place stays.
    set(DICTIONARY);
    const named = refreshRecordedNames(record, DICTIONARY);
    assert.deepEqual([named?.folders.photos.at, named?.folders.photos.people, named?.spaces.personal.names.ru], ['old/photos', 'edit', 'Personal (ru)']);
  });
});

test('a reinstall over kept data is looked at with what the app had, in the dialog too', async () => {
  await onBox(async ({ folders, retained, set, file }) => {
    set(NONE);
    const immich = () => manifestOf({ id: 'immich', folders: { photos: { path: '/photos', write: true } } });
    assert.deepEqual((await folders.previewHouseholdFolders(immich(), 'official')).refusals, [{ code: 'unknown-folder', kind: 'photos' }]);
    retained.immich = { appId: 'immich', householdFolders: [photos], storageVolumes: [] };
    const preview = await folders.previewHouseholdFolders(immich(), 'official');
    assert.deepEqual([preview.problems, preview.view.folders.map((folder: any) => [folder.kind, folder.private])], [[], [['photos', true]]]);
    assert.deepEqual(folders.keptFoldersOf(retained.immich), { folders: [photos], whole: [] });
    assert.deepEqual(folders.keptFoldersOf({ storageVolumes: [mediaVolume] }).whole, ['media']);
    assert.throws(() => statSync(file), /ENOENT/, 'the dialog writes nothing');
  });
});

test('an update is looked at with what the installed app has, not with kept data', async () => {
  await onBox(async ({ folders, retained, file }) => {
    // From a file, with the whole of Media since before the dictionary: nothing grants it, and the app keeps it.
    const mediabox = () => manifestOf({ id: 'mediabox', shared: { media: '/data' }, folders: { photos: { path: '/photos', write: true } } });
    const installed = { storageVolumes: [{ ...mediaVolume, containerName: 'app-mediabox' }] };
    const preview = await folders.previewHouseholdFolders(mediabox(), 'file:mediabox', installed);
    assert.deepEqual([preview.problems, householdLines.folderLines(preview.view, { internet: false }).map((line) => [line.kind, line.names.map((name) => name.en)])],
      [[], [['changes', ['Photos']], ['whole', ['Media']]]]);
    // As the updater decides it.
    const update = await folders.planUpdateHouseholdFolders(mediabox(), 'file:mediabox', installed);
    assert.deepEqual([update.problems, update.widening.folders.map((folder: any) => folder.kind)], [[], ['photos']]);
    // Kept data of the same id says nothing about an installed app.
    retained.mediabox = installed;
    assert.match((await folders.previewHouseholdFolders(mediabox(), 'file:mediabox', {})).problems.join(), /Only apps the Market lets change all of Media/);
    assert.throws(() => statSync(file), /ENOENT/, 'looking writes nothing');
  });
});

test('an install or update that fails takes its folders out of the record again, never one another app uses', async () => {
  await onBox(async ({ folders, apps, forgotten }) => {
    const kinds = async () => { const record = await folders.readHouseholdRecord(); return [Object.keys(record.spaces), Object.keys(record.folders)]; };
    await (await folders.prepareHouseholdFolders(manifestOf({ id: 'jellyfin', folders: { movies: '/m' } }), 'official')).record();
    const failed = await (await folders.prepareHouseholdFolders(manifestOf({ id: 'immich', folders: { movies: '/m', tv: '/t', photos: '/p' } }), 'official')).record();
    assert.deepEqual(await kinds(), [['media', 'personal'], ['movies', 'tv', 'photos']]);
    // Meanwhile another app installed with TV shows; the failed app's own record does not count.
    apps.push({ appId: 'sonarr', householdFolders: [{ kind: 'tv', container: 'main', access: 'read', space: 'media', at: 'media/tv' }] },
      { appId: 'immich', householdFolders: [photos] });
    await failed();
    assert.deepEqual(await kinds(), [['media'], ['movies', 'tv']]);
    // What an admin set for them meanwhile goes too: a setting without a record would look like a damaged record.
    assert.deepEqual(forgotten, [['photos']]);

    // An update: what the installed app has stays.
    apps[1].householdFolders = [{ kind: 'movies', container: 'main', access: 'read', space: 'media', at: 'media/movies' }];
    const update = await folders.planUpdateHouseholdFolders(manifestOf({ id: 'immich', folders: { movies: '/m', photos: '/p' } }), 'official', apps[1]);
    const back = await update.record();
    assert.deepEqual(await kinds(), [['media', 'personal'], ['movies', 'tv', 'photos']]);
    await back();
    assert.deepEqual(await kinds(), [['media'], ['movies', 'tv']]);
  });
});

test('an undone install leaves who may see a folder as it was before the install', async () => {
  await onBox(async ({ folders, limited, forgotten }) => {
    // The box's record was lost, and with it that Photos is a folder; Drive still keeps it to Anna alone.
    const anna = '11111111-1111-4111-8111-111111111111';
    const ben = '22222222-2222-4222-8222-222222222222';
    const install = async (id: string, kinds: Record<string, unknown>) => (await folders.prepareHouseholdFolders(manifestOf({ id, folders: kinds }), 'official')).record();
    const served = async () => buildDriveConfig({
      people: [anna, ben].map((id, n) => ({ id, username: `person${n}`, is_active: true, groups: [] }) as any),
      homes: [anna, ben].map((person, n) => ({ person, uid: 1_000_001 + n, pool: 'default' })) as any,
      mountedHomes: new Set([anna, ben]), mountedShared: ['personal'], folders: [{ group: 'personal', pool: 'default' }],
      settings: { ...emptyDriveSettings(), folders: structuredClone(limited.folders) as any }, apps: [], household: await folders.readHouseholdRecord(),
    }).shared.map((space) => [space.group, space.members]);
    limited.folders = { photos: { members: [anna] } as any };
    assert.deepEqual(await served(), [['personal', []]], 'a limit on a folder the record lost: Personal is nobody\'s');
    const undo = await install('immich', { photos: '/p' });
    assert.ok((await folders.readHouseholdRecord()).folders.photos);
    await undo();
    assert.deepEqual((await folders.readHouseholdRecord()).folders, {});
    assert.deepEqual(limited.folders, { photos: { members: [anna] } }, 'the limit was there before the install');
    assert.deepEqual(await served(), [['personal', []]]);

    // One an admin sets while the app installs goes with the install: it was for a folder the undo takes away.
    limited.folders = {};
    const again = await install('immich', { photos: '/p', movies: '/m' });
    limited.folders = { photos: { members: [anna] } as any };
    await again();
    assert.deepEqual(limited.folders, {});

    // Settings that can't be read before the install: what they say is not known, so the undo takes nothing of them.
    limited.folders = null;
    const blind = await install('immich', { photos: '/p' });
    limited.folders = { photos: { members: [anna] } as any };
    forgotten.length = 0;
    await blind();
    assert.deepEqual(limited.folders, { photos: { members: [anna] } });
    assert.deepEqual(forgotten.flat(), []);
    assert.deepEqual(await served(), [['personal', []]]);
  });
});

test('before an install a shared folder no dictionary names is said by its own name', async () => {
  await onBox(async ({ folders, file }) => {
    const lines = async (options: Record<string, unknown>, change: (manifest: any) => void = () => {}) => {
      const manifest = manifestOf({ id: 'scanner', ...options });
      change(manifest);
      const preview = await folders.previewHouseholdFolders(manifest, 'official');
      assert.deepEqual(preview.problems, []);
      return householdLines.folderLines(preview.view, { internet: true }).map((line) => householdLines.englishFolderLine(line, 'Scanner', 'install'));
    };
    const lookOnly = (group: string) => (manifest: any) => {
      for (const volume of manifest.containers[0].volumes) if (volume.storageGroup === group) volume.read_only = true;
    };
    assert.deepEqual(await lines({ shared: { papers: '/papers' } }), ['Scanner can change everything in papers']);
    assert.deepEqual(await lines({ shared: { papers: '/papers' } }, lookOnly('papers')), ["Scanner will see papers (can't change it)"]);
    // Beside a household folder: on its line when the app may do the same with both, and never warned about (its files are of no kind).
    assert.deepEqual(await lines({ shared: { papers: '/papers' }, folders: { movies: '/m' } }, lookOnly('papers')),
      ["Scanner will see Movies and papers (can't change them)"]);
    assert.deepEqual(await lines({ shared: { papers: '/papers', scans: '/scans' }, folders: { movies: '/m' } }, lookOnly('scans')),
      ["Scanner will see Movies and scans (can't change them)", 'Scanner can change everything in papers']);
    // One of its containers writes: the app can change it.
    assert.deepEqual(await lines({ shared: { papers: '/papers' }, sidecars: [{ name: 'worker', image: IMAGE, shared: { papers: '/papers' } }] }, lookOnly('papers')),
      ['Scanner can change everything in papers']);
    // A space of the household's is said by its line, once; no shared folder, no line.
    const whole = await folders.previewHouseholdFolders(manifestOf({ id: 'qbittorrent', shared: { media: '/data' } }), 'official');
    assert.deepEqual([whole.view.whole.length, whole.view.plain], [1, undefined]);
    assert.equal(await folders.previewHouseholdFolders(manifestOf({ id: 'memos' }), 'official'), null);
    // A folder the box refuses: the refusal alone.
    const refused = await folders.previewHouseholdFolders(manifestOf({ id: 'reader', shared: { papers: '/p' }, folders: { comics: '/c' } }), 'official');
    assert.deepEqual([refused.problems.length, refused.view.plain], [1, undefined]);
    // An update is no wider for one, and a bundle's member with nothing else has its lines.
    const update = await folders.planUpdateHouseholdFolders(manifestOf({ id: 'scanner', shared: { papers: '/papers' } }), 'official', {});
    assert.deepEqual([update.widens, update.problems], [false, []]);
    const bundle = await folders.previewBundleFolders([{ manifest: manifestOf({ id: 'memos' }), sourceId: 'official' },
      { manifest: manifestOf({ id: 'scanner', shared: { papers: '/papers' } }), sourceId: 'official' }]);
    assert.deepEqual(bundle.map((member: any) => [member.appId, member.view.plain]), [['scanner', [{ space: 'papers', readOnly: false, names: householdLines.plainNames('papers') }]]]);
    assert.throws(() => statSync(file), /ENOENT/, 'looking writes nothing');
  });
});

test('the install asks with what kept data or a backup had, records after every refusal, and a rollback takes it back', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const asked = engine.indexOf('const household = await prepareHouseholdFolders(');
  assert.match(engine.slice(asked, asked + 500), /restoreOptions\s*\? \{ folders: restoreOptions\.keptHouseholdFolders, whole: restoreOptions\.keptWholeSpaces \}\s*: keptFoldersOf\(await import\('\.\/metadata'\)[^\n]*readRetainedInstallMetadata\(appId\)/);
  const adopted = engine.indexOf('restoreOptions = await prepareRetainedAdoption(manifest, config);');
  const recorded = engine.indexOf('rollbackCtx.forgetHouseholdFolders = await household.record();');
  const places = engine.indexOf('const storageVolumes = await ensureAppStorage(manifest, config);');
  assert.ok(asked > 0 && adopted > asked && recorded > adopted && places > recorded);
  assert.match(engine, /await ctx\.forgetHouseholdFolders\(\)/);
  const updater = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  assert.match(updater, /if \(!committed && \(!recoveryFailed \|\| startsAgain\) && forgetHouseholdFolders\) \{/);
  assert.equal(updater.match(/forgetHouseholdFolders = await household\.record\(\);/g)?.length, 2);
});

test('a refused place names its folder and space as people know them', () => {
  const record = emptyHouseholdRecord();
  record.spaces.media = { names: names('Media'), firstSeen: AT };
  record.folders.movies = { space: 'media', at: 'media/movies', names: names('Movies'), icon: 'film', firstSeen: AT, firstApp: 'jellyfin' };
  assert.deepEqual(refusedPlaceView({ space: 'media', place: 'media/movies', kind: 'movies' }, record),
    { place: 'media/movies', folder: names('Movies'), space: names('Media') });
  assert.equal(refusedPlaceView({ space: 'media', place: 'media/movies' }, emptyHouseholdRecord()).space.en, 'Media');
});

test('a bundle\'s folders are read before anything installs: each member with the ones before it, the refused one named', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'household-bundle-'));
  const file = path.join(dir, 'config', 'household-folders.json');
  process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH = file;
  try {
    // The Market moves Movies while the bundle is read: the second member gets the place the first one records.
    let reads = 0;
    const folders = load('src/lib/market/household-folders.ts', {
      './household-dictionary': await import('../src/lib/market/household-dictionary'),
      './metadata': { readRetainedInstallMetadata: async () => null },
      './catalog': { householdDictionaryFor: async () => {
        const dictionary = structuredClone(DICTIONARY);
        if (reads++) dictionary.folders.movies.at = 'films';
        return dictionary;
      } },
    });
    const member = (options: Record<string, unknown>) => ({ manifest: manifestOf(options), sourceId: 'official' });
    const answer = await folders.previewBundleFolders([
      member({ id: 'jellyfin', folders: { movies: '/movies' } }),
      member({ id: 'radarr', folders: { movies: '/movies' } }),
      member({ id: 'memos' }),
      member({ id: 'reader', folders: { comics: '/c' } }),
    ]);
    assert.deepEqual(answer.map((entry: any) => [entry.appId, entry.view.folders.map((folder: any) => folder.names.en), entry.problems.length]),
      [['jellyfin', ['Movies'], 0], ['radarr', ['Movies'], 0], ['reader', [], 1]]);
    assert.match(answer[2].problems[0], /doesn't know yet: comics/);
    assert.equal(answer[2].refusals.length, 1);
    assert.throws(() => statSync(file), /ENOENT/, 'nothing is written');
  } finally {
    delete process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH;
  }
});

test('an app YouEye stops over a refused place keeps the reason in its record; its next start or stop clears it', async () => {
  let meta: any = { appId: 'jellyfin', containers: [{ name: 'main', containerName: 'app-jellyfin', type: 'oci' }], householdFolders: [] };
  // Any other module does nothing (never a thenable: a dynamic import of it resolves).
  const noop: any = new Proxy({}, { get: (_t, key) => key === '__esModule' ? true : key === 'then' ? undefined : () => undefined });
  const output = ts.transpileModule(readFileSync(path.join(root, 'src/lib/apps/lifecycle.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const api: Record<string, any> = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name.endsWith('/market/metadata')) return {
      readInstallMetadata: async () => structuredClone(meta), listInstalledApps: async () => [structuredClone(meta)],
      saveInstallMetadata: async (next: any) => { meta = structuredClone(next); },
    };
    if (name.endsWith('/update-admission')) return new Proxy({}, { get: (_t, key) => key === '__esModule' ? true : key === 'then' ? undefined
      : (...args: any[]) => args.find((arg) => typeof arg === 'function')?.() });
    if (name.endsWith('/incus/server')) return { incusRequest: async () => ({ type: 'sync', metadata: { status: 'Running', config: {} } }) };
    if (name === './container-order') return containerOrder;
    if (name === './app-reconciler') return { appReconciler: () => ({ resetCrashLoop() {} }) };
    return noop;
  }, api);
  const refused = { space: 'media', place: 'media/movies', kind: 'movies' };
  const act = (action: string, options: object) => api.controlInstalledApp('jellyfin', action, 'household-folders', options).catch((error: unknown) => { problem = error; });
  let problem: unknown;
  await act('stop', { automatic: true, refusedPlace: refused });
  assert.equal(problem, undefined);
  assert.deepEqual([meta.enabled, meta.desiredState, meta.refusedPlace], [false, 'stopped', refused]);
  // The start and the later stop go as far as writing the intent; what follows needs a box.
  await act('start', {});
  assert.deepEqual([meta.enabled, meta.refusedPlace], [true, undefined]);
  await act('stop', { automatic: true, refusedPlace: refused });
  await act('stop', {});
  assert.deepEqual([meta.enabled, meta.refusedPlace], [false, undefined], 'the owner stopped it: no reason of ours');
});

test('Settings says why the app is off or can\'t start, in every language, with the folder\'s own names', async () => {
  const { createTranslator } = await import('next-intl');
  const view = { folder: names('Movies'), space: names('Media'), place: 'media/movies' };
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8'));
    const t = createTranslator({ locale, messages, namespace: 'householdFolders' }) as any;
    for (const key of ['placeOff', 'placeRefused']) {
      const text = t(key, householdLines.refusedPlaceValues('Jellyfin', view, locale));
      for (const part of ['Jellyfin', locale === 'ru' ? 'Movies (ru)' : 'Movies', 'media/movies', 'Media']) assert.ok(text.includes(part), `${locale} ${key}: ${text}`);
    }
  }
  const page = readFileSync(path.join(root, 'src/components/settings-shell/apps-client.tsx'), 'utf8');
  assert.match(page, /off && unifiedApp\?\.refusedPlace \? \{ text: householdText\("placeOff"/);
  assert.match(page, /body\.code === "folder-place" && body\.refusedPlace\s*\? householdText\("placeRefused"/);
  assert.match(readFileSync(path.join(root, 'src/app/api/apps/unified/route.ts'), 'utf8'),
    /meta\.refusedPlace && !enabled \? \{ refusedPlace: household\.refusedPlaceView\(meta\.refusedPlace, householdRecord\) \}/);
});
