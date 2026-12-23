import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { AppFormatError } from '../src/lib/market/app-format/parse';
import {
  bypassablePath, gateBypassRules, isGateBypassList, isGateBypassPattern, matchGateBypass, type GateBypassEntry,
} from '../src/lib/admission/gate-bypass';
import { checkForwardAuth, type ForwardAuthDeps } from '../src/lib/identity/forward-auth';
import { createForwardAuthCaches } from '../src/lib/identity/forward-auth-cache';
import {
  defaultAccessMode, defaultOnlyUsers, gateApp, gateBypassMethodsLabel, gateOnlyMessageKey, gateOnlyReason,
  installAccessFields, installSwitchLocked, installYouEyeSignIn, recordedGateBypass, youeyeSignInOn,
} from '../src/lib/market/public-access';
import { installWantsPublicAccess, publicDefaultNotTaken } from '../src/lib/market/engine';
import { installAccessMode } from '../src/lib/market/app-reach';
import { OFFICIAL_MARKET_SOURCE_ID } from '../src/lib/market/source';
import { FIELDS_SINCE, VARIABLES_SINCE } from '../src/lib/market/app-format/since';
import { appFixture } from './fixtures/app-format';

const root = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');

function rejects(run: () => unknown, pattern: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppFormatError, `expected AppFormatError, got ${String(error)}`);
    assert.match(error.message, pattern);
    return true;
  });
}

const API = { paths: ['/api/*'], methods: ['GET', 'POST', 'PUT', 'DELETE'], why: 'Sonarr checks its API key on every /api request' };
// How the app turns its own login off with the switch (every manifest with the list says so).
const SWITCH = { env: { AUTH_METHOD: '${access.youeye_sign_in}' } };
/** A manifest with the list (and the switch). */
const bypassing = (changes: Record<string, unknown> = {}) => appFixture({ ...SWITCH, gate_bypass: [API], ...changes });
/** The *arrs today: their own login, public from a market, and the list for YouEye sign-in only. */
const ownLogin = { public_access: true, secrets: { api_key: { kind: 'key' } },
  credentials: [{ label: 'Admin', username: 'admin', password: 'api_key' }] };

// ─── The manifest's list ─────────────────────────────────

test('gate_bypass compiles into the model; a manifest without it has none', () => {
  const app = appFixture({ ...SWITCH, gate_bypass: [API, { paths: ['/feed'], methods: ['GET'], why: 'The feed needs its key' }] });
  assert.deepEqual(app.gateBypass, [
    { paths: ['/api/*'], methods: ['GET', 'POST', 'PUT', 'DELETE'], why: 'Sonarr checks its API key on every /api request' },
    { paths: ['/feed'], methods: ['GET'], why: 'The feed needs its key' },
  ]);
  assert.equal('gateBypass' in appFixture({ internet: true }), false);
  // Newer than 0.6.3: an app that uses them says requires.youeye (the Market generator checks it).
  assert.deepEqual(FIELDS_SINCE.find((row) => row.field === 'gate_bypass'), { document: 'app', field: 'gate_bypass', since: '0.9.0' });
  assert.deepEqual(VARIABLES_SINCE.find((row) => row.variable === 'access.youeye_sign_in'), { variable: 'access.youeye_sign_in', since: '0.9.0' });
});

test('the switch variable: needed with the list, only with it, only where the switch renders again', () => {
  rejects(() => appFixture({ gate_bypass: [API] }), /gate_bypass: the app turns its own login off with \$\{access\.youeye_sign_in\}/);
  rejects(() => appFixture({ ...SWITCH }), /access\.youeye_sign_in\} needs `gate_bypass:`/);
  // env, command and file templates (what the switch renders again); never a setup file or another field.
  assert.ok(bypassing({ env: undefined, files: [{ path: '/config/auth', template: 'on=${access.youeye_sign_in}\n' }] }));
  assert.ok(bypassing({ env: undefined, command: ['run', '--youeye=${access.youeye_sign_in}'] }));
  rejects(() => bypassing({ health: '/${access.youeye_sign_in}' }), /works only in env, command and files\[\]\.template/);
  rejects(() => bypassing({ jobs: [{ name: 'tidy', image: `docker.io/library/busybox@sha256:${'a'.repeat(64)}`, when: ['update'], env: { AUTH: '${access.youeye_sign_in}' } }] }), /not a job's/);
  rejects(() => appFixture({ ...SWITCH, gate_bypass: [API] }, {
    'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps: [{ wait: { http: '/${access.youeye_sign_in}' } }] },
  }), /access\.youeye_sign_in\} is not available in setup files/);
});

