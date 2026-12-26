import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { NextRequest, NextResponse } from 'next/server';
import { checkForwardAuth } from '../src/lib/identity/forward-auth';
import { clearForwardAuthCaches, dropPendingForwardAuthDecisions } from '../src/lib/identity/forward-auth-cache';

// Access withdrawn: a person signed in to an app keeps its page open in their browser, and the owner takes the
// access away. The kept session is refused at the app's address: the gate (Caddy's forward auth) answers a page that
// says why for the browser and JSON for the app's own requests; the app's own session check refuses it
// (admission-native-session.test.ts), and YouEye ID answers a new sign-in with access_denied and no code.
const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const installationId = '11111111-1111-4111-8111-111111111111';
const ownerId = '22222222-2222-4222-8222-222222222222';
const personId = '33333333-3333-4333-8333-333333333333';
const policy = {
  schemaVersion: 1, appId: 'notes', installationId, ownerId, mode: 'all_users', userIds: [], groupIds: [],
  revision: 3, state: 'ready', publicAccess: false, createdAt: '', updatedAt: '',
};

interface RouteState { allowed: boolean; reason: string; publicAccess?: boolean; applied?: boolean; off?: boolean; lookupFails?: boolean; databaseDown?: boolean }
function loadRoute(state: RouteState) {
  const pages: Array<Record<string, unknown>> = [];
  const code = ts.transpileModule(readFileSync(path.join(root, 'src/app/forward-auth/caddy/route.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { GET?: (request: NextRequest) => Promise<Response> } = {};
  vm.runInNewContext(code, {
    exports, URL, console: { warn() {}, error() {} },
    require: (name: string) => {
      if (name === 'next/server') return { NextResponse };
      if (name === '@/lib/identity/config') return { getIdentityConfig: async () => ({
        externalUrl: 'https://id.box.test', dashboardUrl: 'https://box.test/' }) };
      if (name === '@/lib/identity/http') return { userinfo: () => ({ preferred_username: 'person', groups: [], email: '', name: '', sub: personId }) };
      if (name === '@/lib/identity/tokens') return { SESSION_COOKIE: 'ye-id-session',
        lookUpIdentityToken: async (token: string) => {
          if (state.lookupFails) throw new Error('Platform database command failed');
          return token === 'kept' ? { id: personId } : null;
        } };
      if (name === '@/lib/admission/store') return {
        listAdmissionHostRoutes: async (host: string) => {
          if (state.databaseDown) throw new Error('Platform database command failed');
          return host === 'notes.box.test' ? [{ pathPrefix: '/', policy: { ...policy, publicAccess: state.publicAccess === true, state: state.off ? 'pending' : 'ready' } }] : [];
        },
        evaluateAppAdmission: async () => ({ allowed: state.allowed, reason: state.reason, installationId, revision: 3 }),
      };
      if (name === '@/lib/admission/lookups') return { machineCallbacks: async () => [] };
      if (name === '@/lib/admission/projection') return { admissionReconciliationState: async () => state.applied === false ? 'pending' : 'applied' };
      if (name === '@/lib/identity/forward-auth') return { checkForwardAuth };
      if (name === '@/lib/identity/error-page') return { renderIdentityErrorPage: async (opts: Record<string, unknown>) => {
        pages.push(opts);
        return new NextResponse(`<html>${String(opts.code)}</html>`, { status: Number(opts.status),
          headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      } };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  return { GET: exports.GET!, pages };
}

const ask = (GET: (request: NextRequest) => Promise<Response>, opts: { accept?: string; method?: string; uri?: string; cookie?: string | null } = {}) =>
  GET(new NextRequest('http://identity/forward-auth/caddy', { headers: {
    'x-forwarded-host': 'notes.box.test', 'x-forwarded-uri': opts.uri ?? '/notes?folder=1', 'x-forwarded-proto': 'https',
    'x-forwarded-method': opts.method ?? 'GET',
    ...(opts.cookie === null ? {} : { cookie: `ye-id-session=${opts.cookie ?? 'kept'}` }),
    ...(opts.accept ? { accept: opts.accept } : {}),
  } }));

const HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
/** `503` with a time to come back for a page load (a page that opens the app by itself) and for the app's own requests (JSON). */
async function assertWaits(GET: (request: NextRequest) => Promise<Response>, pages: Array<Record<string, unknown>>, cookie?: string | null, expected = { code: 'app_starting', reloadSeconds: 5 }) {
  const before = pages.length;
  const page = await ask(GET, { accept: HTML, cookie });
  const api = await ask(GET, { accept: 'application/json', cookie });
  for (const answer of [page, api]) {
    assert.equal(answer.status, 503);
    assert.equal(answer.headers.get('retry-after'), String(expected.reloadSeconds));
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    assert.equal(answer.headers.get('location'), null);
  }
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(pages.length, before + 1);
  const { code, reloadSeconds, retryUrl } = pages.at(-1)!;
  assert.deepEqual({ code, reloadSeconds, retryUrl }, { ...expected, retryUrl: 'https://notes.box.test/notes?folder=1' });
  assert.deepEqual(await api.json(), { error: 'app_policy_pending' });
}

test('the minute after an update: an app asks to wait and never to sign in, and nothing opens earlier', async () => {
  clearForwardAuthCaches();
  const state: RouteState = { allowed: true, reason: 'allowed', publicAccess: true, applied: false };
  const { GET, pages } = loadRoute(state);
  // Open to everyone, its access not in force yet: without a session, and with one that ended.
  await assertWaits(GET, pages, null);
  await assertWaits(GET, pages, 'ended');
  // In force: open at once for everybody.
  state.applied = true;
  dropPendingForwardAuthDecisions();
  assert.equal((await ask(GET, { cookie: null })).status, 204);

  // Signed in, and the session can't be looked up: wait, for a gated app too.
  Object.assign(state, { publicAccess: false, lookupFails: true });
  clearForwardAuthCaches();
  await assertWaits(GET, pages);
  state.lookupFails = false;
  assert.equal((await ask(GET, { accept: HTML })).status, 204, 'the failed lookup was not kept');
  // Without a session a gated app asks to sign in, as always.
  const login = await ask(GET, { accept: HTML, cookie: null });
  assert.equal(login.status, 307);
  assert.match(login.headers.get('location') ?? '', /^https:\/\/id\.box\.test\/identity\/login\?return_to=/);

  // The database is away altogether: nothing opens, and it is still "wait".
  state.databaseDown = true;
  clearForwardAuthCaches();
  await assertWaits(GET, pages);
  await assertWaits(GET, pages, null);
  clearForwardAuthCaches();
});

test('an app that is turned off says so, and not that YouEye is starting', async () => {
  const state: RouteState = { allowed: false, reason: 'policy_pending', off: true };
  const { GET, pages } = loadRoute(state);
  const isOff = { code: 'app_off', reloadSeconds: 30 };
  clearForwardAuthCaches();
  await assertWaits(GET, pages, 'kept', isOff);
  assert.equal(pages.at(-1)!.userId, personId, 'in the person\'s language');
  assert.equal((await ask(GET, { accept: HTML, cookie: null })).status, 307, 'without a session a gated app asks to sign in, as always');
  // Open to everyone, whether its access was in force before it was turned off or not.
  for (const applied of [true, false]) {
    Object.assign(state, { publicAccess: true, applied });
    clearForwardAuthCaches();
    await assertWaits(GET, pages, null, isOff);
    await assertWaits(GET, pages, 'ended', isOff);
    await assertWaits(GET, pages, 'kept', isOff);
  }
  // Somebody the app was never for is told that, off or not.
  Object.assign(state, { publicAccess: false, reason: 'inactive_user' });
  clearForwardAuthCaches();
  assert.equal((await ask(GET, { accept: HTML })).status, 403);
  // Turned on again, not acknowledged yet: that is the wait of a start.
  Object.assign(state, { off: false, reason: 'policy_pending' });
  clearForwardAuthCaches();
  await assertWaits(GET, pages);
  clearForwardAuthCaches();
});

test('access withdrawn: the kept session is refused at the app address, with a page for the browser', async () => {
  clearForwardAuthCaches();
  const state = { allowed: true, reason: 'allowed' };
  const { GET, pages } = loadRoute(state);
  const html = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  assert.equal((await ask(GET, { accept: html })).status, 204, 'the person opens the app');

  // The owner takes the access away: the policy change clears the caches (admission store), the next request is refused.
  state.allowed = false;
  state.reason = 'not_granted';
  clearForwardAuthCaches();
  const page = await ask(GET, { accept: html });
  assert.equal(page.status, 403);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(pages.length, 1);
  assert.deepEqual({ ...pages[0] }, { code: 'app_access_denied', status: 403, homeUrl: 'https://box.test/',
    retryUrl: 'https://notes.box.test/notes?folder=1', userId: personId, ownFonts: false });

  // A HEAD of the page, and a browser that also takes anything: the page too.
  for (const opts of [{ accept: html, method: 'HEAD' }, { accept: 'text/html, */*' }]) {
    const answer = await ask(GET, opts);
    assert.equal(answer.status, 403, JSON.stringify(opts));
    assert.match(answer.headers.get('content-type') ?? '', /text\/html/, JSON.stringify(opts));
  }
  assert.equal(pages.length, 3);

  // The app's own requests (its API, a write) keep the JSON answer.
  for (const opts of [{ accept: 'application/json' }, {}, { accept: html, method: 'POST' }]) {
    const answer = await ask(GET, opts);
    assert.equal(answer.status, 403, JSON.stringify(opts));
    assert.deepEqual(await answer.json(), { error: 'app_access_denied' });
  }
  assert.equal(pages.length, 3, 'no page for an API request');

  // An app still being set up is pending, not refused: it asks to wait.
  state.reason = 'policy_pending';
  clearForwardAuthCaches();
  await assertWaits(GET, pages);
  assert.equal(pages.at(-1)!.userId, personId);

  // The access given back: the same session opens the app again.
  state.allowed = true;
  state.reason = 'allowed';
  clearForwardAuthCaches();
  assert.equal((await ask(GET, { accept: html })).status, 204);
  clearForwardAuthCaches();
});

test('access withdrawn: YouEye ID answers a new sign-in with access_denied and no code', () => {
  const authorize = readFileSync(path.join(root, 'src/app/application/o/authorize/route.ts'), 'utf8');
  // Both the GET (consent stored, a silent sign-in) and the POST (the consent page's answer) ask admission first.
  const checks = authorize.match(/if \(!\(await evaluateClientAdmission\(clientId, user\.id\)\)\.allowed\) return denyRedirect\(redirectUri, state\);/g);
  assert.equal(checks?.length, 2);
  for (const handler of ['export async function GET(', 'export async function POST(']) {
    const body = authorize.slice(authorize.indexOf(handler));
    assert.ok(body.indexOf('evaluateClientAdmission') < body.indexOf('issueAuthRedirect'), `${handler} asks before a code`);
  }
  const deny = authorize.slice(authorize.indexOf('function denyRedirect('));
  const denyBody = deny.slice(0, deny.indexOf('\n}\n'));
  assert.match(denyBody, /searchParams\.set\('error', 'access_denied'\)/);
  assert.doesNotMatch(denyBody, /'code'/);
});

test('the no-access page and the waiting pages have their words in every language', () => {
  const errorPage = readFileSync(path.join(root, 'src/lib/identity/error-page.ts'), 'utf8');
  for (const code of ['app_access_denied', 'app_starting', 'app_off']) {
    const [, title, message] = errorPage.match(new RegExp(`${code}: \\{ title: '(m[0-9a-f]{12})', message: '(m[0-9a-f]{12})' \\}`)) ?? [];
    assert.ok(title && message, code);
    for (const lang of ['en', 'de', 'es', 'fr', 'ru']) {
      const words = JSON.parse(readFileSync(path.join(root, `messages/${lang}.json`), 'utf8')).interface;
      assert.ok(words[title] && words[message], `${code} ${lang}`);
    }
  }
});

test('the page itself: its words, the links escaped, no fonts asked of the refused app', async () => {
  const english = JSON.parse(readFileSync(path.join(root, 'messages/en.json'), 'utf8')).interface as Record<string, string>;
  const code = ts.transpileModule(readFileSync(path.join(root, 'src/lib/identity/error-page.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { renderIdentityErrorPage?: (opts: Record<string, unknown>) => Promise<Response> } = {};
  vm.runInNewContext(code, {
    exports,
    require: (name: string) => {
      if (name === 'next/server') return { NextResponse };
      if (name === '@/lib/settings') return { settingsService: { getRaw: async () => ({ site_name: 'Home' }) } };
      if (name === '@/lib/identity/page-language') return { identityPageLanguage: async () => ({ locale: 'en', direction: 'ltr',
        t: (key: string, values: Record<string, string> = {}) => (english[key] ?? `missing ${key}`)
          .replace(/\{(\w+)\}/g, (_: string, name: string) => values[name] ?? '') }) };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  const opts = { code: 'app_access_denied', status: 403, homeUrl: 'https://box.test/',
    retryUrl: 'https://notes.box.test/a?b=1&c="<x>"', userId: personId };
  const page = await exports.renderIdentityErrorPage!({ ...opts, ownFonts: false });
  assert.equal(page.status, 403);
  const html = await page.text();
  assert.doesNotMatch(html, /missing /);
  assert.ok(html.includes('You don’t have access to this app'));
  assert.ok(html.includes('your access to it was taken away'));
  assert.ok(html.includes('href="https://box.test/"'));
  assert.ok(html.includes('https://notes.box.test/a?b=1&amp;c=&quot;&lt;x&gt;&quot;'), 'the retry link is escaped');
  assert.doesNotMatch(html, /<x>/);
  assert.doesNotMatch(html, /@font-face/, 'the gate page asks the app for nothing');
  assert.doesNotMatch(html, /http-equiv="refresh"/);
  // The waiting page opens its own address again by itself.
  const waiting = await (await exports.renderIdentityErrorPage!({ ...opts, code: 'app_starting', status: 503, ownFonts: false, reloadSeconds: 5 })).text();
  assert.match(waiting, /<meta http-equiv="refresh" content="5" \/>/);
  assert.ok(waiting.includes('YouEye is starting'));
  assert.doesNotMatch(waiting, /missing /);
  // YouEye ID's own pages keep the box's fonts.
  assert.match(await (await exports.renderIdentityErrorPage!(opts)).text(), /@font-face/);
});
