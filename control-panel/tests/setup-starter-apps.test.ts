// Run: node --import tsx --test tests/setup-starter-apps.test.ts
// The setup's starter apps: only what the Market lists and installs without a question, in list order, and every
// line in all five languages.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  installQuestion, STARTER_APP_IDS, STARTER_GROUPS, STARTER_LINE_MAX, starterAppMessageKey, starterApps,
  type StarterMarket,
} from '../src/lib/setup/starter-apps';
import type { AppManifest } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';
import { load } from './fixtures/market-world';

const root = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');
const LANGUAGES = ['en', 'ru', 'es', 'de', 'fr'];

/** A market that lists the given apps, each asking nothing unless `manifests` says otherwise. */
function market(ids: readonly string[], manifests: Record<string, AppManifest | Error> = {}, bundles: string[] = []): StarterMarket {
  return {
    apps: ids.map((id) => ({ id, name: `Name of ${id}`, icon: `h/files/${'a'.repeat(64)}.svg` })),
    bundles,
    async manifest(appId) {
      const fixed = manifests[appId];
      if (fixed instanceof Error) throw fixed;
      return fixed ?? appFixture({ id: appId });
    },
    folders: async () => null,
  };
}

test('a Market without kavita drops only kavita; the rest keep the list order', async () => {
  const skipped: string[] = [];
  const list = await starterApps(async () => market(STARTER_APP_IDS.filter((id) => id !== 'kavita')), (skip) => skipped.push(skip.appId));
  assert.equal(list.reason, undefined);
  assert.deepEqual(list.groups.map((group) => group.id), STARTER_GROUPS.map((group) => group.id));
  assert.deepEqual(list.groups.flatMap((group) => group.apps.map((app) => app.id)), STARTER_APP_IDS.filter((id) => id !== 'kavita'));
  assert.deepEqual(skipped, ['kavita']);
  const immich = list.groups[0].apps[0];
  assert.deepEqual(immich, { id: 'immich', name: 'Name of immich', icon: `h/files/${'a'.repeat(64)}.svg`, iconDark: 'tile' });
});

test('a group whose apps are all gone goes too', async () => {
  const list = await starterApps(async () => market(STARTER_APP_IDS.filter((id) => id !== 'immich')));
  assert.equal(list.groups.some((group) => group.id === 'photos'), false);
});

test('an unreadable Market gives no groups and the reason', async () => {
  const list = await starterApps(async () => { throw new Error('The market has not been read yet'); });
  assert.deepEqual(list, { groups: [], reason: 'The market has not been read yet' });
});

const ASKING: Record<string, () => AppManifest> = {
  'a sign-in the owner chooses': () => appFixture({ id: 'jellyfin', requires: { youeye: '>=0.10.0' },
    credentials: [{ label: 'Admin', username: 'admin', password: 'pw', id: 'admin', choose: { password: true } }] }),
  'a required input': () => appFixture({ id: 'jellyfin', requires: { youeye: '>=0.6.21' },
    inputs: { key: { label: 'Key', secret: true, required: true } } }),
  'YouEye AI': () => appFixture({ id: 'jellyfin', ai: { env: { OPENAI_API_KEY: '${ai.api_key}' } } }),
  'a GPU it can\'t do without': () => appFixture({ id: 'jellyfin', requires: { youeye: '>=0.10.0' }, gpu: { use: ['video'], need: 'required' } }),
  'a VPN service': () => appFixture({ id: 'jellyfin', port: undefined, internet: true, health: { command: ['tailscale', 'status'] },
    remote_access: { network: 'Tailscale', routes: 'advertised' }, requires: { youeye: '>=0.10.0' } }),
};

for (const [what, fixture] of Object.entries(ASKING)) {
  test(`an app whose install asks for ${what} is never offered`, async () => {
    const manifest = fixture();
    assert.notEqual(installQuestion(manifest), null);
    const skipped: Array<{ appId: string; reason: string }> = [];
    const list = await starterApps(async () => market(STARTER_APP_IDS, { jellyfin: manifest }), (skip) => skipped.push(skip));
    assert.equal(list.groups.flatMap((group) => group.apps).some((app) => app.id === 'jellyfin'), false);
    assert.deepEqual(skipped.map((skip) => skip.appId), ['jellyfin']);
  });
}

test('optional choices are left at their defaults: an optional input, an optional GPU, a plain credential', () => {
  assert.equal(installQuestion(appFixture({ inputs: { contact: { label: 'Contact', required: false } }, requires: { youeye: '>=0.6.21' } })), null);
  assert.equal(installQuestion(appFixture({ gpu: { use: ['video'] }, requires: { youeye: '>=0.10.0' } })), null);
  assert.equal(installQuestion(appFixture({ credentials: [{ label: 'Admin', username: 'admin', password: 'admin_password' }] })), null);
});