test('gate_bypass is refused with a YouEye ID login, without the gate, on the home network, with its web page on a box port, or without a web page', () => {
  rejects(() => bypassing({ sso: { callback: '/login', env: { OIDC_CLIENT_ID: '${sso.client_id}' } } }), /gate_bypass.*sso/);
  rejects(() => bypassing({ forward_auth: false }), /gate_bypass.*forward_auth/);
  rejects(() => bypassing({ lan: { reason: 'x' } }), /gate_bypass.*home network/);
  // Its web port on the box's address would skip the gate; other ports (a torrent port) are fine.
  rejects(() => bypassing({ port: 8080, ports: [{ name: 'web', container: 8080, host: 18080, protocol: 'tcp' }] }), /web port cannot also be a port on the box/);
  assert.ok(bypassing({ port: 8080, ports: [{ name: 'peers', container: 6881, host: 6881, protocol: 'both' }] }));
  rejects(() => bypassing({ port: undefined, health: { tcp: 9000 },
    ports: [{ name: 'api', container: 9000, host: 19000, protocol: 'tcp' }] }), /gate_bypass needs a web page/);
  // Its own login for the switch off: credentials and the public default stay.
  const app = bypassing(ownLogin);
  assert.equal(app.publicAccess, true);
  assert.equal(app.credentials?.length, 1);
});

test('gate_bypass paths: absolute, plain, * only as the whole last segment, never the whole app; why is required', () => {
  for (const path of ['/', '/*', 'api/*', '/api*', '/a*/b', '/*/api', '/api/../x', '/api/./x', '//api', '/api/',
    '/api%2fv3', '/api;x', '/api\\x', '/api x', `/${'a'.repeat(200)}`]) {
    rejects(() => bypassing({ gate_bypass: [{ ...API, paths: [path] }] }), /gate_bypass/);
  }
  rejects(() => bypassing({ gate_bypass: [{ paths: ['/api/*'], methods: ['GET'] }] }), /gate_bypass/);
  rejects(() => bypassing({ gate_bypass: [{ ...API, why: '  ' }] }), /gate_bypass/);
  rejects(() => bypassing({ gate_bypass: [{ ...API, methods: [] }] }), /gate_bypass/);
  rejects(() => bypassing({ gate_bypass: [{ ...API, methods: ['GET', 'GET'] }] }), /method is listed twice/);
  rejects(() => bypassing({ gate_bypass: [{ ...API, methods: ['TRACE'] }] }), /gate_bypass/);
  rejects(() => bypassing({ gate_bypass: [{ ...API, extra: 1 }] }), /gate_bypass/);
  rejects(() => bypassing({ gate_bypass: [] }), /gate_bypass/);
  rejects(() => bypassing({ gate_bypass: [API, { ...API, why: 'again' }] }), /listed twice/);
  // At most 16 paths in all.
  const many = Array.from({ length: 17 }, (_, i) => `/p${i}`);
  rejects(() => bypassing({ gate_bypass: [{ ...API, paths: many }] }), /at most 16 paths/);
  assert.equal(bypassing({ gate_bypass: [{ ...API, paths: many.slice(0, 16) }] }).gateBypass?.[0].paths.length, 16);
  for (const ok of ['/api/*', '/api', '/1/api', '/api/v1/indexer/newznab', "/a-b_c.d~e!$&'()+,=:@/*"]) {
    assert.ok(isGateBypassPattern(ok), ok);
  }
});

