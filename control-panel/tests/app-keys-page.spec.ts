/**
 * Settings → Keys and access, App keys (docs/app-manifest.md, "App keys"): the rows a person sees, and the routes that
 * make, add and remove their key. Only a YouEye ID person (never the local admin's PAM or CLI sign-in) has keys; every
 * change needs the CSRF token; a known refusal is JSON with its code, never a 500.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { appKeyRows } from '../src/lib/vault/rows';
import { makeAction } from '../src/components/keys-access/app-key-actions';
import { PersonKeyError } from '../src/lib/vault/keys';
import { VAULT_ENTRY_SCHEMA, type VaultEntry } from '../src/lib/vault/store';
import { load } from './fixtures/market-world';

const ANA = '6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f';

type Auth = { id: string; principal: string; provision: string; scheme: string; hint?: string };
function app(appId: string, name: string, auth?: Auth, { removes = true } = {}) {
  const apiUser = { for: 'api-user', steps: [{ exec: { run: ['true'] } }], ...(removes ? { remove: [{ exec: { run: ['true'] } }] } : {}) };
  return {
    meta: { appId } as never,
    manifest: { metadata: { name }, setups: auth?.provision === 'setup' ? [apiUser] : [], ...(auth ? { api: { auth: [auth] } } : {}) } as never,
  };
}
const made = (id = 'own') => ({ id, principal: 'user', provision: 'setup', scheme: 'header:x-api-key' });
const pasted = (hint?: string) => ({ id: 'own', principal: 'user', provision: 'manual', scheme: 'bearer', ...(hint ? { hint } : {}) });

function entry(appId: string, changes: Partial<VaultEntry> = {}): VaultEntry {
  return { schema: VAULT_ENTRY_SCHEMA, app: appId, person: ANA, auth: 'own', key: 'secret-key', made: 'setup',
    created_at: '2026-12-02T09:00:00.000Z', ...changes };
}

test('rows: one per app that takes a person\'s key, the ones that need the person first, never the key itself', () => {
  const rows = appKeyRows([
    app('immich', 'Immich', made()),
    app('paperless', 'Paperless-ngx', made()),
    app('jellyseerr', 'Jellyseerr', pasted('Settings → General → API key')),
    app('memos', 'Memos', pasted()),
    app('weather', 'Weather'), // takes no person's key: no row
    app('shared', 'Shared', { id: 'app', principal: 'app', provision: 'setup', scheme: 'bearer' }),
  ], [
    entry('immich', { used: { Drive: '2026-12-20T10:00:00.000Z', ImmichFrame: '2026-12-21T08:00:00.000Z' } }),
    entry('jellyseerr', { made: 'manual', created_at: '2026-11-14T12:00:00.000Z' }),
    entry('memos', { made: 'manual', refused_at: '2026-12-20T00:00:00.000Z' }),
  ]);
  assert.deepEqual(rows.map((row) => [row.appId, row.state]), [
    ['memos', 'needs_key'], ['immich', 'made'], ['jellyseerr', 'added'], ['paperless', 'not_yet'],
  ]);
  const [memos, immich, jellyseerr, paperless] = rows;
  assert.equal(memos.refused, true);
  assert.equal(memos.createdAt, undefined);
  assert.deepEqual(immich.used, [{ by: 'ImmichFrame', at: '2026-12-21T08:00:00.000Z' }, { by: 'Drive', at: '2026-12-20T10:00:00.000Z' }]);
  assert.equal(immich.makes, true);
  assert.equal(jellyseerr.hint, 'Settings → General → API key');
  assert.equal(jellyseerr.createdAt, '2026-11-14T12:00:00.000Z');
  assert.deepEqual(paperless.used, []);
  assert.ok(!JSON.stringify(rows).includes('secret-key'));
});

test('rows: an app without remove: steps keeps its key when YouEye forgets it, so the page promises no removal', () => {
  const rows = appKeyRows([
    app('immich', 'Immich', made()),
    app('paperless', 'Paperless-ngx', made(), { removes: false }),
    app('memos', 'Memos', pasted()),
  ], [entry('immich'), entry('paperless')]);
  assert.deepEqual(rows.map((row) => [row.appId, row.state, row.removes]),
    [['memos', 'needs_key', false], ['immich', 'made', true], ['paperless', 'made', false]]);
});

test('rows: a refused key YouEye made needs the person too; a manual app with no key needs one', () => {
  const rows = appKeyRows([app('immich', 'Immich', made()), app('memos', 'Memos', pasted())],
    [entry('immich', { refused_at: '2026-12-20T00:00:00.000Z' })]);
  assert.deepEqual(rows.map((row) => [row.appId, row.state, row.refused ?? false]),
    [['immich', 'needs_key', true], ['memos', 'needs_key', false]]);
});

test('actions: a key YouEye made can be made again, also in an app without remove: steps (it fetches the one it has now)', () => {
  const rows = appKeyRows([
    app('immich', 'Immich', made()),
    app('paperless', 'Paperless-ngx', made(), { removes: false }),
    app('photos', 'Photos', made()),
    app('notes', 'Notes', made(), { removes: false }),
    app('memos', 'Memos', pasted()),
    app('wiki', 'Wiki', made()),
  ], [
    entry('immich'), entry('paperless'), entry('photos', { refused_at: '2026-12-20T00:00:00.000Z' }),
    entry('notes', { refused_at: '2026-12-20T00:00:00.000Z' }), entry('memos', { made: 'manual' }), entry('wiki', { made: 'manual' }),
  ]);
  const actions = Object.fromEntries(rows.map((row) => [row.appId, makeAction(row)]));
  assert.deepEqual(actions, {
    // A made key: confirmed, saying what happens to the old one.
    immich: { label: 'makeNew', confirm: 'makeNewBody' },
    // Paperless-ngx hands out the person's one token: running the file again keeps the one it has now (a new one the
    // person made there after the app refused the old one).
    paperless: { label: 'makeNew', confirm: 'makeAgainBody' },
    photos: { label: 'makeNew' },
    notes: { label: 'make' },
    memos: null,
    wiki: { label: 'make' },
  });
  assert.deepEqual(makeAction(appKeyRows([app('photos', 'Photos', made())], [])[0]), { label: 'make' });
});

type Session = { username: string; authMethod: string; identityId?: string } | null;
function routes(session: Session, { csrf = true, engine = {} as Record<string, unknown> } = {}) {
  const calls: unknown[][] = [];
  const rewired: unknown[][] = [];
  const keys = {
    PersonKeyError,
    makePersonKey: async (...args: unknown[]) => { calls.push(['make', ...args]); return entry('immich'); },
    addPersonKey: async (...args: unknown[]) => { calls.push(['add', ...args]); return { entry: entry('immich', { made: 'manual' }) }; },
    removePersonKey: async (...args: unknown[]) => { calls.push(['remove', ...args]); },
    ...engine,
  };
  const http = load('src/lib/vault/http.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/auth/session': { getSession: async () => session, verifyCSRFToken: async (token: string) => csrf && token === 'good' },
    '@/lib/identity/store': { getUserByUsername: async (name: string) => name === 'ben' ? { id: 'ben-id' } : null },
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: (error: unknown) => error instanceof Error && error.message === 'busy' },
    './keys': keys,
  });
  const route = load('src/app/api/vault/keys/[appId]/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/vault/keys': keys,
    '@/lib/vault/http': http,
    '@/lib/vault/store': { isVaultAppId: (id: string) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) },
    '@/lib/bridges/connection-keys': { rewireAfterKey: async (...args: unknown[]) => { rewired.push(args); return []; } },
  });
  return { route, calls, rewired };
}
const request = (method: string, body?: unknown, token = 'good') => new Request('http://box/settings/api/vault/keys/immich', {
  method, headers: { 'X-CSRF-Token': token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const params = (appId = 'immich') => ({ params: Promise.resolve({ appId }) });

test('routes: the signed-in person makes, adds and removes their own key', async () => {
  const { route, calls, rewired } = routes({ username: 'ana', authMethod: 'oidc', identityId: ANA });
  const madeAnswer = await route.POST(request('POST'), params());
  assert.equal(madeAnswer.status, 200);
  assert.deepEqual(await madeAnswer.json(), { made: true, createdAt: '2026-12-02T09:00:00.000Z' });
  assert.equal((await route.PUT(request('PUT', { key: 'pasted' }), params())).status, 200);
  assert.equal((await route.DELETE(request('DELETE'), params())).status, 200);
  assert.deepEqual(calls, [['make', 'immich', ANA], ['add', 'immich', ANA, 'pasted'], ['remove', 'immich', ANA]]);
  // A made, added or removed key sets up again the person's connections to the app that use it: they hold the old key.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rewired, [['immich', ANA], ['immich', ANA], ['immich', ANA]]);
  // A session without the YouEye ID id finds the person by user name.
  const byName = routes({ username: 'ben', authMethod: 'oidc' });
  await byName.route.DELETE(request('DELETE'), params());
  assert.deepEqual(byName.calls, [['remove', 'immich', 'ben-id']]);
});

test('routes: no person, no CSRF token or no app id: nothing changes', async () => {
  for (const session of [null, { username: 'root', authMethod: 'pam' }, { username: 'root', authMethod: 'cli' }]) {
    const { route, calls, rewired } = routes(session);
    assert.equal((await route.POST(request('POST'), params())).status, 401);
    assert.deepEqual(calls, []);
    assert.deepEqual(rewired, []);
  }
  const ana = { username: 'ana', authMethod: 'oidc', identityId: ANA };
  const noToken = routes(ana, { csrf: false });
  assert.equal((await noToken.route.DELETE(request('DELETE', undefined, 'bad'), params())).status, 403);
  const badId = routes(ana);
  assert.equal((await badId.route.POST(request('POST'), params('../etc'))).status, 404);
  assert.equal((await badId.route.PUT(request('PUT', { key: 42 }), params())).status, 400);
  assert.deepEqual([...noToken.calls, ...badId.calls], []);
});

test('routes: a refusal is its code, a busy app is 409, never a 500', async () => {
  const ana = { username: 'ana', authMethod: 'oidc', identityId: ANA };
  const refused = routes(ana, { engine: { addPersonKey: async () => { throw new PersonKeyError('refused', 'Immich refused this key (HTTP 401)', 'hint'); } } });
  const answer = await refused.route.PUT(request('PUT', { key: 'wrong' }), params());
  assert.equal(answer.status, 422);
  assert.deepEqual(await answer.json(), { error: 'refused', message: 'Immich refused this key (HTTP 401)', hint: 'hint' });
  const cannot = routes(ana, { engine: { makePersonKey: async () => { throw new PersonKeyError('add_key', 'Immich made no key'); } } });
  assert.equal((await cannot.route.POST(request('POST'), params())).status, 409);
  const busy = routes(ana, { engine: { removePersonKey: async () => { throw new Error('busy'); } } });
  const busyAnswer = await busy.route.DELETE(request('DELETE'), params());
  assert.equal(busyAnswer.status, 409);
  assert.equal((await busyAnswer.json()).error, 'busy');
});
