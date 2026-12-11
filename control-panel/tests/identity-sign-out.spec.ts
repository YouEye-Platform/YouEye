// Run: node --import tsx --test tests/identity-sign-out.spec.ts
// end-session takes an expired id_token_hint for the current session (the dashboard keeps its
// ID token as long as its session, an ID token lives an hour), and YouEye ID's sign-out confirmation and error page
// speak the signed-in person's language.
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as jose from 'jose';
import * as nextIntl from 'next-intl';
import { NextRequest, NextResponse } from 'next/server';
import * as reservedClaims from '../src/lib/identity/reserved-claims';
import * as i18nConfig from '../src/i18n/config';
import * as messageCatalog from '../../shared/message-catalog';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const catalogue = (locale: string) => JSON.parse(readFileSync(join(root, 'messages', `${locale}.json`), 'utf8'));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
function load(path: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const ISSUER = 'https://id.example.test/application/o/youeye-ui/';

async function tokens() {
  const { privateKey } = await jose.generateKeyPair('RS256', { extractable: true });
  const pem = await jose.exportPKCS8(privateKey);
  const store = {
    getIdentitySecret: async () => pem,
    setIdentitySecretIfAbsent: async () => pem,
    getOAuthSigningKeySnapshot: async () => ({ active: pem, retired: [] }),
    getClient: async (id: string) => ({ client_id: id }),
  };
  return load('src/lib/identity/tokens.ts', {
    crypto, jose, './reserved-claims': reservedClaims, './store': store,
    './internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './config': { getIdentityConfig: async () => ({ issuer: 'https://id.example.test' }) },
    './issuer': { getClientIssuer: async (clientId: string) => clientId === 'youeye-ui' ? ISSUER : `https://id.example.test/application/o/${clientId}/` },
  });
}

const user = { id: 'u1', username: 'sam', name: 'Sam', email: 'sam@example.test', groups: [], is_admin: false };

test('an expired ID token is a sign-out hint for up to 30 days; signature, issuer and audience still count', async (t) => {
  const { createIdToken, verifyClientIdToken, ID_TOKEN_HINT_MAX_AGE } = await tokens();
  assert.equal(ID_TOKEN_HINT_MAX_AGE, 30 * 24 * 60 * 60);
  const issued = Date.now();
  const token = await createIdToken(user, 'youeye-ui', 'openid', null, 'sid-1');
  const other = await createIdToken(user, 'youeye-app-notes', 'openid', null, 'sid-1');
  assert.deepEqual(await verifyClientIdToken(token, 'youeye-ui'), { sub: 'u1', sid: 'sid-1' });

  t.mock.timers.enable({ apis: ['Date'], now: issued + 2 * 60 * 60 * 1000 });
  // Expired: no longer an ID token for signing in (the Control Panel's own callback), still a hint.
  assert.equal(await verifyClientIdToken(token, 'youeye-ui'), null);
  assert.deepEqual(await verifyClientIdToken(token, 'youeye-ui', { acceptExpired: true }), { sub: 'u1', sid: 'sid-1' });
  // Another client's token, or one with a changed payload, proves nothing.
  assert.equal(await verifyClientIdToken(other, 'youeye-ui', { acceptExpired: true }), null);
  const [header, , signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...jose.decodeJwt(token), sid: 'sid-2' })).toString('base64url');
  assert.equal(await verifyClientIdToken(`${header}.${forged}.${signature}`, 'youeye-ui', { acceptExpired: true }), null);

  t.mock.timers.setTime(issued + 60 * 60 * 1000 + ID_TOKEN_HINT_MAX_AGE * 1000 + 60_000);
  assert.equal(await verifyClientIdToken(token, 'youeye-ui', { acceptExpired: true }), null, 'past the longest dashboard session');
});

/** The page-language helper with the box's language and the person's own (from the dashboard bridge). */
function pageLanguage(system: string | null, personal: Record<string, string | null>, asked: string[] = []) {
  const deps: Record<string, unknown> = {
    'next-intl': nextIntl,
    '../../../messages/en.json': catalogue('en'),
    '../../../../shared/message-catalog': messageCatalog,
    '@/i18n/config': i18nConfig,
    '@/i18n/user-language': { getUserLanguage: async (id: string) => { asked.push(id); return personal[id] ?? null; } },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ language: system, site_name: 'Sandy Spring' }) } },
  };
  for (const code of i18nConfig.locales) deps[`../../../messages/${code}.json`] = catalogue(code);
  return load('src/lib/identity/page-language.ts', deps);
}

