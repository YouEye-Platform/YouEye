import assert from 'node:assert/strict';
import test from 'node:test';
import { aiMenu, isAISectionActive } from '../src/components/settings-shell/ai-navigation';
import { allowedPointerManagementPath, FALLBACK_API_PREFIXES } from '../src/lib/pointer/management-path';
import { allowedPointerAssetPath, mayBeManifestAsset } from '../src/lib/pointer/ui-assets';
import { allowedManifestApiPrefix, parsePointerUIManifest, sectionLabel } from '../src/lib/pointer/ui-manifest';
import { currentPointerUIManifest, pointerSectionsForRender, resetPointerUIManifestCache } from '../src/lib/pointer/ui-manifest-server';

const base = { contract: 1, react: '19', entry: 'entry-0123456789abcdef.js', stylesheet: 'styles-0123456789abcdef.css', fonts: 'fonts-0123456789abcdef.css' };
const label = (en: string, extra: Record<string, string> = {}) => ({ en, ...extra });
// What Pointer's build writes (apps/web/src/lib/embed-screens.ts), plus one screen a later Pointer adds.
const newer = {
  ...base,
  sections: [
    { id: 'models', path: '/models', label: label('Models', { de: 'Modelle' }), icon: 'box', order: 10 },
    { id: 'providers', path: '/providers', label: label('Providers'), icon: 'plug', order: 20, also: ['/connections'] },
    { id: 'instances', path: '/instances', label: label('Instances and keys'), icon: 'key', order: 30, also: ['/keys'] },
    { id: 'admin', path: '/admin', label: label('AI administration', { de: 'KI-Verwaltung' }), icon: 'shield', admin: true, order: 80 },
    { id: 'usage', path: '/usage', label: label('Usage reports'), icon: 'abacus', order: 65 },
  ],
  api: ['/api/admin', '/api/connections', '/api/instances', '/api/keys', '/api/usage-reports'],
};
const fallbackLabel = (key: string) => `cp:${key}`;

test('a manifest without sections or api (an older Pointer) keeps the Control Panel lists', () => {
  const manifest = parsePointerUIManifest(base);
  assert.ok(manifest);
  assert.equal(manifest.sections, null);
  assert.equal(manifest.api, null);
  const menu = aiMenu(manifest.sections, false, 'en', fallbackLabel);
  assert.deepEqual(menu.map(item => item.href), ['/models', '/providers', '/instances', '/groups', '/routing', '/dashboard', '/test-model']);
  assert.equal(menu[0].label, 'cp:models');
  assert.deepEqual(aiMenu(null, true, 'en', fallbackLabel).at(-1), { href: '/admin', label: 'cp:admin', icon: 'shield', also: [] });
  // The fallback prefixes are today's list.
  assert.equal(allowedPointerManagementPath('/api/providers/x', manifest.api ?? undefined), true);
  assert.equal(allowedPointerManagementPath('/api/usage-reports', manifest.api ?? undefined), false);
});

test('a manifest with sections and api builds the menu and allows its prefixes', () => {
  const manifest = parsePointerUIManifest(newer);
  assert.ok(manifest?.sections && manifest.api);
  assert.deepEqual(manifest.sections.map(section => section.id), ['models', 'providers', 'instances', 'usage', 'admin']);
  assert.equal(manifest.sections.find(section => section.id === 'usage')?.icon, 'sparkles', 'an unknown icon gets the default');
  const person = aiMenu(manifest.sections, false, 'de', fallbackLabel);
  assert.deepEqual(person.map(item => item.label), ['Modelle', 'Providers', 'Instances and keys', 'Usage reports']);
  assert.deepEqual(aiMenu(manifest.sections, true, 'de-AT', fallbackLabel).at(-1)?.label, 'KI-Verwaltung');
  assert.equal(isAISectionActive('/settings/ai/keys/example', person[2]), true);
  assert.equal(isAISectionActive('/settings/ai/usage', person[3]), true);
  assert.equal(isAISectionActive('/settings/ai', person[0]), true);
  assert.equal(allowedPointerManagementPath('/api/usage-reports/monthly?year=2026', manifest.api), true);
  // Not in this manifest's list any more, though in the fallback list.
  assert.equal(allowedPointerManagementPath('/api/providers', manifest.api), false);
  assert.equal(allowedPointerManagementPath('/api/providers'), true);
});

