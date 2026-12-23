// Run: node --import tsx --test tests/identity-same-origin-writes.spec.ts
// One same-origin helper for the proxy's writes, the consent and sign-in forms, the
// Control Panel logout and YouEye ID's sign-out confirmation; end-session without id_token_hint asks first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { NextRequest, NextResponse } from 'next/server';
import { isSameOriginFormPost, isSameOriginRequest } from '../src/lib/identity/same-origin';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

function load(file: string, dependencies: Record<string, unknown>) {
  const api: any = {};
  const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, {
    exports: api, URL, URLSearchParams, console, require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency/effect: ${id}`);
    },
  });
  return api;
}

const req = (headers: Record<string, string>, url = 'http://10.23.221.16:3000/api/auth/logout') =>
  ({ headers: new Headers(headers), nextUrl: new URL(url) });
const control = { host: 'control.example.test', 'x-forwarded-proto': 'https' };

test('one helper: Origin must be this origin; without it Sec-Fetch-Site decides, unless Origin is required', () => {
  assert.equal(isSameOriginRequest(req({ ...control, origin: 'https://control.example.test' })), true);
  for (const origin of ['https://notes.example.test', 'https://evil.test', 'http://control.example.test', 'null', 'https://control.example.test.evil.test']) {
    assert.equal(isSameOriginRequest(req({ ...control, origin })), false, origin);
  }
  // No Origin: a browser says where it came from in Sec-Fetch-Site; curl and Spine send neither.
  assert.equal(isSameOriginRequest(req(control)), true);
  assert.equal(isSameOriginRequest(req({ ...control, 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isSameOriginRequest(req({ ...control, 'sec-fetch-site': 'none' })), true);
  assert.equal(isSameOriginRequest(req({ ...control, 'sec-fetch-site': 'same-site' })), false);
  assert.equal(isSameOriginRequest(req({ ...control, 'sec-fetch-site': 'cross-site' })), false);
  // YouEye ID's forms: only a browser posts them, with Origin.
  assert.equal(isSameOriginFormPost(req({ ...control, origin: 'https://control.example.test' })), true);
  assert.equal(isSameOriginFormPost(req(control)), false);
  assert.equal(isSameOriginFormPost(req({ ...control, 'sec-fetch-site': 'same-origin' })), false);
  // The proxy, the consent POST, the sign-in POST, the logout and the end-session POST all use it.
  assert.match(read('src/proxy.ts'), /UNSAFE_METHODS\.has\(request\.method\) && !isSameOriginRequest\(request\)/);
  assert.doesNotMatch(read('src/proxy.ts'), /function sameOriginWrite/);
  assert.match(read('src/app/application/o/authorize/route.ts'), /isSameOriginFormPost\(request\)/);
});

function logoutRoute(effects: string[]) {
  return load('src/app/api/auth/logout/route.ts', {
    'next/server': { NextResponse },
    '@/lib/auth': {
      getSession: async () => { effects.push('session'); return { username: 'sam', authMethod: 'sso', identitySessionId: 'sid-1' }; },
      clearSessionCookies: async () => { effects.push('clear'); },
    },
    '@/lib/identity/http': { getIdentitySessionId: async () => 'sid-1' },
    '@/lib/identity/store': { revokeIdentitySession: async () => { effects.push('revoke'); } },
    '@/lib/identity/config': { getIdentityConfig: async () => ({ cookieDomain: '.example.test' }) },
    '@/lib/identity/tokens': { SESSION_COOKIE: 'ye-id-session' },
    '@/lib/identity/backchannel-logout': { queueSessionLogout: async () => { effects.push('backchannel'); } },
    '@/lib/auth/mode': { secureCookieFor: () => true },
    '@/lib/identity/same-origin': { isSameOriginRequest },
    '@/lib/log': { who: () => 'user' },
    '@/lib/identity/internal-api': { isIdentityUnavailable: () => false },
  });
}

test('a cross-site logout POST answers 403 and keeps the session; a same-origin one signs out', async () => {
  const post = (headers: Record<string, string>) => new NextRequest('https://control.example.test/api/auth/logout', { method: 'POST', headers });
  for (const headers of [
    { ...control, origin: 'https://evil.test' },
    { ...control, origin: 'https://notes.example.test' },
    { ...control, 'sec-fetch-site': 'cross-site' },
  ]) {
    const effects: string[] = [];
    const response = await logoutRoute(effects).POST(post(headers));
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.deepEqual(effects, [], 'nothing read, nothing cleared');
    assert.equal(response.headers.get('set-cookie'), null);
  }
  const effects: string[] = [];
  const response = await logoutRoute(effects).POST(post({ ...control, origin: 'https://control.example.test' }));
  assert.equal(response.status, 200);
  assert.deepEqual(effects, ['session', 'backchannel', 'revoke', 'clear']);
  assert.match(response.headers.get('set-cookie') ?? '', /ye-id-session=;/);
});

function endSessionRoute(effects: string[], session: { user: { id: string } | null; sid: string | null }) {
  return load('src/app/application/o/[clientId]/end-session/route.ts', {
    'next/server': { NextResponse },
    '@/lib/identity/config': { getIdentityConfig: async () => ({ cookieDomain: '.example.test', externalUrl: 'https://id.example.test', dashboardUrl: 'https://example.test/' }) },
    '@/lib/identity/store': {
      getClient: async (id: string) => id === 'youeye-ui' ? { name: 'YouEye', post_logout_redirect_uris: ['https://example.test/'] } : null,
      revokeIdentitySession: async (sid: string) => { effects.push(`revoke ${sid}`); },
    },
    '@/lib/identity/http': { getIdentitySession: async () => session.user, getIdentitySessionId: async () => session.sid },
    '@/lib/identity/tokens': {
      SESSION_COOKIE: 'ye-id-session',
      // A hint is checked as one: an expired token still names its session.
      verifyClientIdToken: async (token: string, _client: string, options?: { acceptExpired?: boolean }) =>
        token === 'good-hint' || (token === 'expired-hint' && options?.acceptExpired) ? { sub: 'u1', sid: 'sid-1' } : null,
    },
    '@/lib/identity/backchannel-logout': { queueSessionLogout: async (sid: string) => { effects.push(`backchannel ${sid}`); } },
    '@/lib/identity/authorize-query': { identitySearchParams: (request: NextRequest) => request.nextUrl.searchParams },
    '@/lib/auth/mode': { secureCookieFor: () => true },
    '@/lib/identity/same-origin': { isSameOriginFormPost },
    '@/lib/identity/end-session-confirm': load('src/lib/identity/end-session-confirm.ts', {
      'next/server': { NextResponse },
      '@/lib/settings': { settingsService: { getRaw: async () => ({ site_name: 'Sandy Spring' }) } },
      '@/lib/identity/page-language': { identityPageLanguage: async (userId: string | null) => {
        effects.push(`language ${userId}`);
        const english: Record<string, string> = JSON.parse(read('messages/en.json')).interface;
        const t = (key: string, values: Record<string, string> = {}) => english[key].replace(/\{(\w+)\}/g, (_, name) => values[name]);
        return { locale: 'en', direction: 'ltr', t };
      } },
    }),
  });
}

test('end-session without id_token_hint asks first; its POST signs out only from YouEye ID\'s own page', async () => {
  const signedIn = { user: { id: 'u1' }, sid: 'sid-1' };
  const context = { params: Promise.resolve({ clientId: 'youeye-ui' }) };
  const query = 'post_logout_redirect_uri=https%3A%2F%2Fexample.test%2F&state=s1';
  const id = { host: 'id.example.test', 'x-forwarded-proto': 'https' };

  // A link or an image from anywhere: the confirmation page, nothing ended.
  let effects: string[] = [];
  const page = await endSessionRoute(effects, signedIn).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?${query}`, { headers: id }), context);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /<form method="post" action="\/application\/o\/youeye-ui\/end-session\?post_logout_redirect_uri=https%3A%2F%2Fexample\.test%2F&amp;state=s1">/);
  assert.match(html, /Sign out of Sandy Spring\?/);
  assert.deepEqual(effects, ['language u1'], 'in the signed-in person\'s language; nothing ended');
  assert.equal(page.headers.get('set-cookie'), null);

  // The confirmation posted from another origin, or without Origin: refused.
  for (const headers of [{ ...id, origin: 'https://notes.example.test' }, id]) {
    effects = [];
    const refused = await endSessionRoute(effects, signedIn).POST(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?${query}`, { method: 'POST', headers }), context);
    assert.equal(refused.status, 403);
    assert.deepEqual(effects, []);
  }

  // The confirmation's own form: signed out, sent on with the state.
  effects = [];
  const done = await endSessionRoute(effects, signedIn).POST(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?${query}`, { method: 'POST', headers: { ...id, origin: 'https://id.example.test' } }), context);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('location'), 'https://example.test/?state=s1');
  assert.deepEqual(effects, ['backchannel sid-1', 'revoke sid-1']);
  assert.match(done.headers.get('set-cookie') ?? '', /ye-id-session=;/);

  // A valid hint for the current session still signs out at once; nobody signed in: nothing to ask.
  effects = [];
  const hinted = await endSessionRoute(effects, signedIn).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?id_token_hint=good-hint&${query}`, { headers: id }), context);
  assert.equal(hinted.status, 303);
  assert.deepEqual(effects, ['backchannel sid-1', 'revoke sid-1']);
  // The dashboard's hint is its ID token from sign-in, long expired by the time the person signs out.
  effects = [];
  const expired = await endSessionRoute(effects, signedIn).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?id_token_hint=expired-hint&${query}`, { headers: id }), context);
  assert.equal(expired.status, 303);
  assert.equal(expired.headers.get('location'), 'https://example.test/?state=s1');
  assert.deepEqual(effects, ['backchannel sid-1', 'revoke sid-1']);
  // A hint that does not verify (another client's, a key retired since) is no hint: asked, not an error page.
  effects = [];
  const unverified = await endSessionRoute(effects, signedIn).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?id_token_hint=bad-hint&${query}`, { headers: id }), context);
  assert.equal(unverified.status, 200);
  assert.match(await unverified.text(), /Sign out of Sandy Spring\?/);
  assert.deepEqual(effects, ['language u1']);
  effects = [];
  const unverifiedAnonymous = await endSessionRoute(effects, { user: null, sid: null }).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?id_token_hint=bad-hint&${query}`, { headers: id }), context);
  assert.equal(unverifiedAnonymous.status, 303);
  assert.deepEqual(effects, []);
  effects = [];
  const anonymous = await endSessionRoute(effects, { user: null, sid: null }).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?${query}`, { headers: id }), context);
  assert.equal(anonymous.status, 303);
  assert.deepEqual(effects, []);
  // A revoked session's cookie (its sid still readable, the session gone): nothing to ask, sent on at once.
  effects = [];
  const revoked = await endSessionRoute(effects, { user: null, sid: 'sid-1' }).GET(new NextRequest(`https://id.example.test/application/o/youeye-ui/end-session?${query}`, { headers: id }), context);
  assert.equal(revoked.status, 303);
  // A redirect the client did not register is refused as before.
  const bad = await endSessionRoute([], signedIn).GET(new NextRequest('https://id.example.test/application/o/youeye-ui/end-session?post_logout_redirect_uri=https%3A%2F%2Fevil.test%2F', { headers: id }), context);
  assert.equal(bad.status, 400);
});

