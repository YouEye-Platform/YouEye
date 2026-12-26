// Run: node --import tsx --test tests/setup-app-picks.spec.ts
// The apps picked during setup: kept for the setup session of the claimed owner only, through a restart, and queued
// as the owner once, in list order, when Continue (or the hand-off) passes them on.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';
import {
  confirmSetupAppPicks, dropSetupAppPicks, PICK_FAILED, readSetupAppPicks, saveSetupAppPicks, setSetupAppPicksPathForTests, skipCodeOf,
  type ConfirmDeps, type PickQueueResult,
} from '../src/lib/setup/app-picks';
import * as starter from '../src/lib/setup/starter-apps';
import { answerSetupHandoff, type SetupHandoffDeps } from '../src/lib/identity/setup-handoff';

const require = createRequire(import.meta.url);
const root = process.env.CONTROL_PANEL_ROOT || process.cwd();

function load(file: string, dependencies: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the loaded module's exports, called as the routes are
  const api: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  runInNewContext(code, { exports: api, console, structuredClone, setTimeout, URL, Response, Request, require(id: string) {
    if (Object.hasOwn(dependencies, id)) return dependencies[id];
    if (id === 'next/server' || id.startsWith('node:')) return require(id);
    throw Error(`Unexpected dependency: ${id}`);
  } });
  return api;
}

function picksFile(t: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'setup-app-picks-'));
  const file = path.join(directory, 'state', 'setup', 'app-picks.json');
  setSetupAppPicksPathForTests(file);
  t.after(() => { setSetupAppPicksPathForTests(null); rmSync(directory, { recursive: true, force: true }); });
  return file;
}

const SETUP = { username: 'anna', isAdmin: true, groups: ['admin'], authMethod: 'setup', setupOwnerId: 'owner-1', setupSessionId: 's1' };
const PHOTOS = {
  view: { folders: [{ kind: 'photos', access: 'read' as const, space: 'personal', names: { en: 'Photos', ru: 'Фото', es: 'Fotos', de: 'Fotos', fr: 'Photos' }, private: true }], whole: [] },
  internet: true,
};
const MARKET: starter.StarterMarket = {
  apps: starter.STARTER_APP_IDS.map((id) => ({ id, name: id.toUpperCase(), icon: `h/files/${'b'.repeat(64)}.png` })),
  bundles: [],
  manifest: async (id) => ({ metadata: { id }, credentials: [], containers: [] }) as never,
  folders: async (manifest) => manifest.metadata.id === 'immich' ? { ...PHOTOS, problems: [] } : null,
};

