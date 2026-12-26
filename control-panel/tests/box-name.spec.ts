// Run: node --import tsx --test tests/box-name.spec.ts
// The box's own name in Settings', the Market's and setup's titles: the name the household gave it, never the
// product's; and a header title that can be read on the page in light and in dark.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { boxName } from '@youeye/branding/page-title';
import { loadRoute } from '../../ui/tests/support/load-module';

(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }) => void> })._extensions['.css'] = m => { m.exports = {}; };
const APP = join(import.meta.dirname, '..');
const messages = (locale: string) => JSON.parse(readFileSync(join(APP, 'messages', `${locale}.json`), 'utf8'));
const plain = { fontFamily: 'Inter', fontSize: '1.5rem', fontWeight: 700, letterSpacing: '0', color: '#d32f2f',
  gradient: null as null | { enabled: boolean; from: string; to: string; direction: string }, textShadow: 'none', textTransform: 'none' };

async function header(site_name: string | undefined, options: { style?: object; page?: string; locale?: string } = {}) {
  const { HeaderTitle } = await import('../src/components/control-surface/control-header');
  const locale = options.locale ?? 'en';
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: 'UTC' },
    createElement(HeaderTitle, { branding: { site_name, site_name_style: options.style as never }, page: options.page })));
}

test('the header of Settings and the Market says the box\'s name, or what the page is on a box nobody named', async () => {
  assert.match(await header('Kitchen'), />Kitchen</);
  for (const name of ['YouEye', ' youeye ', '', undefined]) {
    const html = await header(name);
    assert.match(html, />Settings</, String(name));
    assert.doesNotMatch(html, /youeye/i, String(name));
  }
  assert.match(await header('YouEye', { locale: 'ru' }), />Настройки</);
  assert.match(await header('YouEye', { page: 'Market' }), />Market</);
  assert.match(await header('Kitchen', { page: 'Market' }), />Kitchen</);
});

test('until the name is known the title\'s place is empty, and the link around it still has a name', async () => {
  const { HeaderTitle } = await import('../src/components/control-surface/control-header');
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'en', messages: messages('en'), timeZone: 'UTC' },
    createElement(HeaderTitle, { branding: undefined, page: 'Market' })));
  assert.equal(html, '<span class="block h-9"><span class="sr-only">Home</span></span>');
  const unanswered = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'en', messages: messages('en'), timeZone: 'UTC' },
    createElement(HeaderTitle, { branding: undefined, page: 'Market', unknown: true })));
  assert.match(unanswered, />Market</, 'a dashboard that does not answer leaves the page its own name');
});

test('the header\'s title can be read in light and dark; a colour that can be read stays', async () => {
  const at = (html: string, name: string) => html.match(new RegExp(`${name}:([^;"]+)`))?.[1];
  const sides = async (style: object) => {
    const html = await header('Kitchen', { style: { ...plain, ...style } });
    return [at(html, '--ye-title-light') ?? 'own', at(html, '--ye-title-dark') ?? 'own'];
  };
  const text = 'var(--foreground)';
  assert.deepEqual(await sides({ color: '#ffffff' }), [text, '#ffffff']);
  assert.deepEqual(await sides({ color: '#111827' }), ['#111827', text]);
  assert.deepEqual(await sides({ color: '#d32f2f' }), ['own', 'own'], 'a brand colour, both');
  assert.deepEqual(await sides({ color: 'rgba(0, 0, 0, 0.1)' }), [text, text], 'nearly clear');
  assert.deepEqual(await sides({ color: 'rebeccapurple' }), ['own', 'own'], 'a colour it can\'t read is left alone');
  const gradient = (from: string, to: string) => ({ gradient: { enabled: true, from, to, direction: '90deg' } });
  assert.deepEqual(await sides(gradient('#ffffff', '#d32f2f')), ['own', 'own'], 'one end can be read');
  assert.deepEqual(await sides(gradient('#ffffff', '#fff7cc')), [text, 'transparent']);
  assert.equal(at(await header('Kitchen', { style: { ...plain, ...gradient('#ffffff', '#fff7cc') } }), '--ye-title-light-image'), 'none');
});

