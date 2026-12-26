import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

test('an off app keeps its settings section without mounting the frame or starting the sign-in timer', () => {
  const root = process.env.CONTROL_PANEL_ROOT;
  const client = readFileSync(join(root, 'src/components/settings-shell/apps-client.tsx'), 'utf8');
  const section = client.split('<AppSection id="settings"')[1].split('</AppSection>')[0];
  const [off, on] = section.split(') : drawerApp && (');
  assert.match(off, /\{off\b[^?]*\? \(/);
  assert.match(off, /t\("tabs.embedOff"/);
  assert.doesNotMatch(off, /AppSettingsEmbed|iframe|embedHelp|<a /);
  assert.match(on, /<AppSettingsEmbed /);
  const messages = JSON.parse(readFileSync(join(root, 'messages/en.json'), 'utf8'));
  assert.match(messages.settingsApps.tabs.embedOff, /is off.*turn it on/i);
});

test('a stopped app keeps the panel its installed version declares, regardless of the Market listing', async () => {
  const root = process.env.CONTROL_PANEL_ROOT;
  const ts = createRequire(join(root, 'package.json'))('typescript');
  const path = join(root, 'src/app/api/apps/unified/route.ts');
  const route = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const installed = [
    { appId: 'editor', enabled: false },
    { appId: 'reader', desiredState: 'stopped' },
    { appId: 'simple', enabled: false },
    { appId: 'unavailable', enabled: false },
  ].map(app => ({ ...app, containers: [] }));
  const deps = {
    'next/server': { NextResponse: Response },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }) },
    '@/lib/incus/server': { incusRequest: async () => ({ metadata: [] }) },
    '@/lib/incus/container-ip': { runningInstanceAddress: async () => ({ address: null }) },
    '@/lib/market/app-icons-sync': { iconsOfInstalled: async () => new Map(), darkIconAddress: () => undefined },
    '@/lib/spine/client': { spineClient: { status: async () => null } },
    '@/lib/apps/definitions': { APP_DEFINITIONS: [] },
    '@/lib/releases/installed-release': { installedRelease: async () => null },
    '@/lib/apps/update-cache': { getLastCheckedAt: () => null, isCheckInProgress: () => false },
    '@/lib/infrastructure/system-updater': { planSystemUpdates: async () => [] },
    '@/lib/market/installed-apps': { getAllInstalledApps: async () => [] },
    '@/lib/market/metadata': { listReadableInstalledApps: async () => installed },
    '@/lib/market/frozen-manifest': { readInstalledAppManifest: async id => {
      if (id === 'unavailable') throw new Error('cannot read installed manifest');
      return {
        metadata: { name: id },
        capabilities: { settings_panel: id === 'editor' },
        surfaces: id === 'reader' ? [{ kind: 'settings-panel' }] : [],
      };
    } },
    '@/lib/market/catalog': { fetchManifest: async () => ({
      metadata: { name: 'Market name' }, capabilities: { settings_panel: true }, surfaces: [],
    }) },
    '@/lib/apps/lxd-updates': {}, '@/lib/version': {}, '@/lib/apps/unfinished-removal': {},
    '@/lib/market/household-folders': {
      emptyHouseholdRecord: () => ({}), readHouseholdRecord: async () => ({}), installedFolderView: () => ({ folders: [], whole: [] }),
    },
  };
  const api = {};
  new Function('require', 'exports', route)(name => deps[name], api);
  const response = await api.GET(new Request('http://box/api/apps/unified'));
  assert.equal(response.status, 200);
  const { apps } = await response.json();
  assert.equal(apps.length, installed.length);
  assert.deepEqual(Object.fromEntries(apps.map(app => [app.id, !!app.hasSettingsPanel])), {
    editor: true, reader: true, simple: false, unavailable: false,
  });
  assert.equal(apps.find(app => app.id === 'unavailable').displayName, 'Market name');
});