test('YouEye ID pages: the person\'s language, then the box\'s, then English', async () => {
  const asked: string[] = [];
  const { identityPageLanguage } = pageLanguage('de', { u1: 'ru', u2: null, u3: 'xx' }, asked);
  assert.equal((await identityPageLanguage('u1')).locale, 'ru');
  assert.equal((await identityPageLanguage('u2')).locale, 'de');
  assert.equal((await identityPageLanguage('u3')).locale, 'de', 'an unsupported language falls back to the box');
  assert.equal((await identityPageLanguage(null)).locale, 'de');
  assert.deepEqual(asked, ['u1', 'u2', 'u3'], 'no lookup without a verified user');
  assert.equal((await pageLanguage(null, {}).identityPageLanguage(null)).locale, 'en');
  const { t } = await identityPageLanguage('u1');
  assert.equal(t('m01278b0d9442', { brand: 'Sandy Spring' }), 'Выйти из Sandy Spring?');
});

const english = catalogue('en').interface as Record<string, string>;
const KEYS = {
  confirm: ['mdc88bc1ad6f4', 'm01278b0d9442', 'm3bafdbaba8ad', 'mb0a1ca803387', 'm48f0d3d397d4'],
  error: ['m9f5c0c20c831', 'm22fb776de749', 'm5330c5b8579f', 'm0c7646075fd1', 'm29a58aa5e608', 'm29a54ec72fa0',
    'mfe74d1c7ed3d', 'm6e3f811c2d28', 'm5e1275548954', 'm709b8bec79cb', 'm32b7d7959cc2', 'ma0aac9145249',
    'md8b8392e2c54', 'm890ab358a55d'],
};
/** The English text of a page's messages, without their arguments: none may show on a page in another language. */
const englishPhrases = (keys: string[]) => keys.flatMap((key) => english[key].split(/\{[a-z]+\}/)).map((part) => part.replace(/^[\s—?.]+|[\s—?.]+$/g, '')).filter((part) => part.length > 2);
const visibleText = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');

function renderers(language: string) {
  const deps = {
    'next/server': { NextResponse },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ site_name: 'Sandy Spring' }) } },
    '@/lib/identity/page-language': pageLanguage('en', { u1: language }),
  };
  return {
    confirm: load('src/lib/identity/end-session-confirm.ts', deps).renderEndSessionConfirmation,
    error: load('src/lib/identity/error-page.ts', deps).renderIdentityErrorPage,
  };
}

test('the sign-out confirmation and the error page in every language, no English left', async () => {
  for (const locale of i18nConfig.locales) {
    const { confirm, error } = renderers(locale);
    const translated = catalogue(locale).interface as Record<string, string>;
    const page = await (await confirm({ clientId: 'youeye-ui', query: 'state=s1', stayUrl: 'https://example.test/', appName: 'Notes <b>', userId: 'u1' })).text();
    assert.match(page, new RegExp(`<html lang="${locale}" dir="ltr">`));
    assert.ok(visibleText(page).includes(translated.mb0a1ca803387), `${locale}: Stay signed in`);
    assert.match(page, /Notes &lt;b&gt;/, 'the app name stays escaped');
    assert.match(page, /<form method="post" action="\/application\/o\/youeye-ui\/end-session\?state=s1">/);
    const pages = [page];
    for (const code of ['invalid_redirect_uri', 'invalid_client', 'unsupported_response_type', 'invalid_request', 'invalid_scope']) {
      const response = await error({ code, status: 400, technical: 'detail', homeUrl: 'https://example.test/', userId: 'u1' });
      assert.equal(response.status, 400);
      const html = await response.text();
      assert.match(html, new RegExp(`<html lang="${locale}" dir="ltr">`));
      pages.push(html);
    }
    const text = pages.map(visibleText).join('\n');
    for (const key of [...KEYS.confirm, ...KEYS.error]) assert.ok(translated[key], `${locale} has ${key}`);
    if (locale === 'en') {
      assert.match(text, /Sign out of Sandy Spring\?/);
      assert.match(text, /That sign-in link didn’t work/);
      continue;
    }
    for (const phrase of englishPhrases([...KEYS.confirm, ...KEYS.error])) {
      assert.ok(!text.includes(phrase), `${locale}: English "${phrase}" on the page`);
    }
  }
});

