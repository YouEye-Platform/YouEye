// Run: node --import tsx --test tests/identity-login-language.spec.ts
// YouEye ID's password sign-in page speaks the box's language (nobody is signed in there), as the
// consent page, the sign-out confirmation and the error page do; every string comes from the catalogues.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as nextIntl from 'next-intl';
import { NextRequest, NextResponse } from 'next/server';
import * as i18nConfig from '../src/i18n/config';
import * as wordartPresets from '../src/lib/wordart-presets';
import * as messageCatalog from '../../shared/message-catalog';

const root = process.env.CONTROL_PANEL_ROOT || nodePath.join(import.meta.dirname, '..');
const catalogue = (locale: string) => JSON.parse(readFileSync(nodePath.join(root, 'messages', `${locale}.json`), 'utf8'));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
function load(path: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(nodePath.join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', 'console', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports, { warn() {}, log() {}, error() {} });
  return exports;
}

const LOGIN_KEYS = ['mce12989b81e1', 'm9fa94be7fa6a', 'mad0d1853dc98', 'm9d73d315a705', 'me3b89e9d33f8', 'me7cf3ef4f17c',
  'm31fbef162594', 'mcb9ddf09e470', 'mb86e6339a097', 'm3082c20c50d3', 'm45b71fe98efe', 'm499cbe9b6e0a', 'm707923c60ecb'];

function loginRoute(language: string | null, options: { sameOrigin?: boolean; attempt?: Record<string, unknown> } = {}) {
  const settings = { settingsService: { getRaw: async () => ({ language, site_name: 'Sandy Spring', subdomains: {} }) } };
  const pageDeps: Record<string, unknown> = {
    'next-intl': nextIntl,
    '../../../messages/en.json': catalogue('en'),
    '../../../../shared/message-catalog': messageCatalog,
    '@/i18n/config': i18nConfig,
    '@/i18n/user-language': { getUserLanguage: async () => { throw new Error('nobody is signed in on this page'); } },
    '@/lib/settings': settings,
  };
  for (const code of i18nConfig.locales) pageDeps[`../../../messages/${code}.json`] = catalogue(code);
  const pageLanguage = load('src/lib/identity/page-language.ts', pageDeps);
  return load('src/app/identity/login/route.ts', {
    'next/server': { NextResponse },
    'node:path': nodePath,
    '@youeye/branding/server': { prepareDesign: async () => { throw new Error('no design'); }, renderSvg: () => '' },
    fs: { readFileSync: () => { throw new Error('no bridge token here'); } },
    '@/lib/identity/config': { getIdentityConfig: async () => ({ domain: 'example.test', externalUrl: 'https://id.example.test', dashboardUrl: 'https://example.test/', cookieDomain: 'example.test' }) },
    '@/lib/identity/standalone': { identityStandalone: () => false },
    '@/lib/spine/client': { spineClient: {} },
    '@/lib/identity/store': { createIdentitySession: async () => ({ id: 's1' }), getClient: async () => null, verifyUser: async () => null },
    '@/lib/auth/client-address': { requestClientAddress: async () => '192.0.2.20' },
    '@/lib/identity/sign-in-limit': {
      beginSignInAttempt: () => options.attempt ?? { allowed: true },
      signInRetryAfterSeconds: () => 42,
      signInSucceeded: () => undefined,
    },
    '@/lib/identity/tokens': { createIdentityToken: async () => 'token' },
    '@/lib/identity/http': { setIdentityCookie: () => undefined },
    '@/lib/identity/provider': { getIdentityProviderConfig: async () => ({ name: 'Sandy Spring ID' }) },
    '@/lib/identity/login-return': { selectLoginReturnTo: (_form: unknown, query: string | null, fallback: string) => query || fallback },
    '@/lib/identity/authorize-query': { identitySearchParams: (request: NextRequest) => request.nextUrl.searchParams },
    '@/lib/market/metadata': { listReadableInstalledApps: async () => [] },
    '@/lib/identity/favicon': { identityFaviconLinks: () => '' },
    '@/lib/identity/submit-once': { submitOnceScript: () => '' },
    '@/lib/identity/same-origin': { isSameOriginFormPost: () => options.sameOrigin ?? true },
    '@/lib/settings': settings,
    '@/lib/identity/page-language': pageLanguage,
    '@/lib/market/constants': { CONTAINER_DOMAIN: 'incus' },
    '@/lib/wordart-presets': wordartPresets,
  });
}

const get = (returnTo?: string) => new NextRequest(`https://id.example.test/identity/login${returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : ''}`);
const post = (fields: Record<string, string>) => new NextRequest('https://id.example.test/identity/login', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://id.example.test' },
  body: new URLSearchParams(fields).toString(),
});
const decode = (html: string) => html.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const visibleText = (html: string) => decode(html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<script>[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' '));
const english = catalogue('en').interface as Record<string, string>;
/** The English words of the page's own messages; none may show on a page in another language. */
const ENGLISH_WORDS = ['Continue', 'Sign in', 'Username', 'Password', 'your account on this server', 'Invalid', 'Too many', 'did not come'];