test('gate_bypass paths: {int} is one whole segment of digits, once, with a fixed segment after it', () => {
  for (const ok of ['/{int}/api', '/{int}/download', '/api/v1/indexer/{int}/newznab', '/{int}/api/*']) {
    assert.ok(isGateBypassPattern(ok), ok);
    assert.ok(bypassing({ gate_bypass: [{ ...API, paths: [ok] }] }), ok);
  }
  for (const refused of ['/{int}', '/{int}/*', '/api/{int}', '/x{int}/api', '/{int}x/api', '/{int}/{int}/api',
    '/{int}/api/{int}/x', '/{INT}/api', '/{id}/api', '/{int/api', '/int}/api', '/{}/api']) {
    assert.equal(isGateBypassPattern(refused), false, refused);
    rejects(() => bypassing({ gate_bypass: [{ ...API, paths: [refused] }] }),
      /may hold "\{int\}" \(one segment of digits\) once, as a whole segment, with a fixed segment after it/);
  }
  // Prowlarr's list: its API and its per-indexer feeds and grabs.
  const prowlarr = bypassing({ gate_bypass: [
    { paths: ['/api/v1/*'], methods: ['GET', 'POST', 'PUT', 'DELETE'], why: 'Prowlarr checks its API key on every /api request' },
    { paths: ['/{int}/api', '/{int}/download'], methods: ['GET'], why: 'Prowlarr checks its API key on its indexer feeds' },
  ] });
  assert.deepEqual(prowlarr.gateBypass?.[1].paths, ['/{int}/api', '/{int}/download']);
  assert.ok(isGateBypassList(prowlarr.gateBypass));
});

test('the install record\'s list: well formed or refused', () => {
  assert.ok(isGateBypassList([API]));
  assert.ok(isGateBypassList([]));
  assert.equal(isGateBypassList(undefined), false);
  assert.equal(isGateBypassList([{ ...API, paths: ['/'] }]), false);
  assert.equal(isGateBypassList([{ ...API, methods: ['TRACE'] }]), false);
  assert.equal(isGateBypassList([{ ...API, why: '' }]), false);
  assert.equal(isGateBypassList([{ ...API, paths: Array.from({ length: 17 }, (_, i) => `/p${i}`) }]), false);
});

// ─── Matching ────────────────────────────────────────────

const rules = gateBypassRules([API as GateBypassEntry, { paths: ['/feed'], methods: ['GET'], why: 'x' }]);
const passes = (method: string, raw: string) => {
  const normalized = new URL(raw, 'https://admission.invalid').pathname;
  const plain = bypassablePath(raw, normalized);
  return plain !== null && matchGateBypass(rules, method, plain);
};

test('a bypass matches whole segments, case-sensitive, its methods only', () => {
  assert.deepEqual(rules, [
    { path: '/api', prefix: true, methods: ['GET', 'POST', 'PUT', 'DELETE'] },
    { path: '/feed', prefix: false, methods: ['GET'] },
  ]);
  assert.ok(passes('GET', '/api/v3/series'));
  assert.ok(passes('POST', '/api/v3/command'));
  assert.ok(passes('GET', '/api'));
  assert.ok(passes('GET', '/feed'));
  assert.ok(passes('GET', '/api/v3/series%20name'), 'an ordinary escape stays inside the segment');
  assert.equal(passes('PATCH', '/api/v3/series'), false, 'a method the entry does not list');
  assert.equal(passes('POST', '/feed'), false);
  assert.equal(passes('GET', '/feed/more'), false, 'an exact path is not a prefix');
  assert.equal(passes('GET', '/apis/v3'), false, 'whole segments only');
  assert.equal(passes('GET', '/API/v3'), false, 'case-sensitive');
  assert.equal(passes('GET', '/initialize.js'), false);
  assert.equal(passes('GET', '/'), false);
});

test('{int} matches one segment of 1 to 18 digits, nothing else', () => {
  const feeds = gateBypassRules([{ paths: ['/{int}/api', '/{int}/download', '/x/{int}/y/*'], methods: ['GET'], why: 'x' }]);
  assert.deepEqual(feeds[0], { path: '/{int}/api', prefix: false, methods: ['GET'] });
  const feed = (method: string, raw: string) => {
    const plain = bypassablePath(raw, new URL(raw, 'https://admission.invalid').pathname);
    return plain !== null && matchGateBypass(feeds, method, plain);
  };
  for (const raw of ['/1/api', '/42/api', '/007/download', `/${'9'.repeat(18)}/api`, '/x/5/y', '/x/5/y/z/w']) {
    assert.ok(feed('GET', raw), raw);
  }
  for (const raw of ['/api/api', '/1a/api', '/-1/api', '/+1/api', '/1.0/api', '/1/api/x', '/1/api/', '/1', '/', '/api',
    `/${'9'.repeat(19)}/api`, '/%31/api', '/{int}/api', '/%7Bint%7D/api', '//api', '/1//api', '/1/API', '/1/apis',
    '/1/download/x', '/x/a/y', '/x/5', '/1/../1/api', '/1/./api']) {
    assert.equal(feed('GET', raw), false, raw);
  }
  assert.equal(feed('POST', '/1/api'), false, 'a method the entry does not list');
});