test('a bundle, or an app this box can\'t use (too new, broken), is never offered', async () => {
  const list = await starterApps(async () => market(STARTER_APP_IDS, { navidrome: new Error('This app needs YouEye ≥ 9.0') }, ['immich']));
  const offered = list.groups.flatMap((group) => group.apps.map((app) => app.id));
  assert.equal(offered.includes('navidrome'), false);
  assert.equal(offered.includes('immich'), false);
  assert.equal(offered.length, STARTER_APP_IDS.length - 2);
});

test('an app says which household folders it will see; one whose folders the box would refuse is left out, with why', async () => {
  const view = { folders: [{ kind: 'photos', access: 'read' as const, space: 'personal', private: true, names: { en: 'Photos', ru: 'Фото', es: 'Fotos', de: 'Fotos', fr: 'Photos' } }], whole: [] };
  const skipped: Array<{ appId: string; reason: string }> = [];
  const list = await starterApps(async () => ({
    ...market(STARTER_APP_IDS),
    async folders(manifest) {
      switch (manifest.metadata.id) {
        case 'immich': return { view, internet: true, problems: [] };
        case 'jellyfin': return { view: { folders: [], whole: [] }, internet: false, problems: ['Only apps the Market lets change all of Media may use it whole.'] };
        case 'navidrome': throw new Error('the record is damaged');
        default: return null;
      }
    },
  }), (skip) => skipped.push(skip));
  const apps = new Map(list.groups.flatMap((group) => group.apps.map((app) => [app.id, app] as const)));
  assert.deepEqual(apps.get('immich')?.folders, { view, internet: true });
  assert.equal('folders' in apps.get('kavita')!, false);
  assert.equal(apps.size, STARTER_APP_IDS.length - 2);
  assert.deepEqual(skipped, [
    { appId: 'jellyfin', reason: 'Only apps the Market lets change all of Media may use it whole.' },
    { appId: 'navidrome', reason: 'its household folders could not be read: the record is damaged' },
  ]);
});

test('the list holds 17 apps in six groups, each once', () => {
  assert.equal(STARTER_GROUPS.length, 6);
  assert.equal(STARTER_APP_IDS.length, 17);
  assert.equal(new Set(STARTER_APP_IDS).size, STARTER_APP_IDS.length);
});

test('every group title and line is there in all five languages; English lines fit one row', () => {
  for (const language of LANGUAGES) {
    const messages = JSON.parse(readFileSync(path.join(root, 'messages', `${language}.json`), 'utf8')).starterApps;
    assert.ok(messages, `${language}: starterApps`);
    for (const group of STARTER_GROUPS) assert.ok(messages.groups?.[group.id]?.trim(), `${language}: groups.${group.id}`);
    for (const appId of STARTER_APP_IDS) {
      const line = messages.apps?.[starterAppMessageKey(appId)];
      assert.ok(typeof line === 'string' && line.trim(), `${language}: apps.${starterAppMessageKey(appId)}`);
      if (language === 'en') assert.ok(line.length <= STARTER_LINE_MAX, `${appId}: ${line.length} characters`);
      // The task first, never the app's own name.
      assert.equal(line.toLowerCase().includes(appId.split('-')[0]), false, `${language}: ${appId} names itself`);
    }
    // No more lines than apps: a line left over is a removed app's.
    assert.deepEqual(Object.keys(messages.apps).sort(), STARTER_APP_IDS.map(starterAppMessageKey).sort());
  }
});

test('the untranslated baseline admits nothing of the picker', () => {
  const baseline = readFileSync(path.join(root, 'src', 'i18n', 'untranslated-baseline.json'), 'utf8');
  for (const file of ['starter-apps', 'app-picks', 'SetupAppPicker', 'SetupProvisioning', 'setup-complete']) {
    assert.equal(baseline.includes(file), false, file);
  }
});

test('the box\'s own list looks at each app\'s folders as an install of it from the official Market does', async () => {
  const asked: unknown[] = [];
  const view = { folders: [{ kind: 'movies' }], whole: [] };
  const { readStarterMarket } = load('src/lib/setup/starter-apps.ts', {
    './app-picks-view': { starterAppMessageKey },
    '@/lib/market/catalog': { readOfficialMarketApps: async () => market(['jellyfin', 'immich']) },
    '@/lib/market/source': { OFFICIAL_MARKET_SOURCE_ID: 'official' },
    '@/lib/market/household-folders': { previewBundleFolders: async (members: Array<{ manifest: AppManifest; sourceId: string }>) => {
      asked.push(members.map((member) => [member.manifest.metadata.id, member.sourceId]));
      return members[0].manifest.metadata.id === 'jellyfin' ? [{ appId: 'jellyfin', view, internet: true, problems: [] }] : [];
    } },
  });
  const list = await starterApps(readStarterMarket);
  const apps = list.groups.flatMap((group) => group.apps);
  assert.deepEqual(asked, [[['immich', 'official']], [['jellyfin', 'official']]]);
  assert.deepEqual(apps.map((app) => [app.id, app.folders]), [['immich', undefined], ['jellyfin', { view, internet: true }]]);
});