test('the proxy never reaches the platform API, sign-in, identity or backups, whatever a manifest lists', () => {
  const manifest = parsePointerUIManifest({ ...base, api: ['/api/platform', '/api/platform/v1/backups', '/api/auth', '/api', '/api/', '/api/stats/../platform',
    '/api/Stats', '/api/oauth/x', '/api/identity', '/api/backups', '/api/a/b/c/d/e', 'api/stats', '/api/%2e%2e', '/api/stats'] });
  assert.deepEqual(manifest?.api, ['/api/stats']);
  for (const prefix of ['/api/platform', '/api/platform/v1', '/api/auth/login', '/api/backup', '/api']) assert.equal(allowedManifestApiPrefix(prefix), false, prefix);
  // A list that names one anyway (the caller passed it unchecked) still refuses it.
  for (const path of ['/api/platform/v1/installations', '/api/auth/me', '/api/backups/x']) {
    assert.equal(allowedPointerManagementPath(path, ['/api/platform', '/api/auth', '/api/backups']), false, path);
  }
  for (const path of ['/api/stats/../platform/v1', '/api/stats/%2e%2e/platform', '/api/stats/..%2fplatform', '/api/stats#x', '/api/stats\\..\\platform']) {
    assert.equal(allowedPointerManagementPath(path, ['/api/stats']), false, path);
  }
  assert.equal(allowedPointerManagementPath('/api/stats/summary', []), false, 'an empty list allows nothing');
  assert.ok(FALLBACK_API_PREFIXES.every(allowedManifestApiPrefix));
});

test('invalid manifests and entries are left out, never trusted', () => {
  for (const bad of [null, [], { ...base, contract: 2 }, { ...base, react: '18' }, { ...base, entry: 'https://evil.test/x.js' },
    { ...base, entry: '../entry-0123456789abcdef.js' }, { ...base, stylesheet: 'styles.css' }]) assert.equal(parsePointerUIManifest(bad), null);
  const manifest = parsePointerUIManifest({ ...base, sections: [
    { id: 'ok', path: '/ok', label: label('Fine'), icon: 'star', order: 1 },
    { id: 'ok', path: '/again', label: label('Same id'), icon: 'star' },
    { id: 'clash', path: '/ok', label: label('Same path'), icon: 'star' },
    { id: 'deep', path: '/a/b', label: label('Two segments'), icon: 'star' },
    { id: 'up', path: '/..', label: label('Up'), icon: 'star' },
    { id: 'long', path: '/long', label: label('x'.repeat(41)), icon: 'star' },
    { id: 'nolabel', path: '/nolabel', label: { de: 'Nur Deutsch' }, icon: 'star' },
    { id: 'adminish', path: '/adminish', label: label('Admin?'), icon: 'star', admin: 'yes' },
    { id: 'Upper', path: '/upper', label: label('Upper'), icon: 'star' },
    { id: 'alias', path: '/alias', label: label('Alias', { ru: 'y'.repeat(41), 'x-evil': 'z' }), icon: 'star', also: ['/ok'] },
    { id: 'spaced', path: '/spaced', label: label('  Two   words '), icon: 'route', order: 0 },
  ] });
  assert.deepEqual(manifest?.sections?.map(section => section.id), ['spaced', 'ok']);
  assert.equal(manifest?.sections?.[0].label.en, 'Two words');
  assert.equal(parsePointerUIManifest({ ...base, sections: [{ id: 'x' }] })?.sections, null, 'no valid section: the fallback menu');
  assert.equal(sectionLabel({ label: { en: 'Models', ru: 'Модели' } }, 'ru-RU'), 'Модели');
  assert.equal(sectionLabel({ label: { en: 'Models' } }, 'fr'), 'Models');
});

