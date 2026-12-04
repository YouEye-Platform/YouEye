import assert from 'node:assert/strict';
import test from 'node:test';
import * as autoSettings from '../src/lib/updates/auto-settings';
import { load } from './fixtures/market-world';

const view = { settings: { system: true }, nextWindow: {}, history: [], system: null, installedVersion: '0.7.0' };

function route(changes: unknown[], session: unknown = { isAdmin: true }, csrf = true) {
  return load('src/app/api/settings/updates/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => session, verifyCSRFToken: async () => csrf },
    '@/lib/spine/client': { SpineAPIError: class extends Error {} },
    '@/lib/updates/auto-settings': {
      ...autoSettings,
      writeAutoUpdateSettings: async (change: unknown) => { changes.push(change); return { system: true }; },
    },
    '@/lib/updates/updates-view': { describeUpdates: async () => view },
  });
}

const patch = (body: unknown) => new Request('https://cp.example.test/api/settings/updates', {
  method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 't' }, body: JSON.stringify(body),
});

test('Settings → Updates: administrators with a CSRF token only', async () => {
  const changes: unknown[] = [];
  assert.equal((await route(changes, { isAdmin: false }).GET()).status, 403);
  assert.equal((await route(changes, null).PATCH(patch({ system: false }))).status, 403);
  assert.equal((await route(changes, { isAdmin: true }, false).PATCH(patch({ system: false }))).status, 403);
  assert.deepEqual(changes, []);
  const ok = await route(changes).GET();
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).installedVersion, '0.7.0');
});

test('Settings → Updates: values are checked before anything is written', async () => {
  const changes: unknown[] = [];
  const ok = route(changes);
  for (const body of [{}, { system: 'off' }, { apps: 1 }, { window: { start: '03:00', end: '03:00' } }, { window: { start: '25:00', end: '01:00' } },
    { timezone: 'Mars/Olympus' }, { timezone: 'Local' }, { notice_shown: true }, [true]]) {
    assert.equal((await ok.PATCH(patch(body))).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(changes, []);
  const saved = await ok.PATCH(patch({ system: false, apps: true, window: { start: '1:00', end: '02:30' }, timezone: 'Europe/Berlin' }));
  assert.equal(saved.status, 200);
  assert.deepEqual(changes, [{ system: false, apps: true, window: { start: '01:00', end: '02:30' }, timezone: 'Europe/Berlin' }]);
});