test('a path that means another path once resolved or decoded keeps the gate', () => {
  for (const raw of ['/api/../initialize.js', '/api/%2e%2e/initialize.js', '/api/.%2e/initialize.js', '/api/./v3',
    '/api%2fv3', '/api/v3%2F..%2Finitialize.js', '/api\\..\\initialize.js', '/api/..%5cinitialize.js', '/api//v3',
    '/api/v3;/../../initialize.js', '/api/%252e%252e/x', '/api/%00', '/api/v3%0a', '/api/v3\t']) {
    assert.equal(passes('GET', raw), false, raw);
  }
  assert.equal(bypassablePath('api/v3', 'api/v3'), null);
  assert.equal(bypassablePath('/api/v3', '/api/v3'), '/api/v3');
});

// ─── Forward auth ────────────────────────────────────────

const installationId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const policy = (changes: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const, appId: 'sonarr', installationId, ownerId: userId, mode: 'owner' as never,
  userIds: [], groupIds: [], revision: 3, state: 'ready' as never, publicAccess: false, createdAt: '', updatedAt: '',
  ...changes,
});

function deps(routePolicy = policy(), gateBypass = rules): ForwardAuthDeps & { sessions: string[] } {
  const sessions: string[] = [];
  return {
    sessions,
    hostRoutes: async (host) => host === 'sonarr.box.test' ? [{ pathPrefix: '/', policy: routePolicy as never, gateBypass }] : [],
    machineCallbacks: async () => [],
    publicAccessApplied: async () => true,
    identify: async (token) => {
      sessions.push(token);
      return token === 'valid' ? { userId, headers: { 'X-YouEye-Uid': userId } } : null;
    },
    evaluate: async () => ({ allowed: true, reason: 'allowed', installationId, revision: 3 }) as never,
  };
}

const forward = (box: ForwardAuthDeps, raw: string, extra: { method?: string; sessionToken?: string | null } = {}) => {
  const [rawPath] = raw.split('?', 1);
  return checkForwardAuth({ host: 'sonarr.box.test', path: new URL(raw, 'https://admission.invalid').pathname, rawPath,
    method: extra.method ?? 'GET', sessionToken: extra.sessionToken ?? null }, box, createForwardAuthCaches());
};

test('forward auth passes the listed API paths without a session or identity headers; every other path signs in', async () => {
  const box = deps();
  assert.deepEqual(await forward(box, '/api/v3/series'), { kind: 'pass' });
  assert.deepEqual(await forward(box, '/api/v3/system/status?apikey=abc'), { kind: 'pass' });
  // A signed-in person on a bypassed path still passes without identity headers (Caddy removes any the client sent).
  assert.deepEqual(await forward(box, '/api/v3/series', { sessionToken: 'valid' }), { kind: 'pass' });
  assert.deepEqual(box.sessions, [], 'a bypassed path never reads the session');
  for (const raw of ['/api/../initialize.js', '/API/v3', '/api%2fv3', '/initialize.js', '/']) {
    assert.deepEqual(await forward(box, raw), { kind: 'login' }, raw);
  }
  assert.deepEqual(await forward(box, '/initialize.js', { sessionToken: 'valid' }), { kind: 'allow', headers: { 'X-YouEye-Uid': userId } });
  assert.deepEqual(await forward(box, '/api/v3/series', { method: 'PATCH' }), { kind: 'login' });
});

