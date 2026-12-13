import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { NextRequest, NextResponse } from 'next/server';
import { checkForwardAuth } from '../src/lib/identity/forward-auth';
import { clearForwardAuthCaches } from '../src/lib/identity/forward-auth-cache';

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

function loadRoute(state: { allowed: boolean; reason: string }) {
  const pages: Array<Record<string, unknown>> = [];
  const code = ts.transpileModule(readFileSync(path.join(root, 'src/app/forward-auth/caddy/route.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { GET?: (request: NextRequest) => Promise<Response> } = {};
  vm.runInNewContext(code, {
    exports, URL,
    require: (name: string) => {
      if (name === 'next/server') return { NextResponse };
      if (name === '@/lib/identity/config') return { getIdentityConfig: async () => ({
        externalUrl: 'https://id.box.test', dashboardUrl: 'https://box.test/' }) };
      if (name === '@/lib/identity/http') return { userinfo: () => ({ preferred_username: 'person', groups: [], email: '', name: '', sub: personId }) };
      if (name === '@/lib/identity/tokens') return { SESSION_COOKIE: 'ye-id-session',
        verifyIdentityToken: async (token: string) => token === 'kept' ? { id: personId } : null };
      if (name === '@/lib/admission/store') return {
        listAdmissionHostRoutes: async (host: string) => host === 'notes.box.test' ? [{ pathPrefix: '/', policy }] : [],
        evaluateAppAdmission: async () => ({ allowed: state.allowed, reason: state.reason, installationId, revision: 3 }),
      };
      if (name === '@/lib/admission/lookups') return { machineCallbacks: async () => [] };
      if (name === '@/lib/admission/projection') return { admissionReconciliationState: async () => 'applied' };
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

const ask = (GET: (request: NextRequest) => Promise<Response>, opts: { accept?: string; method?: string; uri?: string } = {}) =>
  GET(new NextRequest('http://identity/forward-auth/caddy', { headers: {
    'x-forwarded-host': 'notes.box.test', 'x-forwarded-uri': opts.uri ?? '/notes?folder=1', 'x-forwarded-proto': 'https',
    'x-forwarded-method': opts.method ?? 'GET', cookie: 'ye-id-session=kept',
    ...(opts.accept ? { accept: opts.accept } : {}),
  } }));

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

  // An app still being set up keeps its own answer: pending, not refused.
  state.reason = 'policy_pending';
  clearForwardAuthCaches();
  const pending = await ask(GET, { accept: html });
  assert.equal(pending.status, 503);
  assert.deepEqual(await pending.json(), { error: 'app_policy_pending' });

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

test('the no-access page has its words in every language', () => {
  const errorPage = readFileSync(path.join(root, 'src/lib/identity/error-page.ts'), 'utf8');
  const [, title, message] = errorPage.match(/app_access_denied: \{ title: '(m[0-9a-f]{12})', message: '(m[0-9a-f]{12})' \}/) ?? [];
  assert.ok(title && message);
  for (const lang of ['en', 'de', 'es', 'fr', 'ru']) {
    const words = JSON.parse(readFileSync(path.join(root, `messages/${lang}.json`), 'utf8')).interface;
    assert.ok(words[title] && words[message], lang);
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
  // YouEye ID's own pages keep the box's fonts.
  assert.match(await (await exports.renderIdentityErrorPage!(opts)).text(), /@font-face/);
});