test('only a title on the page\'s own background changes: a preview keeps the colour that was picked', async () => {
  const { SiteName } = await import('../src/components/control-surface/site-name');
  const html = renderToStaticMarkup(createElement(SiteName, { name: 'Kitchen', style: { ...plain, color: '#ffffff' } as never }));
  assert.match(html, /[";]color:#ffffff/);
  assert.doesNotMatch(html, /ye-title/);
});

/** What a layout's metadata or the manifest says on a box named `name`, in `locale`. */
async function titleOf(file: string, name: string, locale = 'en') {
  const catalogue = messages(locale);
  const path = join(APP, 'src/app', file);
  const intl = { getTranslations: async (namespace: string) => createTranslator({ locale, messages: catalogue, namespace }) };
  const siteConfig = { getSiteConfig: async () => ({ site_name: name }) };
  const branding = { boxName };
  const mocks: Record<string, unknown> = {
    'next-intl/server': intl, '@/lib/site-config': siteConfig, '@youeye/branding/page-title': branding,
    '@/lib/page-title': loadRoute(new URL('../src/lib/page-title.ts', import.meta.url),
      { '@/lib/site-config': siteConfig, '@youeye/branding/page-title': branding }),
  };
  for (const [, from] of readFileSync(path, 'utf8').matchAll(/^import (?:type )?(?:.* from )?["']([^"']+)["'];$/gm)) mocks[from] ??= {};
  const page = loadRoute(new URL(`file://${path}`), mocks) as unknown as Record<string, () => Promise<any>>;
  return (page.generateMetadata ?? page.default)();
}

test('tab titles, the home-screen name and the installed app\'s name follow the same rule', async () => {
  const root = await titleOf('layout.tsx', 'YouEye', 'fr');
  assert.deepEqual([root.title, root.appleWebApp.title], ['Paramètres', 'Paramètres']);
  assert.equal((await titleOf('layout.tsx', 'Kitchen')).title, 'Kitchen');
  assert.equal((await titleOf('market/layout.tsx', 'YouEye', 'ru')).title, 'Маркет');
  assert.equal((await titleOf('market/layout.tsx', 'Kitchen')).title, 'Kitchen');
  // Setup is the product's own until the box has a name.
  for (const page of ['setup/layout.tsx', 'setup-complete/layout.tsx', 'onboarding/page.tsx']) {
    assert.equal((await titleOf(page, 'YouEye')).title, 'YouEye', page);
    assert.equal((await titleOf(page, 'Kitchen')).title, 'Kitchen', page);
  }
  const unnamed = await titleOf('manifest.ts', 'YouEye');
  assert.deepEqual([unnamed.name, unnamed.short_name], ['Settings', 'Settings']);
  const named = await titleOf('manifest.ts', 'Kitchen');
  assert.deepEqual([named.name, named.short_name], ['Kitchen Control Panel', 'Kitchen Control']);
});

test('an app with Drive\'s address, installed or with kept data, takes it from Drive\'s pages', async () => {
  const held = async (installed: string[], kept: string[]) => {
    const web = loadRoute(new URL('../src/lib/drive/web.ts', import.meta.url), {
      '@/lib/market/metadata': { listInstalledApps: async () => installed, listRetainedApps: async () => kept },
      '@/lib/market/app-routes': { appHosts: (app: string, domain: string) => [`${app}.${domain}`] },
    }) as unknown as { driveHostHeldByApp(domain: string): Promise<boolean> };
    return web.driveHostHeldByApp('example.test');
  };
  assert.deepEqual([await held(['notes'], []), await held(['notes', 'Drive'], []), await held([], ['drive'])], [false, true, true]);
});
