import { appTabFromLink } from '../src/components/settings-shell/app-tabs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

// Old Settings addresses keep working after the Settings redesign: bookmarks, links in older docs and the
// native apps' header config (`app_settings_url` = `/settings/apps/<id>?tab=app-settings`).
const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const page = (route: string) => read(`src/app/settings/(shell)/${route}/page.tsx`);

const REDIRECTS: [string, string][] = [
  // moved by the redesign
  ['about', '/settings/general'],
  ['about/licenses', '/settings/general/licenses'],
  ['branding', '/settings/general/title'],
  // older moves, kept
  ['containers', '/settings/system/usage'],
  ['dns', '/settings/network?tab=dns'],
  ['apps-list', '/settings/app-management'],
  ['app-management', '/settings/apps'],
  ['accounts', '/settings'],
  ['market', '/market'],
  // the old console-access alias: Away from home lives in Settings → Network now (console access: System → SSH)
  ['remote-access', '/settings/network?tab=remote'],
];

for (const [from, to] of REDIRECTS) {
  test(`/settings/${from} redirects to ${to}`, () => {
    const source = page(from);
    const escaped = to.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    assert.match(source, new RegExp(`redirect\\("${escaped}"\\);`));
    // A redirect page renders nothing else.
    assert.doesNotMatch(source, /return\s*\(?\s*</);
  });
}

test('/settings/network?tab=dns opens the DNS tab, ?tab=remote Away from home', () => {
  assert.match(read('src/components/settings-shell/network-tabs.ts'), /if \(tab === "dns" \|\| tab === "remote" \|\| tab === "routes"\) return tab;/);
  assert.match(page('network'), /<NetworkClient initialTab=\{networkTabFromParam\(tab\)\} \/>/);
});

test('/settings/apps/<id>?tab=app-settings lands on the app\'s settings section', () => {
  const client = read('src/components/settings-shell/apps-client.tsx');
  assert.deepEqual(appTabFromLink('app-settings', '', { hasOwnSettings: true }), { tab: 'app-settings', section: null });
  assert.match(client, /const requestedTab = searchParams\.get\("tab"\)/);
  assert.match(client, /appTabFromLink\(requestedTab, hash, \{ hasOwnSettings: hasAppSettings \}\)/);
  assert.match(client, /<TabSections shown=\{!tabbed \|\| tab === "app-settings"\}>\s*\{hasAppSettings/);
  assert.match(client, /document\.getElementById\(target\)/);
  // The settings section is the app's own settings page.
  assert.match(client, /<AppSection id="settings" title=\{t\("appSettings"\)\}>\s*\{off && !\(stoppedForNow && ranHere\) \? \(\s*<p [^]*?<\/p>\s*\) : drawerApp && \(\s*<AppSettingsEmbed key=\{drawerApp\.url \|\| drawerApp\.subdomain\} app=\{drawerApp\} shown=\{!tabbed \|\| tab === "app-settings"\} starts=\{powerChanges \+ settles\} \/>/);
  // The section is a real anchor: AppSection renders its id.
  assert.match(read('src/components/settings-shell/app-section.tsx'), /id=\{id\}/);
});

test('a first visit to embedded settings can recover when the app needs sign-in outside the frame', () => {
  const client = read('src/components/settings-shell/apps-client.tsx');
  const embed = client.slice(client.indexOf('function AppSettingsEmbed'), client.indexOf('type AppAIStatus'));
  assert.match(embed, /setTimeout\(\(\) => setTimedOut\(true\)/);
  assert.match(embed, /target="_blank" rel="noopener noreferrer"/);
  assert.match(embed, /setAttempt\(.*\+ 1\)/);
  assert.match(embed, /<iframe\s+key=\{asked\}/);
});

test('transparent app settings keep the app’s own surface in both themes', () => {
  const client = read('src/components/settings-shell/apps-client.tsx');
  const embed = client.slice(client.indexOf('function AppSettingsEmbed'), client.indexOf('type AppAIStatus'));
  assert.match(embed, /colorScheme: "normal"/);
  assert.match(embed, /ready \? "-mx-4 overflow-x-auto"/);
});
