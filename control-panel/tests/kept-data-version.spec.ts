/**
 * An app whose data is kept comes back in the version it was removed with, whatever the Market has by now: the install,
 * a bundle's member and an install by address take that version from the kept record (install-source.ts), and every
 * check looks at it. A record without the app's description says why before the install.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { validateRetainedManifest } from '../src/lib/admission/retained-data';
import { retainedDataAnswer, type KeptDataReason } from '../src/lib/admission/retained-answer';
import { BundleAdoption, type BundleAdoptionQuestion } from '../src/components/market/bundle-install';
import { KeptDataReasonText } from '../src/components/market/kept-data-reason';
import { keptEntry } from '../src/lib/market/kept-entry';
import { KeptDataSourceError, KeptDataVersionError } from '../src/lib/market/kept-source';
import { installErrorCode, sensitivitySafeInstallError } from '../src/lib/market/install-tracker';
import * as sources from '../src/lib/market/source';
import type { AppManifest, InstallConfig, InstallMetadata, MarketApp } from '../src/lib/market/types';
import { appFixture, marketNativeFixture } from './fixtures/app-format';
import { load, root } from './fixtures/market-world';

const OWNER = '10000000-0000-4000-8000-000000000001';
const MARKET = 'https://market.example.test/';

/** The kept record of an app removed in `manifest`'s version, as a removal writes it. */
function keptRecord(manifest: AppManifest, changes: Partial<InstallMetadata> = {}): InstallMetadata {
  const id = manifest.metadata.id;
  return { appId: id, installationId: '20000000-0000-4000-8000-000000000001', installedVersion: manifest.version,
    manifestDigest: manifest.frozen!.digest, integration: manifest.integration, databaseMode: manifest.database?.mode ?? 'none',
    ...(manifest.database?.mode === 'shared' ? { databaseName: manifest.database.name, databaseUser: manifest.database.user } : {}),
    containers: manifest.containers.map((container) => ({ name: container.name, type: container.type,
      containerName: manifest.containers.length > 1 ? `app-${id}-${container.name}` : `app-${id}` })),
    sourceId: 'official', sourceName: 'YouEye Market', sourceRepoUrl: MARKET, catalogKey: `official:app:${id}`,
    manifestPath: `apps/${id}/youeye-app.yaml`, manifestRepo: MARKET, manifestBranch: 'then', keptSource: manifest.frozen,
    retainedRoots: { schemaVersion: 1, state: 'ready', roots: [] }, ...changes } as unknown as InstallMetadata;
}

interface World {
  offered: AppManifest;
  kept: InstallMetadata | null;
  direct?: { sourceId: string; manifest: AppManifest; manifestUrl: string; manifestDigest: string } | null;
  /** Market sources the owner has and accepted. */
  accepted?: string[];
  box?: (manifest: AppManifest) => void;
}

function mocksOf(world: World) {
  const accepted = world.accepted ?? ['official'];
  const usable = async (id?: string | null) => {
    if (!accepted.includes(id || 'official')) throw new sources.MarketSourceConsentError('source-unavailable', `Market source "${id}" is not configured`);
    return { id: id || 'official', name: id && id !== 'official' ? 'Friends' : 'YouEye Market', url: MARKET, enabled: true, accepted_at: '2026-01-01' };
  };
  return {
    './catalog': {
      resolveCatalogApp: async (appId: string, sourceId?: string) => {
        const source = await usable(sourceId);
        const manifest = structuredClone(world.offered);
        manifest.metadata.iconUrl = `${MARKET}icon.png`;
        return { source, manifest, reference: { path: `apps/${appId}/youeye-app.yaml`, repo: MARKET, branch: 'now', digest: manifest.frozen!.digest } };
      },
      manifestToMarketApp: (manifest: AppManifest, source: { id: string }, reference: { digest: string }) => ({ id: manifest.metadata.id,
        version: manifest.version, sourceId: source.id, manifestDigest: reference.digest }),
      MarketAppUnavailableError: class extends Error { name = 'MarketAppUnavailableError'; },
      isMarketAppUnavailable: (error: Error) => error.name === 'MarketAppUnavailableError',
    },
    './source': { ...sources, usableMarketSource: usable },
    './direct-apps': { getDirectMarketApp: async (id: string) => world.direct?.sourceId === id ? world.direct : null,
      directMarketAppToMarketApp: (entry: { sourceId: string; manifest: AppManifest; manifestDigest: string }) =>
        ({ id: 'demo', sourceId: entry.sourceId, version: entry.manifest.version, manifestDigest: entry.manifestDigest }) },
    './metadata': { readRetainedInstallMetadata: async () => structuredClone(world.kept) },
    './platform-env': { assertYouEyeRequirement: async (manifest: AppManifest) => world.box?.(manifest) },
  };
}
const installSource = (world: World) => load('src/lib/market/install-source.ts', mocksOf(world));