/** The end-session route with a stub store: `live` is the browser's YouEye ID session, `null` for no cookie. */
function endSessionRoute(live: { sub: string; sid: string } | null, ended: string[]) {
  const hints: Record<string, { sub: string; sid: string }> = {
    'hint-sid-1': { sub: 'u1', sid: 'sid-1' },
    'hint-sid-2': { sub: 'u1', sid: 'sid-2' },
    'hint-other-person': { sub: 'u2', sid: 'sid-9' },
  };
  return load('src/app/application/o/[clientId]/end-session/route.ts', {
    'next/server': { NextRequest, NextResponse },
    '@/lib/identity/config': {
      getIdentityConfig: async () => ({ externalUrl: 'https://id.example.test', dashboardUrl: 'https://example.test/', cookieDomain: 'example.test' }),
    },
    '@/lib/identity/store': {
      getClient: async (id: string) => (id === 'youeye-app-notes'
        ? { client_id: id, name: 'Notes', post_logout_redirect_uris: ['https://example.test/'] } : null),
      revokeIdentitySession: async (sid: string) => { ended.push(`revoke ${sid}`); },
    },
    '@/lib/identity/http': {
      getIdentitySession: async () => (live ? { ...user, id: live.sub } : null),
      getIdentitySessionId: async () => live?.sid ?? null,
    },
    '@/lib/identity/tokens': {
      SESSION_COOKIE: 'youeye_id_session',
      verifyClientIdToken: async (token: string, clientId: string) => (clientId === 'youeye-app-notes' ? hints[token] ?? null : null),
    },
    '@/lib/identity/backchannel-logout': { queueSessionLogout: async (sid: string) => { ended.push(`logout ${sid}`); } },
    '@/lib/identity/authorize-query': { identitySearchParams: (request: NextRequest) => request.nextUrl.searchParams },
    '@/lib/auth/mode': { secureCookieFor: () => true },
    '@/lib/identity/same-origin': { isSameOriginFormPost: () => true },
    '@/lib/identity/end-session-confirm': { renderEndSessionConfirmation: async () => new Response('confirm', { status: 200 }) },
  }).GET as (request: NextRequest, context: { params: Promise<{ clientId: string }> }) => Promise<Response>;
}

function endSessionRequest(query: Record<string, string>) {
  const url = new URL('https://id.example.test/application/o/youeye-app-notes/end-session/');
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return new NextRequest(url);
}
const notes = { params: Promise.resolve({ clientId: 'youeye-app-notes' }) };

test('end-session: a valid hint with no session left finishes the sign-out instead of a 400', async () => {
  const ended: string[] = [];
  const GET = endSessionRoute(null, ended);
  let response = await GET(endSessionRequest({ id_token_hint: 'hint-sid-1', post_logout_redirect_uri: 'https://example.test/', state: 's1' }), notes);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), 'https://example.test/?state=s1');
  assert.deepEqual(response.headers.getSetCookie(), [], 'nothing to clear');
  assert.deepEqual(ended, [], 'nothing to end');

  response = await GET(endSessionRequest({ id_token_hint: 'hint-sid-1' }), notes);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), 'https://example.test/', 'no redirect sent: the dashboard');

  response = await GET(endSessionRequest({ id_token_hint: 'hint-sid-1', post_logout_redirect_uri: 'https://evil.example/' }), notes);
  assert.equal(response.status, 400, 'an unregistered redirect is still refused');
  assert.deepEqual(await response.json(), { error: 'invalid_post_logout_redirect_uri' });
});

test('end-session: a hint for another live session or another person keeps its 400', async () => {
  const ended: string[] = [];
  const GET = endSessionRoute({ sub: 'u1', sid: 'sid-1' }, ended);
  for (const hint of ['hint-sid-2', 'hint-other-person']) {
    const response = await GET(endSessionRequest({ id_token_hint: hint, post_logout_redirect_uri: 'https://example.test/' }), notes);
    assert.equal(response.status, 400, hint);
    assert.deepEqual(await response.json(), { error: 'session_mismatch' });
  }
  assert.deepEqual(ended, []);

  const response = await GET(endSessionRequest({ id_token_hint: 'hint-sid-1', post_logout_redirect_uri: 'https://example.test/' }), notes);
  assert.equal(response.status, 303, 'the hint for the live session signs out at once');
  assert.equal(response.headers.get('location'), 'https://example.test/');
  assert.deepEqual(ended, ['logout sid-1', 'revoke sid-1']);
  assert.ok(response.headers.getSetCookie().some((c) => c.startsWith('youeye_id_session=;')));
});
