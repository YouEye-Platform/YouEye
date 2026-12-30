import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { appTabFromLink, appTabs, hasAppSettingsPanel, SECTION_TAB } from '../src/components/settings-shell/app-tabs';

for (const hasOwnSettings of [true, false]) {
  const resolve = (tab: string | null, hash = '') => appTabFromLink(tab, hash, { hasOwnSettings });
  const first = hasOwnSettings ? 'app-settings' : 'overview';
  test(`app tabs, defaults and old links (own settings: ${hasOwnSettings})`, () => {
    const ids = [...(hasOwnSettings ? ['app-settings'] : []), 'overview', 'access', 'connections', 'updates', 'advanced'];
    assert.deepEqual(appTabs(hasOwnSettings), ids);
    for (const tab of ids) assert.deepEqual(resolve(tab), { tab, section: null });
    assert.deepEqual(resolve('overview', '#ports'), { tab: 'overview', section: null });
    assert.deepEqual(resolve('overview', '#name-and-icon'), { tab: 'overview', section: 'name-and-icon' });
    assert.deepEqual(resolve('advanced', '#diagnostics'), { tab: 'advanced', section: 'diagnostics' });
    assert.deepEqual(resolve('connections', '#ports'), { tab: 'connections', section: 'ports' });
    for (const id of [null, '', 'other', 'app-settings', 'constructor']) {
      assert.deepEqual(resolve(id), { tab: first, section: null });
    }
    for (const [id, tab, section] of [
      ['manage', 'access', 'access'], ['ai', 'connections', 'ai'], ['branding', 'overview', 'name-and-icon'],
      ['permissions', 'access', 'permissions'], ['network', 'connections', 'connections'],
      ['link-handling', 'advanced', 'diagnostics'],
    ]) assert.deepEqual(resolve(id, '#ports'), { tab, section });
    assert.deepEqual(resolve('other', '#default%2Dsign-in'), { tab: 'access', section: 'default-sign-in' });
    for (const hash of ['#%', '#unknown', '#toString']) assert.deepEqual(resolve(null, hash), { tab: first, section: null });
  });

  test(`all app section anchors (own settings: ${hasOwnSettings})`, () => {
    const groups = {
      'app-settings': ['settings'], overview: ['name-and-icon'],
      access: ['access', 'away-from-home', 'default-sign-in', 'permissions'],
      connections: ['ai', 'connections', 'notifications', 'devices', 'ports'], updates: ['updates'],
      advanced: ['inputs', 'default-look', 'diagnostics', 'uninstall'],
    };
    assert.deepEqual(Object.values(groups).flat().sort(), Object.keys(SECTION_TAB).sort());
    for (const [tab, sections] of Object.entries(groups)) {
      for (const section of sections) assert.deepEqual(resolve(null, '#' + section),
        section === 'settings' && !hasOwnSettings ? { tab: first, section: null } : { tab, section });
    }
  });
}

import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import messages from '../messages/en.json';
import { AppOverview, AppTabBar } from '../src/components/settings-shell/app-tab-navigation';

const usage = { href: '/settings/system/usage/editor', title: 'Usage', hint: 'What it takes' };

function buttons(node: ReactNode): Array<{ onClick: () => void; onKeyDown: (event: object) => void }> {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick: () => void; onKeyDown: (event: object) => void }>(node)) return [];
  return node.type === 'button' ? [node.props] : buttons(node.props.children);
}