const setup = { 'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps: [{ wait: { http: '/health' } }] } };
const one = appFixture({ version: '1.0.0' }, setup);
const two = appFixture({ version: '1.1.0', inputs: { token: { label: 'Token', secret: true, required: true } }, env: { TOKEN: '${input.token}' },
  ports: [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }] });

test('kept data comes back in its own version under the source the app had, and that version may take it; a new install takes the Market\'s', async () => {
  const native = (version: string) => { const app = marketNativeFixture({ version: '2.0.0' }); app.version = app.frozen!.version = version; return app; };
  const shared = (version: string) => appFixture({ version, database: 'postgres', env: { DATABASE_URL: '${database.url}' } });
  for (const [name, was, now] of [['container app', one, two], ['app on the shared database', shared('1.0.0'), shared('1.1.0')],
    ['native app: only the release differs', native('2.0.0-dev.1'), native('2.0.0-dev.2')]] as const) {
    const record = keptRecord(was);
    const { resolveInstallVersion } = installSource({ offered: now, kept: record });
    const back = await resolveInstallVersion({ appId: 'demo', adoptRetainedData: true });
    assert.equal(back.manifest.version, was.version, name);
    assert.deepEqual(back.manifest.setups.map((file: { name: string }) => file.name), was.setups.map((file) => file.name), name);
    assert.deepEqual(back.source, { sourceId: 'official', catalogKey: 'official:app:demo', sourceName: 'YouEye Market', sourceRepoUrl: MARKET,
      manifestPath: 'apps/demo/youeye-app.yaml', manifestRepo: MARKET, manifestBranch: 'then', manifestDigest: was.frozen!.digest }, name);
    assert.equal(back.manifest.metadata.iconUrl, `${MARKET}icon.png`, 'the picture the Market has');
    validateRetainedManifest(record, back.manifest, back.source as InstallConfig);
    // What the Market has now still may not take it (the install's own check stays as strict).
    assert.throws(() => validateRetainedManifest(record, now, { manifestDigest: now.frozen!.digest } as InstallConfig), { name: 'KeptDataVersionError' }, name);
    const fresh = await resolveInstallVersion({ appId: 'demo' });
    assert.deepEqual([fresh.manifest.version, fresh.source.manifestBranch], [now.version, 'now'], name);
  }
});

test('the Market still has the kept version: it is read from there, as before', async () => {
  for (const keptSource of [one.frozen, undefined]) {
    const back = await installSource({ offered: one, kept: keptRecord(one, { keptSource }) }).resolveInstallVersion({ appId: 'demo', adoptRetainedData: true });
    assert.deepEqual([back.manifest.version, back.source.manifestBranch], ['1.0.0', 'now']);
  }
});

test('an app the Market no longer offers comes back too', async () => {
  const world: World = { offered: two, kept: keptRecord(one) };
  const mocks = mocksOf(world);
  mocks['./catalog'].resolveCatalogApp = async () => { throw new Error('App "demo" not found in catalog'); };
  const back = await load('src/lib/market/install-source.ts', mocks).resolveInstallVersion({ appId: 'demo', adoptRetainedData: true });
  assert.equal(back.manifest.version, '1.0.0');
});

test('without the description another version is refused by name, with both versions and that the data is safe', async () => {
  const { resolveInstallVersion } = installSource({ offered: two, kept: keptRecord(one, { keptSource: undefined }) });
  await assert.rejects(resolveInstallVersion({ appId: 'demo', adoptRetainedData: true }), (error: KeptDataVersionError) => {
    assert.deepEqual([error.code, error.version, error.offered], ['kept-data-version', '1.0.0', '1.1.0']);
    assert.match(error.message, /kept with version 1\.0\.0, and the version offered now is 1\.1\.0\. Only version 1\.0\.0 can take the data back\. The data is safe\./);
    // The screens and the CLI get this sentence, also from inside another error.
    const wrapped = new Error('Install failed', { cause: error });
    assert.equal(sensitivitySafeInstallError(wrapped), error.message);
    assert.equal(installErrorCode(wrapped), 'kept-data-version');
    return true;
  });
  const changed = appFixture({ version: '1.0.0', port: 8081 });
  await assert.rejects(installSource({ offered: changed, kept: keptRecord(one, { keptSource: undefined }) }).resolveInstallVersion({ appId: 'demo', adoptRetainedData: true }),
    /that version has been changed since/);
});

