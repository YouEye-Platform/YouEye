/**
 * An app's "Update automatically" switch (install.json `autoUpdate`): absent follows the box, false keeps the app out
 * of automatic updates; the route is for administrators, checks the CSRF token and holds the app while it writes; a
 * restore keeps the owner's choice; an install request can't set it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as setting from '../src/lib/market/app-auto-update';
import { load, root } from './fixtures/market-world';

function store(initial: Record<string, Record<string, unknown>>) {
  const records = structuredClone(initial);
  const saved: Array<Record<string, unknown>> = [];
  return {
    records, saved,
    deps: {
      readMetadata: async (appId: string) => records[appId] ? structuredClone(records[appId]) as any : null,
      saveMetadata: async (meta: any) => { saved.push(structuredClone(meta)); records[meta.appId] = structuredClone(meta); },
    },
  };
}

test('absent follows the box; off writes false; on removes the field again', async () => {
  const s = store({ memos: { appId: 'memos', subdomain: 'memos' } });
  assert.deepEqual(await setting.appAutoUpdateStatus('memos', s.deps), { appId: 'memos', autoUpdate: true });
  assert.deepEqual(await setting.changeAppAutoUpdate('memos', { autoUpdate: false }, s.deps), { appId: 'memos', autoUpdate: false });
  assert.equal(s.records.memos.autoUpdate, false);
  assert.equal(s.records.memos.subdomain, 'memos', 'nothing else in the record changes');
  await setting.changeAppAutoUpdate('memos', { autoUpdate: true }, s.deps);
  assert.equal('autoUpdate' in s.records.memos, false, 'on = follow the box: the record looks as before the switch existed');
  await assert.rejects(setting.changeAppAutoUpdate('memos', { autoUpdate: 'off' }, s.deps), /Give autoUpdate: true or false/);
  await assert.rejects(setting.appAutoUpdateStatus('absent', s.deps), (error: any) => error.status === 404);
  assert.equal(setting.appTakesAutomaticUpdates(null), true);
  assert.equal(setting.appTakesAutomaticUpdates({ autoUpdate: false }), false);
});

function route(session: Record<string, unknown> | null, csrf = true) {
  const s = store({ memos: { appId: 'memos' } });
  const held: string[] = [];
  const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);
  const mod = load('src/app/api/apps/[name]/auto-update/route.ts', {
    'next/server': { NextResponse: { json } },
    '@/lib/auth': { getSession: async () => session, verifyCSRFToken: async () => csrf },
    '@/lib/market/app-auto-update': {
      ...setting,
      appAutoUpdateStatus: (appId: string) => setting.appAutoUpdateStatus(appId, s.deps),
      changeAppAutoUpdate: (appId: string, change: any) => setting.changeAppAutoUpdate(appId, change, s.deps),
    },
    '@/lib/market/update-admission': {
      withUserOperationLockWait: (work: () => unknown) => work(),
      withAppLifecycle: async (appId: string, work: () => unknown) => { held.push(appId); return work(); },
    },
    '@/lib/market/install-tracker': { logOperationFailure: () => 'req-1' },
  });
  const params = (name: string) => ({ params: Promise.resolve({ name }) });
  const patch = (name: string, body: unknown) => mod.PATCH(new Request(`https://cp.example.test/api/apps/${name}/auto-update`,
    { method: 'PATCH', body: JSON.stringify(body) }), params(name));
  return { s, held, get: (name: string) => mod.GET(new Request('https://cp.example.test/'), params(name)), patch };
}

test('the route: administrators only, CSRF on changes, the app held while the record is written', async () => {
  const admin = route({ username: 'admin', isAdmin: true });
  assert.deepEqual(await (await admin.get('memos')).json(), { appId: 'memos', autoUpdate: true });
  const off = await admin.patch('memos', { autoUpdate: false });
  assert.equal(off.status, 200);
  assert.deepEqual(await off.json(), { appId: 'memos', autoUpdate: false });
  assert.deepEqual(admin.held, ['memos']);
  assert.equal((await admin.patch('memos', { autoUpdate: 1 })).status, 400);
  assert.equal((await admin.patch('memos', [])).status, 400);
  assert.equal((await admin.patch('Bad_Name', { autoUpdate: true })).status, 400);
  assert.equal((await admin.patch('ghost', { autoUpdate: true })).status, 404);

  assert.equal((await route({ username: 'person', isAdmin: false }).patch('memos', { autoUpdate: false })).status, 403);
  assert.equal((await route({ username: 'person', isAdmin: false }).get('memos')).status, 403);
  assert.equal((await route(null).get('memos')).status, 401);
  const noToken = route({ username: 'admin', isAdmin: true }, false);
  assert.equal((await noToken.patch('memos', { autoUpdate: false })).status, 403);
  assert.equal(noToken.s.saved.length, 0);
});

test('a restore keeps the owner\'s "off"; an install request can\'t set it', () => {
  const restore = readFileSync(path.join(root, 'src/lib/backup/app-restore.ts'), 'utf8');
  assert.match(restore, /backedUpInstallMeta\?\.autoUpdate === false \? \{ autoUpdate: false as const \}/);
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  assert.equal(engine.match(/\.\.\.\(config\.autoUpdate === false \? \{ autoUpdate: false \} : \{\}\),/g)?.length, 2,
    'both install records take it');
  const install = readFileSync(path.join(root, 'src/app/api/market/install/route.ts'), 'utf8');
  assert.match(install, /delete config\.autoUpdate;/);
});