test('forward auth passes Prowlarr\'s numbered feeds and grabs; the app\'s pages stay behind sign-in', async () => {
  const box = deps(policy(), gateBypassRules([
    { paths: ['/api/v1/*'], methods: ['GET', 'POST'], why: 'x' },
    { paths: ['/{int}/api', '/{int}/download'], methods: ['GET'], why: 'y' },
  ]));
  assert.deepEqual(await forward(box, '/3/download?apikey=abc&link=xyz&file=Some.Release'), { kind: 'pass' });
  assert.deepEqual(await forward(box, '/12/api?t=caps&apikey=abc'), { kind: 'pass' });
  assert.deepEqual(await forward(box, '/api/v1/indexer?apikey=abc'), { kind: 'pass' });
  for (const raw of ['/3', '/', '/3/api/x', '/x/api', '/3/download/', '/login', '/3/../initialize.js']) {
    assert.deepEqual(await forward(box, raw), { kind: 'login' }, raw);
  }
  assert.deepEqual(await forward(box, '/3/api', { method: 'POST' }), { kind: 'login' });
  assert.deepEqual(box.sessions, []);
});

test('forward auth: no bypass without the raw path, for an app not ready, or with no list', async () => {
  assert.deepEqual(await checkForwardAuth({ host: 'sonarr.box.test', path: '/api/v3/series', method: 'GET' }, deps(),
    createForwardAuthCaches()), { kind: 'login' });
  assert.deepEqual(await forward(deps(policy({ state: 'pending' })), '/api/v3/series'), { kind: 'login' });
  assert.deepEqual(await forward(deps(policy(), []), '/api/v3/series'), { kind: 'login' });
  assert.deepEqual(await checkForwardAuth({ host: 'other.box.test', path: '/api/v3', rawPath: '/api/v3', method: 'GET' },
    deps(), createForwardAuthCaches()), { kind: 'unknown_route' });
});

test('the forward-auth route hands the raw path over, and Caddy strips identity headers on every pass', () => {
  const route = readFileSync(path.join(root, 'src/app/forward-auth/caddy/route.ts'), 'utf8');
  assert.match(route, /const rawPath = uri\.split\('\?', 1\)\[0\]/);
  assert.match(route, /host, path, rawPath,/);
  // buildForwardAuthHandler deletes each copied header before it sets it from a 2xx answer: a pass (204, no headers)
  // leaves none of the client's (caddy-forward-auth-upgrade.spec.ts covers the handler itself).
  const caddy = readFileSync(path.join(root, 'src/lib/caddy/client.ts'), 'utf8');
  assert.match(caddy, /Delete the header \(prevent client spoofing\)/);
});

// ─── Gate and access ─────────────────────────────────────

test('the owner\'s choice: YouEye sign-in only (on by default) locks the gate; off is the app\'s own login as before', () => {
  const app = bypassing(ownLogin);
  // On: locked on. Off: its own login and its public default, from a market.
  assert.equal(gateOnlyReason(app, true, true), 'youeye-sign-in');
  assert.equal(gateOnlyReason(app, true, false), null);
  assert.equal(gateOnlyReason(app, true), null, 'off unless the caller says on');
  assert.equal(gateOnlyReason(bypassing(), true, false), 'no-sign-in', 'off, without a login of its own, it stays gated');
  const market = { sourceId: OFFICIAL_MARKET_SOURCE_ID };
  assert.equal(installWantsPublicAccess(app, { ...market, youeyeSignIn: true, publicAccess: true }), false);
  assert.equal(installWantsPublicAccess(app, { ...market, youeyeSignIn: false }), true);
  // The install's choice: on unless the request says off, and only for a list from a market.
  assert.equal(installYouEyeSignIn(app, true, {}), true);
  assert.equal(installYouEyeSignIn(app, true, { youeyeSignIn: false }), false);
  assert.equal(installYouEyeSignIn(app, false, {}), false, 'an app added by URL keeps its own login');
  assert.equal(installYouEyeSignIn(appFixture(ownLogin), true, { youeyeSignIn: true }), false);
  // With it on, a new install starts "Only me": everyone let in is the app's administrator.
  assert.equal(installAccessMode(app, { youeyeSignIn: true }), 'owner');
  assert.equal(installAccessMode(app, { youeyeSignIn: true, accessMode: 'all_users' }), 'all_users');
  assert.equal(installAccessMode(app, { youeyeSignIn: false }), 'all_users');
  // The record: on while it has the list and the switch is not off (a record from before the switch is on).
  assert.equal(youeyeSignInOn({ gateBypass: [API as GateBypassEntry] }), true);
  assert.equal(youeyeSignInOn({ gateBypass: [API as GateBypassEntry], youeyeSignIn: false }), false);
  assert.equal(youeyeSignInOn({ youeyeSignIn: true }), false);
  assert.equal(youeyeSignInOn(null), false);
  assert.equal(gateOnlyMessageKey('youeye-sign-in'), 'install.onlyUsersLockedYouEye');
  assert.equal(gateOnlyMessageKey('login-header'), 'install.onlyUsersLockedHeader');
  assert.equal(gateOnlyMessageKey('no-sign-in'), 'install.onlyUsersLockedNoSignIn');
});

