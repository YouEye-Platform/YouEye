/**
 * Apps a Market bundle installs keep the bundle on their install record and tell the dashboard about it (one folder
 * per bundle); a fresh install says it is new, a restore or a reconcile never does. Once an install is done, "Pin to
 * drawer" pins the app, or the bundle's folder, for the signed-in person only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { load, root } from './fixtures/market-world';
import { bundleRecordOf, installBundleField, uiRegistrationExtras } from '../src/lib/market/ui-registration';
import { drawerPinRequest, drawerPinUrl, pinToDrawer } from '../src/components/market/drawer-pin';
import { bundleInstalledMembers } from '../src/components/market/bundle-outcome';

const source = (file: string) => readFileSync(path.join(root, file), 'utf8');
const OWNER = '7f2c1e4a-9b3d-4c5e-8f6a-1b2c3d4e5f60';
const bundle = { id: 'private-search', name: 'Private Search', description: 'd', members: ['searxng', 'search'],
  connections: [], storageGroups: [] };

function installer(installs: Array<Record<string, unknown>>, alreadyInstalled: string[] = []) {
  return load('src/lib/market/bundle-installer.ts', {
    './engine': { installApp: async (_manifest: unknown, config: Record<string, unknown>) => { installs.push(config); }, connectInstalledApp: async () => {} },
    './install-tracker': { logOperationFailure() {}, sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError: () => 'failed' },
    './catalog': { resolveCatalogApp: async (id: string) => ({
      manifest: { metadata: { id, name: id } }, reference: { path: `apps/${id}`, repo: 'r', branch: 'main', digest: 'sha256:x' },
      source: { id: 'official', name: 'YouEye Market', url: '' } }) },
    './metadata': { listInstalledApps: async () => alreadyInstalled.map((appId) => ({ appId })) },
    './household-folders': { previewBundleFolders: async () => [] },
    '../bridges/manager': { connectApps: async () => ({ activated: true }) },
    '../bridges/suggestions': { forgetBridgeSuggestion: async () => {} },
    '../settings': { settingsService: { getRaw: async () => ({ domain: 'box.example.test' }) } },
  });
}

// ─── The bundle on the install record and the registration ───

test('the bundle installer names the bundle in the install config of each member it installs', async () => {
  const installs: Array<Record<string, unknown>> = [];
  await installer(installs).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER });
  assert.deepEqual(installs.map((config) => [config.appId, config.bundle]), [
    ['searxng', { id: 'private-search', name: 'Private Search' }],
    ['search', { id: 'private-search', name: 'Private Search' }],
  ]);
});

test('a member installed before is not installed again, so it keeps its own place', async () => {
  const installs: Array<Record<string, unknown>> = [];
  const result = await installer(installs, ['searxng']).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER });
  assert.deepEqual(result.members.map((member: { appId: string; status: string }) => [member.appId, member.status]),
    [['searxng', 'already-installed'], ['search', 'installed']]);
  assert.deepEqual(installs.map((config) => config.appId), ['search']);
});

test('the install record keeps only a well-formed bundle; a record without one stays without it', () => {
  assert.deepEqual(installBundleField({ bundle: { id: 'private-search', name: 'Private Search' } }),
    { bundle: { id: 'private-search', name: 'Private Search' } });
  assert.deepEqual(installBundleField({}), {});
  for (const bad of [null, 'private-search', [], { id: 'x' }, { name: 'X' }, { id: ' ', name: 'X' }, { id: 7, name: 'X' },
    { id: 'x'.repeat(129), name: 'X' }]) {
    assert.equal(bundleRecordOf(bad), undefined, JSON.stringify(bad));
    assert.deepEqual(installBundleField({ bundle: bad }), {});
  }
  // Only id and name are kept.
  assert.deepEqual(bundleRecordOf({ id: 'b', name: 'B', extra: true }), { id: 'b', name: 'B' });
});

test('the registration carries the bundle, and new_install only for a fresh install', () => {
  const member = { appId: 'search', bundle: { id: 'private-search', name: 'Private Search' } };
  assert.deepEqual(uiRegistrationExtras(member, { newInstall: true }),
    { bundle: { id: 'private-search', name: 'Private Search' }, new_install: true });
  // A restore registers it again: no new_install.
  assert.deepEqual(uiRegistrationExtras(member, { newInstall: false }), { bundle: { id: 'private-search', name: 'Private Search' } });
  // The reconciler passes no options.
  assert.deepEqual(uiRegistrationExtras(member), { bundle: { id: 'private-search', name: 'Private Search' } });
  // An app installed on its own (or a record from before bundles were kept).
  assert.deepEqual(uiRegistrationExtras({ appId: 'notes' }, { newInstall: true }), { new_install: true });
  assert.deepEqual(uiRegistrationExtras({ appId: 'notes' }), {});
});

test('the engine records the bundle and sends it, new_install only when this is not a backup restore', () => {
  const engine = source('src/lib/market/engine.ts');
  // Both the recovery record and the final record carry it.
  assert.equal(engine.match(/\.\.\.installBundleField\(config\),/g)?.length, 2);
  // Whether this is a restore is taken before a reinstall from kept data fills in restoreOptions: taking over kept
  // data is a fresh install for the dashboard.
  const restoring = engine.indexOf('const restoringBackup = Boolean(restoreOptions);');
  assert.ok(restoring > 0 && restoring < engine.indexOf('restoreOptions = await prepareRetainedAdoption(manifest, config);'));
  assert.match(engine, /uiRegistrationExtras\(finalMetadata, \{ newInstall: !restoringBackup \}\),\n\s*\);/);
  assert.match(engine, /extras: UIRegistrationExtras = \{\},[\s\S]*?Object\.assign\(payload, extras\);[\s\S]*?\/api\/v1\/apps\/register/);
  // The reconciler sends the bundle, never new_install.
  const reconciler = source('src/lib/market/reconciler.ts');
  assert.match(reconciler, /\.\.\.uiRegistrationExtras\(meta\),/);
  assert.doesNotMatch(reconciler, /newInstall|new_install:/);
});

test('a failed restore or kept-data reinstall unregisters keeping each person\'s pins and place', () => {
  const engine = source('src/lib/market/engine.ts');
  assert.match(engine, /await unregisterAppWithUI\(ctx\.appId, Boolean\(ctx\.preserveData\)\);/);
  assert.match(engine, /async function unregisterAppWithUI\(appId: string, keepData = false\)[\s\S]*?'X-YouEye-Keep-Data': keepData \? 'true' : 'false'/);
});

test('an install request cannot name a bundle, and a restore keeps the backed-up one', () => {
  assert.match(source('src/lib/market/install-jobs.ts'), /delete config\.bundle;/);
  assert.match(source('src/lib/backup/app-restore.ts'),
    /backedUpInstallMeta\?\.bundle \? \{ bundle: backedUpInstallMeta\.bundle as InstallConfig\['bundle'\] \} : \{\}/);
});

// ─── Pin to drawer ───────────────────────────────────────

test('the pin request is a POST of the app or bundle id to the signed-in person\'s own settings path', () => {
  const app = drawerPinRequest({ appId: 'search' }, '/market/search');
  assert.equal(app.url, '/market/api/ui-settings/apps/drawer/pin');
  assert.equal(app.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(app.init.body)), { app_id: 'search' });

  const folder = drawerPinRequest({ bundleId: 'private-search' }, '/market');
  assert.equal(folder.url, '/market/api/ui-settings/apps/drawer/pin');
  assert.deepEqual(JSON.parse(String(folder.init.body)), { bundle_id: 'private-search' });

  // Nothing names a person: the helper takes none, and the headers carry none.
  assert.equal(drawerPinRequest.length, 2);
  assert.deepEqual(Object.keys(app.init.headers as Record<string, string>), ['Content-Type']);

  assert.equal(drawerPinUrl('/settings/apps'), '/settings/api/ui-settings/apps/drawer/pin');
  assert.equal(drawerPinUrl('/'), '/api/ui-settings/apps/drawer/pin');
});

test('pinning reports pinned only when the dashboard answers 200', async () => {
  const sent: Array<[string, RequestInit]> = [];
  const answer = (status: number) => async (url: string, init: RequestInit) => {
    sent.push([url, init]);
    return Response.json(status === 200 ? { pinned: [{ kind: 'app', id: 'search' }] } : { error: 'no' }, { status });
  };
  assert.equal(await pinToDrawer({ appId: 'search' }, '/market/search', answer(200)), true);
  assert.equal(await pinToDrawer({ appId: 'search' }, '/market/search', answer(404)), false);
  assert.equal(await pinToDrawer({ appId: 'search' }, '/market/search', answer(403)), false);
  assert.equal(await pinToDrawer({ appId: 'search' }, '/market/search', async () => { throw new Error('offline'); }), false);
  assert.equal(sent.length, 3);
});

test('the settings proxy adds the signed-in person\'s identity to the pin and forwards its body as sent', async () => {
  const forwarded: Array<{ url: string; init: RequestInit }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
    forwarded.push({ url: String(url), init });
    return Response.json({ pinned: [{ kind: 'folder', id: 'private-search' }] });
  }) as typeof fetch;
  class NextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) { return Response.json(body, init); }
  }
  try {
    const route = load('src/app/api/ui-settings/[...path]/route.ts', {
      'next/server': { NextResponse },
      fs: { readFileSync: () => 'bridge-token\n' },
      '@/lib/market/constants': { CONTAINER_DOMAIN: 'youeye.test' },
      '@/lib/auth/session': { getSession: async () => ({ username: 'ana', identityId: 'identity-ana', isAdmin: true }) },
      '@/lib/identity/store': { getUserByUsername: async () => null },
      '../../../../../../shared/timeline-session': {
        TIMELINE_SESSION_COOKIE: 'timeline', timelineSessionRequestCookie: () => undefined, timelineSessionResponseCookies: () => [],
      },
    });
    const { url, init } = drawerPinRequest({ bundleId: 'private-search' }, '/market');
    const request = new Request(`https://box.example.test${url}`, init);
    Object.assign(request, { nextUrl: new URL(request.url), cookies: { get: () => undefined } });
    const response: Response = await route.POST(request, { params: Promise.resolve({ path: ['apps', 'drawer', 'pin'] }) });
    assert.equal(response.status, 200);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].url, 'http://youeye-ui.youeye.test:3000/api/ui-bridge/settings/apps/drawer/pin');
    assert.equal(forwarded[0].init.method, 'POST');
    const headers = forwarded[0].init.headers as Record<string, string>;
    assert.equal(headers['X-YouEye-Username'], 'ana');
    assert.equal(headers['X-YouEye-Identity'], 'identity-ana');
    assert.deepEqual(JSON.parse(Buffer.from(forwarded[0].init.body as ArrayBuffer).toString('utf8')), { bundle_id: 'private-search' });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the pin is offered only to a person with a dashboard, after a done install of an app with a page', () => {
  const shell = source('src/components/control-surface/market-shell.tsx');
  assert.match(shell, /const hasUserContext = session\.authMethod !== "pam" && session\.authMethod !== "cli";/);
  assert.match(shell, /<MarketPersonProvider hasUserContext=\{hasUserContext\}>\{children\}<\/MarketPersonProvider>/);
  const button = source('src/components/market/pin-to-drawer.tsx');
  assert.match(button, /if \(!hasDashboardUser\) return null;/);
  assert.match(button, /pinToDrawer\(target, window\.location\.pathname, authenticatedFetch\)/);
  const page = source('src/app/market/[appId]/page.tsx');
  assert.match(page, /\{!installFailed && !app\.noWebAddress && <PinToDrawer target=\{\{ appId: app\.id \}\} \/>\}/);
  const bundleInstall = source('src/components/market/bundle-install.tsx');
  assert.match(bundleInstall, /<PinToDrawer target=\{\{ bundleId: result\.bundleId \}\} \/>/);
});

test('a bundle install remembers which members it installed', () => {
  const detail = { bundleId: 'private-search', members: [
    { appId: 'searxng', status: 'already-installed' }, { appId: 'search', status: 'installed' }, { appId: 'x', status: 'failed' },
  ], connections: [] };
  assert.deepEqual(bundleInstalledMembers(detail), ['search']);
  assert.deepEqual(bundleInstalledMembers(JSON.stringify(detail)), ['search']);
  assert.deepEqual(bundleInstalledMembers('not json'), []);
  assert.deepEqual(bundleInstalledMembers(undefined), []);
});
