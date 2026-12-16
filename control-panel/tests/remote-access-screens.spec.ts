/**
 * Away from home on the screens: the app's section (one next step at a time, the two switches, Check again, Details),
 * Settings → Network's "Away from home" tab, the install dialog's line and the routes behind them. The step rules are
 * pure; the rest is checked in the source, as the other screen specs do, and the messages in every language.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { currentStep, offeredRoute } from '../src/components/market/app-remote-access';
import { networkTabFromParam } from '../src/components/settings-shell/network-tabs';

const root = process.env.CONTROL_PANEL_ROOT || path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

test('one step at a time, from the app\'s own state', () => {
  assert.equal(currentStep('sign-in'), 0);
  assert.equal(currentStep('waiting'), 1);
  assert.equal(currentStep('connected'), 2);
  for (const state of ['starting', 'error', 'stopped', 'unknown'] as const) assert.equal(currentStep(state), null);
  assert.equal(offeredRoute({ homeNetwork: false, homeCidr: '192.0.2.0/24', boxAddress: '192.0.2.10' }), '192.0.2.10/32');
  assert.equal(offeredRoute({ homeNetwork: true, homeCidr: '192.0.2.0/24', boxAddress: '192.0.2.10' }), '192.0.2.0/24');
  assert.equal(offeredRoute({ homeNetwork: true, homeCidr: null, boxAddress: '192.0.2.10' }), null);
});

test('the section: admins only, mounted for apps with no web page, links only to https and opened apart', () => {
  const section = read('src/components/market/app-remote-access.tsx');
  assert.match(section, /id="away-from-home"/);
  assert.match(section, /target="_blank" rel="noopener noreferrer"/);
  assert.match(section, /payload\.code === 'not-remote-access'\) \{ setAbsent\(true\)/, 'other apps show nothing');
  assert.match(section, /method: 'PUT'/);
  // A dashboard app's client may not see the resource (Pangolin): its values stay on show once connected.
  assert.match(section, /index === 1 && view\.routes === 'dashboard' && \(state === 'now' \|\| step === 2\)/);
  assert.match(section, /t\('checkHint', \{ network, box, app: appName \}\)/);
  const page = read('src/components/settings-shell/apps-client.tsx');
  assert.match(page, /isAdmin && isUserApp && unifiedApp\?\.noWebAddress && <AppRemoteAccess/);

  const route = read('src/app/api/apps/[name]/remote-access/route.ts');
  assert.match(route, /if \(!session\.isAdmin\)/);
  assert.match(route, /verifyCSRFToken/);
  assert.match(route, /withAppLifecycle\(name, \(\) =>\s*withAppNetworkOperationLock\(name, 'home-network'/);
  const list = read('src/app/api/market/remote-access/route.ts');
  assert.match(list, /if \(!session\.isAdmin\)/);
});

test('Settings → Network has an Away from home tab; the old address opens it; the generic switch hides', () => {
  assert.equal(networkTabFromParam('remote'), 'remote');
  assert.equal(networkTabFromParam('nonsense'), 'address');
  const client = read('src/components/settings-shell/network-client.tsx');
  assert.match(client, /\{ id: "remote", label: t\("tabs\.remote"\) \}/);
  assert.match(client, /active === "remote" && <AwayFromHomePanel \/>/);
  assert.match(read('src/app/settings/(shell)/remote-access/page.tsx'), /redirect\("\/settings\/network\?tab=remote"\)/);
  const panel = read('src/components/settings-shell/away-from-home-panel.tsx');
  assert.match(panel, /\/market\?category=away-from-home/);
  assert.doesNotMatch(panel, /github|blob\/main/i, 'no docs link that only exists once a release is stable');
  assert.match(read('src/components/market/app-devices.tsx'), /networkStatus\?\.awayFromHome \? null : networkStatus/);
  assert.match(read('src/components/market/install-dialog.tsx'), /app\.remoteAccess\s*\? marketStore\("install\.awayFromHome"/);
});

test('every language says it, with the same placeholders', () => {
  const languages = ['en', 'de', 'es', 'fr', 'ru'];
  const catalogues = Object.fromEntries(languages.map((language) => [language, JSON.parse(read(`messages/${language}.json`))]));
  const keys = (value: unknown, prefix = ''): string[] => value && typeof value === 'object'
    ? Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => keys(child, `${prefix}${key}.`))
    : [prefix.slice(0, -1)];
  const english = keys(catalogues.en.awayFromHome);
  assert.ok(english.includes('steps.signIn') && english.includes('network.state.sign-in') && english.includes('notice.signInTitle'));
  for (const language of languages.slice(1)) {
    assert.deepEqual(keys(catalogues[language].awayFromHome).sort(), [...english].sort(), language);
    assert.equal(typeof catalogues[language].settingsServer.network.tabs.remote, 'string');
    assert.match(catalogues[language].marketStore.install.awayFromHome, /\{network\}.*\{site\}|\{site\}.*\{network\}/);
  }
});