test('the install dialog: the switch on by default locks "Only users" and starts "Only me"; off is the app as before', () => {
  const offered = { gateOnly: undefined, youeyeSignIn: true as const, publicAccess: true as const, defaultAccess: undefined,
    supportsSSO: false, integrations: [] };
  const on = gateApp(offered, true);
  assert.equal(on.gateOnly, 'youeye-sign-in');
  assert.equal(gateApp(offered, false).gateOnly, undefined);
  assert.equal(gateApp({ gateOnly: undefined }, true).gateOnly, undefined, 'only an app that offers it');
  assert.equal(defaultOnlyUsers(on), true);
  assert.equal(defaultOnlyUsers(gateApp(offered, false)), false, 'off: public, as the app was');
  // On: locked, also over a kept open policy (the install closes it).
  assert.equal(defaultOnlyUsers(on, { publicAccess: true }), true);
  assert.equal(installSwitchLocked(on, { publicAccess: true }), true);
  assert.deepEqual(installAccessFields(on, { onlyUsers: false, youEyeSignIn: false, existing: { publicAccess: true } }),
    { publicAccess: false, protectWithAccountLogin: true });
  assert.equal(installSwitchLocked(gateApp(offered, false)), false);
  assert.equal(defaultAccessMode(offered, true), 'owner');
  assert.equal(defaultAccessMode(offered, false), 'all_users');
  assert.equal(defaultAccessMode({ ...offered, defaultAccess: 'owner' }, false), 'owner');
  // Another gate-only app keeps the old rule: a kept open policy may stay open.
  assert.equal(installSwitchLocked({ gateOnly: 'no-sign-in' }, { publicAccess: true }), false);
  const dialog = readFileSync(path.join(root, 'src/components/market/install-dialog.tsx'), 'utf8');
  assert.match(dialog, /\.\.\.\(app\.youeyeSignIn \? \{ youeyeSignIn: youeyeSignInOnly \} : \{\}\)/);
  assert.match(dialog, /installAccessFields\(gateApp\(app, youeyeSignInOnly\)/);
  // A reinstall's kept policy cannot show an open gate while YouEye sign-in is on.
  assert.match(dialog, /setOnlyUsers\(defaultOnlyUsers\(gateApp\(app, youeyeSignInOnly\), existingAccess\)\)/);
  assert.match(dialog, /install\.youeyeSignInAdmins/);
});

test('the install records the list only from a market; an app added by URL or from a file gets none', () => {
  const app = bypassing();
  assert.deepEqual(recordedGateBypass(app, true), [API]);
  assert.equal(recordedGateBypass(app, false), undefined);
  assert.equal(recordedGateBypass(appFixture({ internet: true }), true), undefined);
  assert.equal(gateBypassMethodsLabel(['GET', 'POST']), 'GET, POST');
  assert.equal(gateBypassMethodsLabel(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']), null);
});

test('Access settings and the install dialog say why, in every language', () => {
  for (const lang of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(path.join(root, `messages/${lang}.json`), 'utf8'));
    const install = messages.marketStore.install;
    assert.match(install.onlyUsersLockedYouEye, /\{app\}.*\{site\}/, lang);
    assert.match(install.youeyeSignIn, /\{site\}/, lang);
    for (const key of ['youeyeSignInOn', 'youeyeSignInOff', 'youeyeSignInAdmins']) assert.match(install[key], /\{app\}/, `${lang} ${key}`);
    for (const key of ['bypassTitle', 'bypassHint', 'bypassAllMethods', 'youeyeSignInSwitching', 'youeyeSignInFailed']) {
      assert.ok(messages.settingsApps.access[key], `${lang} ${key}`);
    }
    assert.match(messages.settingsApps.access.bypassHint, /\{app\}/, lang);
    assert.match(messages.settingsApps.access.youeyeSignInFailed, /\{error\}/, lang);
  }
  const settings = readFileSync(path.join(root, 'src/components/market/app-access-settings.tsx'), 'utf8');
  assert.match(settings, /data\.youeyeSignInOnly\?\.on && \(data\.gateBypass/);
  assert.match(settings, /gateOnlyMessageKey\(data\.gateOnly\)/);
  assert.match(settings, /action: 'youeye_sign_in', on/);
  // A switch that failed half way shows what the box has now.
  assert.match(settings, /change\.failed\(\{ key: 'signIn'[^]*?\}\);\s*await readAgain\(\);/);
  assert.match(settings, /const readAgain = \(\) => \{[^]*?load\(\)\.then\(current => \{\s*if \(!read\.counts\(\)\) return;[^]*?take\(current\)/);
});

test('${access.youeye_sign_in} and ${app.network_cidr} render: the app\'s login follows the switch, trusting YouEye\'s proxy', async () => {
  const { resolveVariables } = await import('../src/lib/market/variables');
  // qBittorrent-style: its own login off for the network YouEye's proxy comes from while the switch is on.
  const app = bypassing({ env: undefined, gate_bypass: [{ paths: ['/api/v2/*'], methods: ['GET', 'POST'], why: 'qBittorrent asks for its own sign-in on its API' }],
    files: [{ path: '/config/qBittorrent.conf', template: 'WebUI\\AuthSubnetWhitelistEnabled=${access.youeye_sign_in}\nWebUI\\AuthSubnetWhitelist=${app.network_cidr}\n' }],
  });
  const template = app.configFiles?.[0]?.template ?? '';
  for (const on of ['true', 'false'] as const) {
    assert.equal(resolveVariables(template, { app: { network_cidr: '10.76.0.32/27' }, access: { youeye_sign_in: on } } as never),
      `WebUI\\AuthSubnetWhitelistEnabled=${on}\nWebUI\\AuthSubnetWhitelist=10.76.0.32/27\n`);
  }
  // The context: the caller's choice, else the record's (platform-env.ts).
  const env = readFileSync(path.join(root, 'src/lib/market/platform-env.ts'), 'utf8');
  assert.match(env, /if \(manifest\.gateBypass\?\.length\) \{\n    let on = config\.youeyeSignIn;/);
  assert.match(env, /on = youeyeSignInOn\(await readInstallMetadata\(config\.appId\)\)/);
});

test('an app added by URL or from a file that a market would open says why it stays closed', () => {
  const open = appFixture(ownLogin);
  for (const sourceId of ['direct:https://apps.example.test/a/youeye-app.yaml', 'file:sha256-abc']) {
    assert.equal(installWantsPublicAccess(open, { sourceId }), false, sourceId);
    assert.equal(publicDefaultNotTaken(open, { sourceId }), true, sourceId);
    // A choice was made: nothing to explain.
    assert.equal(publicDefaultNotTaken(open, { sourceId, publicAccess: false }), false);
    assert.equal(publicDefaultNotTaken(open, { sourceId, publicAccess: true }), false);
  }
  // From a market the default applies; an app without public_access, or one the gate must keep, has no default to miss.
  assert.equal(publicDefaultNotTaken(open, { sourceId: OFFICIAL_MARKET_SOURCE_ID }), false);
  assert.equal(publicDefaultNotTaken(open, { sourceId: 'custom-1' }), false);
  assert.equal(publicDefaultNotTaken(appFixture({ ...ownLogin, public_access: false }), { sourceId: 'file:x' }), false);
  assert.equal(publicDefaultNotTaken(appFixture({ ...ownLogin, env: { ND_EXTAUTH_USERHEADER: 'X-YouEye-Username' } }), { sourceId: 'file:x' }), false);
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  assert.match(engine, /Public access is off: an app added by URL or from a file doesn\\'t take/);
});