test('the YouEye ID sign-in POST checks its origin before it reads the form or sets a cookie', () => {
  const source = read('src/app/identity/login/route.ts');
  const handler = source.slice(source.indexOf('export async function POST('));
  const check = handler.indexOf('if (!isSameOriginFormPost(request))');
  assert.ok(check > 0, 'POST checks the origin');
  for (const later of ['request.formData()', 'beginSignInAttempt(', 'verifyUser(', 'createIdentitySession(', 'setIdentityCookie(']) {
    assert.ok(handler.indexOf(later) > check, later);
  }
  assert.match(handler.slice(check, check + 400), /, 403\);/);
});

test('YouEye ID\'s form pages let the browser send Origin: no page says no-referrer, the agent consent says same-origin', () => {
  // A form post from a no-referrer page carries "Origin: null", which isSameOriginFormPost refuses: Allow would fail.
  for (const file of ['src/lib/identity/agent-consent.ts', 'src/app/identity/login/route.ts', 'src/app/application/o/authorize/route.ts',
    'src/lib/identity/end-session-confirm.ts']) {
    assert.doesNotMatch(read(file), /name="referrer" content="no-referrer"/, file);
  }
  assert.match(read('src/lib/identity/agent-consent.ts'), /<meta name="referrer" content="same-origin" \/>/);
  assert.match(read('src/app/oauth/agent/authorize/route.ts'), /export async function POST[^]*?if \(!isSameOriginFormPost\(request\)\) return NextResponse\.json\(\{ error: 'cross_origin_request_refused' \}, \{ status: 403 \}\)/);
  // What the browser sends from such a page is refused.
  const identity = { host: 'id.example.test', 'x-forwarded-proto': 'https' };
  assert.equal(isSameOriginFormPost(req({ ...identity, origin: 'null' }, 'http://10.23.221.16:3000/oauth/agent/authorize')), false);
  assert.equal(isSameOriginFormPost(req({ ...identity, origin: 'https://id.example.test' }, 'http://10.23.221.16:3000/oauth/agent/authorize')), true);
});