/** The routes with a session of the test's choosing; the store is the real one, on a temporary file. */
function routes(state: { session: unknown; picks?: Record<string, unknown>; queue?: (appId: string) => Promise<PickQueueResult>; completed?: boolean }) {
  const session = load('src/lib/setup/session.ts', {
    '@/lib/auth': {
      getSession: async () => state.session,
      verifyCSRFToken: async (token: string) => token === 'csrf-ok',
      clearSessionCookies: async () => {},
    },
    '@/lib/identity/store': { setupOwnerIsCurrent: async (owner: string) => owner === 'owner-1' },
  });
  const shared = {
    '@/lib/setup/session': session,
    '@/lib/setup/app-picks': state.picks ?? require('../src/lib/setup/app-picks'),
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
  };
  const picks = load('src/app/api/setup/app-picks/route.ts', {
    ...shared,
    '@/lib/setup/starter-apps': { ...starter, readStarterMarket: async () => MARKET },
  });
  const confirm = load('src/app/api/setup/app-picks/confirm/route.ts', {
    ...shared,
    '@/lib/http/lifecycle-busy': { queueStoppedResponse: () => null },
    '@/lib/setup/app-picks-queue': {
      confirmPicksAsOwner: () => confirmSetupAppPicks({
        setupCompleted: async () => state.completed ?? true,
        queuePick: state.queue ?? (async (appId) => ({ state: 'queued', jobId: `job-${appId}`, name: appId })),
        failsAll: () => false,
      }),
    },
  });
  const { NextRequest } = require('next/server');
  const request = (method: string, body?: unknown, csrf = 'csrf-ok', query = '') => new NextRequest(`http://192.0.2.10/api/setup/app-picks${query}`, {
    method, headers: { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { picks, confirm, request };
}

test('no session is 401; a YouEye ID or CLI session is 403; a wrong CSRF token is 403', async (t) => {
  picksFile(t);
  const none = routes({ session: null });
  assert.equal((await none.picks.GET(none.request('GET'))).status, 401);
  assert.equal((await none.picks.PUT(none.request('PUT', { apps: [] }))).status, 401);
  assert.equal((await none.confirm.POST(none.request('POST'))).status, 401);
  for (const other of [{ username: 'anna', isAdmin: true, authMethod: 'sso', identityId: 'owner-1' }, { username: 'cli', isAdmin: true, authMethod: 'cli' }]) {
    const signedIn = routes({ session: other });
    assert.equal((await signedIn.picks.GET(signedIn.request('GET'))).status, 403);
    assert.equal((await signedIn.picks.PUT(signedIn.request('PUT', { apps: ['immich'] }))).status, 403);
    assert.equal((await signedIn.confirm.POST(signedIn.request('POST'))).status, 403);
  }
  const forged = routes({ session: SETUP });
  assert.equal((await forged.picks.PUT(forged.request('PUT', { apps: ['immich'] }, 'forged'))).status, 403);
  assert.equal((await forged.confirm.POST(forged.request('POST', undefined, 'forged'))).status, 403);
  assert.equal(await readSetupAppPicks(), null);
});

test('GET answers the starter list with icon addresses, and no picks on a box without the file', async (t) => {
  picksFile(t);
  const r = routes({ session: SETUP });
  const response = await r.picks.GET(r.request('GET'));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.exists, false);
  assert.deepEqual(body.apps, []);
  assert.equal(body.confirmed, false);
  // An app with household folders carries what it will see of them; the others say nothing.
  assert.deepEqual(body.groups[0], { id: 'photos', apps: [{ id: 'immich', name: 'IMMICH', icon: '/api/setup/app-picks/icon/immich', iconDark: 'tile', folders: PHOTOS }] });
  assert.deepEqual(body.groups[1].apps[0], { id: 'jellyfin', name: 'JELLYFIN', icon: '/api/setup/app-picks/icon/jellyfin', iconDark: 'tile' });
  const only = await (await r.picks.GET(r.request('GET', undefined, 'csrf-ok', '?list=0'))).json();
  assert.equal(only.groups, undefined);
});

test('PUT keeps the whole list in list order; an unknown or repeated id is 400', async (t) => {
  const file = picksFile(t);
  const r = routes({ session: SETUP });
  assert.equal((await r.picks.PUT(r.request('PUT', { apps: ['kodi'] }))).status, 400);
  assert.equal((await r.picks.PUT(r.request('PUT', { apps: ['immich', 'immich'] }))).status, 400);
  assert.equal((await r.picks.PUT(r.request('PUT', { apps: 'immich' }))).status, 400);
  const saved = await r.picks.PUT(r.request('PUT', { apps: ['vaultwarden', 'immich'] }));
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).apps, ['immich', 'vaultwarden']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  // Unticking stores the shorter list.
  await r.picks.PUT(r.request('PUT', { apps: ['vaultwarden'] }));
  assert.deepEqual((await readSetupAppPicks())?.apps, ['vaultwarden']);
});

test('dropped picks are gone, and a hand-off afterwards queues nothing; no file is fine', async (t) => {
  const file = picksFile(t);
  await dropSetupAppPicks();
  await saveSetupAppPicks(['immich', 'vaultwarden']);
  await dropSetupAppPicks();
  assert.equal(existsSync(file), false);
  const { calls, deps: d } = deps();
  const answer = await answerSetupHandoff(handoffDeps({ confirmPicks: async () => { assert.deepEqual(await confirmSetupAppPicks(d), { state: 'none' }); } }),
    undefined, (error) => assert.fail(String(error)));
  assert.equal(answer.status, 200);
  assert.deepEqual(calls, []);
});

test('picks that can\'t be removed and are still there stop the restore', async (t) => {
  const file = picksFile(t);
  // A folder in the file's place: `rm` refuses it, and it stays.
  mkdirSync(file, { recursive: true });
  await assert.rejects(dropSetupAppPicks());
  // The next change still runs.
  rmSync(file, { recursive: true });
  await dropSetupAppPicks();
});

test('the hand-off counts a setup session only while its owner is the box\'s owner (a restored box has other people)', async () => {
  const asked: { owners: string[]; picks: string[] } = { owners: [], picks: [] };
  const route = load('src/app/api/appliance/handoff/route.ts', {
    '@/lib/auth': { getSession: async () => SETUP, verifyCSRFToken: async () => true },
    '@/lib/auth/mode': { isLocalSetupHost: () => true },
    '@/lib/identity/config': { getIdentityConfig: async () => ({ externalUrl: 'https://id.box.example.test', dashboardUrl: 'https://home.box.example.test/' }) },
    '@/lib/identity/setup-handoff': require('../src/lib/identity/setup-handoff'),
    '@/lib/identity/store': {
      setupOwnerIsCurrent: async (owner: string) => { asked.owners.push(owner); return asked.owners.length > 1; },
      createSetupHandoff: async () => 'code', reconcileApplianceSetupComplete: async () => {},
    },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ setup_completed: true }) } },
    '@/lib/setup/app-picks-queue': { confirmPicksAsOwner: async (owner: { id: string }) => { asked.picks.push(owner.id); } },
  });
  const { NextRequest } = require('next/server');
  const post = async () => (await route.POST(new NextRequest('http://192.0.2.10/api/appliance/handoff', { method: 'POST', headers: { host: '192.0.2.10', 'x-csrf-token': 'csrf-ok' } }))).json();
  assert.deepEqual(await post(), { url: 'https://home.box.example.test/' });
  assert.deepEqual(asked.picks, []);
  assert.deepEqual(await post(), { action: 'https://id.box.example.test/identity/handoff', code: 'code' });
  assert.deepEqual(asked, { owners: ['owner-1', 'owner-1'], picks: ['owner-1'] });
});