test('the source the app had must still be there and accepted; another one serves only with this very version', async () => {
  const friends = keptRecord(one, { sourceId: 'friends', sourceName: 'Friends', catalogKey: 'friends:app:demo' });
  const ask = { appId: 'demo', sourceId: 'official', adoptRetainedData: true };
  await assert.rejects(installSource({ offered: two, kept: friends }).resolveInstallVersion(ask),
    (error: KeptDataSourceError) => error.code === 'kept-data-source' && error.source === 'Friends' && /The data is safe/.test(error.message));
  assert.equal((await installSource({ offered: one, kept: friends }).resolveInstallVersion(ask)).source.sourceId, 'official');
  const back = await installSource({ offered: two, kept: friends, accepted: ['official', 'friends'] }).resolveInstallVersion(ask);
  assert.deepEqual([back.source.sourceId, back.source.sourceName, back.manifest.version], ['friends', 'Friends', '1.0.0']);
});

test('an app added by address: its kept version needs the word for its publisher and its own setup files', async () => {
  const direct = { sourceId: 'direct:abc', manifest: two, manifestUrl: 'https://apps.example.test/youeye-app.yaml', manifestDigest: two.frozen!.digest };
  const kept = keptRecord(one, { sourceId: 'direct:abc', sourceName: 'Added', sourceRepoUrl: direct.manifestUrl, manifestPath: direct.manifestUrl,
    manifestRepo: undefined, manifestBranch: undefined, catalogKey: 'direct:abc:app:demo' });
  const { resolveInstallVersion } = installSource({ offered: two, kept, direct });
  const ask = { appId: 'demo', sourceId: 'direct:abc', adoptRetainedData: true };
  await assert.rejects(resolveInstallVersion(ask), { code: 'publisher-not-trusted' });
  // Version 1.1.0 has no setup files; the one that comes back has.
  await assert.rejects(resolveInstallVersion({ ...ask, acceptUnverifiedPublisher: true }), { code: 'setup-not-allowed' });
  const back = await resolveInstallVersion({ ...ask, acceptUnverifiedPublisher: true, allowSetup: true });
  assert.deepEqual([back.manifest.version, back.source.sourceId], ['1.0.0', 'direct:abc']);
  await assert.rejects(installSource({ offered: two, kept, direct: null }).resolveInstallVersion({ ...ask, sourceId: 'official' }),
    (error: KeptDataSourceError) => error.source === 'https://apps.example.test/youeye-app.yaml');
});

test('the YouEye the kept version needs is checked against this box', async () => {
  const world: World = { offered: one, kept: keptRecord(two), box: (manifest) => { if (manifest.version === '1.1.0') throw new Error('Demo needs YouEye ≥ 9.0.0'); } };
  await assert.rejects(installSource(world).resolveInstallVersion({ appId: 'demo', adoptRetainedData: true }),
    { name: 'MarketAppUnavailableError', message: 'Demo needs YouEye ≥ 9.0.0' });
});