test('the asset route serves a further hashed file only when the manifest names it', () => {
  const manifest = parsePointerUIManifest({ ...base, assets: ['chunk-0123456789abcdef.js', 'icons/set-0123456789abcdef.svg', '../server-0123456789abcdef.js', 'server.env'] });
  assert.deepEqual(manifest?.assets, ['chunk-0123456789abcdef.js', 'icons/set-0123456789abcdef.svg']);
  for (const path of ['manifest.json', 'entry-0123456789abcdef.js', 'fonts/0123456789abcdef-plex-sans.woff2']) assert.equal(allowedPointerAssetPath(path), true);
  assert.equal(mayBeManifestAsset('chunk-0123456789abcdef.js'), true);
  assert.equal(mayBeManifestAsset('entry-0123456789abcdef.js'), false, 'already a known name');
  assert.equal(allowedPointerAssetPath('chunk-0123456789abcdef.js'), false);
  assert.equal(allowedPointerAssetPath('chunk-0123456789abcdef.js', manifest), true);
  assert.equal(allowedPointerAssetPath('icons/set-0123456789abcdef.svg', manifest), true);
  assert.equal(allowedPointerAssetPath('other-0123456789abcdef.js', manifest), false);
  for (const path of ['../server.env', 'chunk-0123456789abcdef.js/../../x', 'fonts/%2e%2e/account.json']) assert.equal(allowedPointerAssetPath(path, manifest), false);
});

test('the server reads the manifest once for a while, again on refresh, and never holds a page up', async () => {
  resetPointerUIManifestCache();
  let reads = 0;
  const fetcher = (async () => { reads++; return new Response(JSON.stringify(newer)); }) as typeof fetch;
  assert.deepEqual((await currentPointerUIManifest({ fetcher, now: 1_000 }))?.api, newer.api);
  await currentPointerUIManifest({ fetcher, now: 2_000 });
  assert.equal(reads, 1, 'fresh for a while');
  await currentPointerUIManifest({ fetcher, now: 3_000, refresh: true });
  assert.equal(reads, 1, 'a refresh right after a read waits');
  await currentPointerUIManifest({ fetcher, now: 7_000, refresh: true });
  assert.equal(reads, 2);
  await currentPointerUIManifest({ fetcher, now: 40_000 });
  assert.equal(reads, 3, 'read again once stale');
  resetPointerUIManifestCache();
  const down = (async () => { throw new Error('unreachable'); }) as typeof fetch;
  assert.equal(await currentPointerUIManifest({ fetcher: down, now: 50_000 }), null);
  const invalid = (async () => new Response('{"contract":1}')) as typeof fetch;
  resetPointerUIManifestCache();
  assert.equal(await currentPointerUIManifest({ fetcher: invalid, now: 60_000 }), null);
});

test('a page render waits only a short while for the manifest', async () => {
  resetPointerUIManifestCache();
  // A Pointer that does not answer: the read stays pending (it would time out on its own after 2 s).
  const hanging = (() => new Promise<Response>(() => undefined)) as typeof fetch;
  void currentPointerUIManifest({ fetcher: hanging });
  const started = Date.now();
  assert.equal(await pointerSectionsForRender(50), null, 'the fallback menu');
  assert.ok(Date.now() - started < 1_000);
  resetPointerUIManifestCache();
  await currentPointerUIManifest({ fetcher: (async () => new Response(JSON.stringify(newer))) as typeof fetch });
  assert.deepEqual((await pointerSectionsForRender(50))?.map(section => section.id), ['models', 'providers', 'instances', 'usage', 'admin']);
  resetPointerUIManifestCache();
});