test('the picks are read back after a restart (a fresh module over the same file)', async (t) => {
  const file = picksFile(t);
  const r = routes({ session: SETUP });
  await r.picks.PUT(r.request('PUT', { apps: ['freshrss', 'vaultwarden'] }));
  const fresh = await import(`../src/lib/setup/app-picks.ts?restart=${Date.now()}`);
  fresh.setSetupAppPicksPathForTests(file);
  const after = routes({ session: SETUP, picks: fresh });
  const body = await (await after.picks.GET(after.request('GET', undefined, 'csrf-ok', '?list=0'))).json();
  assert.deepEqual({ exists: body.exists, apps: body.apps, confirmed: body.confirmed }, { exists: true, apps: ['vaultwarden', 'freshrss'], confirmed: false });
});

test('once confirmed, PUT is 409 and a second confirm queues nothing', async (t) => {
  picksFile(t);
  const queued: string[] = [];
  const r = routes({ session: SETUP, queue: async (appId) => { queued.push(appId); return { state: 'queued', jobId: `job-${appId}`, name: appId }; } });
  await r.picks.PUT(r.request('PUT', { apps: ['immich'] }));
  const first = await r.confirm.POST(r.request('POST'));
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).outcomes, [{ appId: 'immich', name: 'immich', state: 'queued', jobId: 'job-immich' }]);
  assert.equal((await r.picks.PUT(r.request('PUT', { apps: ['immich', 'kavita'] }))).status, 409);
  const again = await (await r.confirm.POST(r.request('POST'))).json();
  assert.equal(again.confirmed, true);
  assert.equal(again.queuedNow, 0);
  assert.deepEqual(queued, ['immich']);
});

test('confirm before setup is done is 409 and keeps the picks open', async (t) => {
  picksFile(t);
  const r = routes({ session: SETUP, completed: false });
  await r.picks.PUT(r.request('PUT', { apps: ['immich'] }));
  const response = await r.confirm.POST(r.request('POST'));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'setup-not-complete');
  assert.equal((await readSetupAppPicks())?.confirmedAt, undefined);
  assert.equal((await r.picks.PUT(r.request('PUT', { apps: ['immich', 'kavita'] }))).status, 200);
});