test('a bundle\'s member comes back in its kept version, and the question looks at that version\'s household folders', async () => {
  const world: World = { offered: two, kept: keptRecord(one) };
  const installs: Array<{ manifest: AppManifest; config: InstallConfig }> = [];
  const asked: string[] = [];
  const installer = (now: World) => load('src/lib/market/bundle-installer.ts', { ...mocksOf(now),
    './metadata': { ...mocksOf(now)['./metadata'], listInstalledApps: async () => [] },
    './engine': { installApp: async (manifest: AppManifest, config: InstallConfig) => { installs.push({ manifest, config }); }, connectInstalledApp: async () => {} },
    './install-tracker': { logOperationFailure() {}, sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError },
    './household-folders': { previewBundleFolders: async (members: Array<{ manifest: AppManifest; sourceId: string }>) => {
      asked.push(...members.map(({ manifest, sourceId }) => `${sourceId} ${manifest.version}`)); return []; } },
    '../settings': { settingsService: { getRaw: async () => ({ domain: 'box.example.test' }) } } });
  const bundle = { id: 'b', name: 'B', description: 'd', members: ['demo'], connections: [], storageGroups: [] };
  await installer(world).bundleFolders(bundle);
  assert.deepEqual(asked, ['official 1.0.0']);
  const done = await installer(world).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER, adoptRetainedData: ['demo'] });
  assert.equal(done.members[0].status, 'installed');
  assert.deepEqual([installs[0].manifest.version, installs[0].config.manifestDigest, installs[0].config.manifestBranch, installs[0].config.adoptRetainedData],
    ['1.0.0', one.frozen!.digest, 'then', true]);
  // Data only another version can take back: the question still shows the others' folders, and the member says why it failed.
  const old = { ...world, kept: keptRecord(one, { keptSource: undefined }) };
  assert.deepEqual(await installer(old).bundleFolders(bundle), []);
  const failed = await installer(old).installBundle(bundle, () => {}, undefined, { admissionActorId: OWNER, adoptRetainedData: ['demo'] });
  assert.match(failed.members[0].error, /Only version 1\.0\.0 can take the data back/);
  assert.equal(installs.length, 1);
});

test('the answer before the install names the version that comes back, or why it can\'t', async () => {
  const answer = async (world: World, sourceId?: string, comesBackAs?: () => Promise<MarketApp>) => {
    const source = installSource(world);
    return retainedDataAnswer('demo', { isAdmin: true } as never, {
      retained: async () => world.kept, administrator: async () => OWNER, unchosen: async () => false, names: async () => ({ users: [], groups: [] }),
      snapshot: async () => ({ policy: { appId: 'demo', installationId: world.kept!.installationId, ownerId: OWNER, mode: 'owner', userIds: [], groupIds: [],
        revision: 1, state: 'retained', publicAccess: false } as never, principals: [{ id: OWNER, active: true, deleted: false, groupIds: [] }] as never }),
      comesBackAs: comesBackAs ?? (async (record, from) => source.installVersionView(await source.keptInstallVersion(record, from || 'official'))),
    }, sourceId) as Promise<{ canAdopt: boolean; app?: MarketApp; reason?: KeptDataReason; version?: string }>;
  };
  const back = await answer({ offered: two, kept: keptRecord(one) });
  assert.deepEqual([back.canAdopt, back.app?.version, back.app?.manifestDigest, back.reason], [true, '1.0.0', one.frozen!.digest, undefined]);
  const old = await answer({ offered: two, kept: keptRecord(one, { keptSource: undefined }) });
  assert.deepEqual([old.canAdopt, old.app, old.reason], [false, undefined, { code: 'kept-data-version', version: '1.0.0', offered: '1.1.0' }]);
  // Taken by hand: the version itself, added by address, may take it.
  const direct = { sourceId: 'direct:abc', manifest: one, manifestUrl: 'https://apps.example.test/youeye-app.yaml', manifestDigest: one.frozen!.digest };
  const byHand = await answer({ offered: two, kept: keptRecord(one, { keptSource: undefined }), direct }, 'direct:abc');
  assert.deepEqual([byHand.canAdopt, byHand.app?.sourceId], [true, 'direct:abc']);
  const gone = await answer({ offered: two, kept: keptRecord(one, { sourceId: 'friends', sourceName: 'Friends' }) });
  assert.deepEqual([gone.canAdopt, gone.reason], [false, { code: 'kept-data-source', source: 'Friends' }]);
  // The Market can't be read now: as before, the install decides.
  const unread = await answer({ offered: two, kept: keptRecord(one, { keptSource: undefined }) }, undefined, async () => { throw new Error('no answer'); });
  assert.deepEqual([unread.canAdopt, unread.app, unread.reason], [true, undefined, undefined]);
});

