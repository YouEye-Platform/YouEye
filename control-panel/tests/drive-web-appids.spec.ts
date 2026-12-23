/**
 * An app's items in Drive's pages (drive-web/src/api.ts, actions.tsx, media.ts, views.tsx): an app can have many files of
 * one name, so every change and every download sends the item's id with its path. Other files have none.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useItemActions, type Item } from '../drive-web/src/actions';
import { api, downloadURL, type Entry, type Me, type MeApp } from '../drive-web/src/api';
import { thumbnailURL } from '../drive-web/src/media';
import { Player } from '../drive-web/src/player';
import { openFile } from '../drive-web/src/views';
import { Viewer } from '../drive-web/src/viewer';

const scan = { name: 'scan (2).pdf', dir: false, size: 3, modified: '2026-12-01T09:00:00Z', id: '20', thumb: 'app' } as Entry;
const path = '/apps/Docs/All documents/scan (2).pdf';
const own = { path: '/home/a.txt', entry: { name: 'a.txt', dir: false, size: 1, modified: '' } as Entry };
const me = { trash_days: 30, apps_root: 'apps', places: [{ kind: 'home', root: 'home', name: '', mounted: true }], apps: [] } as unknown as Me;
const cloud = { id: 'nextcloud', name: 'Nextcloud', files: { folder: 'Nextcloud', kind: 'webdav' } } as unknown as MeApp;

const sent: Array<[string, unknown]> = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push([url, JSON.parse(String(init?.body ?? 'null'))]);
  return new Response(JSON.stringify({ path: '', results: [] }));
}) as typeof fetch;
const asked = async (run: () => Promise<unknown>) => { sent.length = 0; await run(); return sent[0]; };

test('every change of an app\'s item says which item it is', async () => {
  let actions!: ReturnType<typeof useItemActions>;
  const Page = () => { actions = useItemActions({ me, go: () => {}, toast: () => {}, reload: async () => {} }); return null; };
  renderToStaticMarkup(createElement(Page));
  const ids = { [path]: '20' };
  const item: Item = { path, entry: scan };
  assert.deepEqual(await asked(() => actions.remove(item)), ['/api/delete', { paths: [path], ids }]);
  assert.deepEqual(await asked(() => actions.saveToHome!(item)), ['/api/copy', { paths: [path], to: '/home', ids }]);
  assert.deepEqual(await asked(() => actions.sendTo(item, cloud)), ['/api/copy', { paths: [path], to: '/apps/Nextcloud', ids }]);
  assert.deepEqual(await asked(() => api.move([path], '/apps/Cloud', ids)), ['/api/move', { paths: [path], to: '/apps/Cloud', ids }]);
  assert.deepEqual(await asked(() => api.rename(path, 'b.pdf', '20')), ['/api/rename', { path, name: 'b.pdf', id: '20' }]);
  // What isn't an app's is known by its path.
  assert.deepEqual(await asked(() => actions.remove(own)), ['/api/delete', { paths: ['/home/a.txt'] }]);
  assert.deepEqual(await asked(() => actions.sendTo(own, cloud)), ['/api/copy', { paths: ['/home/a.txt'], to: '/apps/Nextcloud' }]);
});

test('an app\'s item is downloaded, shown and pictured by its id', () => {
  const idIn = (url: string) => new URL(url, 'https://drive.example.com').searchParams.get('id');
  assert.equal(downloadURL('/home/a.txt'), '/api/download?path=%2Fhome%2Fa.txt');
  assert.equal(idIn(downloadURL(path, true, 'a&b')), 'a&b');
  assert.equal(idIn(thumbnailURL({ path, entry: scan, person: 'anna' }, 's')), '20');
  const link = { href: '', click: () => {}, remove: () => {} };
  Object.assign(globalThis, { document: { createElement: () => link, body: { appendChild: () => {} } } });
  openFile(path, '20');
  assert.equal(idIn(link.href), '20');
  for (const name of ['beach.jpg', 'film.mp4']) {
    const file = { path: `/apps/Photos/All photos/${name}`, entry: { ...scan, name }, person: 'anna' };
    const html = renderToStaticMarkup(createElement(Player, null, createElement(Viewer, {
      files: [file], current: file, open: () => {}, follow: () => {}, close: () => {}, items: () => [],
    })));
    const urls = [...html.matchAll(/"(\/api\/download[^"]*)"/g)].map(([, url]) => url.replaceAll('&amp;', '&'));
    assert.ok(urls.length > 1, name);
    assert.deepEqual(urls.map(idIn), urls.map(() => '20'), name);
  }
});