// ─── Confirming ─────────────────────────────────────────────

function deps(overrides: Partial<ConfirmDeps> = {}) {
  const calls: string[] = [];
  const base: ConfirmDeps = {
    setupCompleted: async () => true,
    queuePick: async (appId) => { calls.push(appId); return { state: 'queued', jobId: `job-${appId}`, name: appId.toUpperCase() }; },
    failsAll: (error) => error instanceof Error && error.name === 'IdentityUnavailableError',
    sleep: async () => {},
  };
  return { calls, deps: { ...base, ...overrides } };
}

test('picks are queued in list order; a refused pick is skipped with its reason and the others are queued', async (t) => {
  picksFile(t);
  await saveSetupAppPicks(['wallabag', 'kavita', 'immich']);
  const { calls, deps: d } = deps();
  const queue = d.queuePick;
  d.queuePick = async (appId) => appId === 'kavita'
    ? { state: 'skipped', code: 'tooNew', reason: 'This app needs YouEye ≥ 9.0', name: 'Kavita' }
    : queue(appId);
  const result = await confirmSetupAppPicks(d);
  assert.equal(result.state, 'confirmed');
  assert.deepEqual(calls, ['immich', 'wallabag']);
  const picks = await readSetupAppPicks();
  assert.ok(picks?.confirmedAt);
  assert.deepEqual(picks?.outcomes, [
    { appId: 'immich', name: 'IMMICH', state: 'queued', jobId: 'job-immich' },
    { appId: 'kavita', name: 'Kavita', state: 'skipped', code: 'tooNew', reason: 'This app needs YouEye ≥ 9.0' },
    { appId: 'wallabag', name: 'WALLABAG', state: 'queued', jobId: 'job-wallabag' },
  ]);
});

test('no file: nothing is queued', async (t) => {
  picksFile(t);
  const { calls, deps: d } = deps();
  assert.deepEqual(await confirmSetupAppPicks(d), { state: 'none' });
  assert.deepEqual(calls, []);
});

test('YouEye ID not answering is waited for, then 503 with the picks unconfirmed; the next confirm goes on where it stopped', async (t) => {
  picksFile(t);
  await saveSetupAppPicks(['immich', 'vaultwarden']);
  const unavailable = Object.assign(new Error('YouEye ID is not answering'), { name: 'IdentityUnavailableError' });
  let clock = 0;
  const { calls, deps: d } = deps({ now: () => clock, sleep: async (ms) => { clock += ms; }, waitMs: 60_000, pauseMs: 2_000 });
  const queue = d.queuePick;
  let down = false;
  d.queuePick = async (appId) => { if (down) throw unavailable; const result = await queue(appId); down = true; return result; };
  await assert.rejects(confirmSetupAppPicks(d), (error: Error & { status?: number }) => error.status === 503);
  assert.ok(clock >= 60_000, `waited ${clock} ms`);
  const halfway = await readSetupAppPicks();
  assert.equal(halfway?.confirmedAt, undefined);
  assert.deepEqual(halfway?.outcomes?.map((outcome) => outcome.appId), ['immich']);
  down = false;
  d.queuePick = queue;
  const result = await confirmSetupAppPicks(d);
  assert.equal(result.state === 'confirmed' && result.queuedNow, 1);
  assert.deepEqual(calls, ['immich', 'vaultwarden']);
});

test('two confirms at once queue each pick once', async (t) => {
  picksFile(t);
  await saveSetupAppPicks(['immich', 'freshrss']);
  const { calls, deps: d } = deps();
  await Promise.all([confirmSetupAppPicks(d), confirmSetupAppPicks(d)]);
  assert.deepEqual(calls, ['immich', 'freshrss']);
});