test('the dialog asks for what the kept version asks for, and keeps the Market\'s entry for the same version', () => {
  const offered = { id: 'demo', version: '1.1.0', manifestDigest: 'b', sourceId: 'official', icon: 'box', iconUrl: 'now.png', inputs: [{ name: 'token' }], ports: [{ name: 'mqtt' }] } as unknown as MarketApp;
  const kept = { ...offered, version: '1.0.0', manifestDigest: 'a', iconUrl: undefined, inputs: undefined, ports: undefined } as MarketApp;
  assert.deepEqual(keptEntry(offered, kept), { ...kept, iconUrl: 'now.png', iconDarkUrl: undefined });
  assert.equal(keptEntry(offered, { ...offered }), offered);
  assert.equal(keptEntry(offered, undefined), offered);
  assert.notEqual(keptEntry(offered, { ...offered, sourceId: 'direct:abc' }), offered, 'the source decides what is asked');
  const dialog = readFileSync(path.join(root, 'src/components/market/install-dialog.tsx'), 'utf8');
  assert.match(dialog, /const app = adoptRetainedData \? keptApp : offered;/);
  assert.match(dialog, /\.\.\.\(usesKeptVersion \? \{ kept: '1' \} : \{\}\)/);
  assert.match(dialog, /const installDisabled =[\s\S]{0,900}connectionsLoading \|\|/);
});

test('an install that does not say what to do with the kept data is told before it starts why the data cannot come back', async () => {
  const { resolveInstallVersion } = installSource({ offered: two, kept: keptRecord(one, { keptSource: undefined }) });
  // The CLI can't say what to do with kept data. What the Market's choice couldn't take back either is refused with the
  // reason before the install starts; the rest is left to the install, which sends the owner to that choice.
  await assert.rejects(resolveInstallVersion({ appId: 'demo' }), { code: 'kept-data-version', version: '1.0.0' });
  const gone = keptRecord(one, { sourceId: 'custom-1', sourceName: 'Friends' });
  await assert.rejects(installSource({ offered: two, kept: gone }).resolveInstallVersion({ appId: 'demo' }), { code: 'kept-data-source' });
  for (const kept of [null, keptRecord(one), keptRecord(two, { keptSource: undefined }),
    keptRecord(one, { keptSource: undefined, missingData: ['data'] as unknown as InstallMetadata['missingData'] }),
    keptRecord(one, { keptSource: undefined, retainedRoots: { schemaVersion: 1, state: 'adopted', roots: [] } as unknown as InstallMetadata['retainedRoots'] })]) {
    assert.equal((await installSource({ offered: two, kept }).resolveInstallVersion({ appId: 'demo' })).manifest.version, '1.1.0');
  }
});

test('both screens say why in every language, with the versions, and Install stays off', () => {
  const render = (locale: string, element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(NextIntlClientProvider,
    { locale, timeZone: 'UTC', messages: JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8')) }, element))
    .replace(/&#x27;/g, "'");
  const reasons: KeptDataReason[] = [{ code: 'kept-data-version', version: '1.0.0', offered: '1.1.0' },
    { code: 'kept-data-version', version: '1.0.0', offered: '1.0.0' }, { code: 'kept-data-source', source: 'Friends' },
    { code: 'kept-data-source', source: 'demo.youeye-app', fromFile: true }];
  const said = (locale: string) => reasons.map((reason) => render(locale, createElement(KeptDataReasonText, { reason, app: 'Demo', native: false })));
  const english = said('en');
  assert.match(english[0], /kept with version 1\.0\.0, and the Market now has 1\.1\.0\. Only version 1\.0\.0 can take it back\. The data is safe\./);
  assert.match(english[1], /changed that version since/);
  assert.match(english[2], /Demo came from Friends/);
  assert.match(english[3], /Demo was installed from a file that is not in the Market now/);
  for (const locale of ['ru', 'es', 'de', 'fr']) said(locale).forEach((text, index) => {
    assert.notEqual(text, english[index], locale);
    assert.ok(text.includes(['1.0.0', '1.0.0', 'Friends', 'Demo'][index]) && !text.includes('a file'), `${locale}: ${text}`);
  });
  const question = (member: Partial<BundleAdoptionQuestion['members'][number]>) => render('en', createElement(BundleAdoption, {
    adoption: { bundleId: 'b', adopt: ['demo'], folders: [], members: [{ id: 'demo', name: 'Demo', canAdopt: false, version: '1.0.0', ...member }] },
    onChange() {}, onInstall() {}, onCancel() {} }));
  for (const [member, text] of [[{ reason: reasons[0] }, /the Market now has 1\.1\.0/], [{ onItsOwn: true }, /Install it on its own first/]] as const) {
    const html = question(member);
    assert.match(html, text);
    assert.match(html.match(/<button[\s\S]*?<\/button>/)![0], /disabled=""/);
    assert.ok(!html.includes('type="checkbox"'));
  }
  const back = question({ canAdopt: true });
  assert.match(back, /comes back as version 1\.0\.0; you can update it afterwards/);
  assert.match(back, /type="checkbox"/);
});
