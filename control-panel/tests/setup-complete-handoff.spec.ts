/**
 * The setup-complete button works without a setup session: the hand-off then answers the dashboard address (whose
 * YouEye ID sign-in page asks) and creates no code; with the setup session and its CSRF token it answers a code.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ADDRESS_NOT_READY, SETUP_NOT_FINISHED, answerSetupHandoff, type SetupHandoffDeps } from '../src/lib/identity/setup-handoff';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const CONFIG = { externalUrl: 'https://id.box.example.test', dashboardUrl: 'https://home.box.example.test/' };

function deps(overrides: Partial<SetupHandoffDeps> = {}) {
  const calls = { csrf: 0, codes: [] as Array<[string, string]> };
  const base: SetupHandoffDeps = {
    setupOwnerId: async () => null,
    csrfValid: async () => { calls.csrf += 1; return true; },
    setupCompleted: async () => true,
    identityConfig: async () => CONFIG,
    createCode: async (ownerId, externalUrl) => { calls.codes.push([ownerId, externalUrl]); return 'one-time-code'; },
  };
  return { calls, deps: { ...base, ...overrides } };
}

test('no setup session: the dashboard address, no code, no CSRF check', async () => {
  const { calls, deps: d } = deps();
  assert.deepEqual(await answerSetupHandoff(d), { status: 200, body: { url: CONFIG.dashboardUrl } });
  assert.deepEqual(calls.codes, []);
  assert.equal(calls.csrf, 0);
});

test('setup session with a bad CSRF token: the dashboard address, no code', async () => {
  const { calls, deps: d } = deps({ setupOwnerId: async () => 'owner-1', csrfValid: async () => false });
  assert.deepEqual(await answerSetupHandoff(d), { status: 200, body: { url: CONFIG.dashboardUrl } });
  assert.deepEqual(calls.codes, []);
});

test('setup session with a good token: a one-time code for YouEye ID, as before', async () => {
  const { calls, deps: d } = deps({ setupOwnerId: async () => 'owner-1' });
  assert.deepEqual(await answerSetupHandoff(d),
    { status: 200, body: { action: 'https://id.box.example.test/identity/handoff', code: 'one-time-code' } });
  assert.deepEqual(calls.codes, [['owner-1', CONFIG.externalUrl]]);
});

test('setup not finished: 409 with or without a session, and no code', async () => {
  for (const owner of [null, 'owner-1']) {
    const { calls, deps: d } = deps({ setupCompleted: async () => false, setupOwnerId: async () => owner });
    assert.deepEqual(await answerSetupHandoff(d), { status: 409, body: { error: SETUP_NOT_FINISHED } });
    assert.deepEqual(calls.codes, []);
  }
});

test('an address that is not ready, or a code that cannot be made: 503, reported once', async () => {
  const errors: unknown[] = [];
  const notReady = deps({ identityConfig: async () => { throw new Error('Platform domain is not configured.'); } });
  assert.deepEqual(await answerSetupHandoff(notReady.deps, (e) => errors.push(e)),
    { status: 503, body: { error: ADDRESS_NOT_READY } });
  const noCode = deps({ setupOwnerId: async () => 'owner-1', createCode: async () => { throw new Error('psql failed'); } });
  assert.deepEqual(await answerSetupHandoff(noCode.deps, (e) => errors.push(e)),
    { status: 503, body: { error: ADDRESS_NOT_READY } });
  assert.equal(errors.length, 2);
});

test('the route and the page follow either answer', () => {
  const route = readFileSync(join(root, 'src/app/api/appliance/handoff/route.ts'), 'utf8');
  const page = readFileSync(join(root, 'src/app/setup-complete/page.tsx'), 'utf8');
  assert.match(route, /answerSetupHandoff/);
  assert.match(route, /isLocalSetupHost/);
  assert.doesNotMatch(route, /status: 401|status: 403/);
  // The page asks without a token too, and goes to the address it is given.
  assert.doesNotMatch(page, /if \(!csrfToken\) throw/);
  assert.match(page, /window\.location\.assign\(body\.url\)/);
  assert.match(page, /form\.submit\(\)/);
});