test('a failing pick is tried again for the wait, then skipped with a plain reason; a stopped queue skips at once', async (t) => {
  picksFile(t);
  await saveSetupAppPicks(['immich', 'freshrss', 'wallabag', 'vikunja']);
  let clock = 0;
  const { calls, deps: d } = deps({ now: () => clock, sleep: async (ms) => { clock += ms; }, waitMs: 10_000, pauseMs: 2_000 });
  const queue = d.queuePick;
  let databaseTries = 0;
  const stopped = Object.assign(new Error('The app queue is stopped'), { name: 'AppQueueStoppedError' });
  d.queuePick = async (appId) => {
    // The database restarting for a moment: the second try lands.
    if (appId === 'immich' && databaseTries++ === 0) throw new Error('connection terminated');
    if (appId === 'freshrss') throw new Error('disk');
    if (appId === 'wallabag') throw stopped;
    return queue(appId);
  };
  d.skipNow = (error) => error === stopped;
  d.skipReason = (error) => (error === stopped ? stopped.message : null);
  const result = await confirmSetupAppPicks(d);
  assert.equal(result.state, 'confirmed');
  assert.deepEqual(calls, ['immich', 'vikunja']);
  assert.equal(clock, 10_000, 'the wait is shared: the failing pick used it up, the later ones are not held');
  const picks = await readSetupAppPicks();
  assert.ok(picks?.confirmedAt);
  assert.deepEqual(picks?.outcomes, [
    { appId: 'immich', name: 'IMMICH', state: 'queued', jobId: 'job-immich' },
    { appId: 'vikunja', name: 'VIKUNJA', state: 'queued', jobId: 'job-vikunja' },
    { appId: 'freshrss', name: 'freshrss', state: 'skipped', code: 'other', reason: PICK_FAILED },
    { appId: 'wallabag', name: 'wallabag', state: 'skipped', code: 'other', reason: 'The app queue is stopped' },
  ], 'in list order; the error\'s own words only where skipReason gives them');
});

test('the hand-off\'s confirm (atDeadline fail) keeps a pick that kept failing for the next try, queues the others, and stays unconfirmed', async (t) => {
  picksFile(t);
  await saveSetupAppPicks(['immich', 'freshrss', 'wallabag']);
  let clock = 0;
  const { calls, deps: d } = deps({ now: () => clock, sleep: async (ms) => { clock += ms; }, waitMs: 5_000, atDeadline: 'fail' });
  const queue = d.queuePick;
  let broken = true;
  d.queuePick = async (appId) => { if (appId === 'immich' && broken) throw new Error('connection terminated'); return queue(appId); };
  await assert.rejects(confirmSetupAppPicks(d), (error: Error & { status?: number }) => error.status === 503);
  const picks = await readSetupAppPicks();
  assert.equal(picks?.confirmedAt, undefined);
  assert.deepEqual(picks?.outcomes?.map((outcome) => outcome.appId), ['freshrss', 'wallabag'], 'the later picks are queued all the same');
  broken = false;
  const result = await confirmSetupAppPicks(d);
  assert.equal(result.state === 'confirmed' && result.queuedNow, 1, 'the next try queues the one kept');
  assert.deepEqual(calls, ['freshrss', 'wallabag', 'immich']);
});

test('a save writes over a file that is not a picks file (or not JSON) instead of failing for good', async (t) => {
  const file = picksFile(t);
  for (const broken of ['{"schema":"something-else"}', '{not json']) {
    await saveSetupAppPicks(['immich']);
    writeFileSync(file, broken);
    const saved = await saveSetupAppPicks(['wallabag']);
    assert.deepEqual(saved.apps, ['wallabag']);
    assert.deepEqual((await readSetupAppPicks())?.apps, ['wallabag']);
  }
});

test('the picks live in a 0700 folder of their own', async (t) => {
  const file = picksFile(t);
  await saveSetupAppPicks(['immich']);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a file that is not a picks file is an error, not an empty list', async (t) => {
  const file = picksFile(t);
  await saveSetupAppPicks(['immich']);
  writeFileSync(file, '{"schema":"something-else"}');
  await assert.rejects(readSetupAppPicks(), /not a picks file/);
});

