import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry } from '../drive-web/src/api';
import { neighbour, previewFiles, previewKind, thumbnailURL, tileKind, tracks, type MediaFile } from '../drive-web/src/media';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { decoded, encodingOf } from '../drive-web/src/textfile';
import { firstBytes, TextPage } from '../drive-web/src/viewer';

const listing: Entry[] = ['Folder.mp4', 'A.HEIC', 'Books.pdf', 'Cover.mp3', 'D.mov', 'E.csv', 'F.svg', 'G.oga', 'H.tiff', 'I.zip']
  .map((name, index) => ({ name, dir: !index, size: 100, modified: '2026-05-11T06:35:04.123456789Z' }));
listing[1].thumb = 'image';
listing[3].thumb = 'audio';
const files: MediaFile[] = listing.map(entry => ({ entry, person: 'first', path: `/home/${entry.name}` }));
const named = (list: MediaFile[]) => list.map(file => file.entry.name);

test('folder, photo, document, album, video and text tiles follow the listing', () => {
  assert.deepEqual(listing.slice(0, 6).map(tileKind), ['icon', 'thumbnail', 'icon', 'thumbnail', 'frame', 'icon']);
  assert.deepEqual(listing.map(previewKind), [null, 'image', null, 'audio', 'video', 'text', null, 'audio', 'image', null]);
});

test('viewer and player keep the displayed order, skipping unsupported files and stopping at each end', () => {
  const shown = previewFiles(files);
  assert.deepEqual(named(shown), ['A.HEIC', 'Cover.mp3', 'D.mov', 'E.csv', 'G.oga', 'H.tiff']);
  const songs = tracks(shown);
  assert.deepEqual(named(songs), ['Cover.mp3', 'G.oga']);
  assert.equal(neighbour(songs, 0, -1), null);
  assert.equal(neighbour(songs, 0, 1), songs[1]);
  assert.equal(neighbour(songs, 1, 1), null);
  assert.equal(neighbour(shown, shown.length - 1, 1), null);
});

test('two files of the same name from different folders (Recent) stay two', () => {
  const twice = ['/home/A/song.mp3', '/photos/song.mp3'].map(path => ({ ...files[3], path }));
  assert.equal(neighbour(tracks(twice), 0, 1)?.path, '/photos/song.mp3');
});

test('a text preview reads its first part only, whatever the answer holds, and says when there is more', async () => {
  const bytes = new TextEncoder().encode('Grüße');
  assert.deepEqual(await firstBytes(new Response(bytes), bytes.length), { bytes, more: false });
  // The answer in pieces, one ending inside a letter.
  const pieces = () => new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 3)); c.enqueue(bytes.slice(3)); c.close(); } }));
  assert.deepEqual(await firstBytes(pieces(), 100), { bytes, more: false });
  assert.deepEqual(await firstBytes(pieces(), 4), { bytes: bytes.slice(0, 4), more: true });
  let pulled = 0;
  let cancelled = false;
  const endless = new Response(new ReadableStream({
    pull(c) { pulled++; c.enqueue(new Uint8Array(1024).fill(97)); },
    cancel() { cancelled = true; },
  }));
  const start = await firstBytes(endless, 4000);
  assert.deepEqual([start.bytes.length, start.more, cancelled], [4000, true, true]);
  assert.ok(pulled < 10);
});

test('a text is read as it is written: its mark, else UTF-8, else the old Windows letters of the page\'s language', () => {
  const utf8 = (text: string) => new TextEncoder().encode(text);
  const read = (bytes: Uint8Array, language: string, cut = false) => decoded(bytes, encodingOf(bytes, language, cut), cut);
  const wide = (text: string, little: boolean) => new Uint8Array([little ? 0xff : 0xfe, little ? 0xfe : 0xff,
    ...[...text].flatMap(letter => { const code = letter.charCodeAt(0); return little ? [code & 255, code >> 8] : [code >> 8, code & 255]; })]);
  assert.equal(read(wide('Привет, café', true), 'en'), 'Привет, café');
  assert.equal(read(wide('Привет, café', false), 'en'), 'Привет, café');
  assert.equal(read(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('Привет')]), 'de'), 'Привет');
  const privet = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  const cafe = new Uint8Array([0x43, 0x61, 0x66, 0xe9]);
  assert.equal(read(privet, 'ru'), 'Привет');
  assert.equal(read(cafe, 'de'), 'Café');
  for (const language of ['en', 'ru', 'de']) assert.equal(read(utf8('Привет, Café'), language), 'Привет, Café');
  assert.equal(read(new Uint8Array(), 'ru'), '');
  // Cut inside a letter: still UTF-8, without that letter. A whole file that ends so is not UTF-8.
  const half = utf8('Привет').slice(0, -1);
  assert.equal(read(half, 'ru', true), 'Приве');
  assert.equal(encodingOf(half, 'ru'), 'windows-1251');
  assert.equal(read(wide('Привет', true).slice(0, -1), 'en', true), 'Приве');
});

test('the text page starts from what it found, with the choice under it', () => {
  const page = (bytes: number[]) => renderToStaticMarkup(h(TextPage, { bytes: new Uint8Array(bytes), cut: false }));
  const html = page([0x43, 0x61, 0x66, 0xe9]);
  assert.match(html, /<pre>Café<\/pre>/);
  assert.match(html, /<option value="utf-8">UTF-8<\/option><option value="windows-1252" selected="">Western<\/option><option value="windows-1251">Cyrillic<\/option>/);
  assert.match(page([0xff, 0xfe, 0x41, 0]), /<option value="utf-16le" selected="">UTF-16<\/option>/);
});

test('thumbnail URLs distinguish accounts, encoded paths, versions and viewer sizes', () => {
  const file = { entry: listing[1], person: 'first', path: '/home/a & b#2.HEIC' };
  const url = thumbnailURL(file, 's');
  assert.equal(new URL(url, 'https://drive.example.test').searchParams.get('path'), file.path);
  assert.notEqual(url, thumbnailURL(file, 'm'));
  assert.notEqual(url, thumbnailURL({ ...file, person: 'second' }, 's'));
  assert.notEqual(url, thumbnailURL({ ...file, entry: { ...file.entry, modified: '2026-05-11T06:35:04.123456790Z' } }, 's'));
});

test("an app's own small picture comes from the app, in the grid and the viewer", () => {
  const entry: Entry = { name: 'beach.heic', dir: false, size: 100, modified: '2026-05-11T06:35:04Z', thumb: 'app' };
  assert.equal(tileKind(entry), 'thumbnail');
  const url = new URL(thumbnailURL({ entry, person: 'first', path: '/apps/Photos/beach.heic' }, 'm'), 'https://drive.example.test');
  assert.equal(url.pathname, '/api/download');
  assert.deepEqual([url.searchParams.get('path'), url.searchParams.get('thumbnail')], ['/apps/Photos/beach.heic', '1']);
});
