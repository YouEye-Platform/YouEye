/**
 * A removal that did not finish must be finishable, and never end in a reinstall on the old data.
 * - `--force` without an install record rebuilds the recovery map from what carries the app's tags in Incus;
 * - the background network pass leaves a user's unfinished removal to the user (it would keep the data);
 * - a fresh install refuses over an earlier installation's volumes.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { nextRemovalStage, removalModeOf, removalStage } from '../src/lib/incus/app-network';
import * as appRoutes from '../src/lib/market/app-routes';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const OLD = '20000000-0000-4000-8000-000000000001';
const OTHER = '20000000-0000-4000-8000-000000000002';

function load(file: string, mocks: Record<string, unknown>) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(root, 'src', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, module: { exports }, console, URL, setTimeout, require: (name: string) => {
    if (name in mocks) return mocks[name];
    // The app's web addresses are the real module's.
    if (name === './app-routes') return appRoutes;
    // YouEye ID's internal API: each operation runs where it is called, as in YouEye ID.
    if (name === '@/lib/identity/internal-api') return { identityOperation: (_name: string, body: unknown) => body };
    return new Proxy({}, { get: (_t, property) => property === '__esModule' ? true
      : () => { throw new Error(`Unexpected effect: ${name}.${String(property)}`); } });
  } });
  return exports;
}

const volume = (name: string, config: Record<string, string>, usedBy: string[] = []) =>
  ({ name, type: 'custom', content_type: 'filesystem', config, used_by: usedBy });
const appVolume = (app: string, logical: string, installation = OLD) => volume(`ye-${app}-main-${logical}`, {
  'user.youeye.kind': 'app', 'user.youeye.app_id': app, 'user.youeye.logical_name': logical,
  'user.youeye.volume_type': 'config', 'user.youeye.installation_id': installation, 'user.youeye.data_owner_id': 'owner-1',
});

function storageIncus(volumes: unknown[]) {
  return async (_method: string, route: string) => {
    if (route === '/1.0/storage-pools?recursion=1') return { type: 'sync', metadata: [{ name: 'default', status: 'Created', driver: 'zfs' }] };
    if (route.endsWith('/resources')) return { type: 'sync', metadata: { space: { total: 10, used: 1 } } };
    if (route === '/1.0/storage-pools/default/volumes/custom?recursion=1') return { type: 'sync', metadata: volumes };
    throw new Error(`unexpected ${route}`);
  };
}

test('an app\'s own volumes are found by their tags, never a shared one or another app\'s', async () => {
  const storage = load('lib/market/storage.ts', {
    '../incus/server': { incusRequest: storageIncus([
      appVolume('sonarr', 'config'), appVolume('sonarr', 'custom-cont-init-d'),
      appVolume('sonarr-two', 'config'),
      volume('ye-shared-media', { 'user.youeye.kind': 'shared', 'user.youeye.app_id': '', 'user.youeye.storage_group': 'media' }),
    ]) },
  });
  const found = JSON.parse(JSON.stringify(await storage.findAppOwnedVolumes('sonarr')));
  assert.deepEqual(found.map((v: any) => v.name), ['ye-sonarr-main-config', 'ye-sonarr-main-custom-cont-init-d']);
  assert.deepEqual([found[0].pool, found[0].installationId, found[0].dataOwnerId, found[0].logicalName, found[0].type],
    ['default', OLD, 'owner-1', 'config', 'config']);
});

function reconciler(instances: unknown[], volumes: unknown[], state: {
  retained?: unknown; retainedThrows?: boolean; policy?: unknown; policyThrows?: boolean; listed?: boolean; record?: unknown;
  modes?: string[]; copyVerified?: boolean;
} = {}) {
  return load('lib/market/reconciler.ts', {
    './metadata': {
      readInstallMetadata: async () => state.record ?? null,
      readRetainedInstallMetadata: async () => { if (state.retainedThrows) throw new Error('unsafe'); return state.retained ?? null; },
    },
    '@/lib/admission/store': { getAdmissionPolicy: async () => { if (state.policyThrows) throw new Error('db down'); return state.policy ?? null; } },
    './installed-apps': { getInstalledApp: async () => (state.listed ? { appId: 'sonarr' } : null) },
    './update-admission': { withAppLifecycle: async (_id: string, work: () => unknown) => work() },
    '@/lib/incus/server': { incusRequest: async (_m: string, route: string) => {
      if (route === '/1.0/instances?recursion=1') return { type: 'sync', metadata: instances };
      if (route === '/1.0/instances') return { type: 'sync', metadata: instances.map((i: any) => `/1.0/instances/${i.name}`) };
      throw new Error(`unexpected ${route}`);
    } },
    '@/lib/incus/app-network': {
      recordRemovalMode: async (_id: string, keep: boolean) => { (state.modes ??= []).push(keep ? 'keep' : 'delete'); },
      withRemovalRequest: async (_id: string, work: () => unknown) => work(),
    },
    '@/lib/admission/retained-data': {
      verifyPreviouslyRetainedRoot: async () => { if (!state.copyVerified) throw new Error('Missing retained root recovery map'); },
      cleanupAdoptedRetainedCopies: async () => false,
    },
    './storage': { findAppOwnedVolumes: async () => volumes, deleteAppStorage: async () => {} },
    './instance-ownership': { APP_TAG: 'user.youeye.app_id', INSTALLATION_TAG: 'user.youeye.installation_id' },
    './install-tracker': { describeErrorChainForLog: (error: unknown) => String(error) },
  });
}

test('--force without an install record rebuilds the map from the app\'s tagged leftovers', async () => {
  const tagged = (name: string, app: string, installation: string) =>
    ({ name, config: { 'user.youeye.app_id': app, 'user.youeye.installation_id': installation } });
  const volumes = [{ appId: 'sonarr', name: 'ye-sonarr-main-config', installationId: OLD, pool: 'default' }];
  // The half-removed copy: no instance left (Incus deleted it later), its two volumes stay.
  let map = JSON.parse(JSON.stringify(await reconciler([tagged('app-radarr', 'radarr', OTHER)], volumes).leftoverRecoveryMap('sonarr')));
  assert.equal(map.metadata.installationId, OLD);
  assert.deepEqual(map.metadata.containers, []);
  assert.deepEqual(map.metadata.storageVolumes.map((v: any) => v.name), ['ye-sonarr-main-config']);
  // An instance still tagged with it is part of the map (deleted first, by its installation tag).
  map = JSON.parse(JSON.stringify(await reconciler([tagged('app-sonarr', 'sonarr', OLD)], volumes).leftoverRecoveryMap('sonarr')));
  assert.deepEqual(map.metadata.containers.map((c: any) => c.containerName), ['app-sonarr']);
  // Leftovers of two installations: refused, nothing removed.
  map = await reconciler([tagged('app-sonarr', 'sonarr', OTHER)], volumes).leftoverRecoveryMap('sonarr');
  assert.match(map.refused, /different installations; nothing was removed/);
});

test('the forced cleanup uses the rebuilt map only with --force; the network pass leaves a user\'s removal', () => {
  const reconcilerSource = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconcilerSource, /if \(!recoveryMetadata\) \{\s*if \(!options\.force\) \{\s*return \{ repaired: \[\], unresolved: \[`ownership:\$\{appId\}:install metadata is required before cleanup`\] \};\s*\}[\s\S]{0,600}const refusal = await forceWithoutRecordRefusal\(appId\);\s*if \(refusal\) return[^\n]*\n\s*const rebuilt = await leftoverRecoveryMap\(appId\);/);
  const network = readFileSync(path.join(root, 'src/lib/incus/app-network.ts'), 'utf8');
  const skip = network.indexOf("if (pending?.cleanupPending && pending.lifecycleState !== 'installing') {");
  const finish = network.indexOf("const cleanup = await cleanupAppByScan(originalLease.appId, { keepData }, observedAt);");
  assert.ok(skip > 0 && skip < finish, 'checked before the keep-data finish');
});

test('a fresh install refuses over an earlier installation\'s volumes, and names how to finish', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const preflight = engine.slice(engine.indexOf('if (!restoreOptions) {'), engine.indexOf('const database = manifest.database;'));
  assert.match(preflight, /listRetainedApps\(\)\)\.some\(\(retained\) => retained\.appId === appId\)/, 'retained data keeps its adoption path');
  assert.match(preflight, /const leftovers = await findAppOwnedVolumes\(appId\);\s*if \(leftovers\.length\) \{\s*throw new AppNetworkOperationConflictError/);
  assert.match(preflight, /youeye app remove \$\{appId\} --force --delete-data \(deletes it\)/);
  assert.match(engine, /if \(durable\?\.cleanupPending\) \{[\s\S]{0,400}throw new AppNetworkOperationConflictError\(`The removal of \$\{appId\} did not finish; finish it first: `/);
});

// ─── Review findings: removals that keep or delete data ──────────────────────

test('BLOCKER sequence: an app removed with keep-data, then remove --force: refused, nothing deleted', async () => {
  // A keep-data uninstall leaves retained.json (no install.json), its ye-retained-* root copy and its volumes, and a
  // retained admission policy. Every Incus or storage call throws in this harness unless listed, so a refusal that
  // comes back proves nothing was touched.
  const retainedCopy = { name: 'ye-retained-1', config: { 'user.youeye.app_id': 'sonarr', 'user.youeye.installation_id': OLD,
    'user.youeye.retained_source': 'app-sonarr' } };
  const volumes = [{ appId: 'sonarr', name: 'ye-sonarr-main-config', installationId: OLD, pool: 'default' }];
  const r = reconciler([retainedCopy], volumes, { retained: { appId: 'sonarr', containers: [] }, policy: { state: 'retained' } });
  const result = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', { keepData: false, force: true })));
  assert.deepEqual(result.repaired, []);
  assert.match(result.unresolved.join(' '), /its data is kept \(a removal with keep-data started or finished\), and kept data is never deleted this way/);
  // A delete-data cleanup without --force is refused on the kept data too (the shared check), and a keep-data one
  // without a record refuses as before.
  const plain = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', { keepData: false })));
  assert.match(plain.unresolved.join(' '), /its data is kept/);
  const keep = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', { keepData: true })));
  assert.match(keep.unresolved.join(' '), /install metadata is required before cleanup/);
});

test('--force without a record refuses for every kind of kept, unreadable or still-listed app', async () => {
  const refuse = async (state: Parameters<typeof reconciler>[2]) => reconciler([], [], state).forceWithoutRecordRefusal('sonarr');
  assert.match(await refuse({ retained: { appId: 'sonarr' } }), /data is kept/);
  assert.match(await refuse({ retainedThrows: true }), /kept-data record could not be read; nothing was removed/);
  assert.match(await refuse({ policy: { state: 'retained' } }), /its data is kept .* youeye app remove sonarr --keep-data/);
  assert.match(await refuse({ policy: { state: 'quarantined' } }), /data is quarantined/);
  assert.match(await refuse({ policyThrows: true }), /ownership could not be read; nothing was removed/);
  assert.match(await refuse({ listed: true }), /still listed as installed but has no install record/);
  // A half-removal (no record, no retained data, not listed, policy ready or deleted) may be finished.
  assert.equal(await refuse({ policy: { state: 'ready' } }), null);
  assert.equal(await refuse({ policy: { state: 'deleted' } }), null);
});

test('a retained root copy is never part of a rebuilt map', async () => {
  const copy = { name: 'ye-retained-1', config: { 'user.youeye.app_id': 'sonarr', 'user.youeye.installation_id': OLD,
    'user.youeye.retained_source': 'app-sonarr' } };
  const map = JSON.parse(JSON.stringify(await reconciler([copy], []).leftoverRecoveryMap('sonarr')));
  assert.deepEqual(map.metadata.containers, []);
});

test('a removal\'s mode travels on its lease stage; without one the pass finishes nothing', () => {
  const network = { removalStage, removalModeOf };
  assert.equal(network.removalStage('uninstall', true), 'uninstall-keep-data');
  assert.equal(network.removalStage('scan-cleanup', false), 'scan-cleanup-delete-data');
  assert.equal(network.removalModeOf('uninstall-keep-data'), 'keep-data');
  assert.equal(network.removalModeOf('uninstall-metadata-delete-data'), 'delete-data');
  for (const old of ['uninstall', 'uninstall-metadata', 'scan-cleanup', 'delete', undefined]) assert.equal(network.removalModeOf(old), null);
  const source = readFileSync(path.join(root, 'src/lib/incus/app-network.ts'), 'utf8');
  assert.match(source, /const mode = removalModeOf\(currentLease\.failure\?\.stage\);\s*if \(!mode\) \{/);
  assert.match(source, /keepData = mode === 'keep-data';[\s\S]{0,400}cleanupAppByScan\(originalLease\.appId, \{ keepData \}, observedAt\)/);
  // The pass's own read time goes with the mode: a keep recorded after that read stops its data steps.
  assert.match(source, /const observedAt = Date\.now\(\);\s*observation = await observeAppNetworkState\(\);/);
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  assert.match(uninstaller, /markAppNetworkCleanupPending\(appId, removalStage\('uninstall', keepData\)/);
  assert.match(uninstaller, /markAppNetworkCleanupPending\(appId, removalStage\('uninstall-metadata', keepData\)/);
  const reconcilerSource = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconcilerSource, /removalStage\('scan-cleanup', options\.keepData !== false\)/);
});

test('the shared database is dropped only once every container is gone', () => {
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  // (and, only when no keep came in since the removal started)
  assert.match(uninstaller, /if \(dropDb && !containersGone && !keptMidway\) \{[\s\S]{0,300}\} else if \(dropDb && !await keepCameIn\(\)\) \{\s*try \{\s*await dropSharedPostgresDatabase/);
  const reconcilerSource = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconcilerSource, /if \(shouldDropDatabase && !instancesGone && !keptMidway\) \{[\s\S]{0,160}\} else if \(shouldDropDatabase && !await keepCameIn\(\)\) \{/);
});

test('the leftover-volume refusal comes before the older app-directory one, and the hint follows the mode', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const preflight = engine.slice(engine.indexOf('if (!restoreOptions) {'), engine.indexOf('const database = manifest.database;'));
  assert.ok(preflight.indexOf('findAppOwnedVolumes(appId)') < preflight.indexOf('leftoverAppPaths(appId)'));
  assert.match(engine, /mode === 'keep-data' \? `youeye app remove \$\{appId\} --keep-data`/);
});

// ─── One refusal on every forced and delete-data path ───────────────────────

const keptRecord = { appId: 'sonarr', installationId: OLD, cleanupPending: true, containers: [{ name: 'main', containerName: 'app-sonarr' }],
  storageVolumes: [{ appId: 'sonarr', name: 'ye-sonarr-main-config', installationId: OLD, pool: 'default' }] };

test('a keep-data removal stopped partway (record still there), then --force: refused, nothing touched', async () => {
  // install.json with cleanupPending, retained.json and a retained policy, as a keep-data removal leaves them when a later
  // step fails (0.6.18-0.6.20-alpha.5 deleted the kept data here). Every Incus and storage call throws in this harness.
  const r = reconciler([], [], { record: keptRecord, retained: { appId: 'sonarr' }, policy: { state: 'retained' } });
  for (const options of [{ keepData: false, force: true }, { keepData: true, force: true }]) {
    const result = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', options)));
    assert.deepEqual(result.repaired, []);
    assert.match(result.unresolved[0], /its data is kept/);
  }
  // Quarantined data with a record: refused the same way.
  const q = reconciler([], [], { record: keptRecord, policy: { state: 'quarantined' } });
  assert.match(JSON.parse(JSON.stringify(await q.cleanupAppByScan('sonarr', { keepData: false, force: true }))).unresolved[0], /quarantined/);
});

test('order A: a failed delete-data attempt, then a --keep-data retry that stopped early: the pass refuses delete-data', async () => {
  // The lease may still say -delete-data, the policy is now retained: the reconcile pass runs cleanupAppByScan
  // ({ keepData: false }) without --force, and the shared check refuses it.
  const r = reconciler([], [], { record: keptRecord, policy: { state: 'retained' } });
  const result = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', { keepData: false })));
  assert.deepEqual(result.repaired, []);
  assert.match(result.unresolved[0], /its data is kept/);
  // And the retry itself rewrites the lease's mode at its start (uninstaller: recordRemovalMode before any change).
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  assert.ok(uninstaller.indexOf('await recordRemovalMode(appId, keepData, { since: startedAt });') > 0);
  assert.ok(uninstaller.indexOf('await recordRemovalMode(appId, keepData, { since: startedAt });') < uninstaller.indexOf('const { unwireAppConnections }'));
  // A keep request records again first thing once admitted, before the record is even read.
  const steps = uninstaller.slice(uninstaller.indexOf('async function uninstallAppSteps('));
  // An unreadable IPAM store is logged, never a refusal, on this keep path.
  const keepRecord = 'if (keepData && !options.preserveAdmission) {\n    await recordRemovalMode(appId, true).catch((error) => {';
  assert.ok(steps.indexOf(keepRecord) > 0);
  assert.ok(steps.indexOf(keepRecord) < steps.indexOf('if (metadata) {'));
  assert.match(uninstaller, /if \(!keepData \|\| options\.preserveAdmission\) await recordRemovalMode\(appId, keepData, \{ since: startedAt \}\);/);
  // Before the other refusal checks too: a keep-data retry refused there (its containers gone, seen live) still records
  // its mode; only the kept-data refusal of a delete-data request comes first, so that one changes nothing.
  const start = uninstaller.indexOf('if (metadata) {');
  const kept = uninstaller.indexOf('const kept = await keptDataRefusal(appId);', start);
  const mode = uninstaller.indexOf('await recordRemovalMode(appId, keepData, { since: startedAt });', start);
  const verify = uninstaller.indexOf('await verifyAdmissionCleanup(metadata, keepData', start);
  assert.ok(kept < mode && mode < verify, 'kept-data refusal, then the mode, then the other checks');
  const network = readFileSync(path.join(root, 'src/lib/incus/app-network.ts'), 'utf8');
  // The write is decided again from the lease read inside the IPAM write lock (removalModeWrite on `current`).
  assert.match(network, /if \(!first\.write\) return first\.recorded;\s*return mutateIpamState\(\{ config, allowInitialize: false \}, \(current\) => \{\s*const lease = current\.leases\.find[^\n]*\n\s*const now = removalModeWrite\(lease, keepData, options\.since\);/);
});

test('the shared check runs first on every forced or delete-data scan cleanup, not on keep-data ones', () => {
  const source = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  const scan = source.slice(source.indexOf('async function cleanupAppByScanUnderLifecycle('));
  assert.match(scan, /if \(options\.force === true \|\| options\.keepData === false\) \{\s*const kept = await keptDataRefusal\(appId\);\s*if \(kept\) return/);
  assert.ok(scan.indexOf('keptDataRefusal(appId)') < scan.indexOf('readInstallMetadata(appId)'), 'before the record is even read');
  assert.match(source, /export async function forceWithoutRecordRefusal[\s\S]{0,200}const kept = await keptDataRefusal\(appId\);/);
});

test('the scan cleanup keeps the secrets while an instance remains, also with no own volumes', () => {
  const source = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(source, /if \(!instancesGone\) throw new Error\('its data is kept until its instances are gone'\);\s*if \(own\.length\) await deleteAppStorage\(own\);/);
  assert.ok(source.indexOf("await deleteAllAppSecrets(appId, { keepVault: forRestore });\n        repaired.push(`secrets:") > source.indexOf('if (!instancesGone) throw new Error'));
});

test('a failed network delete puts the requested mode back on the lease (seen live)', () => {
  // deleteAppNetwork marks the lease pending under its own stage ("delete") when the bridge cannot go; without this
  // the removal's mode was lost there (safe: an unknown mode is left to the user, but the hint and the Fix lose it).
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  assert.match(uninstaller, /await deleteAppNetwork\(appId\);\s*\} catch \(error\) \{[^}]*markAppNetworkCleanupPending\(appId, removalStage\('uninstall', keepData\), error\)/);
  const reconcilerSource = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconcilerSource, /await deleteAppNetwork\(appId\);\s*repaired\.push\(`network:\$\{appId\}`\);\s*\} catch \(error\) \{[\s\S]{0,400}markAppNetworkCleanupPending\(appId, removalStage\('scan-cleanup', options\.keepData !== false\)/);
});

// ─── More review findings ───────────────────────────────────────────────────

test('a keep-data removal deletes an instance only with its verified retained copy', async () => {
  // retainAppRoots failed: policy retained, retained.json `preparing`, no ye-retained copy. Verification throws: kept.
  const r = reconciler([], [], { copyVerified: false });
  assert.match(await r.retainedCopyRefusal(keptRecord, 'app-sonarr'),
    /^instance:app-sonarr:kept: its retained copy is not verified \(.*Missing retained root recovery map/);
  assert.equal(await reconciler([], [], { copyVerified: true }).retainedCopyRefusal(keptRecord, 'app-sonarr'), null);
  // In the scan: checked right before each delete, only for a keep-data removal of an installed app.
  const source = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(source, /const keepDataRemoval = options\.keepData !== false && !interruptedInstall;\s*for \(const name of keptMidway \? \[\] : matchingInstances\) \{\s*if \(keepDataRemoval\) \{\s*const refusal = await retainedCopyRefusal\(recoveryMetadata, name\);\s*if \(refusal\) \{\s*instancesGone = false;\s*unresolved\.push\(refusal\);\s*continue;\s*\}\s*\}\s*try \{\s*await deleteOwnedInstance\(name, owner\);/);
});

test('--force records its mode first and decides applicability under the lock', async () => {
  // A failed delete-data attempt left the lease -delete-data; `--force --keep-data` on an intact-looking app is
  // refused here, but its mode is recorded before the refusal (and before anything else could throw).
  const intact = { appId: 'sonarr', installationId: OLD, containers: [{ name: 'main', containerName: 'app-sonarr' }] };
  const state: Parameters<typeof reconciler>[2] = { record: intact, policy: { state: 'ready' } };
  const r = reconciler([{ name: 'app-sonarr', config: {} }], [], state);
  const result = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', { keepData: true, force: true })));
  // Recorded before the lock and again once admitted.
  assert.deepEqual(state.modes, ['keep', 'keep']);
  assert.match(result.unresolved[0], /it is installed and intact; remove it without --force/);
  // On kept data the shared refusal comes first and records nothing (a refused delete-data request changes nothing).
  const keptState: Parameters<typeof reconciler>[2] = { record: intact, policy: { state: 'retained' } };
  await reconciler([], [], keptState).cleanupAppByScan('sonarr', { keepData: false, force: true });
  assert.equal(keptState.modes, undefined);
  // The route no longer pre-checks outside the lock.
  const route = readFileSync(path.join(root, 'src/app/api/market/uninstall/route.ts'), 'utf8');
  assert.doesNotMatch(route, /forceRemovalApplies/);
});

test('the install-url rollback keeps the data of an install that adopted it', () => {
  // The URL install runs as an install job; its rollback is there.
  const route = readFileSync(path.join(root, 'src/lib/market/install-jobs.ts'), 'utf8');
  assert.match(route, /uninstallApp\(config\.appId, \{ keepData: config\.adoptRetainedData === true \}\)/);
  assert.doesNotMatch(route, /uninstallApp\(config\.appId, \{ keepData: false \}\)/);
});

test('an adopted retained.json is not kept data; a preparing or ready one is', async () => {
  const adopted = { appId: 'sonarr', retainedRoots: { schemaVersion: 1, state: 'adopted', roots: [] } };
  assert.equal(await reconciler([], [], { retained: adopted, policy: { state: 'ready' } }).keptDataRefusal('sonarr'), null);
  for (const state of ['preparing', 'ready']) {
    const record = { appId: 'sonarr', retainedRoots: { schemaVersion: 1, state, roots: [] } };
    assert.match(await reconciler([], [], { retained: record, policy: { state: 'ready' } }).keptDataRefusal('sonarr'), /its data is kept/);
  }
  // An adopted record with a retained policy is still refused, by the policy.
  assert.match(await reconciler([], [], { retained: adopted, policy: { state: 'retained' } }).keptDataRefusal('sonarr'), /its data is kept/);
});

test('a keep-data finish by the scan cleanup keeps the dashboard data too', () => {
  const source = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  // (also when a keep came in while a delete-data finish ran)
  assert.match(source, /await deregisterAppFromUI\(appId, options\.keepData !== false \|\| keptMidway \|\| forRestore\);/);
});

test('a keep request records keep before waiting; a failing attempt never turns keep into delete', async () => {
  // A keep-data request that is refused because the app is busy has still recorded keep (before the lock).
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  // Whether it was recorded goes with the busy error, for the reply.
  const start = uninstaller.indexOf('return withRemovalRequest(appId, async () => {');
  const run = uninstaller.slice(start, uninstaller.indexOf('function forgetRemovedAppState', start));
  const record = run.indexOf('const recorded = keep ? await recordRemovalMode(appId, true)');
  const busy = run.indexOf('if (recorded !== undefined) noteKeepRecorded(error, recorded)');
  assert.match(run, /const keep = \(options\.keepData \?\? true\) && !options\.preserveAdmission;/);
  assert.ok(record > 0);
  for (const lock of ['.removeAfterFailedRecovery(appId', 'await withAppInventory(']) {
    assert.ok(record < run.indexOf(lock) && run.indexOf(lock) < busy, lock);
  }
  const reconcilerSource = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconcilerSource, /return withRemovalRequest\(appId, async \(\) => \{\s*\/\/[^\n]*\n\s*const recorded = options\.keepData !== false \? await recordRemovalMode\(appId, true\)\.catch\(\(\) => false\) : undefined;\s*try \{\s*return await withAppLifecycle\(appId[\s\S]{0,160}noteKeepRecorded\(error, recorded\)/);
  // The delete attempt that was running then fails: its end mark keeps the newer keep.
  assert.equal(nextRemovalStage('uninstall-keep-data', 'uninstall-delete-data'), 'uninstall-keep-data');
  assert.equal(nextRemovalStage('uninstall-keep-data', 'scan-cleanup-delete-data'), 'uninstall-keep-data');
  // Everything else is written as it comes: delete over delete, keep over delete, and stages without a mode.
  assert.equal(nextRemovalStage('uninstall-delete-data', 'uninstall-keep-data'), 'uninstall-keep-data');
  assert.equal(nextRemovalStage('uninstall-delete-data', 'scan-cleanup-delete-data'), 'scan-cleanup-delete-data');
  assert.equal(nextRemovalStage(undefined, 'uninstall-delete-data'), 'uninstall-delete-data');
  assert.equal(nextRemovalStage('delete', 'install-rollback'), 'install-rollback');
  const network = readFileSync(path.join(root, 'src/lib/incus/app-network.ts'), 'utf8');
  // Computed from the lease read inside the IPAM write lock (behaviour in removal-mode-under-lock.spec.ts).
  assert.match(network, /mutateIpamState\(\{ config, allowInitialize: false \}, \(current\) => \{\s*const lease = current\.leases\.find\(\(candidate\) => candidate\.appId === appId\);\s*if \(!lease\) return null;\s*let nextStage = lease\.state === 'cleanup_pending' \? nextRemovalStage\(lease\.failure\?\.stage, stage\) : stage;/);
});

// ─── Review findings: kept-data copies and removal modes ────────────────────

test('a delete-data removal clears the stale copies an adoption left, only for an adopted record', async () => {
  const calls: string[] = [];
  const owner = '30000000-0000-4000-8000-000000000003';
  const record = (state: string) => ({ appId: 'sonarr', installationId: OLD, containers: [{ name: 'main', containerName: 'app-sonarr' }],
    retainedRoots: { schemaVersion: 1, state, roots: [{ sourceName: 'app-sonarr', ownerId: owner, retainedName: 'ye-retained-x-0', pool: 'default' }] } });
  let current: unknown = null;
  const retained = load('lib/admission/retained-data.ts', {
    '@/lib/market/metadata': {
      readRetainedInstallMetadata: async () => current,
      removeRetainedInstallMetadata: async (appId: string) => { calls.push(`remove-record ${appId}`); },
    },
    './retained-runtime': { deleteRetainedRuntime: async (binding: { retainedName: string }) => { calls.push(`delete ${binding.retainedName}`); } },
    '../../../../shared/admission': { isUuid: (value: string) => /^[0-9a-f-]{36}$/.test(value), isAppId: () => true },
  });
  assert.equal(await retained.cleanupAdoptedRetainedCopies('sonarr'), false, 'no record');
  for (const state of ['preparing', 'ready']) {
    current = record(state);
    assert.equal(await retained.cleanupAdoptedRetainedCopies('sonarr'), false, `${state} is kept data, never touched`);
  }
  assert.deepEqual(calls, []);
  current = record('adopted');
  assert.equal(await retained.cleanupAdoptedRetainedCopies('sonarr'), true);
  assert.deepEqual(calls, ['delete ye-retained-x-0', 'remove-record sonarr']);
  // Called on both delete-data paths, before the app directory goes.
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  const step6 = uninstaller.slice(uninstaller.indexOf('// 6. Remove volume data and secrets if not keeping'), uninstaller.indexOf('// 7. Remove from installed_apps'));
  assert.match(step6, /if \(!keepData && !await keepCameIn\(\)\) \{[\s\S]*await cleanupAdoptedRetainedCopies\(appId, \{ left \}\);/);
  const reconcilerSource = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconcilerSource, /if \(options\.keepData === false && !await keepCameIn\(\)\) \{\s*try \{\s*const \{ cleanupAdoptedRetainedCopies \}[^\n]*\n\s*if \(await cleanupAdoptedRetainedCopies\(appId\)\)/);
  assert.ok(reconcilerSource.indexOf('await cleanupAdoptedRetainedCopies(appId)') < reconcilerSource.indexOf('else await removeInstallMetadata(appId);'));
});

test('a server restore that meets an unfinished keep-data removal stops with the reason', () => {
  const restore = readFileSync(path.join(root, 'src/lib/backup/full-restore.ts'), 'utf8');
  assert.match(restore, /result = await uninstallApp\(appId, \{ keepData: false \}\);\s*\} catch \(error\) \{[\s\S]{0,200}before server restore: \$\{reason\}/);
});

test('a keep-data retry whose containers an earlier delete attempt removed says how to finish (seen live)', () => {
  const lifecycle = readFileSync(path.join(root, 'src/lib/admission/lifecycle.ts'), 'utf8');
  const branch = lifecycle.slice(lifecycle.indexOf('if (keepData && !await runtimeExists(container.containerName))'));
  // No retained record: the request names the way to finish, before the generic "Missing retained root recovery map".
  assert.ok(branch.indexOf('if (!await readRetainedInstallMetadata(metadata.appId))') > 0);
  assert.ok(branch.indexOf('if (!await readRetainedInstallMetadata(metadata.appId))') < branch.indexOf('await verifyPreviouslyRetainedRoot('));
  // The containers are missing (not necessarily deleted by an earlier removal), and --force --keep-data leaves the
  // volumes for manual recovery only.
  assert.match(branch, /The containers of \$\{metadata\.appId\} are missing, so there is no copy of them to keep/);
  assert.match(branch, /Finish the removal with: youeye app remove \$\{metadata\.appId\} --force `\s*\+ `--keep-data\. That keeps the volumes for manual recovery only: no record of them is kept/);
  assert.doesNotMatch(branch.slice(0, 1200), /an earlier removal deleted them/);
});

// ─── a keep asked while a delete-data removal runs ──────────────────────────────────────────────────────────

/** The scan cleanup of a recorded delete-data removal, with its data steps observed; `keepAfter` names the step after
 *  which a keep request comes in (lock-free, as `youeye app remove --keep-data` answered busy does). */