test('Overview rows, approval and update counts, and keyboard selection use the same destinations', () => {
  const selected: string[] = [];
  const nav = {
    t: createTranslator({ locale: 'en', messages, namespace: 'settingsApps' }),
    title: 'Editor', hasOwnSettings: false, waiting: 0, updateAvailable: false,
    select: (id: string) => selected.push(id),
  };
  const overview = () => AppOverview({ nav, usage, version: '1.0', updateInfo: '1.0 → 1.1',
    connection: nav.waiting ? { from: 'Reader', to: 'Editor' } : undefined });
  const bar = () => AppTabBar({ nav, active: 'overview' });
  const plain = renderToStaticMarkup(overview());
  assert.match(plain, /At a glance.*Access.*Connections.*Updates.*Version 1.0, no update available/);
  assert.match(plain, /<a [^>]*href="\/settings\/system\/usage\/editor"[^>]*>.*Usage.*What it takes/);
  assert.doesNotMatch(plain, /waiting for you|1.1|Advanced/);
  assert.doesNotMatch(renderToStaticMarkup(bar()), /waiting for you/);
  for (const row of buttons(overview())) row.onClick();
  assert.deepEqual(selected.splice(0), ['access', 'connections', 'updates']);

  nav.hasOwnSettings = true;
  nav.waiting = 1;
  const waiting = renderToStaticMarkup(overview());
  assert.match(waiting, /Reader can use Editor.*Review it.*At a glance.*Editor.*Access.*Connections.*1 waiting for you.*Updates/);
  assert.match(renderToStaticMarkup(bar()), /app-tab-connections[^]*?1 waiting for you[^]*?app-tab-updates/);
  assert.equal(waiting.match(/waiting for you/g)?.length, 1);
  nav.updateAvailable = true;
  for (const tree of [bar(), overview()]) assert.equal(renderToStaticMarkup(tree).match(/1 waiting for you/g)?.length, 2);
  assert.match(renderToStaticMarkup(overview()), /Version 1.1 is ready/);
  for (const row of buttons(overview())) row.onClick();
  assert.deepEqual(selected.splice(0), ['connections', 'updates', 'app-settings', 'access', 'connections', 'updates']);

  const tabs = buttons(bar());
  for (const [index, key] of [[0, 'ArrowLeft'], [5, 'ArrowRight'], [2, 'End'], [3, 'Home'], [1, 'ArrowRight'], [0, 'Tab']] as const) {
    tabs[index].onKeyDown({ key, preventDefault() {} });
  }
  assert.deepEqual(selected, ['advanced', 'app-settings', 'advanced', 'app-settings', 'access']);
  const markup = renderToStaticMarkup(createElement(AppTabBar, { nav, active: 'overview' }));
  assert.equal(markup.match(/tabindex="0"/gi)?.length, 1);
  assert.match(markup, /id="app-tab-overview" aria-selected="true"/);
});

test('off-screen badge text is positioned within the scrollable tab row', () => {
  const nav = {
    t: createTranslator({ locale: 'en', messages, namespace: 'settingsApps' }),
    title: 'Editor', hasOwnSettings: true, waiting: 0, updateAvailable: true, select() {},
  };
  const markup = renderToStaticMarkup(createElement(AppTabBar, { nav, active: 'app-settings' }));
  assert.match(markup, /role="tablist"[^>]*class="relative [^"]*overflow-x-auto/);
  assert.match(markup, /class="sr-only">1 waiting for you/);
});

test('Updates distinguishes the installed version from a missing update version', () => {
  const nav = {
    t: createTranslator({ locale: 'en', messages, namespace: 'settingsApps' }),
    title: 'Editor', hasOwnSettings: false, waiting: 0, updateAvailable: true, select() {},
  };
  const render = (version?: string, updateInfo?: string) =>
    renderToStaticMarkup(AppOverview({ nav, usage, version, updateInfo }));
  assert.match(render('1.0'), /Version 1.0, update available/);
  assert.match(render(), /Update ready/);
  assert.match(render(undefined, ' → 1.1'), /Version 1.1 is ready/);
  nav.updateAvailable = false;
  assert.match(render(), /No update available/);
});

test('the Updates row says when updates are blocked', () => {
  for (const locale of ['en', 'de', 'es', 'fr', 'ru']) {
    const catalogue = JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), 'utf8')) as typeof messages;
    const t = createTranslator({ locale, messages: catalogue, namespace: 'settingsApps' });
    const nav = { t, title: 'Editor', hasOwnSettings: false, waiting: 0, updateAvailable: false, select() {} };
    const render = (updateBlocked: boolean, version?: string, updateInfo?: string) =>
      renderToStaticMarkup(createElement(AppOverview, { nav, usage, version, updateInfo, updateBlocked }));
    const noUpdate = [t('tabs.noUpdate'), t('tabs.versionCurrent', { version: '1.0' })];
    for (const version of ['1.0', undefined]) {
      const markup = render(true, version);
      for (const text of noUpdate) assert.ok(!markup.includes(text), `${locale}: ${text}`);
      assert.ok(markup.includes(version ? t('tabs.versionBlocked', { version }) : t('tabs.blocked')), locale);
      assert.notEqual(markup, render(false, version));
    }
    // An update that can be installed is what counts.
    nav.updateAvailable = true;
    assert.ok(render(true, '1.0', '1.0 → 1.1').includes(t('tabs.versionReady', { version: '1.1' })));
  }
  assert.equal(messages.settingsApps.tabs.versionBlocked, 'Version {version}, updates are blocked');
});

test('turning off an app can remove its drawer entry without losing its own settings tab', () => {
  const drawer = { hasSettingsPanel: true, subdomain: 'notes' };
  assert.equal(hasAppSettingsPanel(true, undefined, true), true);
  assert.equal(hasAppSettingsPanel(true, drawer, undefined), true);
  assert.equal(hasAppSettingsPanel(true, undefined, undefined), false);
  // The installed flag never creates an embed without a usable drawer address.
  assert.equal(hasAppSettingsPanel(false, undefined, true), false);
  assert.equal(hasAppSettingsPanel(false, { hasSettingsPanel: true }, true), false);
  assert.equal(hasAppSettingsPanel(false, drawer, undefined), true);
});
