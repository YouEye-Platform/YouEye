/**
 * a bundle installs its members as the signed-in administrator, as a single install does, so a member
 * removed before (its data deleted or kept) installs again; kept data is adopted only for the members the owner named.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { load, root } from './fixtures/market-world';
import { appFixture } from './fixtures/app-format';
import { engineWorld } from './fixtures/engine-world';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { BundleAdoption, type BundleAdoptionQuestion } from '../src/components/market/bundle-install';
import type { BundleMemberFolders } from '../src/lib/market/household-folders';
import * as queue from '../src/lib/market/app-queue';

const OWNER = '7f2c1e4a-9b3d-4c5e-8f6a-1b2c3d4e5f60';
const bundle = { id: 'smart-home', name: 'Smart home', description: 'd', members: ['mosquitto', 'home-assistant'],
  connections: [], storageGroups: [] };

function installer(installs: Array<Record<string, unknown>>, forgotten: string[] = [], connected: Record<string, unknown> = { activated: true },
  folders: BundleMemberFolders[] = [], installed: string[] = [], asked: unknown[] = [], unread: Error[] = []) {
  return load('src/lib/market/bundle-installer.ts', {
    './household-folders': { previewBundleFolders: async (members: Array<{ manifest: { metadata: { id: string } }; sourceId: string }>) => {
      asked.push(members.map(({ manifest, sourceId }) => `${sourceId}:${manifest.metadata.id}`));
      return folders;
    } },
    './engine': { installApp: async (_manifest: unknown, config: Record<string, unknown>) => { installs.push(config); }, connectInstalledApp: async () => {} },
    './install-tracker': { logOperationFailure() {}, sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError: () => 'failed' },
    './catalog': { isMarketAppUnavailable: (error: Error) => error.name === 'MarketAppUnavailableError', resolveCatalogApp: async (id: string) => {
      if (id === 'home-assistant' && unread.length) throw unread.shift();
      return { manifest: { metadata: { id, name: id } }, reference: { path: `apps/${id}`, repo: 'r', branch: 'main', digest: 'sha256:x' },
        source: { id: 'official', name: 'YouEye Market', url: '' } };
    } },
    './metadata': { listInstalledApps: async () => installed.map((appId) => ({ appId })) },
    '../bridges/manager': { connectApps: async () => connected },
    '../bridges/suggestions': { forgetBridgeSuggestion: async (from: string, to: string) => { forgotten.push(`${from}->${to}`); } },
    '../settings': { settingsService: { getRaw: async () => ({ domain: 'box.example.test' }) } },
  });
}

test('a connection the bundle approves is no longer listed as a suggestion', async () => {
  const forgotten: string[] = [];
  const withConnection = { ...bundle, connections: [{ from: 'home-assistant', to: 'mosquitto', scope: 'service' }] };
  const result = await installer([], forgotten).installBundle(withConnection, () => {}, undefined, { admissionActorId: OWNER });
  assert.equal(result.connections[0].status, 'wired');
  assert.deepEqual(forgotten, ['home-assistant->mosquitto']);
});

test('every member installs as the administrator; kept data is adopted only where the owner said so', async () => {
  const installs: Array<Record<string, unknown>> = [];
  const result = await installer(installs).installBundle(bundle, () => {}, undefined,
    { admissionActorId: OWNER, adoptRetainedData: ['home-assistant'] });
  assert.deepEqual(result.members.map((member: { status: string }) => member.status), ['installed', 'installed']);
  assert.deepEqual(installs.map((config) => [config.appId, config.admissionActorId, config.adoptRetainedData]),
    [['mosquitto', OWNER, undefined], ['home-assistant', OWNER, true]]);
  assert.ok(installs.every((config) => config.publicAccess === false));

  // Without options (no caller does that now) nothing is invented.
  const bare: Array<Record<string, unknown>> = [];
  await installer(bare).installBundle(bundle, () => {});
  assert.ok(bare.every((config) => !('admissionActorId' in config) && !('adoptRetainedData' in config)));
});

test('a member another administrator had removed with its data installs new, as the one who asked for the bundle', async () => {
  // The engine itself (fixtures/engine-world.ts), first as the other administrator, then through the bundle.
  const world = engineWorld({ manifest: appFixture({ id: 'mosquitto', name: 'Mosquitto' }) });
  assert.equal(await world.install('another-administrator'), null);
  world.state.policy!.state = 'deleted';
  world.state.metadata = null;
  world.state.listed = null;
  world.state.instances.clear();
  const { installBundle } = load('src/lib/market/bundle-installer.ts', {
    './household-folders': { previewBundleFolders: async () => [] },
    './engine': { installApp: (_manifest: unknown, config: Record<string, unknown>, ...rest: unknown[]) =>
      world.installApp(appFixture({ id: 'mosquitto', name: 'Mosquitto' }), config, ...rest), connectInstalledApp: async () => {} },
    './install-tracker': { logOperationFailure() {}, sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError: String },
    './catalog': { isMarketAppUnavailable: () => false, resolveCatalogApp: async (id: string) => ({ manifest: { metadata: { id, name: id } },
      reference: { path: `apps/${id}`, repo: 'r', branch: 'main', digest: 'sha256:x' }, source: { id: 'official', name: 'YouEye Market', url: '' } }) },
    './metadata': { listInstalledApps: async () => [] },
    '../settings': { settingsService: { getRaw: async () => ({ domain: 'box.example.test' }) } },
  });
  const result = await installBundle({ ...bundle, members: ['mosquitto'] }, () => {}, undefined, { admissionActorId: OWNER });
  assert.deepEqual(result.members.map(({ status, error }: { status: string; error?: string }) => [status, error]), [['installed', undefined]]);
  assert.equal(world.state.policy?.ownerId, OWNER);
  assert.equal(world.state.installations, 2);
});

function route(administrator: string | null, calls: unknown[], atItsTurn: () => string | null = () => administrator) {
  // The route checks and queues; the bundle's job (install-jobs.ts) runs it in the real app queue.
  queue.resetAppQueueForTests();
  queue.configureAppQueue({ directory: path.join(mkdtempSync(path.join(tmpdir(), 'youeye-bundle-queue-')), 'q'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (fn) => fn(), retryMs: 10 });
  const catalog = { fetchBundle: async () => bundle, resolveCatalogApp: async () => null, isMarketAppUnavailable: () => false };
  const jobs = load('src/lib/market/install-jobs.ts', {
    '@/lib/market/app-queue': queue,
    '@/lib/market/catalog': catalog,
    '@/lib/market/update-admission': freeLifecycle,
    '@/lib/market/reconciler': { waitForInterruptedInstallCleanup: async () => {} },
    '@/lib/market/bundle-installer': {
      installBundle: async (_bundle: unknown, _onEvent: unknown, _signal: unknown, options: unknown) => {
        calls.push(options);
        return { bundleId: bundle.id, members: [], connections: [] };
      },
    },
    '@/lib/market/install-tracker': { logOperationFailure: () => 'rid', sensitivitySafeInstallError: () => 'failed',
      sanitiseInstallEvent: (event: unknown) => event },
    '@/lib/market/source': { directAppRefusal: () => null, isMarketSourceConsentError: () => false, OFFICIAL_MARKET_SOURCE_ID: 'official' },
    '@/lib/market/engine': {}, '@/lib/health/notification-bridge': {}, '@/lib/events/emitter': {}, '@/lib/settings': {},
    '@/lib/health/issues': {}, '@/lib/identity/store': {}, '@/lib/market/install-ai-settings': {},
    // At its turn the bundle's job asks again whether the asker is still the administrator.
    '@/lib/admission/management': { admissionAdministrator: async () => atItsTurn() },
    '@/lib/market/direct-apps': {}, '@/lib/market/installed-apps': {},
  });
  jobs.registerInstallJobs();
  void queue.startAppQueue();
  return load('src/app/api/market/bundles/[id]/install/route.ts', {
    'next/server': {},
    '@/lib/auth/rbac': { requireAdmin: async () => ({ session: { username: 'owner', identityId: OWNER, isAdmin: true } }) },
    '@/lib/market/source': { usableMarketSource: async () => ({}), isMarketSourceConsentError: () => false },
    '@/lib/market/catalog': catalog,
    '@/lib/market/app-queue': queue,
    '@/lib/market/install-jobs': jobs,
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/market/install-tracker': { logOperationFailure: () => 'rid', sensitivitySafeInstallError: () => 'failed' },
    '@/lib/admission/management': { admissionAdministrator: async () => administrator },
  });
}

const post = async (handler: Record<string, any>, body?: string) => {
  const request = new Request('https://cp.example.test/api/market/bundles/smart-home/install', {
    method: 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body }) });
  Object.assign(request, { nextUrl: new URL(request.url) });
  const response: Response = await handler.POST(request, { params: Promise.resolve({ id: 'smart-home' }) });
  if (response.headers.get('Content-Type') === 'text/event-stream') await response.text();
  return response;
};

test('the bundle route passes the administrator and the adoption answers, and refuses anything else', async () => {
  const calls: unknown[] = [];
  const handler = route(OWNER, calls);
  assert.equal((await post(handler, JSON.stringify({ adoptRetainedData: ['home-assistant'] }))).status, 200);
  assert.equal((await post(handler)).status, 200);
  assert.deepEqual(calls, [
    { admissionActorId: OWNER, adoptRetainedData: ['home-assistant'], person: OWNER },
    { admissionActorId: OWNER, adoptRetainedData: [], person: OWNER },
  ]);
  for (const body of ['{', JSON.stringify({ adoptRetainedData: 'home-assistant' }), JSON.stringify({ adoptRetainedData: ['../x'] }),
    JSON.stringify({ adoptRetainedData: [1] })]) {
    assert.equal((await post(handler, body)).status, 400, body);
  }
  assert.equal(calls.length, 2);

  const nobody: unknown[] = [];
  const refused = await post(route(null, nobody));
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: 'Active administrator required' });
  assert.equal(nobody.length, 0);
});

test('a bundle whose asker is no longer the administrator at its turn installs nothing', async () => {
  const calls: unknown[] = [];
  const request = new Request('https://cp.example.test/api/market/bundles/smart-home/install', { method: 'POST' });
  Object.assign(request, { nextUrl: new URL(request.url) });
  const response: Response = await route(OWNER, calls, () => null).POST(request, { params: Promise.resolve({ id: 'smart-home' }) });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /administrator/);
  assert.deepEqual(calls, []);
});

test('the Market asks the single install\'s adoption question before a bundle installs', () => {
  // The Market's home and an app's page install bundles through the one hook and show its one question.
  const page = readFileSync(path.join(root, 'src/components/market/bundle-install.tsx'), 'utf8');
  for (const user of ['src/app/market/page.tsx', 'src/app/market/[appId]/page.tsx']) {
    assert.match(readFileSync(path.join(root, user), 'utf8'), /useBundleInstall\([\s\S]*<BundleAdoption adoption=\{bundleAdoption\}/, user);
  }
  // Each member's retained data is read first; the bundle installs at once when none kept any.
  assert.match(page, /bundle\.members\.map\(async \(id\) => \{[\s\S]*?\/api\/market\/app\/\$\{encodeURIComponent\(id\)\}\/retained/);
  assert.match(page, /if \(members\.length === 0 && folders\?\.length === 0\) return handleInstallBundle\(bundle\.id, bundle\.sourceId\);/);
  // The install dialog's words, and its rule: every member with kept data must be adoptable and adopted.
  for (const key of ['m9d7821eaa7d7', 'm502211a79754', 'mc6c504da789d', 'mb6d7676c3f6f']) assert.ok(page.includes(`"${key}"`), key);
  assert.match(page, /disabled=\{foldersStop \|\| adoption\.members\.some\(\(member\) => !member\.canAdopt \|\| !adoption\.adopt\.includes\(member\.id\)\)\}/);
  assert.match(page, /body: JSON\.stringify\(\{ adoptRetainedData \}\)/);
});

test('a bundle with a member that asks for values installs nothing and names the member', async () => {
  const installs: Array<Record<string, unknown>> = [];
  const asking = load('src/lib/market/bundle-installer.ts', {
    './engine': { installApp: async (_manifest: unknown, config: Record<string, unknown>) => { installs.push(config); }, connectInstalledApp: async () => {} },
    './install-tracker': { logOperationFailure() {}, sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError: () => 'failed' },
    './catalog': { resolveCatalogApp: async (id: string) => ({
      manifest: { metadata: { id, name: id === 'home-assistant' ? 'Home Assistant' : id },
        ...(id === 'home-assistant' ? { inputs: [{ name: 'token', label: 'Token', secret: true, required: true }] } : {}) },
      reference: { path: `apps/${id}`, repo: 'r', branch: 'main', digest: 'sha256:x' },
      source: { id: 'official', name: 'YouEye Market', url: '' } }) },
    './household-folders': { previewBundleFolders: async () => [] },
    './metadata': { listInstalledApps: async () => [] },
    '../bridges/manager': { connectApps: async () => ({ activated: true }) },
    '../bridges/suggestions': { forgetBridgeSuggestion: async () => {} },
    '../settings': { settingsService: { getRaw: async () => ({ domain: 'box.example.test' }) } },
  });
  await assert.rejects(asking.installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER }),
    (error: Error & { code?: string }) => error.code === 'input-required' && /Home Assistant asks for values only you have/.test(error.message)
      && /on its own first/.test(error.message));
  assert.deepEqual(installs, [], 'nothing was installed');
});

// ─── The household folders of a bundle's members ───

const names = (en: string, ru = en) => ({ en, ru, es: en, de: en, fr: en });
const IMMICH: BundleMemberFolders = { appId: 'immich', name: 'Immich', internet: true, problems: [], refusals: [], view: { whole: [],
  folders: [{ kind: 'photos', access: 'read', space: 'personal', names: names('Photos', 'Фото'), private: true }] } };
const RADARR: BundleMemberFolders = { appId: 'radarr', name: 'Radarr', internet: true, problems: [], refusals: [], view: { whole: [],
  folders: [{ kind: 'movies', access: 'write', space: 'media', names: names('Movies', 'Фильмы') }] } };
const READER: BundleMemberFolders = { appId: 'reader', name: 'Reader', internet: false, view: { folders: [], whole: [] },
  problems: ["Uses a folder the Market doesn't know yet: comics"], refusals: [{ code: 'unknown-folder', kind: 'comics' }] };

test('a bundle with a member whose household folders are refused installs nothing and names it', async () => {
  const installs: Array<Record<string, unknown>> = [];
  await assert.rejects(installer(installs, [], undefined, [RADARR, READER]).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER }),
    (error: Error) => error.name === 'BundleFoldersRefusedError'
      && error.message === "Reader can't be installed on this box: Uses a folder the Market doesn't know yet: comics. Nothing was installed.");
  assert.deepEqual(installs, []);
  // The reason reaches the person: the tracker passes this error's words on, as the single install's.
  assert.match(readFileSync(path.join(root, 'src/lib/market/install-tracker.ts'), 'utf8'),
    /\['HouseholdFoldersRefusedError', 'BundleFoldersRefusedError', 'HouseholdPlaceRefusedError', 'NeedsNewerYouEyeError'\]\.includes\(current\.name\)/);
  // Only seeing folders stops nothing.
  await installer(installs, [], undefined, [RADARR]).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER });
  assert.equal(installs.length, 2);
});

test('the folders question asks for the members the bundle would install, for an administrator only', async () => {
  const asked: unknown[] = [];
  const folders = (admin: boolean, found: unknown = bundle) => load('src/app/api/market/bundles/[id]/folders/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth/rbac': { requireAdmin: async () => admin ? { session: {} } : { error: Response.json({ error: 'Admin access required' }, { status: 403 }) } },
    '@/lib/market/catalog': { fetchBundle: async () => found },
    '@/lib/market/bundle-installer': installer([], [], undefined, [RADARR], ['mosquitto'], asked),
    '@/lib/market/install-tracker': { logOperationFailure: () => 'rid' },
    '@/lib/market/source': { usableMarketSource: async () => ({}), isMarketSourceConsentError: () => false },
  }).GET({ nextUrl: new URL('https://cp.example.test/api/market/bundles/smart-home/folders') }, { params: Promise.resolve({ id: 'smart-home' }) }) as Promise<Response>;
  assert.equal((await folders(false)).status, 403);
  assert.deepEqual(asked, []);
  assert.deepEqual(await (await folders(true)).json(), { apps: [RADARR] });
  assert.deepEqual(asked, [['official:home-assistant']], 'one already on the box is not asked about');
  assert.equal((await folders(true, null)).status, 404);
});

test('a member that can\'t be read now is never installed unsaid: the question fails, and the install does not read it again', async () => {
  const away = () => [new Error('fetch failed')];
  await assert.rejects(installer([], [], undefined, [], [], [], away()).bundleFolders(bundle), /fetch failed/);
  const installs: Array<Record<string, unknown>> = [];
  const result = await installer(installs, [], undefined, [], [], [], away()).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER });
  assert.deepEqual(installs.map((config) => config.appId), ['mosquitto']);
  assert.deepEqual(result.members.map((member: { status: string }) => member.status), ['installed', 'failed']);
  // One the market doesn't offer this box can't be installed at all: the others' folders are still said.
  const needsNewer = [Object.assign(new Error('needs a newer YouEye'), { name: 'MarketAppUnavailableError' })];
  assert.deepEqual(await installer([], [], undefined, [RADARR], [], [], needsNewer).bundleFolders(bundle), [RADARR]);
});

test('before a bundle installs the Market shows each member\'s household folders; a refusal or an unread answer holds Install', () => {
  const render = (locale: string, question: Partial<BundleAdoptionQuestion>) => renderToStaticMarkup(createElement(NextIntlClientProvider,
    { locale, timeZone: 'UTC', messages: JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8')) },
    createElement(BundleAdoption, { adoption: { bundleId: 'photos', adopt: [], folders: [], members: [], ...question }, onChange() {}, onInstall() {}, onCancel() {} })))
    .replace(/&#x27;/g, "'");
  const install = (html: string) => html.match(/<button[\s\S]*?<\/button>/g)!.find((button) => button.includes('Install'))!;
  const shown = render('en', { folders: [RADARR, IMMICH] });
  for (const line of ['Household folders', 'Radarr can change Movies', "Immich will see Photos (can't change it)", 'Immich can see Photos and can reach the internet']) {
    assert.ok(shown.includes(line), `${line}: ${shown}`);
  }
  assert.ok(!shown.includes('Radarr can see'), 'the warning is for a private space');
  assert.doesNotMatch(install(shown), /disabled=""/);
  assert.ok(render('ru', { folders: [RADARR] }).includes('Фильмы'));
  const refused = render('en', { folders: [RADARR, READER] });
  assert.ok(refused.includes("Reader can't be installed on this box: Uses a folder the Market doesn't know yet: comics."));
  assert.match(install(refused), /disabled=""/);
  const unread = render('en', { folders: null });
  assert.match(unread, /could not be read, so nothing was installed/);
  assert.match(install(unread), /disabled=""/);
  // Kept data alone asks only its own question.
  const kept = render('en', { members: [{ id: 'radarr', name: 'Radarr', canAdopt: true }] });
  assert.ok(!kept.includes('Household folders'));
});

test('a connection whose setup failed is reported as setup-failed with its reason, never as wired', async () => {
  const events: Array<{ status: string; message: string }> = [];
  const withConnection = { ...bundle, connections: [{ from: 'home-assistant', to: 'mosquitto', scope: 'service' }] };
  const result = await installer([], [], { activated: true, setupFailed: { step: 'connect-mosquitto step 1 (http)', reason: 'HTTP 401: not authorized' } })
    .installBundle(withConnection, (event: { status: string; message: string }) => events.push(event), undefined, { admissionActorId: OWNER });
  assert.deepEqual(result.connections, [{ from: 'home-assistant', to: 'mosquitto', status: 'setup-failed', error: 'HTTP 401: not authorized' }]);
  assert.ok(events.some((e) => e.status === 'error' && e.message === 'Connected home-assistant → mosquitto, but setup failed: HTTP 401: not authorized'));
  assert.ok(!events.some((e) => e.message === 'Connected home-assistant → mosquitto'));
  // The bundle finishes with failures, naming the connection.
  assert.equal(events.at(-1)!.status, 'error');
  assert.match(events.at(-1)!.message, /finished with failures: home-assistant → mosquitto/);
  // The bundle job's final event says so too.
  const route = readFileSync(path.join(root, 'src/lib/market/install-jobs.ts'), 'utf8');
  assert.match(route, /result\.connections\.some\(\(c\) => c\.status === 'failed' \|\| c\.status === 'setup-failed'\)/);
});
