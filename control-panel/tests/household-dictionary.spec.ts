// Household folders: the kinds dictionary (src/lib/market/household-dictionary.ts) and the generator's findings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';

import {
  folderNameProblem, householdFolderUse, mergedDictionary, overlappingPlaces, placeProblem, type HouseholdDictionary,
} from '../src/lib/market/household-dictionary';
import { marketFindings } from '../src/lib/market/market-findings';
import { loadApp } from '../src/lib/market/app-format/compile';
import { appDocument } from './fixtures/app-format';

const names = (en: string) => ({ en, ru: en, es: en, de: en, fr: en });
const OFFICIAL: HouseholdDictionary = {
  spaces: { media: { names: names('Media'), whole: ['qbittorrent'] }, personal: { names: names('Personal'), private: true } },
  folders: {
    movies: { names: names('Movies'), icon: 'film', space: 'media', at: 'media/movies' },
    downloads: { names: names('Downloads'), icon: 'download', space: 'media', parts: { torrents: { names: names('Torrents'), at: 'torrents' } } },
    photos: { names: names('Photos'), icon: 'image', space: 'personal', at: 'photos' },
  },
};

test('names and places: the rules people and SMB need', () => {
  assert.equal(folderNameProblem('Movies'), null);
  assert.equal(folderNameProblem('Фильмы'), null);
  for (const bad of ['', 'a'.repeat(41), 'A/B', 'A:B', '.hidden', 'trailing ', 'tab\there', 'bidi‮']) assert.ok(folderNameProblem(bad), bad);
  assert.equal(placeProblem('media/movies'), null);
  for (const bad of ['', '/media', 'media//movies', 'media/', 'media/./movies', '../media', 'media/.youeye-drive', 'a\\b', 'x'.repeat(201)]) {
    assert.ok(placeProblem(bad), bad);
  }
  assert.deepEqual(overlappingPlaces(OFFICIAL.folders), []);
  assert.equal(overlappingPlaces({ ...OFFICIAL.folders, other: { space: 'personal', at: 'media/movies' } }).length, 0);
  assert.equal(overlappingPlaces({ ...OFFICIAL.folders, films: { space: 'media', at: 'media' } }).length, 1);
});

test('the merge: the official Market\'s definition wins; grants only from the app\'s own market; none for a file app', () => {
  const own: HouseholdDictionary = {
    spaces: { media: { names: names('Mine'), whole: ['mine'] }, personal: { names: names('Personal'), whole: ['mine'] },
      books: { names: names('Books'), whole: ['reader'] } },
    folders: { movies: { names: names('Films'), icon: 'film', space: 'media', at: 'films' },
      comics: { names: names('Comics'), icon: 'book', space: 'books', at: 'comics' },
      inside: { names: names('Inside'), icon: 'book', space: 'media', at: 'torrents/inside' } },
  };
  const merged = mergedDictionary(OFFICIAL, own, { ownIsOfficial: false });
  assert.equal(merged.spaces.media.names.en, 'Media');
  assert.deepEqual(merged.spaces.media.whole, ['mine']);
  assert.equal(merged.spaces.personal.whole, undefined);
  assert.deepEqual(merged.spaces.books.whole, ['reader']);
  assert.equal(merged.folders.movies.at, 'media/movies');
  assert.equal(merged.folders.comics.at, 'comics');
  assert.equal(merged.folders.inside, undefined);
  assert.deepEqual(mergedDictionary(OFFICIAL, null, { ownIsOfficial: true }).spaces.media.whole, ['qbittorrent']);
  assert.equal(mergedDictionary(OFFICIAL, null, { ownIsOfficial: false }).spaces.media.whole, undefined);
  // The merge never changes its inputs.
  assert.equal(OFFICIAL.folders.movies.names.en, 'Movies');
});

test('what each container uses: whole, write and read, and the install\'s sentences', () => {
  const app = loadApp({ manifest: stringify(appDocument({ id: 'qbittorrent', shared: { media: '/data' }, folders: { downloads: {}, movies: {} },
    sidecars: [{ name: 'viewer', image: 'redis@sha256:' + '1'.repeat(64), folders: { photos: '/photos', movies: { path: '/movies', write: true } } }] })) });
  const use = householdFolderUse({ id: 'qbittorrent', containers: app.containers }, OFFICIAL);
  assert.deepEqual(use.problems, []);
  assert.deepEqual(use.whole, [{ container: 'main', space: 'media', path: '/data' }]);
  assert.deepEqual(use.folders.map((folder) => [folder.container, folder.kind, folder.access, folder.path]).sort(), [
    ['main', 'downloads', 'whole', '/data'], ['main', 'movies', 'whole', '/data/media/movies'],
    ['viewer', 'movies', 'write', '/movies'], ['viewer', 'photos', 'read', '/photos'],
  ].sort());
  const other = loadApp({ manifest: stringify(appDocument({ id: 'player', shared: { media: '/data', books: '/books' }, folders: { films: '/films' } })) });
  assert.deepEqual(householdFolderUse({ id: 'player', containers: other.containers }, OFFICIAL).problems, [
    'Only apps the Market lets change all of Media may use it whole', "Uses a folder the Market doesn't know yet: films",
  ]);
});

test('marketFindings with a dictionary names the folder problems; without one, as before', () => {
  const manifest = stringify(appDocument({ id: 'player', requires: { youeye: '>=0.11.0' }, shared: { personal: '/p' } }));
  assert.deepEqual(marketFindings({ manifest }), []);
  assert.deepEqual(marketFindings({ manifest }, OFFICIAL), ['folders: No app may change all of Personal']);
});