test('every sign-in page message is in every catalogue', () => {
  for (const locale of i18nConfig.locales) {
    const messages = catalogue(locale).interface as Record<string, string>;
    for (const key of LOGIN_KEYS) assert.ok(typeof messages[key] === 'string' && messages[key].length > 0, `${locale}:${key}`);
  }
  assert.equal(english.mb86e6339a097, '{provider} — your account on this server');
});

test('the sign-in page is in the box\'s language, with its lang and direction', async () => {
  for (const locale of i18nConfig.locales) {
    const t = nextIntl.createTranslator({ locale, messages: { interface: messageCatalog.mergeMessages(catalogue('en'), catalogue(locale)).interface }, namespace: 'interface' });
    const route = loginRoute(locale);
    const page = await (await route.GET(get())).text();
    assert.match(page, new RegExp(`<html lang="${locale}" dir="${i18nConfig.localeDirection(locale)}">`));
    const text = visibleText(page);
    for (const [key, values] of [['m9fa94be7fa6a', { provider: 'Sandy Spring ID' }], ['m9d73d315a705', { provider: 'Sandy Spring ID' }],
      ['me3b89e9d33f8'], ['me7cf3ef4f17c'], ['m31fbef162594'], ['mb86e6339a097', { provider: 'Sandy Spring ID' }]] as const) {
      assert.ok(text.includes(t(key, values)), `${locale}: ${english[key]}`);
    }
    assert.ok(decode(page).includes(`data-pending-text="${t('mcb9ddf09e470')}"`), `${locale}: the pending label`);
    const toApp = visibleText(await (await route.GET(get('https://notes.example.test/'))).text());
    assert.ok(toApp.includes(t('mce12989b81e1', { app: 'Notes' })), `${locale}: Continue to Notes`);
    assert.ok(toApp.includes(t('mad0d1853dc98', { provider: 'Sandy Spring ID' })), `${locale}: keep going`);

    const wrong = await route.POST(post({ username: 'tess', password: 'wrong' }));
    assert.ok(visibleText(await wrong.text()).includes(t('m45b71fe98efe')), `${locale}: invalid credentials`);
    const empty = await route.POST(post({ username: '', password: '' }));
    assert.ok(visibleText(await empty.text()).includes(t('m45b71fe98efe')), `${locale}: empty form`);
    const foreign = await loginRoute(locale, { sameOrigin: false }).POST(post({ username: 'tess', password: 'x' }));
    assert.equal(foreign.status, 403);
    assert.ok(visibleText(await foreign.text()).includes(t('m3082c20c50d3')), `${locale}: foreign form`);
    const wait = await loginRoute(locale, { attempt: { allowed: false, refusal: 'wait' } }).POST(post({ username: 'tess', password: 'x' }));
    assert.equal(wait.status, 429);
    assert.equal(wait.headers.get('retry-after'), '42');
    assert.ok(visibleText(await wait.text()).includes(t('m499cbe9b6e0a', { seconds: 42 })), `${locale}: wait 42 s`);
    const later = await loginRoute(locale, { attempt: { allowed: false, refusal: 'locked' } }).POST(post({ username: 'tess', password: 'x' }));
    assert.ok(visibleText(await later.text()).includes(t('m707923c60ecb')), `${locale}: try later`);

    if (locale !== 'en') {
      for (const response of [page, decode(await (await route.POST(post({ username: 'tess', password: 'wrong' }))).text())]) {
        const shown = visibleText(response);
        for (const word of ENGLISH_WORDS) assert.ok(!new RegExp(`\\b${word}\\b`).test(shown), `${locale}: "${word}" left in English`);
      }
    }
  }
});

test('the sign-in page falls back to English without a box language, and keeps the plural right', async () => {
  const page = await (await loginRoute(null).GET(get())).text();
  assert.match(page, /<html lang="en" dir="ltr">/);
  assert.ok(visibleText(page).includes('Continue with Sandy Spring ID'));
  const t = nextIntl.createTranslator({ locale: 'ru', messages: { interface: catalogue('ru').interface }, namespace: 'interface' });
  assert.equal(t('m499cbe9b6e0a', { seconds: 1 }), 'Слишком много попыток входа. Повторите через 1 секунду.');
  assert.equal(t('m499cbe9b6e0a', { seconds: 5 }), 'Слишком много попыток входа. Повторите через 5 секунд.');
});