test('refusals map to the owner\'s words', () => {
  assert.equal(skipCodeOf({ status: 409, body: { code: 'requires-newer-youeye', error: 'needs 0.12' } }), 'tooNew');
  assert.equal(skipCodeOf({ status: 409, body: { code: 'install-queued', error: 'queued' } }), 'queued');
  assert.equal(skipCodeOf({ status: 400, body: { error: 'App "kavita" could not be resolved from Market source "official" (app is not present)' } }), 'gone');
  assert.equal(skipCodeOf({ status: 423, body: { error: 'App install blocked while critical health issue is open: Disk' } }), 'other');
});

// ─── The hand-off ───────────────────────────────────────────

function handoffDeps(overrides: Partial<SetupHandoffDeps> = {}): SetupHandoffDeps {
  return {
    setupOwnerId: async () => 'owner-1',
    csrfValid: async () => true,
    setupCompleted: async () => true,
    identityConfig: async () => ({ externalUrl: 'https://id.box.example.test', dashboardUrl: 'https://home.box.example.test/' }),
    createCode: async () => 'code',
    ...overrides,
  };
}

test('the hand-off confirms stored, unconfirmed picks first, as the setup\'s owner', async (t) => {
  picksFile(t);
  await saveSetupAppPicks(['vaultwarden']);
  const { calls, deps: d } = deps();
  const owners: string[] = [];
  const answer = await answerSetupHandoff(handoffDeps({
    confirmPicks: async (ownerId) => { owners.push(ownerId); await confirmSetupAppPicks(d); },
  }));
  assert.equal(answer.status, 200);
  assert.deepEqual(owners, ['owner-1']);
  assert.deepEqual(calls, ['vaultwarden']);
  assert.ok((await readSetupAppPicks())?.confirmedAt);
});

test('the hand-off never confirms without the setup session and its CSRF token, and a failure never stops it', async () => {
  const asked: string[] = [];
  const confirmPicks = async (ownerId: string) => { asked.push(ownerId); };
  await answerSetupHandoff(handoffDeps({ setupOwnerId: async () => null, confirmPicks }));
  await answerSetupHandoff(handoffDeps({ csrfValid: async () => false, confirmPicks }));
  assert.deepEqual(asked, []);
  const errors: unknown[] = [];
  const answer = await answerSetupHandoff(handoffDeps({ confirmPicks: async () => { throw new Error('YouEye ID is not answering'); } }),
    () => assert.fail('the hand-off itself did not fail'), (error) => errors.push(error));
  assert.deepEqual(answer, { status: 200, body: { action: 'https://id.box.example.test/identity/handoff', code: 'code' } });
  assert.equal(errors.length, 1);
});

// ─── Queueing one pick as the owner ─────────────────────────

function queueModule(state: { installed?: string[]; active?: string[]; refuse?: { at: 'read' | 'prepare'; body: Record<string, unknown>; status: number } }) {
  const seen: { sessions: unknown[]; queued: Array<{ appId: string; name: string; aiUser: unknown }> } = { sessions: [], queued: [] };
  const api = load('src/lib/setup/app-picks-queue.ts', {
    '@/lib/market/app-queue': {
      activeAppJob: (appId: string) => state.active?.includes(appId) ? { id: 'j0', name: appId } : null,
      isAppQueueStopped: (error: unknown) => error instanceof Error && error.name === 'AppQueueStoppedError',
    },
    '@/lib/market/install-jobs': {
      readInstallRequest: async (body: { appId: string }, session: unknown) => {
        seen.sessions.push(session);
        return state.refuse?.at === 'read' ? { refusal: state.refuse } : { config: { ...body, admissionActorId: 'owner-1' } };
      },
      prepareInstall: async (config: { appId: string }) => state.refuse?.at === 'prepare'
        ? { refusal: state.refuse } : { manifest: {}, appName: config.appId.toUpperCase() },
      queueInstall: (config: { appId: string }, name: string, aiUser: unknown) => {
        seen.queued.push({ appId: config.appId, name, aiUser });
        return { job: { id: `job-${config.appId}` } };
      },
    },
    '@/lib/market/installed-apps': { getInstalledApp: async (appId: string) => state.installed?.includes(appId) ? { appId } : null },
    '@/lib/identity/store': { getUserById: async (id: string) => ({ id, username: 'anna', name: 'Anna' }) },
    '@/lib/identity/internal-api': { isIdentityUnavailable: () => false },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ setup_completed: true }) } },
    './app-picks': require('../src/lib/setup/app-picks'),
  });
  // Objects made inside the loaded module have that context's prototypes: compare them as plain data.
  const queuePickAsOwner = async (appId: string, owner: { id: string; username: string }): Promise<PickQueueResult> =>
    JSON.parse(JSON.stringify(await api.queuePickAsOwner(appId, owner)));
  return { queuePickAsOwner, seen, api };
}