async function scanCleanupWithKeep(keepAfter: 'never' | 'start' | 'instances' | 'database',
  /** the record has `exec:` (or not), and Spine answers the stand-in's removal (or not). Unset: no mock. */
  exec?: { record: boolean; spine: 'registered' | 'none' | 'down' }) {
  const calls: string[] = [];
  let keepAsked = keepAfter === 'start';
  const record = { appId: 'sonarr', installationId: OLD, lifecycleState: 'installed', databaseMode: 'shared',
    sharedDatabaseCreated: true, databaseName: 'sonarr', databaseUser: 'sonarr',
    containers: [{ name: 'main', containerName: 'app-sonarr' }],
    storageVolumes: [{ name: 'ye-sonarr-main-config', pool: 'default' }],
    ...(exec?.record ? { execSidecars: ['workspace'] } : {}) };
  let instances = ['app-sonarr'];
  const r = load('lib/market/reconciler.ts', {
    './metadata': { readInstallMetadata: async () => record, readRetainedInstallMetadata: async () => null },
    '@/lib/admission/store': { getAdmissionPolicy: async () => null },
    '@/lib/admission/lifecycle': { verifyAdmissionCleanup: async () => {} },
    './installed-apps': { getInstalledApp: async () => null, removeInstalledApp: async () => {} },
    './update-admission': { withAppLifecycle: async (_id: string, work: () => unknown) => work() },
    '@/lib/incus/server': {
      incusRequest: async (_m: string, route: string) => {
        if (route === '/1.0/instances?recursion=1') return { type: 'sync', metadata: instances.map((name) => ({ name })) };
        throw new Error(`unexpected ${route}`);
      },
      execCommand: async (_container: string, args: string[]) => {
        const sql = args.join(' ');
        if (/DROP DATABASE/.test(sql)) { calls.push('drop-database'); if (keepAfter === 'database') keepAsked = true; }
        if (/DROP ROLE/.test(sql)) calls.push('drop-role');
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
    '@/lib/incus/container-ip': { getContainerIP: async () => null },
    '../bridges/manager': { getBridgesForApp: async () => [], deleteBridge: async () => true },
    './instance-ownership': { APP_TAG: 'user.youeye.app_id', INSTALLATION_TAG: 'user.youeye.installation_id',
      deleteOwnedInstance: async (name: string) => {
        calls.push(`instance:${name}`);
        instances = instances.filter((instance) => instance !== name);
        if (keepAfter === 'instances') keepAsked = true;
      } },
    '@/lib/caddy/client': { getRoutes: async () => [], removeRoute: async () => {} },
    './storage': { deleteAppStorage: async () => { calls.push('storage'); }, findAppOwnedVolumes: async () => [] },
    '@/lib/infrastructure/secrets': { deleteAllAppSecrets: async () => { calls.push('secrets'); } },
    '@/lib/admission/retained-data': { cleanupAdoptedRetainedCopies: async () => { calls.push('retained-copies'); return false; } },
    './caddy-ca': { removeCaddyTrustBundle: async () => {} },
    '@/lib/incus/app-network': {
      recordRemovalMode: async () => true,
      withRemovalRequest: async (_id: string, work: () => unknown) => work(),
      keepAskedSince: async (_id: string, startedAt: number) => { assert.equal(typeof startedAt, 'number'); return keepAsked; },
      keptDuringRemoval: (appId: string) => `data:${appId}:kept, a keep request came in during the removal`,
      deleteAppNetwork: async () => { calls.push('network'); },
      getAppNetworkLease: async () => null,
      removeSystemProxyDevices: async () => { calls.push('network-attachments'); }, removeCaddyFromAppNetwork: async () => {},
      markAppNetworkCleanupPending: async (_id: string, stage: string) => { calls.push(`pending:${stage}`); },
      removalStage: (stage: string, keep: boolean) => `${stage}-${keep ? 'keep-data' : 'delete-data'}`,
    },
    './install-tracker': { describeErrorChainForLog: (error: unknown) => String(error) },
    ...(exec ? { './app-exec': { removeAppExec: async (appId: string) => {
      if (exec.spine === 'down') throw new Error('connect ECONNREFUSED /var/run/youeye/youeye.sock');
      calls.push(`app-exec:${appId}`);
      return exec.spine === 'registered';
    } } } : {}),
  });
  const result = JSON.parse(JSON.stringify(await r.cleanupAppByScan('sonarr', { keepData: false })));
  return { calls, result };
}

test('a clean removal or cleanup clears the install block (the 423); one that keeps something does not', async () => {
  // The forced cleanup (the scan cleanup with --force) and the network pass's cleanup end here, and a removal that
  // left anything returns before it.
  const source = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  const scan = source.slice(source.indexOf('async function cleanupAppByScanUnderLifecycle('), source.indexOf('export async function clearInstallBlock('));
  assert.match(scan, /if \(unresolved\.length === 0\) await clearInstallBlock\(appId\);\n\n  return \{ repaired, unresolved \};\n\}\n[\s\S]*$/);
  // The uninstall with an install record, once it succeeded (a restore's own removal keeps its gate).
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  assert.match(uninstaller, /if \(result\.success && !options\.preserveAdmission\) await clearInstallBlock\(appId\);/);

  const calls: string[] = [];
  const r = load('lib/market/reconciler.ts', {
    '@/lib/health/issues': { resolveIssue: async (id: string) => {
      calls.push(`resolved:${id}`);
      if (id.startsWith('market.install.rollback.')) throw new Error('issues store busy');
    } },
    './install-tracker': { describeErrorChainForLog: (error: unknown) => String(error),
      finishInterruptedInstallCleanup: (appId: string) => { calls.push(`install-record:${appId}`); return true; } },
  });
  await r.clearInstallBlock('jellyfin');
  // A failing resolve is logged and the rest still goes.
  assert.deepEqual(calls, ['resolved:market.install.rollback.jellyfin', 'resolved:market.app-network.jellyfin', 'install-record:jellyfin']);
});

test('a keep asked before the instance step: the scan cleanup deletes no instance either', async () => {
  const { calls, result } = await scanCleanupWithKeep('start');
  for (const step of ['instance:app-sonarr', 'network-attachments', 'drop-database', 'drop-role', 'storage', 'secrets', 'retained-copies']) {
    assert.ok(!calls.includes(step), step);
  }
  assert.ok(result.unresolved.includes('data:sonarr:kept, a keep request came in during the removal'), result.unresolved.join('; '));
  assert.equal(result.unresolved.filter((line: string) => line.startsWith('data:sonarr:kept')).length, 1, 'said once');
  assert.ok(calls.includes('pending:scan-cleanup-delete-data'));
});

test('(1a) a keep asked after the instance step: the scan cleanup drops no database, deletes no volume or secret', async () => {
  const { calls, result } = await scanCleanupWithKeep('instances');
  assert.ok(calls.includes('instance:app-sonarr'), 'the instance went first');
  for (const step of ['drop-database', 'drop-role', 'storage', 'secrets', 'retained-copies']) assert.ok(!calls.includes(step), step);
  assert.ok(result.unresolved.includes('data:sonarr:kept, a keep request came in during the removal'), result.unresolved.join('; '));
  assert.ok(calls.includes('pending:scan-cleanup-delete-data'), 'the lease stays pending (its end mark keeps the keep)');
});

test('(1a) a keep asked after the database step: the volumes, secrets and copies stay; without a keep all goes', async () => {
  const late = await scanCleanupWithKeep('database');
  assert.ok(late.calls.includes('drop-database'), 'already gone before the keep came in');
  for (const step of ['storage', 'secrets', 'retained-copies']) assert.ok(!late.calls.includes(step), step);
  assert.ok(late.result.unresolved.includes('data:sonarr:kept, a keep request came in during the removal'));
  const plain = await scanCleanupWithKeep('never');
  for (const step of ['drop-database', 'drop-role', 'storage', 'secrets', 'retained-copies']) assert.ok(plain.calls.includes(step), step);
  assert.ok(!plain.result.unresolved.some((entry: string) => entry.startsWith('data:')), plain.result.unresolved.join('; '));
});

test('a stale adopted copy that does not match its record is left, named in a warning, and never blocks the removal', async () => {
  const owner = '30000000-0000-4000-8000-000000000003';
  const runtime = load('lib/admission/retained-runtime.ts', {
    '@/lib/incus/server': { incusRequest: async () => ({ type: 'sync', metadata: {} }) },
    '@/lib/infrastructure/oci-deployer': { waitForIncusOperation: async () => undefined },
    '../../../../shared/admission': { isUuid: () => true, isAppId: () => true },
  });
  // The failures that verification raises are mismatches; others (Incus unreachable) are not.
  assert.equal(runtime.isRetainedRuntimeMismatch(new runtime.RetainedRuntimeMismatchError('x')), true);
  assert.equal(runtime.isRetainedRuntimeMismatch(new Error('Cannot verify runtime identity')), false);
  const runtimeSource = readFileSync(path.join(root, 'src/lib/admission/retained-runtime.ts'), 'utf8');
  for (const message of ['Runtime has unknown or foreign data ownership', 'Runtime root pool is mismatched',
    'Retained runtime is not isolated and stopped', 'Invalid retained runtime identity']) {
    assert.ok(runtimeSource.includes(`throw new RetainedRuntimeMismatchError('${message}')`), message);
  }
  const run = async (failure: (name: string) => Error | null) => {
    const calls: string[] = [];
    const retained = load('lib/admission/retained-data.ts', {
      '@/lib/market/metadata': {
        readRetainedInstallMetadata: async () => ({ appId: 'sonarr', installationId: OLD,
          containers: [{ name: 'main', containerName: 'app-sonarr' }, { name: 'db', containerName: 'app-sonarr-db' }],
          retainedRoots: { schemaVersion: 1, state: 'adopted', roots: [
            { sourceName: 'app-sonarr', ownerId: owner, retainedName: 'ye-retained-x-0', pool: 'default' },
            { sourceName: 'app-sonarr-db', ownerId: owner, retainedName: 'ye-retained-x-1', pool: 'default' },
          ] } }),
        removeRetainedInstallMetadata: async (appId: string) => { calls.push(`remove-record ${appId}`); },
      },
      './retained-runtime': {
        RetainedRuntimeMismatchError: runtime.RetainedRuntimeMismatchError,
        isRetainedRuntimeMismatch: runtime.isRetainedRuntimeMismatch,
        deleteRetainedRuntime: async (binding: { retainedName: string }) => {
          const error = failure(binding.retainedName);
          if (error) throw error;
          calls.push(`delete ${binding.retainedName}`);
        },
      },
      '../../../../shared/admission': { isUuid: (value: string) => /^[0-9a-f-]{36}$/.test(value), isAppId: () => true },
    });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
    const left: string[] = [];
    let outcome: unknown;
    try {
      outcome = await retained.cleanupAdoptedRetainedCopies('sonarr', { left });
    } catch (error) {
      outcome = error;
    } finally {
      console.warn = warn;
    }
    return { calls, warnings, left, outcome };
  };
  // A copy that fails verification (started: not isolated and stopped) is left and warned; the record goes.
  const mismatch = await run((name) => name === 'ye-retained-x-0'
    ? new runtime.RetainedRuntimeMismatchError('Retained runtime is not isolated and stopped') : null);
  assert.equal(mismatch.outcome, true);
  assert.deepEqual(mismatch.left, ['ye-retained-x-0']);
  assert.deepEqual(mismatch.calls, ['delete ye-retained-x-1', 'remove-record sonarr'], 'the others go, the record goes');
  assert.ok(mismatch.warnings.some((line) => line.includes('ye-retained-x-0') && line.includes('left on disk')
    && line.includes('incus delete ye-retained-x-0')), mismatch.warnings.join('\n'));
  // A transient failure (Incus unreachable): the others are tried, the record stays, and the step fails, so a later
  // removal or reconcile pass tries again; nothing is named as left.
  const transient = await run((name) => name === 'ye-retained-x-0' ? new Error('Cannot verify runtime identity') : null);
  assert.equal((transient.outcome as Error).message, 'Cannot verify runtime identity');
  assert.deepEqual(transient.left, []);
  assert.deepEqual(transient.calls, ['delete ye-retained-x-1'], 'the record stays');
  assert.deepEqual(transient.warnings, []);
  // The uninstaller reports a left copy as a warning, not an error.
  const uninstaller = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  assert.match(uninstaller, /for \(const name of left\) warnings\.push\(`A stale copy of kept data \(\$\{name\}\) could not be removed; delete it by hand`\);/);
});

test('a server restore that cannot clear an app says why (the uninstall\'s own errors)', () => {
  const restore = readFileSync(path.join(root, 'src/lib/backup/full-restore.ts'), 'utf8');
  assert.match(restore, /if \(!result\.success\) \{\s*const reason = result\.errors\.length \? `: \$\{result\.errors\.join\('; '\)\}` : '';\s*throw new Error\(`Could not clear the current \$\{appId\} installation before server restore\$\{reason\}`\);/);
});

test('a running delete is not sent again within one call; a later attempt may send it again', () => {
  const ownership = readFileSync(path.join(root, 'src/lib/market/instance-ownership.ts'), 'utf8');
  assert.ok(!ownership.includes('a running delete is never sent again'));
  assert.match(ownership, /a running delete is not sent again within one call/);
});

test('the scan cleanup removes the app\'s Docker API stand-in before its instances, whatever path calls it', async () => {
  // An interrupted install handed to the network pass, a removal whose record is gone: both end in cleanupAppByScan.
  let run = await scanCleanupWithKeep('never', { record: true, spine: 'registered' });
  assert.ok(run.calls.indexOf('app-exec:sonarr') >= 0 && run.calls.indexOf('app-exec:sonarr') < run.calls.indexOf('instance:app-sonarr'),
    run.calls.join(', '));
  assert.ok(run.result.repaired.includes('app-exec:sonarr'));
  assert.ok(!run.result.unresolved.some((line: string) => line.startsWith('app-exec:')));
  // Spine had none (an app without exec:, or already removed): nothing to report.
  run = await scanCleanupWithKeep('never', { record: false, spine: 'none' });
  assert.ok(run.calls.includes('app-exec:sonarr'));
  assert.ok(!run.result.repaired.includes('app-exec:sonarr'));
  // Spine not answering: unresolved (the cleanup is retried) only when the record has exec:; else only logged.
  run = await scanCleanupWithKeep('never', { record: true, spine: 'down' });
  assert.ok(run.result.unresolved.some((line: string) => line.startsWith('app-exec:sonarr')), run.result.unresolved.join('; '));
  assert.ok(run.calls.includes('instance:app-sonarr'), 'the rest of the cleanup still runs');
  run = await scanCleanupWithKeep('never', { record: false, spine: 'down' });
  assert.ok(!run.result.unresolved.some((line: string) => line.startsWith('app-exec:')), run.result.unresolved.join('; '));
});