test('a pick is queued as the owner: their YouEye ID account for AI Settings, no person for connections', async () => {
  const { queuePickAsOwner, seen } = queueModule({});
  assert.deepEqual(await queuePickAsOwner('immich', { id: 'owner-1', username: 'anna' }), { state: 'queued', jobId: 'job-immich', name: 'IMMICH' });
  assert.deepEqual(JSON.parse(JSON.stringify(seen.queued)), [{ appId: 'immich', name: 'IMMICH', aiUser: { id: 'owner-1', username: 'anna', name: 'Anna' } }]);
  const session = seen.sessions[0] as Record<string, unknown>;
  assert.equal(session.identityId, 'owner-1');
  assert.equal(session.authMethod, 'setup');
  assert.equal(session.isAdmin, true);
});

test('an installed, queued or refused pick is skipped with its reason, and nothing is queued for it', async () => {
  const owner = { id: 'owner-1', username: 'anna' };
  const installed = queueModule({ installed: ['wallabag'] });
  assert.deepEqual(await installed.queuePickAsOwner('wallabag', owner), { state: 'skipped', code: 'installed', reason: 'It is already installed' });
  const active = queueModule({ active: ['wallabag'] });
  assert.equal(((await active.queuePickAsOwner('wallabag', owner)) as { code: string }).code, 'queued');
  const tooNew = queueModule({ refuse: { at: 'prepare', status: 409, body: { code: 'requires-newer-youeye', error: 'This app needs YouEye ≥ 9.0' } } });
  assert.deepEqual(await tooNew.queuePickAsOwner('kavita', owner), { state: 'skipped', code: 'tooNew', reason: 'This app needs YouEye ≥ 9.0' });
  for (const each of [installed, active, tooNew]) assert.deepEqual(each.seen.queued, []);
});

test('a 5xx refusal is tried again, never skipped at once (past the wait it is skipped); a 423 (an open critical issue) is skipped', async (t) => {
  const owner = { id: 'owner-1', username: 'anna' };
  const busy = queueModule({ refuse: { at: 'read', status: 503, body: { error: 'The app queue is busy' } } });
  await assert.rejects(busy.queuePickAsOwner('immich', owner), (error: Error & { status?: number }) => error.name === 'PickBusyError' && error.status === 503);
  assert.deepEqual(busy.seen.queued, []);
  const held = queueModule({ refuse: { at: 'prepare', status: 423, body: { error: 'App install blocked while critical health issue is open: Disk' } } });
  assert.deepEqual(await held.queuePickAsOwner('immich', owner),
    { state: 'skipped', code: 'other', reason: 'App install blocked while critical health issue is open: Disk' });

  picksFile(t);
  await saveSetupAppPicks(['immich']);
  await assert.rejects(busy.api.confirmPicksAsOwner(owner, { waitMs: 0, atDeadline: 'fail' }),
    (error: Error & { status?: number; code?: string }) => error.status === 503 && error.code === 'not-answering');
  assert.equal((await readSetupAppPicks())?.confirmedAt, undefined, 'the hand-off leaves them for the next try');
  const result = JSON.parse(JSON.stringify(await busy.api.confirmPicksAsOwner(owner, { waitMs: 0 })));
  assert.deepEqual(result.picks.outcomes, [{ appId: 'immich', name: 'immich', state: 'skipped', code: 'other', reason: PICK_FAILED }],
    'Continue skips it past the wait');
});
