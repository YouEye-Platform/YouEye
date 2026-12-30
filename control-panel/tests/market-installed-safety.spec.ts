/**
 * Installed-app records, ownership tags and the Market security fixes.
 */
import assert from 'node:assert/strict';
import * as missingData from '../src/lib/market/missing-data';
import * as keptSource from '../src/lib/market/kept-source';
import * as retainedAnswer from '../src/lib/admission/retained-answer';
import * as platformAutorestart from '../src/lib/incus/platform-autorestart';
import * as deployErrorModule from '../src/lib/infrastructure/deploy-error';
import { mkdir, mkdtemp, rm, stat, writeFile, chmod, readdir } from 'node:fs/promises';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { appSecretNameFromFile, appSecretStoreAt, appSecretFile } from '../src/lib/infrastructure/secrets';
import { assertContainerNamesAvailable } from '../src/lib/market/instance-ownership';
import { getContainerName, leftoverAppPaths } from '../src/lib/market/engine-helpers';
import { caddyTrustAppDirectory, removeCaddyTrustBundle } from '../src/lib/market/caddy-ca';
import { marketIconPicture, resolveAppIcon } from '../src/lib/market/app-icon';
import type { InstallMetadata } from '../src/lib/market/types';
import { routeServers } from '../src/lib/caddy/servers';
import * as appRoutes from '../src/lib/market/app-routes';
import * as marketSource from '../src/lib/market/source';
import * as inputFormat from '../src/lib/market/app-format/inputs';
import { installInputsRefusal } from '../src/lib/market/app-inputs';
import * as signInFormat from '../src/lib/market/app-format/sign-in';
import { installSignInRefusal } from '../src/lib/market/app-sign-in';
import { fixture as postgresFixture } from './fixtures/app-update-postgres';
import * as postgresUpdate from '../src/lib/market/update-postgres';
import { AppUpdateWorkspace, updateDigest } from '../src/lib/market/update-workspace';
import { appFixture } from './fixtures/app-format';
import type { AppManifest } from '../src/lib/market/types';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { load as loadMarketModule } from './fixtures/market-world';
import * as queue from '../src/lib/market/app-queue';

const require = createRequire(import.meta.url);
const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const INSTALLATION = '20000000-0000-4000-8000-000000000001';
const FOREIGN = '20000000-0000-4000-8000-000000000002';

/** Load a source module in a sandbox with every import mocked (unmocked imports throw on use). */
function loadModule(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const exports: Record<string, any> = {};
  const mod = { exports };
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(root, 'src', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, module: mod, console, URL, Buffer, setTimeout, ...globals, require(name: string) {
    if (name in mocks) return mocks[name];
    // The UI registrations cache keeps nothing between loads here: every pass reads afresh.
    if (name === './ui-registrations-cache') return { forgetUIRegistrations() {} };
    // The deployer's platform check is the real one: an app never gets Incus's automatic restart.
    if (name === '../incus/platform-autorestart') return platformAutorestart;
    if (name.endsWith('/deploy-error')) return deployErrorModule;
    if (name === '../market/kept-source') return keptSource; // which version may take kept data back: pure
    if (name.startsWith('node:') || ['path', 'crypto'].includes(name)) return require(name);
    return new Proxy({}, { get: (_target, property) => {
      if (property === '__esModule') return true;
      return () => { throw Error(`Unexpected effect: ${name}.${String(property)}`); };
    } });
  } });
  return mod.exports;
}

/** A fake Incus holding `instances` (name → config); records every mutating request. */
function fakeIncus(instances: Record<string, Record<string, string>>) {
  const effects: Array<{ method: string; route: string }> = [];
  const incusRequest = async (method: string, route: string) => {
    const name = decodeURIComponent(route.split('/')[3] ?? '');
    if (method === 'GET') {
      if (!(name in instances)) return { type: 'error', error_code: 404, error: 'not found' };
      return { type: 'sync', status_code: 200, metadata: { name, status: 'Running', config: instances[name] } };
    }
    effects.push({ method, route });
    if (method === 'DELETE') delete instances[name];
    return { type: 'sync' };
  };
  return { effects, incusRequest };
}

function ownershipModule(incusRequest: unknown) {
  return loadModule('lib/market/instance-ownership.ts', { '../incus/server': { incusRequest } });
}

const tags = (appId: string, installationId: string) => ({
  'user.youeye.app_id': appId, 'user.youeye.installation_id': installationId,
});

// ─── Ownership tags ─────────────────────────────────────────

test('a foreign same-name container is refused by the OCI deployer and never deleted', async () => {
  for (const config of [{}, tags('mealie', FOREIGN)]) {
    const incus = fakeIncus({ 'app-mealie': config });
    const deployer = loadModule('lib/infrastructure/oci-deployer.ts', {
      '../incus/server': { incusRequest: incus.incusRequest },
      '../incus/static-ips': { applyStaticIP: async () => {} },
      '../market/instance-ownership': ownershipModule(incus.incusRequest),
    });
    const manifest = { name: 'mealie', displayName: 'app-mealie', containerName: 'app-mealie', image: 'ghcr.io/x/y@sha256:' + 'a'.repeat(64),
      ports: [], environment: {}, volumes: [] };
    await assert.rejects(deployer.deployOCIContainer(manifest, '', undefined,
      { owner: { appId: 'mealie', installationId: INSTALLATION } }), /already exists; refusing to replace it/);
    assert.deepEqual(incus.effects, []);
  }
});

test('the OCI deployer never replaces a non-platform instance even without an owner', async () => {
  const incus = fakeIncus({ 'app-other': {} });
  const deployer = loadModule('lib/infrastructure/oci-deployer.ts', {
    '../incus/server': { incusRequest: incus.incusRequest },
    '../incus/static-ips': { applyStaticIP: async () => {} },
    '../market/instance-ownership': ownershipModule(incus.incusRequest),
  });
  await assert.rejects(deployer.deployOCIContainer({ name: 'x', displayName: 'x', containerName: 'app-other', image: 'x/y',
    ports: [], environment: {}, volumes: [] }, ''), /refusing to replace it/);
  assert.deepEqual(incus.effects, []);
});

test('preflight refuses any target name Incus already holds', async () => {
  const incus = fakeIncus({ 'app-mealie': tags('mealie', FOREIGN) });
  const ownership = ownershipModule(incus.incusRequest);
  await assert.rejects(ownership.assertInstancesAbsent(['app-mealie']), /already exists and does not belong to this install/);
  await ownership.assertInstancesAbsent(['app-other']);
  assert.deepEqual(incus.effects, []);
});

test('cleanup deletes only an exact name tagged with this installation', async () => {
  const incus = fakeIncus({
    'app-foo': tags('foo', INSTALLATION),
    'app-foo-bar': tags('foo-bar', FOREIGN),
    'app-untagged': {},
  });
  const ownership = ownershipModule(incus.incusRequest);
  const owner = { appId: 'foo', installationId: INSTALLATION };
  await assert.rejects(ownership.deleteOwnedInstance('app-foo-bar', owner), /not tagged with this installation/);
  await assert.rejects(ownership.deleteOwnedInstance('app-untagged', owner), /not tagged with this installation/);
  await assert.rejects(ownership.deleteOwnedInstance('app-foo', undefined), /not tagged with this installation/);
  assert.deepEqual(incus.effects, []);
  assert.equal(await ownership.deleteOwnedInstance('app-foo', owner), 'deleted');
  assert.equal(await ownership.deleteOwnedInstance('app-foo', owner), 'absent');
  assert.deepEqual(incus.effects.map((effect) => effect.route), ['/1.0/instances/app-foo/state', '/1.0/instances/app-foo']);
});

test('a stopped (never started) owned instance is still deleted', async () => {
  const incus = fakeIncus({ 'app-foo': tags('foo', INSTALLATION) });
  const request = async (method: string, route: string) => method === 'PUT'
    ? { type: 'error', error: 'The instance is already stopped' }
    : incus.incusRequest(method, route);
  const ownership = ownershipModule(request);
  assert.equal(await ownership.deleteOwnedInstance('app-foo', { appId: 'foo', installationId: INSTALLATION }), 'deleted');
});

// ─── Container names ────────────────────────────────────────

const record = (appId: string, containers: string[]): InstallMetadata => ({
  appId, integration: 'basic', subdomain: appId, domain: 'example.test', enableSSO: false,
  installedAt: '2026-11-12T00:00:00Z',
  containers: containers.map((containerName) => ({ name: 'main', containerName, type: 'oci' as const })),
});

test('colliding container names are refused in either install order', () => {
  // app `foo` with sidecar `bar` and app `foo-bar` both want `app-foo-bar`.
  const fooNames = ['main', 'bar'].map((name) => getContainerName('foo', name, 2));
  assert.deepEqual(fooNames, ['app-foo-main', 'app-foo-bar']);
  assert.throws(() => assertContainerNamesAvailable('foo', fooNames, [record('foo-bar', ['app-foo-bar'])]),
    /already used by installed app foo-bar/);
  assert.throws(() => assertContainerNamesAvailable('foo-bar', [getContainerName('foo-bar', 'main', 1)],
    [record('foo', fooNames)]), /already used by installed app foo/);
  // A retained (keep-data) app's names are reserved as well; the app's own record is not a collision.
  const retained = { ...record('foo-bar', []), retainedRoots: { schemaVersion: 1 as const, state: 'ready' as const,
    roots: [{ sourceName: 'app-foo-bar', retainedName: 'ye-retained-1', ownerId: INSTALLATION, pool: 'default' }] } };
  assert.throws(() => assertContainerNamesAvailable('foo', fooNames, [retained]), /foo-bar/);
  assertContainerNamesAvailable('foo', fooNames, [record('foo', fooNames), record('other', ['app-other'])]);
  assert.throws(() => assertContainerNamesAvailable('foo', ['app-foo', 'app-foo'], []), /used twice/);
  assert.throws(() => assertContainerNamesAvailable('x', [`app-${'a'.repeat(32)}-${'b'.repeat(30)}`], []), /1–63 chars/);
});

// ─── Uninstall: siblings, CA directory, cleanup_pending ─────

function uninstallFixture(options: {
  failStorage?: boolean; sharedDatabaseCreated?: boolean;
  /** The app's connections; `unwireFails` makes their remove: steps fail. */
  bridges?: { id: string; from: string; to: string }[]; unwireFails?: boolean;
  /** the credential revocation, a connection's deletion, or the refusal checks fail. */
  revokeFails?: boolean; deleteBridgeFails?: boolean; refused?: boolean;
  /** the app's data is kept (the shared refusal answers). */
  kept?: string;
  /** a keep request comes in once the app's container is deleted (while this removal runs). */
  keepAfterInstances?: boolean;
  /** The keep request came in before the container step (while this removal waited or unwired). */
  keepBeforeInstances?: boolean;
  duringRelease?: () => Promise<void>;
  duringRoutes?: () => Promise<void>;
  duringVerification?: () => Promise<void>;
  recoveryModules?: Record<string, unknown>;
} = {}) {
  const incus = fakeIncus({
    'app-foo': tags('foo', INSTALLATION),
    'app-foo-bar': tags('foo-bar', FOREIGN),
  });
  let metadata: any = {
    ...record('foo', ['app-foo']), installationId: INSTALLATION, databaseMode: 'shared',
    databaseName: 'foo', databaseUser: 'foo', storageVolumes: [],
    ...(options.sharedDatabaseCreated === false ? {} : { sharedDatabaseCreated: true }),
  };
  const saved: any[] = [];
  const removedRoutes: string[] = [];
  const calls: string[] = [];
  let lease: unknown = { bridgeName: 'yeapp1', state: 'active' };
  const routes = [
    { id: 'route-1', hostname: 'foo.example.test', upstream: '10.0.0.2' },
    { id: 'app-foo-bar-web', hostname: 'foo-bar.example.test', upstream: 'app-foo-bar' },
  ];
  const sql: string[][] = [];
  let bridges = structuredClone(options.bridges ?? []);
  const uninstaller = loadModule('lib/market/uninstaller.ts', {
    // The app's web addresses (its own and its other ones) are the real module's.
    './app-routes': appRoutes,
    './missing-data': missingData,
    './kept-source': { noteKeptSource: async () => { calls.push(`description:${saved.length}`); return false; } },
    './removal-inventory': { inspectRemovalInventory: async () => undefined },
    './update-provider': { clearRecoveryLabels: async () => {} },
    './update-removal': { removeAfterFailedRecovery: async (_: string, id: string, work: (recovery: unknown) => unknown) => {
      if (id === 'waiting') throw new Error('executor busy');
      return work({ id, begin() {}, prepareDatabase: async () => {}, beforeDrop() {}, missingRoots: async () => new Map(), releaseCheckpoints: options.duringRelease });
    } },
    '../incus/image-prune-trigger': { requestImagePrune: () => {} },
    '../incus/server': { execCommand: async (_container: string, args: string[]) => { sql.push(args); return { exitCode: 0, stdout: '0' }; } },
    '../infrastructure/oci-deployer': { containerExists: async (name: string) => name === 'app-foo-bar'
      // With connections, foo runs until its container is deleted (so the uninstall stops it first).
      || (options.bridges !== undefined && name === 'app-foo'
        && !incus.effects.some((effect) => effect.method === 'DELETE' && effect.route === '/1.0/instances/app-foo')) },
    '../caddy/client': {
      getRoutes: async () => routes.filter((route) => !removedRoutes.includes(route.id)),
      removeRoute: async (id: string) => { removedRoutes.push(id); await options.duringRoutes?.(); },
    },
    './metadata': {
      readInstallMetadata: async () => metadata,
      saveInstallMetadata: async (value: unknown) => { saved.push(structuredClone(value)); },
      removeInstallMetadata: async () => { calls.push('remove-metadata'); metadata = null; },
      removeInstallMetadataRecord: async () => { metadata = null; },
    },
    './installed-apps': { removeInstalledApp: async () => {}, getInstalledApp: async () => null },
    '@/lib/identity/provider': { removeForwardAuth: async () => {}, removeOAuthClient: async () => {} },
    './reconciler': { isAppRegisteredWithUI: async () => false, cleanupAppByScan: async () => ({ repaired: [], unresolved: [] }),
      keptDataRefusal: async () => options.kept ?? null, clearInstallBlock: async () => {} },
    './install-tracker': { describeErrorChainForLog: (error: unknown) => String(error),
      forgetInstallOperation: (appId: string) => { calls.push(`forget-install-record:${appId}`); return true; } },
    '../incus/app-network': {
      withAppNetworkOperationLock: async (_id: string, _op: string, fn: () => unknown) => fn(),
      removeSystemProxyDevices: async () => { calls.push('network-attachments'); }, removeCaddyFromAppNetwork: async () => {},
      deleteAppNetwork: async () => { lease = null; }, getAppNetworkLease: async () => { if (!lease) await options.duringVerification?.(); return lease; },
      markAppNetworkCleanupPending: async () => { calls.push('lease-cleanup-pending'); },
      removalStage: (stage: string, keepData: boolean) => `${stage}-${keepData ? 'keep-data' : 'delete-data'}`,
      recordRemovalMode: async (_appId: string, keepData: boolean) => { calls.push(`mode:${keepData ? 'keep' : 'delete'}`); return true; },
      withRemovalRequest: async (_appId: string, work: () => unknown) => work(),
      keepAskedSince: async (_appId: string, startedAt: number) => {
        assert.equal(typeof startedAt, 'number');
        const asked = calls.includes('mode:keep') || options.keepBeforeInstances === true || options.keepAfterInstances === true
          && incus.effects.some((effect) => effect.method === 'DELETE' && effect.route === '/1.0/instances/app-foo');
        calls.push(`keep-asked:${asked}`);
        return asked;
      },
      keptDuringRemoval: (appId: string) => `data:${appId}:kept, a keep request came in during the removal`,
      noteKeepRecorded: () => {},
    },
    '@/lib/pointer/managed-apps': {},
    '@/lib/infrastructure/secrets': {
      deleteAllAppSecrets: async (appId: string) => { calls.push(`secrets:${appId}`); },
      readAppSecret: async () => null,
    },
    './caddy-ca': { removeCaddyTrustBundle: async (appId: string) => { calls.push(`ca:${appId}`); } },
    './instance-ownership': ownershipModule(incus.incusRequest),
    './storage': {
      deleteAppStorage: async () => { if (options.failStorage) throw Error('volume busy'); calls.push('storage'); },
      verifyAppStorageRemoval: async () => !options.failStorage,
    },
    './update-admission': { withAppInventory: async (fn: () => unknown) => fn(),
      withAppLifecycle: async (_id: string, fn: () => unknown) => { const result = await fn(); calls.push('lifecycle-released'); return result; },
      forgetAppLifecycleLock: (appId: string) => { calls.push(`forget-lock:${appId}`); return true; } },
    '../apps/service-credential-bridge': { revokeAppCredential: async () => {
      calls.push('revoke');
      if (options.revokeFails) throw Error('YouEye ID unreachable');
    } },
    '../apps/service-credential-probe': { quiesceAppCredentialRuntime: async () => { calls.push(`stop:${incus.effects.length}`); } },
    '@/lib/admission/retained-data': { stageRemovalRoots: async () => {}, cleanupAdoptedRetainedCopies: async () => { calls.push('retained-copies'); return false; } },
    '@/lib/admission/lifecycle': {
      verifyAdmissionCleanup: async () => { if (options.refused) throw Error('admission cleanup refused'); },
      retainAdmissionOnUninstall: async () => {},
    },
    '../bridges/manager': {
      getBridgesForApp: async () => structuredClone(bridges),
      // The real one runs every connection's remove: steps and never throws (bridges/manager.ts).
      unwireAppConnections: async (appId: string) => {
        calls.push(`unwire:${appId}:${incus.effects.length}`);
        return options.unwireFails
          ? bridges.map((bridge) => ({ appId: bridge.to, name: 'Sonarr',
            message: `Could not unwire ${bridge.from} → ${bridge.to}: the remove steps of this connection did not run` }))
          : [];
      },
      deleteBridge: async (id: string, deleteOptions: { unwired?: boolean } = {}) => {
        calls.push(`delete-bridge:${id}:${deleteOptions.unwired === true ? 'unwired' : 'unwire-again'}:${incus.effects.length}`);
        if (options.deleteBridgeFails) throw Error('integration ACL delete failed');
        bridges = bridges.filter((bridge) => bridge.id !== id);
        return true;
      },
      // The real one marks the app's remaining active network connections rewirePending (bridges/manager.ts).
      markConnectionsForRewire: async (appId: string) => {
        calls.push(`mark-rewire:${appId}:${bridges.map((bridge) => bridge.id).join(',')}`);
        return bridges.map((bridge) => bridge.id);
      },
    },
    '../apps/pihole-ready': { waitForPiholeWeb: async () => undefined },
    '../apps/app-dns': { removeAppDNSRecords: async () => {}, hasAppDNSRecords: async () => false },
    '../incus/container-ip': { getContainerIP: async () => '192.0.2.1' },
    '@/lib/identity/store': { getClient: async () => null },
    ...options.recoveryModules,
    fs: { readFileSync: () => { throw Error('No fixture token file'); } },
  }, { process: { env: { UI_BRIDGE_TOKEN: 'fixture-only' } }, fetch: async () => ({ ok: true, status: 200 }) });
  return { uninstaller, incus, calls, saved, sql, removedRoutes, metadata: () => metadata };
}

test('uninstalling foo never touches foo-bar and removes its database, secrets and CA directory', async () => {
  const f = uninstallFixture();
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, true, result.errors.join('; '));
  assert.deepEqual(f.incus.effects.map((effect) => effect.route), ['/1.0/instances/app-foo/state', '/1.0/instances/app-foo']);
  assert.deepEqual(f.removedRoutes, ['route-1']);
  assert.ok(f.calls.includes('ca:foo'));
  assert.ok(f.calls.includes('secrets:foo'));
  assert.ok(f.calls.includes('remove-metadata'));
  assert.ok(f.sql.some((args) => args.includes('DROP DATABASE IF EXISTS "foo" WITH (FORCE)')));
  assert.ok(f.sql.some((args) => args.includes('DROP ROLE IF EXISTS "foo"')));
  assert.equal(f.metadata(), null);
});

test('a removal takes the app\'s description into its record before anything goes, a restore\'s removal does not', async () => {
  // Also when the data is to go: a keep may still come in while it runs.
  for (const [options, taken] of [[{ keepData: false }, true], [{ keepData: false, preserveAdmission: true }, false]] as const) {
    const f = uninstallFixture();
    assert.equal((await f.uninstaller.uninstallApp('foo', options)).success, true);
    assert.equal(f.calls.includes('description:0'), taken);
    if (taken) assert.ok(f.calls.indexOf('description:0') < f.calls.indexOf('revoke'));
  }
});

test('uninstall runs the connections\' remove: steps while the app still runs, before any deletion', async () => {
  // SABnzbd as the consumer (its connect file removes its download client from Sonarr) and as the app another one
  // connects to: both connections are undone before the app is stopped and before its containers or secrets go.
  const f = uninstallFixture({ bridges: [
    { id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' },
    { id: 'lidarr-to-foo', from: 'lidarr', to: 'foo' },
  ] });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, true, result.errors.join('; '));
  assert.deepEqual([...result.warnings], []);
  assert.deepEqual([...result.connectionsLeft], []);
  const order = f.calls.filter((call) => /^(unwire|stop|delete-bridge|secrets)/.test(call));
  assert.deepEqual(order, [
    'unwire:foo:0',
    'stop:0',
    // The steps already ran: deleting the connections does not run them again against the stopped app.
    'delete-bridge:foo-to-sonarr:unwired:0',
    'delete-bridge:lidarr-to-foo:unwired:0',
    'secrets:foo',
  ]);
  assert.ok(f.incus.effects.length > 0, 'the containers were deleted after the connections');
});

test('a restore replacing the app runs no remove: steps; its connections are still deleted', async () => {
  // The restore puts the same connections back once the app is reinstalled: the other app keeps its settings.
  const f = uninstallFixture({ bridges: [
    { id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' },
    { id: 'lidarr-to-foo', from: 'lidarr', to: 'foo' },
  ] });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false, preserveAdmission: true });
  assert.equal(result.success, true, result.errors.join('; '));
  assert.deepEqual(f.calls.filter((call) => /^(unwire|delete-bridge|mark-rewire)/.test(call)), [
    'delete-bridge:foo-to-sonarr:unwired:0',
    'delete-bridge:lidarr-to-foo:unwired:0',
  ]);
});

test("a restore's removal says so in the install record before anything goes; the owner's own removal clears it", async () => {
  // Read by the clean-up that finishes a removal which failed half-way (removal-finished-later.spec.ts).
  const restore = uninstallFixture({ bridges: [], revokeFails: true });
  await assert.rejects(restore.uninstaller.uninstallApp('foo', { keepData: false, preserveAdmission: true }), /YouEye ID unreachable/);
  assert.equal(restore.incus.effects.length, 0, 'nothing was deleted yet');
  assert.equal(restore.saved.at(-1).removalForRestore, true);
  for (const keepData of [false, true]) {
    const owner = uninstallFixture({ bridges: [], revokeFails: true });
    owner.metadata().removalForRestore = true;
    await assert.rejects(owner.uninstaller.uninstallApp('foo', { keepData }), /YouEye ID unreachable/);
    assert.equal('removalForRestore' in owner.saved.at(-1), false);
  }
});

test("a restore's removal of an app with AI on that failed or was cut after its secrets went can be repeated", async () => {
  const externalInstallationId = 'market:foo:123e4567-e89b-42d3-a456-426614174000';
  const box = () => {
    const state = { key: 'the-key' as string | null, credential: 'active', piholeDown: false, cut: false, archived: 0, reachedCut: () => {} };
    const f = uninstallFixture({ bridges: [], recoveryModules: {
      '../apps/unfinished-removal': loadModule('lib/apps/unfinished-removal.ts', { './service-credential-store': {
        appServiceCredentials: { observeCopyStatus: async () => ({ status: state.credential, operationKind: state.credential === 'revoked' ? 'revoke' : 'provision' }) } } }),
      '../apps/service-credential-bridge': { revokeAppCredential: async () => { state.credential = 'revoked'; } },
      '@/lib/pointer/managed-apps': { archivePointerManagedAppIfPresent: async () => { state.archived++; return { archived: true, credentialsRevoked: true }; } },
      '@/lib/infrastructure/secrets': { deleteAllAppSecrets: async () => { state.key = null; } },
      '../apps/app-dns': { removeAppDNSRecords: async () => { if (state.piholeDown) throw Error('Pi-hole does not answer'); }, hasAppDNSRecords: async () => false },
      // The Control Panel stops here: the secrets are gone, the record is still there.
      './installed-apps': { removeInstalledApp: async () => { if (state.cut) { state.reachedCut(); await new Promise(() => {}); } }, getInstalledApp: async () => null },
    } });
    f.metadata().aiConnection = { externalInstallationId };
    const restore = (preserveManagedAI: string[] = [externalInstallationId]) => f.uninstaller.uninstallApp('foo',
      { keepData: false, preserveAdmission: true, preserveManagedAI, keepVault: true });
    return { f, state, restore };
  };
  const failed = async () => {
    const b = box();
    b.state.piholeDown = true;
    assert.equal((await b.restore()).success, false);
    return b;
  };
  const cut = async () => {
    const b = box();
    b.state.cut = true;
    const reached = new Promise<void>((resolve) => { b.state.reachedCut = resolve; });
    void b.restore();
    await reached;
    b.state.cut = false;
    return b;
  };
  for (const [what, stopped] of [['failed at its DNS step', failed], ['cut by a Control Panel restart', cut]] as const) {
    const b = await stopped();
    assert.deepEqual([b.state.key, Boolean(b.f.metadata())], [null, true], what);
    if (b.state.piholeDown) {
      // The way back runs at once: the same step fails again, never the check of the key that went.
      const again = await b.restore();
      assert.match(again.errors.join('; '), /Pi-Hole DNS/, what);
      b.state.piholeDown = false;
    }
    const done = await b.restore();
    assert.equal(done.success, true, `${what}: ${done.errors.join('; ')}`);
    assert.deepEqual([b.f.metadata(), b.state.archived], [null, 0], `${what}: its AI key was never revoked`);
  }
  // A connection the restore's plan does not keep is revoked with the app, as by any removal.
  for (const kept of [[], ['market:foo:another']]) {
    const b = box();
    assert.equal((await b.restore(kept)).success, true);
    assert.equal(b.state.archived, 1);
  }
  const owner = box();
  await assert.rejects(owner.f.uninstaller.uninstallApp('foo', { keepData: false, preserveManagedAI: [externalInstallationId] }), /Only a restore keeps/);
  assert.deepEqual([owner.f.saved.length, owner.f.incus.effects.length], [0, 0]);
});

test('a failing remove: step never blocks the uninstall: it is reported in warnings', async () => {
  const f = uninstallFixture({ bridges: [{ id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' }], unwireFails: true });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, true, result.errors.join('; '));
  assert.deepEqual([...result.errors], []);
  assert.deepEqual([...result.warnings], ['Could not unwire foo → sonarr: the remove steps of this connection did not run']);
  // The Control Panel names the app that may still list foo.
  assert.deepEqual(JSON.parse(JSON.stringify(result.connectionsLeft)), [{ appId: 'sonarr', name: 'Sonarr' }]);
  assert.ok(f.calls.includes('delete-bridge:foo-to-sonarr:unwired:0'), 'the connection is still deleted');
  assert.ok(f.calls.includes('remove-metadata'));
  assert.equal(f.metadata(), null);
});

test('a revocation that fails after the remove: steps ran marks the connections for re-wiring', async () => {
  const f = uninstallFixture({ bridges: [
    { id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' },
    { id: 'lidarr-to-foo', from: 'lidarr', to: 'foo' },
  ], revokeFails: true });
  await assert.rejects(f.uninstaller.uninstallApp('foo', { keepData: false }), /YouEye ID unreachable/);
  const order = f.calls.filter((call) => /^(unwire|stop|revoke|mark-rewire|delete-bridge|secrets)/.test(call));
  // The app stays installed (stopped) with both connections, which are marked so its next start wires them again.
  assert.deepEqual(order, ['unwire:foo:0', 'stop:0', 'revoke', 'mark-rewire:foo:foo-to-sonarr,lidarr-to-foo']);
  assert.ok(f.metadata(), 'install.json stays');
  assert.equal(f.saved.at(-1).enabled, false);
  assert.equal(f.incus.effects.length, 0, 'nothing was deleted');
});

test('a removal that stops after the revocation leaves the record pending, which the next attempt recognises', async () => {
  // The revocation's publication fails (the dashboard down): the store's credential is already revoked by then.
  const publication = uninstallFixture({ bridges: [{ id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' }], revokeFails: true });
  await assert.rejects(publication.uninstaller.uninstallApp('foo', { keepData: false }), /YouEye ID unreachable/);
  assert.ok(publication.calls.includes('revoke'));
  assert.equal(publication.metadata().serviceCredentialState, 'pending');
  // A later step fails (a connection that can't be deleted): the record stays, pending, after the revocation.
  const later = uninstallFixture({ bridges: [{ id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' }], deleteBridgeFails: true });
  const result = await later.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, false);
  assert.ok(later.calls.includes('revoke'));
  assert.equal(later.metadata()?.serviceCredentialState, 'pending');
});

test('an uninstall that returns with errors after the remove: steps ran marks the connections left', async () => {
  const f = uninstallFixture({ bridges: [{ id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' }], deleteBridgeFails: true });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, false);
  assert.ok(result.errors.includes('Explicit integration cleanup or verification failed'));
  assert.ok(f.calls.includes('mark-rewire:foo:foo-to-sonarr'));
});

test('a complete uninstall, or one refused before the remove: steps, marks nothing', async () => {
  const done = uninstallFixture({ bridges: [{ id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' }] });
  assert.equal((await done.uninstaller.uninstallApp('foo', { keepData: false })).success, true);
  assert.ok(!done.calls.some((call) => call.startsWith('mark-rewire')));
  const refused = uninstallFixture({ bridges: [{ id: 'foo-to-sonarr', from: 'foo', to: 'sonarr' }], refused: true });
  await assert.rejects(refused.uninstaller.uninstallApp('foo', { keepData: false }), /admission cleanup refused/);
  assert.ok(!refused.calls.some((call) => /^(unwire|mark-rewire)/.test(call)), 'nothing was unwired, nothing to mark');
});

test('install rollback and forced removal delete the connections before the containers', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const rollback = engine.slice(engine.indexOf('async function rollbackInstall('));
  const bridgesGo = rollback.indexOf('await deleteBridge(bridge.id)');
  assert.ok(bridgesGo > 0 && bridgesGo < rollback.indexOf('await deleteOwnedInstance(name')
    && bridgesGo < rollback.indexOf('await deleteAllAppSecrets(ctx.appId)'));
  const reconciler = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  const scan = reconciler.slice(reconciler.indexOf('async function cleanupAppByScanUnderLifecycle('));
  const scanBridgesGo = scan.indexOf('await deleteBridge(bridge.id)');
  assert.ok(scanBridgesGo > 0 && scanBridgesGo < scan.indexOf('await deleteOwnedInstance(name, owner)'));
});

test('delete-data never drops a shared database this installation did not create', async () => {
  const f = uninstallFixture({ sharedDatabaseCreated: false });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, true, result.errors.join('; '));
  assert.ok(f.calls.includes('secrets:foo'));
  assert.ok(!f.sql.some((args) => args.some((arg) => /DROP (DATABASE|ROLE)/.test(arg))), 'no DROP statement ran');
  assert.equal(f.metadata(), null);
});

test('the install record marks the shared database as created only after creation succeeded', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const create = engine.indexOf('await setupSharedPostgres(dbName, dbUser, dbPassword, rollbackCtx);');
  const mark = engine.indexOf('created.sharedDatabaseCreated = true;');
  assert.ok(create > 0 && mark > create, 'the flag is written after setupSharedPostgres returns');
  assert.match(engine, /sharedDatabaseCreated: manifest\.database\?\.mode === 'shared' && restoreOptions\?\.sharedDatabaseCreated \? true : undefined/);
  const reconciler = readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8');
  assert.match(reconciler, /databaseMode === 'shared' && recoveryMetadata\.sharedDatabaseCreated === true/);
});

test('order B: a delete-data retry after a keep-data removal started is refused before anything changes', async () => {
  // A keep-data attempt failed partway (retained policy, retained.json); a plain remove (delete-data) follows.
  const f = uninstallFixture({ kept: 'ownership:foo:its data is kept (a removal with keep-data started or finished), and kept data is never deleted this way. Finish that removal with youeye app remove foo --keep-data' });
  await assert.rejects(f.uninstaller.uninstallApp('foo', { keepData: false }), /foo: its data is kept .* youeye app remove foo --keep-data/);
  assert.deepEqual(f.calls, [], 'no revocation, no mode change, nothing deleted');
  assert.equal(f.saved.length, 0, 'the record is not even rewritten');
  assert.deepEqual(f.incus.effects, []);
  // A keep-data request is not refused by it: that request is what finishes a stopped keep-data removal.
  const source = readFileSync(path.join(root, 'src/lib/market/uninstaller.ts'), 'utf8');
  assert.match(source, /if \(!keepData && !options\.preserveAdmission\) \{\s*const kept = await keptDataRefusal\(appId\);/);
});

test('a removal records its own mode on the lease before anything changes', async () => {
  const f = uninstallFixture({ failStorage: true });
  await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(f.calls[0], 'mode:delete', 'first, before any effect');
});

test('a keep asked while a delete-data uninstall runs stops its data steps', async () => {
  // The keep comes in after the instance step (`youeye app remove foo --keep-data`, answered busy).
  const f = uninstallFixture({ keepAfterInstances: true });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, false, 'the removal stays pending');
  assert.ok(result.errors.includes('A keep request stopped further deletion. Retry removal to keep what remains.'), result.errors.join('; '));
  assert.ok(!f.sql.some((args) => args.some((arg) => /DROP (DATABASE|ROLE)/.test(arg))), 'no database dropped');
  assert.ok(!f.calls.includes('storage'), 'no volume deleted');
  assert.ok(!f.calls.includes('secrets:foo'), 'no secret deleted');
  assert.ok(!f.calls.includes('retained-copies'), 'no adopted copy touched');
  // Asked before the containers (no keep yet), then before the database (the keep): then remembered.
  assert.deepEqual(f.calls.filter((call) => call.startsWith('keep-asked:')), ['keep-asked:false', 'keep-asked:true']);
  assert.ok(f.calls.includes('lease-cleanup-pending'), 'the end mark goes on the lease (it records keep-data)');
  assert.ok(f.metadata(), 'install.json stays for the finish');
  // Without the keep: the data goes as before, each step asked first.
  const plain = uninstallFixture();
  const done = await plain.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(done.success, true, done.errors.join('; '));
  assert.ok(plain.calls.filter(call => call === 'keep-asked:false').length >= 5);
  assert.ok(plain.calls.indexOf('keep-asked:false', plain.calls.indexOf('storage')) < plain.calls.indexOf('secrets:foo'));
  assert.ok(plain.calls.indexOf('keep-asked:false') < plain.calls.indexOf('storage'));
  assert.ok(plain.incus.effects.some((effect) => effect.method === 'DELETE' && effect.route === '/1.0/instances/app-foo'));
  // A keep that came in before the container step: the containers (the app's root data) stay too, so
  // `youeye app remove foo --keep-data` can still keep everything.
  const early = uninstallFixture({ keepBeforeInstances: true });
  const kept = await early.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(kept.success, false);
  assert.ok(kept.errors.includes('A keep request stopped further deletion. Retry removal to keep what remains.'), kept.errors.join('; '));
  assert.ok(!early.incus.effects.some((effect) => effect.method === 'DELETE' && effect.route.startsWith('/1.0/instances/')),
    'no container deleted');
  assert.ok(!early.sql.some((args) => args.some((arg) => /DROP (DATABASE|ROLE)/.test(arg))));
  assert.ok(!early.calls.includes('storage') && !early.calls.includes('secrets:foo'));
  assert.equal(early.calls.filter((call) => call.startsWith('keep-asked:')).length, 1, 'asked once, then remembered');
  // The containers stay attached: no network-attachment step (its ACLs are in use; the keep-data finish does it), and
  // the result says why it stopped (seen live).
  assert.ok(!early.calls.includes('network-attachments'), early.calls.join(', '));
  assert.ok(!kept.errors.some((line: string) => /network attachment/i.test(line)), kept.errors.join('; '));
  assert.equal(kept.keptForKeepRequest, true);
  assert.equal(done.keptForKeepRequest, undefined);
  assert.ok(plain.calls.includes('network-attachments'));
  assert.ok(plain.calls.includes('secrets:foo') && plain.calls.includes('retained-copies'));
  // A keep-data removal never asks: it deletes no data.
  const keep = uninstallFixture({ keepAfterInstances: true });
  await keep.uninstaller.uninstallApp('foo', { keepData: true }).catch(() => undefined);
  assert.ok(!keep.calls.some((call) => call.startsWith('keep-asked:')));
});

test('a keep-data removal keeps the app\'s secrets and the values the owner typed; a delete-data one removes them', async () => {
  const keep = uninstallFixture();
  await keep.uninstaller.uninstallApp('foo', { keepData: true }).catch(() => undefined);
  assert.ok(!keep.calls.includes('secrets:foo'), keep.calls.join(', '));
  const drop = uninstallFixture();
  await drop.uninstaller.uninstallApp('foo', { keepData: false });
  assert.ok(drop.calls.indexOf('secrets:foo') > drop.calls.indexOf('storage'), drop.calls.join(', '));
});

test('a verified delete-data removal forgets the install record and lifecycle lock after the lock is released', async () => {
  const drop = uninstallFixture();
  const done = await drop.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(done.success, true, done.errors.join('; '));
  const released = drop.calls.indexOf('lifecycle-released');
  assert.ok(released > drop.calls.indexOf('remove-metadata'), drop.calls.join(', '));
  assert.ok(drop.calls.indexOf('forget-install-record:foo') > released, drop.calls.join(', '));
  assert.ok(drop.calls.indexOf('forget-lock:foo') > released, drop.calls.join(', '));
  // A keep-data removal, a restore's removal and an unfinished one leave both.
  const keep = uninstallFixture();
  await keep.uninstaller.uninstallApp('foo', { keepData: true }).catch(() => undefined);
  const restore = uninstallFixture();
  await restore.uninstaller.uninstallApp('foo', { keepData: false, preserveAdmission: true }).catch(() => undefined);
  const failed = uninstallFixture({ failStorage: true });
  await failed.uninstaller.uninstallApp('foo', { keepData: false });
  for (const f of [keep, restore, failed]) {
    assert.ok(!f.calls.some((call) => call.startsWith('forget-')), f.calls.join(', '));
  }
});

test('a failed deletion keeps install.json with cleanupPending for the next retry', async () => {
  const f = uninstallFixture({ failStorage: true });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false });
  assert.equal(result.success, false);
  assert.ok(f.metadata(), 'install.json stays as the recovery map');
  assert.equal(f.saved.at(-1).cleanupPending, true);
  assert.ok(f.calls.includes('lease-cleanup-pending'));
  assert.ok(!f.calls.includes('remove-metadata'));
});

test('the generated CA directory is removed so a reinstall passes preflight', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'youeye-ca-'));
  try {
    const trust = path.join(caddyTrustAppDirectory('mealie', base), 'trust');
    await mkdir(trust, { recursive: true });
    await writeFile(path.join(trust, 'ca-bundle.crt'), 'bundle');
    assert.deepEqual(leftoverAppPaths('mealie', base), [path.join(base, 'apps', 'mealie')]);
    await removeCaddyTrustBundle('mealie', base);
    assert.deepEqual(leftoverAppPaths('mealie', base), []);
    await removeCaddyTrustBundle('mealie', base); // absent is clean
    assert.throws(() => caddyTrustAppDirectory('../etc'), /Invalid app ID/);
    // An empty app directory (left by a keep-data cleanup of a failed install) holds no data: no block.
    await mkdir(path.join(base, 'app-wikiless'));
    assert.deepEqual(leftoverAppPaths('wikiless', base), []);
    await writeFile(path.join(base, 'app-wikiless', 'install.json'), '{}');
    assert.deepEqual(leftoverAppPaths('wikiless', base), [path.join(base, 'app-wikiless')]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// ─── Secrets ────────────────────────────────────────────────

test('secret names and paths cannot escape the app secret directory', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'youeye-secrets-'));
  try {
    const store = appSecretStoreAt(base);
    for (const name of ['../escape', '..', 'install.json', 'a/b', '.db_password', 'UPPER', '', 'x'.repeat(41)]) {
      await assert.rejects(store.write('mealie', name, 'value'), /Invalid app secret name/);
      await assert.rejects(store.read('mealie', name), /Invalid app secret name/);
    }
    await assert.rejects(store.write('../etc', 'db_password', 'value'), /Invalid app ID/);
    assert.equal(store.path('mealie', 'db_password'), path.join(base, 'app-mealie', 'secrets', 'db_password'));
    assert.equal(appSecretFile('db_password'), 'secrets/db_password');
    assert.equal(appSecretNameFromFile('secrets/db_password'), 'db_password');
    for (const file of ['secrets/../install.json', 'install.json', '.db_password', 'secrets/a/b']) {
      assert.throws(() => appSecretNameFromFile(file), /outside the app-owned secret directory/);
    }
    // install.json next to the secrets directory is never readable as a secret.
    await mkdir(path.join(base, 'app-mealie'), { recursive: true });
    await writeFile(path.join(base, 'app-mealie', 'install.json'), '{}');
    assert.equal(await store.read('mealie', 'install'), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the app secret directory is 0700 and secret files are 0600', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'youeye-secrets-'));
  try {
    const store = appSecretStoreAt(base);
    // A world-writable directory is tightened on the next write.
    await mkdir(path.join(base, 'app-mealie', 'secrets'), { recursive: true });
    await chmod(path.join(base, 'app-mealie', 'secrets'), 0o777);
    await store.write('mealie', 'db_password', 'first');
    assert.equal((await stat(path.join(base, 'app-mealie', 'secrets'))).mode & 0o777, 0o700);
    assert.equal((await stat(store.path('mealie', 'db_password'))).mode & 0o777, 0o600);
    assert.equal(await store.getOrCreate('mealie', 'db_password', () => 'second'), 'first');
    assert.equal(await store.getOrCreate('mealie', 'api_key', () => 'generated'), 'generated');
    assert.equal((await stat(store.path('mealie', 'api_key'))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(path.join(base, 'app-mealie', 'secrets'))).sort(), ['api_key', 'db_password']);
    await store.removeAll('mealie');
    assert.equal(await store.read('mealie', 'db_password'), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the platform secret writer never creates world-writable directories', () => {
  const source = readFileSync(path.join(root, 'src/lib/infrastructure/secrets.ts'), 'utf8');
  assert.doesNotMatch(source, /chmod\([^)]*0o777|mode: 0o777/);
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  assert.doesNotMatch(engine, /\/var\/lib\/youeye\/secrets\//);
});

// ─── Native deployer boundary ───────────────────────────────

test('a bad app directory or runtime is refused at the native deployer before Incus', async () => {
  const incus = fakeIncus({});
  const deployer = loadModule('lib/infrastructure/lxd-deployer.ts', {
    '../incus/server': { incusRequest: incus.incusRequest },
    '../incus/static-ips': { applyStaticIP: async () => {} },
    './oci-deployer': { containerExists: async () => false },
    '@/lib/market/instance-ownership': ownershipModule(incus.incusRequest),
  });
  const spec = { name: 'notes', displayName: 'Notes', containerName: 'app-notes', image: 'debian/13',
    imageServer: 'https://images.linuxcontainers.org', imageProtocol: 'simplestreams',
    appDir: '/opt/app', port: 3000 };
  deployer.assertMarketNativeSpec(spec);
  const bad = [
    { bundledNode: true }, { appDir: '/opt/app; rm -rf /' }, { appDir: 'app' }, { appDir: '/srv/app' },
    { postInstallCommands: ['id'] }, { entryFile: '../x.js' }, { runtime: 'bun' },
    { displayName: 'Notes\nExecStartPre=/bin/sh' }, { containerName: 'app_notes' },
  ];
  for (const change of bad) {
    assert.throws(() => deployer.assertMarketNativeSpec({ ...spec, ...change }));
    await assert.rejects(deployer.deployMarketLXDContainer({ ...spec, ...change }, {}, undefined,
      { appId: 'notes', installationId: INSTALLATION }));
  }
  assert.deepEqual(incus.effects, []);
});

// ─── Icons ──────────────────────────────────────────────────

test('app icons come only from a picture of the market the app installs from, never a URL', async () => {
  const reads: string[] = [];
  const read = async (sourceId: string, file: string) => { reads.push(`${sourceId} ${file}`); return Buffer.from('<svg/>'); };
  const picture = `h/files/${'a'.repeat(64)}.svg`;
  const named = `/api/market/image?source=official&file=${encodeURIComponent(picture)}`;
  const base = { appId: 'mealie', lucide: 'utensils', sourceId: 'official' };
  for (const iconUrl of [
    'https://169.254.169.254/latest/meta-data',
    'http://youeye-postgres.youeye:5432/x.png',
    '/api/market/image?url=https%3A%2F%2Fraw.githubusercontent.com%2Fx%2Fy%2Fmain%2Ficon.png',
    '/api/market/image?catalog=apps%2Fmealie%2Ficon.svg',
    // Another source than the one the app installs from, and paths that are not a market picture.
    `/api/market/image?source=custom-1&file=${encodeURIComponent(picture)}`,
    '/api/market/image?source=official&file=apps%2Fmealie%2Ficon.svg',
    `/api/market/image?source=official&file=${encodeURIComponent(`h/files/../apps/x/${'a'.repeat(64)}.json`)}`,
    `/api/market/image?source=official&file=${encodeURIComponent(`h/files/${'a'.repeat(64)}.html`)}`,
    `/api/market/image?source=official&file=${encodeURIComponent(`https://evil.example.org/${picture}`)}`,
  ]) {
    assert.equal(await resolveAppIcon({ ...base, iconUrl }, read), 'utensils', iconUrl);
  }
  for (const customIcon of ['https://example.com/x.png', 'http://10.0.0.1/', 'file:///etc/passwd']) {
    assert.equal(await resolveAppIcon({ ...base, customIcon }, read), 'utensils');
  }
  // An app added by URL has no market: its icon is never read from one.
  assert.equal(await resolveAppIcon({ ...base, iconUrl: named, sourceId: 'direct:abc' }, read), 'utensils');
  assert.equal(await resolveAppIcon({ ...base, iconUrl: named, sourceId: undefined }, read), 'utensils');
  assert.deepEqual(reads, []);
  assert.equal(marketIconPicture({ iconUrl: named, sourceId: undefined }), null);
  assert.equal(await resolveAppIcon({ ...base, iconUrl: named }, read),
    `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`);
  assert.deepEqual(reads, [`official ${picture}`]);
  // A picture the market does not name (the reader answers null), an oversized one and a failed read fall back.
  assert.equal(await resolveAppIcon({ ...base, iconUrl: named }, async () => null), 'utensils');
  assert.equal(await resolveAppIcon({ ...base, iconUrl: named }, async () => Buffer.alloc(512 * 1024 + 1)), 'utensils');
  assert.equal(await resolveAppIcon({ ...base, iconUrl: named }, async () => { throw new Error('offline'); }), 'utensils');
  assert.equal(await resolveAppIcon({ ...base, customIcon: 'book' }, read), 'book');
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  assert.doesNotMatch(engine, /fetchIconAsDataUri|https\.request/);
});

// ─── Setup files need an explicit approval for URL installs ──

function routeModule(file: string, setups: Array<{ name: string; for: string }>, options: { inputs?: unknown[]; kept?: unknown; manifest?: AppManifest } = {}) {
  const started: string[] = [];
  const configs: Array<Record<string, unknown>> = [];
  const saved: unknown[] = [];
  const manifest = options.manifest ?? { metadata: { id: 'demo', name: 'Demo', defaultSubdomain: 'demo' }, version: '1.0.0', setups,
    containers: [], secrets: [], capabilities: {}, ...(options.inputs ? { inputs: options.inputs } : {}) };
  const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);
  const direct = { sourceId: 'direct:0123456789abcdef', manifest, manifestUrl: 'https://example.com/youeye-app.yaml', manifestDigest: 'sha256:d' };
  // The route checks and queues; the install runs as a job of the real app queue (install-jobs.ts) with these mocks.
  queue.resetAppQueueForTests();
  queue.configureAppQueue({ directory: path.join(mkdtempSync(path.join(tmpdir(), 'youeye-url-queue-')), 'q'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (fn) => fn(), retryMs: 10 });
  const mocks: Record<string, unknown> = {
    'next/server': { NextResponse: { json } },
    '@/lib/market/engine': { installApp: async (_manifest: unknown, config: Record<string, unknown>) => { started.push('install'); configs.push(config); }, connectInstalledApp: async () => {} },
    '@/lib/market/url-app': {
      fetchUrlApp: async () => manifest, validateAppUrl: () => null, isPrivateHostname: () => false,
      resolveAppManifestUrl: (url: string) => url,
      UrlAppError: class extends Error { details: string[] = []; },
    },
    '@/lib/market/install-tracker': { startTracking: () => { started.push('tracking'); return new AbortController(); },
      trackEvent: () => {}, finishTracking: () => {}, logOperationFailure: () => {},
      sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError: () => 'failed' },
    '@/lib/market/update-admission': freeLifecycle,
    '@/lib/market/reconciler': { waitForInterruptedInstallCleanup: async () => {} },
    '@/lib/market/installed-apps': { updateInstalledAppSource: async () => {} },
    '@/lib/health/notification-bridge': { sendNotificationToUI: async () => {} },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ domain: 'example.test' }) } },
    '@/lib/auth/rbac': { requireAdmin: async () => ({ session: { username: 'owner' } }) },
    '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/admission/management': { admissionAdministrator: async () => INSTALLATION },
    '@/lib/market/direct-apps': {
      saveDirectMarketApp: async (entry: { manifest: unknown }) => { started.push('saved'); saved.push(entry.manifest); return direct; }, directSourceIdFor: () => direct.sourceId,
      // The job reads the saved Added app again at its turn.
      getDirectMarketApp: async () => direct,
    },
    '@/lib/market/source': marketSource,
    '@/lib/market/app-format/inputs': inputFormat,
    '@/lib/market/app-inputs': { installInputsRefusal: options.inputs ? installInputsRefusal : async () => null },
    '@/lib/market/app-format/sign-in': signInFormat,
    '@/lib/market/app-sign-in': { installSignInRefusal },
    // Port clashes have their own spec (app-ports); these apps open none.
    '@/lib/market/app-ports': { installPortRefusal: async () => null, keptPortsOf: async () => undefined },
    // Away-from-home apps have their own spec (remote-access).
    '@/lib/market/remote-access': { homeNetworkInstallRefusal: async () => null },
    '@/lib/market/app-queue': queue,
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/events/emitter': { emitEvent() {} },
    '@/lib/health/issues': { hasOpenCriticalIssue: async () => null, INSTALL_GATE_IGNORED_ISSUES: [] },
  };
  const globals = { Response, TextEncoder, ReadableStream, structuredClone, AbortController, URL };
  mocks['@/lib/market/kept-source'] = keptSource;
  mocks['@/lib/market/install-source'] = loadMarketModule('src/lib/market/install-source.ts', { './catalog': {},
    './source': marketSource, './direct-apps': mocks['@/lib/market/direct-apps'], './metadata': { readRetainedInstallMetadata: async () => options.kept ?? null },
    './platform-env': { assertYouEyeRequirement: async () => {} } });
  mocks['@/lib/market/install-jobs'] = loadModule('lib/market/install-jobs.ts', mocks, globals);
  (mocks['@/lib/market/install-jobs'] as { registerInstallJobs(): void }).registerInstallJobs();
  void queue.startAppQueue();
  const loaded = loadModule(file, mocks, globals);
  return { loaded, started, configs, saved };
}

const post = (body: unknown) => new Request('https://cp.example.test/api', { method: 'POST', body: JSON.stringify(body) });

test('install-url refuses an app with setup files unless allowSetup is sent', async () => {
  const setups = [{ name: 'setup/sso.yaml', for: 'sso' }];
  const { loaded, started } = routeModule('app/api/market/install-url/route.ts', setups);
  const refused = await loaded.POST(post({ url: 'https://example.com/youeye-app.yaml', acceptUnverifiedPublisher: true }));
  assert.equal(refused.status, 400);
  const body = await refused.json();
  assert.match(body.error, /allowSetup/);
  assert.deepEqual(body.setups, setups);
  assert.deepEqual(started, []);

  const plain = routeModule('app/api/market/install-url/route.ts', []);
  const accepted = await plain.loaded.POST(post({ url: 'https://example.com/youeye-app.yaml', acceptUnverifiedPublisher: true }));
  assert.equal(accepted.status, 200);
  await accepted.text();
  assert.deepEqual(plain.started.slice(0, 3), ['saved', 'tracking', 'install']);
});

test('install-url passes the access choice only when one was made: a reinstall by URL keeps an opened policy', async () => {
  for (const [body, want] of [[{}, undefined], [{ publicAccess: true }, true], [{ publicAccess: false }, false]] as const) {
    const route = routeModule('app/api/market/install-url/route.ts', []);
    const answer = await route.loaded.POST(post({ url: 'https://example.com/youeye-app.yaml', acceptUnverifiedPublisher: true, ...body }));
    assert.equal(answer.status, 200);
    await answer.text();
    assert.equal(route.configs.length, 1);
    // Undefined: no explicit "only users", so the install never closes a policy an administrator opened; a URL app's
    // manifest default never opens one either (it is not a market's).
    assert.equal(route.configs[0].publicAccess, want, JSON.stringify(body));
  }
});

test('install-url: a URL app takes inputs; a missing required one or a value with a line break is 400, nothing installed', async () => {
  const declared = appFixture({ requires: { youeye: '>=0.6.21' }, env: { API_KEY: '${input.api_key}' },
    inputs: { api_key: { label: 'API key', secret: true, required: true }, region: { label: 'Region', default: 'eu' } } }).inputs!;
  const route = routeModule('app/api/market/install-url/route.ts', [], { inputs: declared });
  const base = { url: 'https://example.com/youeye-app.yaml', acceptUnverifiedPublisher: true };
  const missing = await route.loaded.POST(post(base));
  assert.equal(missing.status, 400);
  const body = await missing.json();
  assert.equal(body.code, 'input-required');
  assert.deepEqual(body.inputs.map((input: { name: string }) => input.name), ['api_key']);
  const newline = await route.loaded.POST(post({ ...base, inputs: { api_key: 'k\nX=1' } }));
  assert.equal(newline.status, 400);
  assert.equal((await newline.json()).code, 'input-invalid');
  const unknown = await route.loaded.POST(post({ ...base, inputs: { api_key: 'k', other: 'x' } }));
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).code, 'input-invalid');
  assert.deepEqual(route.started, [], 'nothing saved, tracked or installed');

  const accepted = await route.loaded.POST(post({ ...base, inputs: { api_key: ' the-key ' } }));
  assert.equal(accepted.status, 200);
  await accepted.text();
  assert.deepEqual(route.started.slice(0, 3), ['saved', 'tracking', 'install']);
  assert.deepEqual(route.configs[0].inputs, { api_key: 'the-key' });
});

test('install-url over kept data: the kept version comes back and the address keeps what it serves now; a version it can\'t take is refused by name', async () => {
  const was = appFixture({ version: '1.0.0' });
  const now = appFixture({ version: '1.1.0', env: { API_KEY: '${input.api_key}' }, inputs: { api_key: { label: 'API key', required: true } } });
  const url = 'https://example.com/youeye-app.yaml';
  const body = { url, acceptUnverifiedPublisher: true, adoptRetainedData: true };
  const kept = (changes: Record<string, unknown>) => ({ appId: 'demo', installedVersion: '1.0.0', manifestDigest: was.frozen!.digest, integration: was.integration,
    databaseMode: 'none', containers: [{ name: was.containers[0].name, type: 'oci', containerName: 'app-demo' }], keptSource: was.frozen, retainedRoots: { schemaVersion: 1, state: 'ready', roots: [] }, ...changes });

  const again = routeModule('app/api/market/install-url/route.ts', [], { manifest: now, inputs: now.inputs,
    kept: kept({ sourceId: 'direct:0123456789abcdef', sourceName: 'Added', sourceRepoUrl: url, manifestPath: url }) });
  // 1.0.0 asks for no value: neither the missing one nor a given one of 1.1.0 counts.
  const accepted = await again.loaded.POST(post(body));
  assert.equal(accepted.status, 200, await accepted.clone().text());
  await accepted.text();
  assert.deepEqual([again.configs[0].manifestDigest, again.configs[0].sourceId, again.configs[0].adoptRetainedData], [was.frozen!.digest, 'direct:0123456789abcdef', true]);
  assert.deepEqual(again.saved, [now], 'the update to 1.1.0 is offered afterwards');

  const other = routeModule('app/api/market/install-url/route.ts', [], { manifest: now, kept: kept({ sourceId: 'direct:other', keptSource: undefined }) });
  const refused = await other.loaded.POST(post(body));
  assert.equal(refused.status, 409);
  const answer = await refused.json();
  assert.deepEqual([answer.code, answer.version, answer.offered], ['kept-data-version', '1.0.0', '1.1.0']);
  assert.match(answer.error, /Only version 1\.0\.0 can take the data back/);
  assert.deepEqual(other.started, [], 'nothing saved or installed');
});

test('validate-url refuses to add an app with setup files unless allowSetup is sent', async () => {
  const setups = [{ name: 'setup/install.yaml', for: 'install' }];
  const { loaded, started } = routeModule('app/api/market/validate-url/route.ts', setups);
  const refused = await loaded.POST(post({ manifestUrl: 'https://example.com/youeye-app.yaml', addToMarket: true }));
  assert.equal(refused.status, 400);
  const body = await refused.json();
  assert.equal(body.setupApprovalRequired, true);
  assert.deepEqual(body.setups, setups);
  assert.deepEqual(started, []);
});

// ─── Frozen copies and internet ─────────────────────────────

test('paths acting on installed apps read the frozen copy, not the live catalog', () => {
  for (const file of [
    'src/lib/market/managed-ai.ts', 'src/lib/bridges/manager.ts', 'src/lib/bridges/suggestions.ts',
    'src/app/api/market/uninstall/route.ts', 'src/app/api/market/providers/route.ts', 'src/lib/market/ui-manifest-sync.ts',
    'src/app/api/suggestions/regenerate/route.ts', 'src/app/api/bridges/resolve/route.ts', 'src/lib/backup/app-restore.ts',
    'src/lib/bridges/providers.ts',
  ]) {
    assert.doesNotMatch(readFileSync(path.join(root, file), 'utf8'), /fetchManifest(FromSource)?\(/, file);
  }
  const ui = readFileSync(path.join(root, '../ui/src/app/api/v1/apps/register/route.ts'), 'utf8');
  assert.match(ui, /frozenCpManifest \?\? liveManifest/);
  const uiQueries = readFileSync(path.join(root, '../ui/src/lib/db/queries/app-management.ts'), 'utf8');
  assert.match(uiQueries, /existing\?\.manifest\?\.frozen && !manifest\.frozen/);
  assert.match(uiQueries, /delete manifest\.frozen/);
});

test('internet is an honest NAT boolean: no per-host allowlist remains', () => {
  for (const file of ['src/lib/market/types.ts', 'src/lib/market/engine.ts', 'src/lib/bridges/manager.ts',
    'src/lib/bridges/suggestions.ts', 'src/app/api/market/app/[appId]/connections/route.ts',
    '../ui/src/lib/internet/scopes.ts']) {
    assert.doesNotMatch(readFileSync(path.join(root, file), 'utf8'), /internet(\?)?\.hosts|hosts: string\[\];\n  proxy/, file);
  }
});

// ─── Exact route ownership (no app-<id>- prefixes) ──────────

test('the update ingress fence covers only routes to containers the install record names', async () => {
  const route = (id: string, host: string, dial: string) => ({ '@id': id, match: [{ host: [host] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial }] }] });
  let config: any = { apps: { http: { servers: { srv0: { routes: [
    route('app-foo-main', 'foo.box.test', 'app-foo:8080'),
    route('route-7', 'alias.box.test', 'app-foo.youeye:8080'),
    route('app-foo-bar-web', 'foo-bar.box.test', 'app-foo-bar:8080'),
  ] } } } } };
  const plan = { metadata: { appId: 'foo', subdomain: 'foo', domain: 'box.test',
    containers: [{ name: 'main', containerName: 'app-foo', type: 'oci' }] } };
  const provider = loadModule('lib/market/update-provider.ts', {
    '@/lib/caddy/client': {
      getConfig: async () => structuredClone(config),
      setConfig: async (next: unknown) => { config = structuredClone(next); },
    },
    '@/lib/caddy/servers': { routeServers },
    '@/lib/caddy/serial': { withCaddyMutation: (work: () => Promise<unknown>) => work() },
    './update-workspace': {
      AppUpdateWorkspace: class { get() { return Buffer.from(JSON.stringify(plan)); } },
      updateDigest: () => 'digest',
    },
    './constants': { CONTAINER_DOMAIN: 'youeye' },
  });
  const instance = new provider.IncusAppUpdateProvider();
  (instance as any).load = () => plan;
  await (instance as any).ingress({ id: 'u1', appId: 'foo' }, true);
  const fence = config.apps.http.servers.srv0.routes[0];
  assert.equal(fence['@id'], 'app-update-foo');
  assert.deepEqual(fence.match[0].host.sort(), ['alias.box.test', 'foo.box.test']);
});

test('an app\'s other web addresses: the fence covers them and the one an update writes; a rollback takes them back', async () => {
  const route = (id: string, host: string, dial: string) => ({ '@id': id, match: [{ host: [host] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial }] }] });
  let config: any = { apps: { http: { servers: { srv0: { routes: [
    route('app-foo-main', 'foo.box.test', 'app-foo:8080'),
    route('app-foo-docs', 'foo-docs.box.test', 'app-foo:8081'),
    route('app-foo-api', 'foo-api.box.test', 'app-foo:9000'),
    route('app-other', 'other.box.test', 'app-other:8080'),
  ] } } } } };
  const docs = { name: 'docs', containerName: 'app-foo', port: 8081 };
  const old = { name: 'old', containerName: 'app-foo', port: 7000 };
  const plan = { metadata: { appId: 'foo', subdomain: 'foo', domain: 'box.test', usePerAppBridge: true, routes: [docs, old],
    containers: [{ name: 'main', containerName: 'app-foo', type: 'oci' }] } };
  const calls: string[] = [];
  const proxyRoutes = () => config.apps.http.servers.srv0.routes.filter((r: any) => r.handle?.[0]?.handler === 'reverse_proxy')
    .map((r: any) => ({ id: r['@id'], hostname: r.match[0].host[0] }));
  const provider = loadModule('lib/market/update-provider.ts', {
    '@/lib/caddy/client': {
      getConfig: async () => structuredClone(config),
      setConfig: async (next: unknown) => { config = structuredClone(next); },
      getRoutes: async () => proxyRoutes(),
      removeRoute: async (id: string) => {
        calls.push(`remove ${id}`);
        config.apps.http.servers.srv0.routes = config.apps.http.servers.srv0.routes.filter((r: any) => r['@id'] !== id);
      },
      addRoute: async (data: any) => {
        calls.push(`add ${data.hostname} -> ${data.upstream}:${data.port} ${data.forwardAuth.uri}`);
        config.apps.http.servers.srv0.routes.push(route(`app-foo-${data.port}`, data.hostname, `${data.upstream}:${data.port}`));
      },
    },
    '@/lib/caddy/servers': { routeServers },
    '@/lib/caddy/serial': { withCaddyMutation: (work: () => Promise<unknown>) => work() },
    '@/lib/admission/store': {
      forgetAppAdmissionRoutes: async (appId: string, hosts: string[]) => { calls.push(`release ${appId} ${hosts.join(',')}`); },
      ensureAppAdmission: async (input: any) => { calls.push(`hold ${input.appId} ${input.routes[0].host}`); },
    },
    '@/lib/admission/lifecycle': { admissionForwardAuth: async () => ({ upstreamDial: 'id:9000', uri: '/forward-auth/caddy', copyHeaders: [] }) },
    '@/lib/incus/app-network': { appContainerAddress: async () => '10.9.0.2' },
    './app-routes': appRoutes,
    './update-workspace': {
      AppUpdateWorkspace: class { get() { return Buffer.from(JSON.stringify(plan)); } },
      updateDigest: () => 'digest',
    },
    './constants': { CONTAINER_DOMAIN: 'youeye' },
  });
  const instance = new provider.IncusAppUpdateProvider();
  (instance as any).load = () => plan;
  // The update wrote `api` (its step's intent is enough) and removed `old`.
  const record = { id: 'u1', appId: 'foo', steps: [{ id: 'remove-route-old', state: 'completed' }, { id: 'add-route-api', state: 'intent' }] };
  await instance.fenceIngress(record);
  const fence = config.apps.http.servers.srv0.routes[0];
  assert.equal(fence['@id'], 'app-update-foo');
  assert.deepEqual(fence.match[0].host.sort(), ['foo-api.box.test', 'foo-docs.box.test', 'foo-old.box.test', 'foo.box.test']);

  // The rollback takes back the address the update wrote; the restored release never had it, so the app lets go of it.
  await (instance as any).removeAddedRoutes(record, plan);
  assert.deepEqual(calls, ['remove app-foo-api', 'release foo foo-api.box.test']);
  assert.ok(!proxyRoutes().some((r: any) => r.hostname === 'foo-api.box.test'));
  // Then, before the fence lifts, it writes the restored release's address the update removed, with the gate.
  calls.length = 0;
  await (instance as any).restoreDroppedRoutes(record, plan);
  assert.deepEqual(calls, ['hold foo foo-old.box.test', 'add foo-old.box.test -> 10.9.0.2:7000 /forward-auth/caddy']);
  // An update that touched no route leaves routes alone.
  calls.length = 0;
  await (instance as any).removeAddedRoutes({ ...record, steps: [] }, plan);
  await (instance as any).restoreDroppedRoutes({ ...record, steps: [] }, plan);
  assert.deepEqual(calls, []);
});

test('admission reconciliation does not claim routes by an app-<id>- prefix', () => {
  const lifecycle = readFileSync(path.join(root, 'src/lib/admission/lifecycle.ts'), 'utf8');
  const provider = readFileSync(path.join(root, 'src/lib/market/update-provider.ts'), 'utf8');
  for (const source of [lifecycle, provider]) assert.doesNotMatch(source, /startsWith\(`app-\$\{[^}]+\}-`\)/);
});

// ─── Sign-in setting after install ──────────────────────────

test('the sign-in setting is offered for installed apps with sso and setup/sso.yaml', async () => {
  const apps: Record<string, any> = {
    jellyfin: { meta: { appId: 'jellyfin', enableSSO: true, lifecycleState: 'active' },
      manifest: { sso: { callback_path: '/cb' }, setups: [{ for: 'sso' }] } },
    plain: { meta: { appId: 'plain', enableSSO: false, lifecycleState: 'active' }, manifest: { setups: [] } },
    envsso: { meta: { appId: 'envsso', enableSSO: true, lifecycleState: 'active' }, manifest: { sso: {}, setups: [] } },
  };
  const signIn = loadModule('lib/market/sign-in.ts', {
    './metadata': { readInstallMetadata: async (id: string) => apps[id]?.meta ?? null },
    './frozen-manifest': { readFrozenUpdateManifest: async (id: string) => apps[id].manifest },
    './setup-runner': { setupFor: (manifest: any, purpose: string) => manifest.setups.find((s: any) => s.for === purpose) },
  });
  assert.deepEqual({ ...await signIn.getAppSignIn('jellyfin') }, { appId: 'jellyfin', available: true, enabled: true });
  assert.deepEqual({ ...await signIn.getAppSignIn('plain') }, { appId: 'plain', available: false, enabled: false });
  assert.equal((await signIn.getAppSignIn('envsso')).available, false);
  await assert.rejects(signIn.getAppSignIn('missing'), /not installed/);

  const ui = readFileSync(path.join(root, 'src/components/settings-shell/apps-client.tsx'), 'utf8');
  assert.match(ui, /\/api\/market\/app\/\$\{encodeURIComponent\(appId\)\}\/sign-in`, \{\n\s+method: "PUT"/);
});

test('turning sign-in back on binds the new OAuth client to the app\'s admission policy', async () => {
  const meta: any = { appId: 'immich', subdomain: 'Photos', domain: 'box.test', enableSSO: false, lifecycleState: 'active' };
  const manifest = { metadata: { name: 'Immich' }, containers: [], sso: { callback_path: '/cb', additional_callbacks: [] }, setups: [{ for: 'sso' }] };
  const calls: string[] = [];
  const signIn = loadModule('lib/market/sign-in.ts', {
    '@/lib/admission/store': { ensureAppAdmission: async (input: any) => { calls.push(`admission ${input.clientId} ${input.routes[0].host} ${input.installed}`); } },
    '@/lib/identity/provider': {
      createOAuthClient: async (input: any) => { calls.push(`client ${input.clientId}`); return { clientId: input.clientId, clientSecret: 's' }; },
      removeOAuthClient: async (id: string) => { calls.push(`remove ${id}`); },
    },
    '@/lib/incus/app-network': { appReachOf: () => ({}), addSystemProxyDevices: async () => {}, applyAppEgressAcl: async () => {}, getSystemServices: async () => ({}) },
    './caddy-ca': { injectCaddyRootCA: async () => {} },
    './engine': { pushSsoEntryUrlToUI: async () => {} },
    './metadata': { readInstallMetadata: async () => meta, saveInstallMetadata: async () => { calls.push('saved'); } },
    './frozen-manifest': { readFrozenUpdateManifest: async () => manifest },
    './setup-context': { installedSsoClient: async () => null, installedSetupVariables: async () => ({}), setupContainers: () => ({}) },
    './setup-runner': { setupFor: (m: any, purpose: string) => m.setups.find((s: any) => s.for === purpose), runSetup: async () => { calls.push('setup'); return true; } },
    './update-admission': { withAppLifecycle: async (_id: string, run: () => unknown) => run() },
    './variables': { resolveVariables: (value: string) => value },
  });
  await signIn.setAppSignIn('immich', true);
  assert.deepEqual(calls, ['client youeye-app-immich', 'admission youeye-app-immich photos.box.test true', 'setup', 'saved']);
});

test('failed recovery records a concurrent keep before waiting and checks again after checkpoint cleanup', async () => {
  const f = uninstallFixture({ duringRelease: async () => {
    await assert.rejects(f.uninstaller.uninstallApp('foo', { recoveryId: 'waiting' }), /executor busy/);
    assert.ok(f.calls.includes('mode:keep'));
  } });
  const result = await f.uninstaller.uninstallApp('foo', { keepData: false, recoveryId: 'deleting' });
  assert.equal(result.keptForKeepRequest, true);
  assert.ok(!f.incus.effects.some(effect => effect.method === 'DELETE'));
  assert.ok(!f.calls.includes('storage') && !f.calls.includes('secrets:foo'));
  assert.ok(!f.sql.some(args => args.some(arg => /DROP (DATABASE|ROLE)/.test(arg))));
});

for (const scenario of ['intact', 'volume', 'keep during volume', 'database', 'keep during verification', 'explicit delete',
  'failed drop', 'failed import', 'failed create', 'failed security', 'lost import acknowledgement', 'delete after failed create',
  'keep before drop', 'keep during drop', 'committed', 'rolled back'] as const)
test(`failed recovery removal through the route, restart and whole-box restore: ${scenario}`, async t => {
  const { AppUpdateJournalStore, updateResourceKey } = await import('../src/lib/market/update-journal');
  const { removeAfterFailedRecovery } = await import('../src/lib/market/update-removal');
  const directory = await mkdtemp(path.join(tmpdir(), 'market-late-keep-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new AppUpdateJournalStore(directory);
  const hash = 'a'.repeat(64);
  const resource = { kind: 'container' as const, scope: 'incus', name: 'app-foo', ownerAppId: 'foo', mutable: true };
  const source = { manifestSHA256: hash, artifactSHA256: [hash] };
  const actual = !['intact', 'volume', 'keep during volume', 'database', 'keep during verification', 'explicit delete'].includes(scenario);
  const canonical = scenario === 'failed import';
  const deleting = ['delete after failed create', 'keep before drop', 'keep during drop'].includes(scenario);
  const db = { kind: 'database' as const, name: 'foo', scope: 'youeye-postgres', ownerAppId: 'foo', mutable: true };
  const resourcesBefore = [{ kind: 'app' as const, scope: 'market', name: 'foo', ownerAppId: 'foo', mutable: false },
    resource, ...(actual ? [db] : [])];
  const config = { ...tags('foo', INSTALLATION), 'volatile.uuid': 'source', 'user.youeye.data_owner_id': FOREIGN };
  const manifest = { metadata: { id: 'foo' }, database: { mode: 'shared', name: 'foo', user: 'foo' } };
  const { operationId: _, ...scope } = postgresFixture('foo').scope;
  const plan = Buffer.from(JSON.stringify({ manifest, metadata: { appId: 'foo', installationId: INSTALLATION },
    inventory: { resources: resourcesBefore }, instances: [{ name: 'app-foo', config }], postgres: scope }));
  const held = store.create({ appId: 'foo', source, target: source, metadataBeforeSHA256: updateDigest(plan),
    resources: resourcesBefore, originalRunning: { 'app-foo': true } });
  const id = held.snapshot().id;
  const pg = postgresFixture('foo', id);
  const row = 'item 42: original';
  const workspace = new AppUpdateWorkspace(directory, id);
  const point = 'ye-rollback-' + id.replaceAll('-', '').slice(0, 12) + '-';
  const copies = new Set([point + '0', point + '1']);
  held.transition('quiescing');
  held.intent('quiesce-writers');
  held.complete('quiesce-writers');
  held.transition('checkpointing');
  held.checkpoint({ resource: updateResourceKey(resource), method: 'runtime-copy', reference: point + '0',
    sha256: updateDigest(JSON.stringify(['source', 'app-foo', id])), verifiedAt: new Date().toISOString() });
  if (actual) {
    workspace.put('plan', plan);
    pg.state.data = row;
    pg.state.dumped = Buffer.from('PGDMP' + pg.state.data);
    const { f: fence, cp } = await pg.checkpoint();
    const { bytes, ...header } = cp;
    workspace.put('postgres-dump', bytes);
    workspace.put('postgres-header', Buffer.from(JSON.stringify(header)));
    workspace.put('postgres-fence', Buffer.from(JSON.stringify(fence)));
    held.checkpoint({ resource: updateResourceKey(db), method: 'logical-postgres', reference: 'postgres-dump',
      sha256: cp.sha256, verifiedAt: new Date().toISOString() });
    pg.state.data = 'newer data';
    if (!['committed', 'rolled back'].includes(scenario)) {
      if (scenario.includes('create')) pg.state.failSql = sql => sql.startsWith('CREATE DATABASE');
      else if (scenario === 'failed drop') pg.state.failSql = sql => sql.startsWith('DROP DATABASE');
      else pg.state.failScript = script => script.includes(scenario === 'failed security' ? "current-security.sql' >/" : '--single-transaction');
      // A rename failure can precede the first permission capture. Let
      // removal take it in the DROP case, and exercise legacy pairs elsewhere.
      if (scenario !== 'failed drop') await assert.rejects(pg.provider.restore(fence, cp, { persistSecurity: async security => {
        const { bytes, ...header } = security;
        workspace.put('postgres-security-bytes', bytes);
        workspace.put('postgres-security', Buffer.from(JSON.stringify(header)));
      } }));
      assert.equal(pg.state.exists, !scenario.includes('create'));
      if (scenario === 'failed drop') assert.equal(pg.state.data, 'newer data');
      else if (pg.state.exists && scenario !== 'failed security') assert.equal(pg.state.data, '');
    }
  }
  held.transition('prepared');
  held.transition('applying');
  held.intent('apply');
  held.complete('apply');
  if (scenario === 'committed') {
    held.transition('verifying');
    held.commit(hash);
  } else {
    held.transition('recovering');
    if (scenario === 'rolled back') held.rolledBack();
    else held.recoveryRequired('start-failed');
  }
  held.failedRecovery('start');
  held.release();

  let current: any;
  let retained: any;
  let copy: string | undefined;
  let released = 0;
  let issue = '';
  let interrupt = true;
  const dbApp = actual || scenario === 'intact' || scenario === 'database';
  const volumes = ['first', 'second'].map(name => ({ name, logicalName: name, appId: 'foo',
    pool: 'default', installationId: INSTALLATION, dataOwnerId: FOREIGN, type: 'data', backup: true }));
  const bytes = new Map(volumes.map(v => [v.name, 'original-' + v.name]));
  let fault = '';
  let database = dbApp;
  let role = dbApp;
  let allowFinalDelete = actual || scenario === 'keep during verification';
  const postgres = { PLATFORM_DATABASES: ['youeye'], PLATFORM_POSTGRES_CONTAINER: 'youeye-postgres',
    PLATFORM_POSTGRES_ADMIN: 'youeye' };
  const server = {
    incusRequest: async (method: string, route: string) => {
      const name = route.split('/').at(-1)!;
      if (route.endsWith('/resources')) return fault === 'pool' ? { type: 'error' } : { type: 'sync', metadata: {} };
      if (name === 'default') return { type: 'sync', metadata: { status: 'Created' } };
      if (!bytes.has(name)) return { type: 'error', error_code: 404 };
      if (method === 'DELETE') {
        if (name === 'second' && !allowFinalDelete) throw Error('second volume busy');
        bytes.delete(name);
        if (scenario === 'keep during volume') await waitingKeep();
        return { type: 'sync' };
      }
      return { type: 'sync', metadata: { name, type: 'custom', content_type: 'filesystem', config: {
        'user.youeye.kind': 'app', 'user.youeye.app_id': 'foo', 'user.youeye.logical_name': name,
        'user.youeye.volume_type': 'data', 'user.youeye.installation_id': INSTALLATION,
        'user.youeye.data_owner_id': fault === 'owner' ? INSTALLATION : FOREIGN,
      } } };
    },
    execCommand: async (_: string, args: string[]) => {
      const query = args.at(-1)!;
      if (query.includes('WITH d AS')) return { exitCode: fault === 'catalog' ? 1 : 0,
        stdout: fault === 'foreign' ? 'foreign' : (actual ? pg.state.exists : database) ? 'owned' : role ? 'role' : 'absent' };
      if (query.startsWith('DROP DATABASE')) {
        database = false;
        pg.state.exists = false;
        pg.state.data = '';
        if (scenario === 'keep during drop') await waitingKeep();
        if (scenario === 'database') await waitingKeep();
      }
      if (query.startsWith('DROP ROLE')) role = false;
      return { exitCode: 0, stdout: query.includes('::text') ? 'true' : '0' };
    },
  };
  const storage = loadModule('lib/market/storage.ts', {
    '../incus/server': server, '../incus/operations': { waitForIncusOperation: async () => {} },
    './update-admission': freeLifecycle,
  });
  const inspection = loadModule('lib/market/removal-inventory.ts', {
    '../backup/postgres': postgres, '../incus/server': server, './storage': storage,
    '../infrastructure/secrets': { appSecretNameFromFile, readAppSecret: async () => 'fixture' },
  });
  const io = {
    readInstallMetadata: async () => structuredClone(current),
    saveInstallMetadata: async (value: unknown) => { current = structuredClone(value); },
    readRetainedInstallMetadata: async () => structuredClone(retained),
    saveRetainedInstallMetadata: async (value: any) => {
      retained = structuredClone(value);
      if (interrupt && value.retainedRoots.state !== 'preparing') {
        interrupt = false;
        throw Error('interrupted after publishing retained map');
      }
    },
    removeInstallMetadataRecord: async () => { current = null; },
    removeInstallMetadata: async () => { current = null; },
    listRetainedApps: async () => [structuredClone(retained)],
  };
  const policy = { state: 'ready', installationId: INSTALLATION, ownerId: FOREIGN };
  const resources = ['runtime:app-foo', 'database:foo', 'volume:first', 'volume:second'].map(resource_id =>
    ({ resource_id, owner_id: FOREIGN, declaration: { appId: 'foo', installationId: INSTALLATION, ownerId: FOREIGN } }));
  const ops = {
    'admission.runtimeOwners': async () => ({ 'runtime:app-foo': FOREIGN }),
    'admission.retainedResources': async () => resources,
    'admission.installationResources': async () => resources,
    'admission.retainAdmissionOnUninstall': async (_app: string, keep: boolean) => {
      policy.state = keep ? 'retained' : 'deleted';
    },
  };
  const runtime = {
    runtimeExists: async () => !gone(),
    runtimeRootPool: async () => 'default',
    retainRuntime: async (binding: any) => {
      if (!copy) assert.ok(!gone() || (actual && copies.has(point + '0')), 'the only copy was lost before staging');
      copy = binding.retainedName;
    },
    verifyRetainedRuntime: async (binding: any) => { assert.ok(copy && binding.retainedName === copy); },
    deleteRetainedRuntime: async () => { copy = undefined; },
  };
  const admission = {
    '@/lib/market/metadata': io, './store': { getAdmissionPolicy: async () => policy,
      getAdmissionSnapshot: async () => ({ policy, principals: [{ id: FOREIGN, active: true }] }) },
    '@/lib/identity/internal-api': { identityOperation: (name: keyof typeof ops) => ops[name] },
    './retained-runtime': runtime, './retained-answer': retainedAnswer,
    '../market/removal-inventory': inspection, '../market/missing-data': missingData,
    '@/lib/incus/server': server, '@/lib/identity/store': { identitySql: (s: string) => s },
    '@/lib/market/engine-helpers': { getContainerName },
    '../../../../shared/admission': require('../../shared/admission'),
    './runtime-ownership': { verifyRuntimeOwnership: async (binding: any, allowAbsent: boolean) => assert.ok(!gone() || copies.has(binding.name) || allowAbsent) },
    '@/lib/market/storage': storage,
  };
  const data = loadModule('lib/admission/retained-data.ts', admission);
  const lifecycle = loadModule('lib/admission/lifecycle.ts', { ...admission, './retained-data': data });
  let warning = '';
  const operations = loadModule('lib/market/update-operations.ts', {
    '@/lib/health/issues': { observeIssue: async (issue: any) => { warning = issue.body; } },
  });
  const provider = loadModule('lib/market/update-provider.ts', {
    './metadata': { ...io, listInstalledApps: async () => [current] },
    './update-workspace': { updateDigest, AppUpdateWorkspace },
    './update-journal': { updateResourceKey },
    './frozen-manifest': { readFrozenUpdateManifest: async () => manifest },
    './update-postgres': { ...postgresUpdate, incusAppUpdatePostgresIO: (runtime: any) => ({ ...pg.io, runtime }) },
    '@/lib/caddy/servers': { routeServers: () => [] }, '@/lib/caddy/client': { getConfig: async () => ({}) },
    '@/lib/caddy/serial': { withCaddyMutation: (work: any) => work() },
    '@/lib/incus/snapshot': {
      containerState: async (name: string) => name === db.scope || (fault === 'running original' && name === 'app-foo') || (fault === 'running' && name === point + '1') ? 'Running' : 'Stopped',
      deleteInstance: async (name: string) => {
        assert.ok(copies.delete(name));
        if (!copies.size) {
          released++;
          if (scenario.includes('failed create')) throw Error('lost cleanup acknowledgement');
        }
      },
    },
    '@/lib/incus/server': { incusRequest: async (_method: string, route: string) => {
      const name = route.split('/').at(-1)!;
      if (fault === 'timeout') throw Error('timeout');
      if (name === 'app-foo' && canonical && !gone()) return { type: 'sync', metadata: { name,
        config: fault === 'foreign original' ? { ...config, 'user.youeye.installation_id': FOREIGN } : config } };
      if (!copies.has(name)) return { type: 'error', error_code: 404 };
      return { type: 'sync', metadata: { name, expanded_devices: {}, config: { ...config,
        'user.youeye.update_source': 'app-foo', 'user.youeye.update_operation': id,
        ...(fault === 'foreign copy' && name === point + '1' ? { 'user.youeye.installation_id': FOREIGN } : {}) } } };
    } },
  });
  const realRemoval = loadModule('lib/market/update-removal.ts', {
    '../vault/store': { VAULT_BASE_DIR: '/fixture-only', vaultStoreAt: () => ({ removeApp: async () => {} }) },
    './update-provider': provider, './update-operations': operations, './metadata': io,
    './update-admission': await import('../src/lib/market/update-admission'),
    '../health/issues': { resolveIssue: async (name: string) => { issue = name; } },
    '../admission/retained-data': data, '../admission/lifecycle': lifecycle,
    '../health/incomplete-data': { reportIncompleteData: async () => {} },
  });
  const { finishVerifiedRemoval } = loadModule('lib/market/update-removal.ts', {
    '../vault/store': { VAULT_BASE_DIR: '/fixture-only', vaultStoreAt: () => ({ removeApp: async () => {} }) },
    '../admission/retained-data': data, '../admission/lifecycle': lifecycle, '../health/incomplete-data': { reportIncompleteData: async () => {} },
  });
  const waitingKeep = async () => {
    assert.ok(gone() && copy && released === 1);
    await assert.rejects(f.uninstaller.uninstallApp('foo', { recoveryId: 'waiting' }), /executor busy/);
  };
  const f = uninstallFixture({
    duringRoutes: scenario === 'intact' || scenario === 'keep before drop' ? waitingKeep : undefined,
    duringVerification: scenario === 'keep during verification' ? async () => {
      if (!retained) await waitingKeep();
    } : undefined,
    recoveryModules: {
      './metadata': io, '@/lib/admission/retained-data': data, '@/lib/admission/lifecycle': lifecycle,
      './storage': storage, '../incus/server': server, './removal-inventory': inspection,
      './update-removal': { removeAfterFailedRecovery: async (app: string, op: string, work: any) => {
        if (op === 'waiting') throw Error('executor busy');
        if (actual) return realRemoval.removeAfterFailedRecovery(app, op, work, new AppUpdateJournalStore(directory));
        return removeAfterFailedRecovery(app, op, recovery => work({ ...recovery, missingRoots: async () => new Map() }),
          new AppUpdateJournalStore(directory), async () => { released++; }, async name => { issue = name; },
          lease => finishVerifiedRemoval(lease, async () => io));
      } },
    },
  });
  function gone() { return (actual && !canonical) || f.incus.effects.some(effect => effect.method === 'DELETE' && effect.route.endsWith('/app-foo')); }
  current = { ...f.metadata(), storageVolumes: volumes, installedVersion: '1', databaseMode: dbApp ? 'shared' : 'none',
    databasePasswordFile: 'secrets/db_password' };
  const route = loadModule('app/api/market/uninstall/route.ts', {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth/rbac': { requireAdmin: async () => ({}) }, '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/market/uninstaller': f.uninstaller, '@/lib/events/emitter': { emitEvent() {} },
    '@/lib/market/install-tracker': { logOperationFailure() {} }, '@/lib/market/update-admission': freeLifecycle,
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    '@/lib/market/app-queue': { holdAppJobs: () => ({ cancel: () => [], release() {} }) },
    '@/lib/market/update-removal': { pendingRemovalUpdate: () => store.read(id) },
  }, { Error });
  async function remove(keep = true) {
    const result = await route.POST(new Request('https://example.test', { method: 'POST',
      body: JSON.stringify({ appId: 'foo', ...(!keep ? { keepData: false } : {}) }) }));
    return result.json();
  }
  await assert.rejects(inspection.inspectRemovalInventory({ ...current,
    storageVolumes: [...volumes, { ...volumes[0], pool: 'other' }] }), /ambiguous/);
  if (!actual) pg.state.data = row;
  async function interruptCleanup(keep: boolean) {
    const interrupted = await remove(keep);
    assert.match(interrupted.errors.join(), /lost cleanup acknowledgement/);
    assert.equal(store.read(id).steps.find(s => s.id === 'remove-checkpoints')?.state, 'intent');
    assert.ok(store.isReserved(db) && copy && !copies.size);
    assert.deepEqual(workspace.get('postgres-dump'), pg.state.dumped);
  }
  const expected = ['committed', 'rolled back'].includes(scenario) ? 'newer data' : row;
  if (actual) {
    if (scenario === 'failed create' || canonical) {
      for (fault of canonical ? ['running original', 'foreign original'] : ['timeout', 'foreign copy', 'running', 'catalog']) {
        const drops = pg.state.dropCount;
        const refused = await remove();
        assert.equal(pg.state.dropCount, drops);
        assert.ok(!refused.success && !retained && store.isReserved(db), JSON.stringify(refused));
        assert.equal(copies.size, 2);
      }
      fault = '';
    }
    if (!deleting && expected === row) {
      const refused = await remove();
      assert.equal(refused.code, 'recovery_required', JSON.stringify(refused));
      assert.match(refused.error, /PostgreSQL.*remove foo --keep-data/);
      assert.equal(warning, refused.error);
      assert.ok(!retained && store.isReserved(db) && !store.read(id).cleanupComplete);
      assert.deepEqual(workspace.get('postgres-dump'), pg.state.dumped);
      if (scenario === 'failed drop') {
        const bundle = workspace.get('postgres-security-bundle');
        assert.deepEqual(bundle.subarray(bundle.indexOf(10) + 1), pg.securitySql);
      } else assert.deepEqual(workspace.get('postgres-security-bytes'), pg.securitySql);
    }
    if (deleting) {
      if (scenario === 'delete after failed create') await interruptCleanup(false);
      const result = await remove(false);
      if (scenario === 'delete after failed create') {
        assert.ok(result.success && !role && !pg.state.exists && !copy && !copies.size, JSON.stringify(result));
        assert.ok(!store.isReserved(db) && store.read(id).cleanupComplete);
        assert.throws(() => workspace.get('postgres-dump'));
        return;
      }
      assert.ok(result.keptForKeepRequest && store.isReserved(db) && role, JSON.stringify(result));
      assert.deepEqual(workspace.get('postgres-dump'), pg.state.dumped);
    }
    pg.state.failScript = undefined;
    pg.state.failSql = undefined;
    if (canonical) {
      const saved = workspace.get('postgres-security');
      const drops = pg.state.dropCount;
      await rm(path.join(workspace.directory, 'postgres-security'));
      assert.equal((await remove()).code, 'recovery_required');
      workspace.put('postgres-security', Buffer.from('null'));
      assert.equal((await remove()).code, 'recovery_required');
      assert.equal(pg.state.dropCount, drops);
      assert.deepEqual(workspace.get('postgres-security-bytes'), pg.securitySql);
      workspace.put('postgres-security', saved);
    }
    if (scenario === 'lost import acknowledgement') {
      pg.state.failSql = sql => sql.includes('DO $clear$');
      assert.equal((await remove()).code, 'recovery_required');
      assert.equal(pg.state.data, row);
      assert.ok(!retained && store.isReserved(db));
      pg.state.failSql = undefined;
    }
  } else {
    const first = await remove(false);
    assert.equal(first.success, false, JSON.stringify(first));
    if (!['volume', 'explicit delete'].includes(scenario)) assert.equal(first.keptForKeepRequest, true);
    assert.ok(store.isReserved(resource));
    assert.ok(current.removalRoots.map.state === 'ready' && !retained);
    assert.ok(!f.calls.includes('secrets:foo'));
    assert.equal(bytes.get('second'), scenario === 'keep during verification' ? undefined : 'original-second');
    assert.equal(role, dbApp);
    if (scenario === 'explicit delete') {
      allowFinalDelete = true;
      const retried = await remove(false);
      assert.equal(retried.success, true, JSON.stringify(retried));
      assert.equal(bytes.size, 0);
      assert.ok(!current && !retained && !copy && !store.isReserved(resource));
      assert.equal(store.read(id).verifiedRemoval?.keepData, false);
      return;
    }
    for (fault of ['pool', ...(bytes.size ? ['owner'] : []), ...(dbApp ? ['catalog', 'foreign'] : [])]) {
      const refused = await remove();
      assert.ok(!refused.success && !retained && policy.state === 'ready', JSON.stringify(refused));
      assert.ok(store.isReserved(resource));
    }
    fault = '';
  }
  const interrupted = await remove();
  assert.match(interrupted.errors.join(), /interrupted after publishing/);
  const imports = pg.state.restoreCount;
  if (actual && scenario !== 'keep during drop') {
    assert.equal(pg.state.data, expected);
    assert.ok(pg.catalog.allowConnections && pg.catalog.connectionLimit === -1);
    assert.ok(store.read(id).steps.some(s => s.id === 'keep-postgres' && s.state === 'completed'));
    if (expected === row) assert.equal(pg.state.currentSecurity, pg.securitySql.toString());
    else assert.equal(imports, 0);
  }
  assert.ok(store.isReserved(resource));
  if (scenario === 'failed create') await interruptCleanup(true);
  const result = await remove();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(current, null);
  assert.equal(retained.removalRoots, undefined);
  assert.equal(pg.state.restoreCount, imports);
  if (actual) {
    assert.equal(copies.size, 0);
    assert.throws(() => workspace.get('postgres-dump'));
    assert.ok(!store.isReserved(db));
  }
  const lost = scenario === 'intact' || (actual && scenario !== 'keep during drop') ? undefined : dbApp ? { volumes: [], database: true } : { volumes: scenario === 'keep during verification' ? ['first', 'second'] : ['first'] };
  assert.deepEqual(retained.missingData, lost);
  assert.equal(retained.retainedRoots.state, lost ? 'incomplete' : 'ready');
  assert.equal(retained.retainedRoots.roots[0].retainedName, copy);
  assert.equal(released, 1);
  assert.equal(issue, 'app.foo.update-recovery');
  const receipt = store.read(id);
  assert.ok(receipt.verifiedRemoval?.keepData && receipt.cleanupComplete && receipt.endedByRemovalAt);
  assert.deepEqual(receipt.verifiedRemoval.missingData, lost);
  assert.equal(receipt.phase, 'cleanup');
  assert.equal(store.isReserved(resource), false);
  const adopt = () => data.prepareRetainedAdoption({ metadata: { id: 'foo' }, integration: 'basic', version: '1',
    containers: [{ name: 'main', type: 'oci' }], database: dbApp ? { mode: 'shared', name: 'foo', user: 'foo' } : undefined },
  { adoptRetainedData: true, admissionActorId: FOREIGN });
  if (!lost) {
    // An install that cannot take the data back says who can, or what to choose (sensitivitySafeInstallError).
    const install = (config: object) => data.prepareRetainedAdoption({ metadata: { id: 'foo' } }, config);
    await assert.rejects(install({ admissionActorId: '10000000-0000-4000-8000-0000000000ff' }), { name: 'KeptDataOwnerError' });
    await assert.rejects(install({ admissionActorId: FOREIGN }), { name: 'KeptDataChoiceError' });
    assert.equal((await adopt()).retainedRuntimes['app-foo'].name, copy);
  } else {
    assert.match(result.message, dbApp ? /missing: database/ : /missing: volume first/);
    await assert.rejects(adopt(), /whole-box backup/);
  }
  const archive = loadModule('lib/backup/retained-apps.ts', {
    '@/lib/market/metadata': io, '@/lib/admission/retained-data': data, '@/lib/market/kept-source': keptSource,
    '@/lib/admission/retained-runtime': { ...runtime, runtimeExists: async () => false },
    '@/lib/admission/lookups': { retainedPolicyApps: async () => ['foo'] },
    '@/lib/market/storage': { listStorageLocations: async () => [{ id: 'default' }] },
    './storage-connected': { assertStorageConnected: async () => {} },
    '../market/removal-inventory': inspection,
    'node:fs/promises': { ...require('node:fs/promises'), readFile: async (file: string, encoding: string) =>
      file.endsWith('secrets/db_password') ? 'fixture' : require('node:fs/promises').readFile(file, encoding) },
    './postgres': { ...postgres, dumpPostgresDatabase: async () => {
        assert.ok(!lost && pg.state.exists && role && pg.catalog.allowConnections);
        return Buffer.from(pg.state.data);
      }, replacePlatformAppDatabase: async ({ dump }: any) => {
        pg.state.data = dump.toString();
        pg.state.exists = role = true;
      },
      restoreIncompleteAppDatabase: async (options: any) => {
        assert.equal(options.dump, undefined);
        assert.equal(options.password, 'fixture');
        role = true;
      } },
    '@/lib/spine/client': { spineClient: {
      prepareIncusRecovery: async () => {
        for (const [name, value] of saved) bytes.set(name, value);
        return { status: 'prepared', runtimes: [{ name: copy, type: 'lxd', archive_path: 'root.tar' }] };
      }, importIncusInstance: async ({ name }: any) => assert.equal(name, copy),
    } },
  });
  const staged = await archive.stageRetainedApps(directory);
  const saved = new Map<string, string>(staged.volumes.map((v: any) => [v.name, bytes.get(v.name)]));
  assert.deepEqual([...saved], [...bytes]);
  assert.equal(saved.size, dbApp ? 2 : scenario === 'keep during verification' ? 0 : 1);
  await mkdir(path.join(directory, 'incus'));
  await writeFile(path.join(directory, 'incus/recovery.json'), JSON.stringify({
    schema: 'youeye.backup.incus.v1', runtimes: staged.runtimes, volumes: staged.volumes }));
  bytes.clear();
  role = false;
  pg.state.exists = false;
  pg.state.data = '';
  retained = null;
  await archive.restoreRetainedApps(directory, await archive.readRetainedAppInventory(directory));
  assert.deepEqual([...bytes], [...saved]);
  assert.equal(role, dbApp);
  assert.deepEqual(retained.missingData, lost);
  if (lost) {
    assert.equal(retained.retainedRoots.state, 'incomplete');
    await assert.rejects(adopt(), /whole-box backup/);
  } else {
    assert.ok((await adopt()).skipDatabase);
    assert.equal(pg.state.data, expected);
  }
  await archive.stageRetainedApps(directory);
});

test('Health rebuilds the incomplete-data warning after restore and clears only a resolved loss', async () => {
  let inventory = [{ appId: 'demo', retainedRoots: { state: 'incomplete' }, missingData: { volumes: ['demo-data'], database: true } }];
  const issues = new Map<string, any>([['app.other.update-recovery', { id: 'app.other.update-recovery' }]]);
  const health = loadModule('lib/health/incomplete-data.ts', {
    '../market/metadata': { listRetainedApps: async () => inventory },
    '../market/missing-data': missingData,
    './issues': {
      observeIssue: async (issue: any) => issues.set(issue.id, issue),
      listIssues: async () => [...issues.values()],
      resolveIssue: async (id: string) => issues.delete(id),
    },
  });
  await health.syncIncompleteDataIssues();
  const warning = issues.get('market.incomplete-data.demo');
  assert.equal(warning.severity, 'warning');
  assert.match(warning.body, /volume demo-data, database/);
  assert.match(warning.body, /whole-box backup/);
  inventory = [];
  await health.syncIncompleteDataIssues();
  assert.deepEqual([...issues.keys()], ['app.other.update-recovery']);
});

for (const scenario of ['snapshot failure', 'stopped database', 'attached keep', 'attached delete',
  'keep before volume', 'keep during volume', 'unknown delete', 'delete still present', 'committed', 'rolled back'] as const)
test(`app-owned PostgreSQL removal, restart and whole-box restore: ${scenario}`, async t => {
  const { AppUpdateJournalStore, updateResourceKey } = await import('../src/lib/market/update-journal');
  const { DB, VOLUME, movingApp } = await import('./fixtures/moving-app');
  const { DATABASE_MOVE_STAGES, DATABASE_MOVE_STAGING_DEVICE } = await import('../src/lib/market/update-database-move');
  const { loadUpdateProvider, realOperations } = await import('./fixtures/update-provider-harness');
  const directory = await mkdtemp(path.join(tmpdir(), 'market-engine-removal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new AppUpdateJournalStore(directory);
  const hash = 'b'.repeat(64);
  const source = { manifestSHA256: hash, artifactSHA256: [hash] };
  let held!: ReturnType<typeof store.create>;
  const committed = scenario === 'committed';
  const rolledBack = scenario === 'rolled back';
  const attached = !(committed || rolledBack || scenario === 'snapshot failure' || scenario === 'stopped database');
  const deleting = ['attached delete', 'keep before volume', 'keep during volume', 'unknown delete', 'delete still present'].includes(scenario);
  const row = 'rows-1|items=42';
  const app = await movingApp({ faults: new Set(committed ? [] : ['restore']) }, f => {
    f.incus.volumes.get(VOLUME)!.data = row;
    for (const r of f.record.resources) Object.assign(r, { ownerAppId: 'fixture' });
    f.record.resources.push({ kind: 'app', scope: 'market', name: 'fixture', mutable: false, ownerAppId: 'fixture' } as any);
    if (scenario === 'stopped database') {
      f.record.originalRunning[DB] = false;
      f.incus.instances.get(DB)!.status = 'Stopped';
    }
    const plan = Buffer.from(JSON.stringify(f.plan));
    f.payloads.set('plan', plan);
    held = store.create({ appId: 'fixture', source, target: source, metadataBeforeSHA256: updateDigest(plan),
      resources: f.record.resources as any, originalRunning: f.record.originalRunning });
    f.record.id = held.snapshot().id;
  });
  const { incus, staging, record, engine } = app;
  const { id } = record;
  const workspace = new AppUpdateWorkspace(directory, id);
  const resource = held.snapshot().resources.find(r => r.name === VOLUME)!;
  const pgdata = incus.volumes.get(VOLUME)!;
  const originalImage = 'image-' + DB;
  const dump = () => incus.volumes.get(staging)?.data;
  held.intent('initialize-recovery-plan');
  held.complete('initialize-recovery-plan');
  held.transition('quiescing');
  held.transition('checkpointing');
  for (const point of record.checkpoints) held.checkpoint(point);
  held.transition('prepared');
  held.transition('applying');
  for (const stage of DATABASE_MOVE_STAGES) {
    held.intent('database-move-' + stage);
    if (stage === 'restore' && !committed) {
      await assert.rejects(app.stage(stage), /simulated restore failure/);
      break;
    }
    await app.stage(stage);
    held.complete('database-move-' + stage);
  }
  for (const [key, bytes] of app.payloads) workspace.put(key, bytes);
  assert.equal(dump(), row);
  assert.equal(pgdata.data, committed ? 'pg18:' + row : 'pg18:fresh');
  let fault = attached ? 'copy' : 'snapshot';
  let warning = '';
  let resolved = '';
  let current: any = structuredClone(app.plan.metadata);
  let retained: any;
  let interruptClosure = true;
  let interruptUnlink = true;
  const unlink = async () => {
    current = null;
    if (interruptUnlink) { interruptUnlink = false; throw Error('after unlink'); }
  };
  const io = {
    readInstallMetadata: async () => structuredClone(current),
    saveInstallMetadata: async (m: any) => { current = structuredClone(m); },
    readRetainedInstallMetadata: async () => structuredClone(retained),
    saveRetainedInstallMetadata: async (m: any) => { retained = structuredClone(m); },
    removeInstallMetadataRecord: unlink, removeInstallMetadata: unlink,
    listRetainedApps: async () => retained ? [structuredClone(retained)] : [],
  };
  const send = incus.incusRequest;
  const askKeep = async () => {
    await assert.rejects(f.uninstaller.uninstallApp('fixture', { recoveryId: 'waiting' }), /executor busy/);
  };
  incus.incusRequest = async (method, url, body) => {
    const stageDisk = url.endsWith('/' + staging);
    const dataDisk = url.endsWith('/' + VOLUME);
    if (fault === 'copy' && method === 'POST' && url === '/1.0/instances') throw Error('copy failed');
    if (fault === 'snapshot' && dataDisk && body?.restore) throw Error('snapshot failed');
    if (fault === 'timeout' && stageDisk) throw Error('staging unreachable');
    if (fault === 'delete still present' && dataDisk && method === 'DELETE') throw Error('volume busy');
    const result = await send(method, url, body);
    if (fault === 'foreign user' && stageDisk) result.metadata.used_by.push('/1.0/instances/foreign');
    if (fault === 'foreign label' && stageDisk) result.metadata.config['user.youeye.installation_id'] = FOREIGN;
    if (fault === 'lost detach' && method === 'PUT' && url.endsWith('/' + DB)
      && !body.devices[DATABASE_MOVE_STAGING_DEVICE]) throw Error('lost detach acknowledgement');
    if (fault === 'lost restore' && dataDisk && body?.restore) throw Error('lost restore acknowledgement');
    if (fault === 'keep before volume' && method === 'PUT' && url.endsWith('/' + DB) && !body.devices.pgdata) await askKeep();
    if (method === 'DELETE' && dataDisk) {
      if (fault === 'keep during volume') await askKeep();
      if (fault === 'unknown delete') throw Error('lost delete acknowledgement');
    }
    if (method === 'DELETE' && stageDisk && fault === 'lost cleanup') throw Error('lost cleanup acknowledgement');
    return result;
  };
  // Route, provider and retained roots see the same Incus. Only the transport
  // and external services are faked. Reopen the on-disk receipt on each request.
  const server = { incusRequest: incus.incusRequest, execShell: async (name: string, script: string) => {
    const answer = await engine.execShell(name, script);
    if (fault === 'empty snapshot' && script.includes('global/pg_control')) answer.stdout = '';
    if (fault === 'different cluster' && script.includes('pg_control_system()')) answer.stdout = '7532842719100000002';
    if (fault === 'wrong version') answer.stdout = answer.stdout.replace('version|140019', 'version|180001');
    if (fault === 'missing row') answer.stdout = answer.stdout.replace('public.albums|1', 'public.albums|0');
    return answer;
  } };
  const storage = loadModule('lib/market/storage.ts', {
    '../incus/server': server, '../incus/operations': { waitForIncusOperation: async () => {} }, './update-admission': freeLifecycle,
  });
  const inspection = loadModule('lib/market/removal-inventory.ts', { './storage': storage });
  const provider = loadUpdateProvider(incus, {
    './metadata': io, './update-workspace': { updateDigest, AppUpdateWorkspace }, './update-journal': { updateResourceKey },
    './storage': storage, '@/lib/incus/server': server, './health': { waitForPostgresHealth: async () => true },
    '@/lib/caddy/servers': { routeServers: () => [] }, '@/lib/caddy/client': { getConfig: async () => ({}) },
    '@/lib/caddy/serial': { withCaddyMutation: (work: any) => work() },
    './installed-apps': { restoreInstalledAppUpdateState: async () => {} }, './ui-manifest-sync': { syncAppManifestObjectToUI: async () => {} },
  });
  const rollback = new provider.IncusAppUpdateProvider(undefined, directory);
  rollback.ingress = async () => {};
  if (committed) {
    held.transition('verifying');
    held.commit(hash);
    current.installedVersion = app.target.version;
  } else {
    held.transition('recovering');
    if (rolledBack) {
      fault = '';
      await rollback.restore(held.snapshot());
      held.complete('database-move-restore');
      held.rolledBack();
      pgdata.data = 'rows-after-rollback|items=43';
    } else {
      await assert.rejects(rollback.restore(held.snapshot()), attached ? /copy failed/ : /snapshot failed/);
      held.recoveryRequired('restore-failed');
    }
  }
  held.failedRecovery('restore');
  held.release();
  for (const instance of incus.instances.values()) instance.status = 'Stopped';
  app.events.length = 0;
  const policy = { state: 'ready', installationId: INSTALLATION, ownerId: FOREIGN };
  const owners = Object.fromEntries(app.containers.map(name => ['runtime:' + name, FOREIGN]));
  const resources = [...Object.keys(owners), ...app.plan.metadata.storageVolumes.map(v => 'volume:' + v.name)]
    .map(resource_id => ({ resource_id, owner_id: FOREIGN, declaration: { appId: 'fixture', installationId: INSTALLATION } }));
  const ops = {
    'admission.runtimeOwners': async () => owners,
    'admission.retainedResources': async () => resources,
    'admission.installationResources': async () => resources,
    'admission.retainAdmissionOnUninstall': async (_app: string, keep: boolean) => { policy.state = keep ? 'retained' : 'deleted'; },
  };
  const runtime = loadModule('lib/admission/retained-runtime.ts', {
    '@/lib/incus/server': server, '../../../../shared/admission': require('../../shared/admission'),
  });
  const admission = {
    '@/lib/market/metadata': io, './store': { getAdmissionPolicy: async () => policy,
      getAdmissionSnapshot: async () => ({ policy, principals: [{ id: FOREIGN, active: true }] }) },
    '@/lib/identity/internal-api': { identityOperation: (name: keyof typeof ops) => ops[name] },
    './retained-runtime': runtime, './retained-answer': retainedAnswer,
    '../market/removal-inventory': inspection, '../market/missing-data': missingData,
    '@/lib/market/engine-helpers': { getContainerName }, '../../../../shared/admission': require('../../shared/admission'),
    './runtime-ownership': loadModule('lib/admission/runtime-ownership.ts', { '@/lib/incus/server': server, '../../../../shared/admission': require('../../shared/admission') }),
    '@/lib/market/storage': storage,
  };
  const data = loadModule('lib/admission/retained-data.ts', admission);
  const lifecycle = loadModule('lib/admission/lifecycle.ts', { ...admission, './retained-data': data });
  const operations = loadModule('lib/market/update-operations.ts', {
    '@/lib/health/issues': { observeIssue: async (issue: any) => { warning = issue.body; } },
  });
  const removal = loadModule('lib/market/update-removal.ts', {
    '../vault/store': { VAULT_BASE_DIR: '/fixture-only', vaultStoreAt: () => ({ removeApp: async () => {} }) },
    './update-provider': provider, './update-operations': operations, './metadata': io,
    './update-admission': await import('../src/lib/market/update-admission'),
    '../health/issues': { resolveIssue: async (name: string) => { resolved = name; } },
    '../admission/retained-data': data, '../admission/lifecycle': lifecycle, '../health/incomplete-data': { reportIncompleteData: async () => {} },
  });
  const f = uninstallFixture({ recoveryModules: {
    '../bridges/suggestions': { forgetSuggestionsForApp: async () => {} },
    '@/lib/bridges/link-manager': { requestLinkReconcile() {} },
    '@/lib/pointer/app-providers': { requestAppProviderReconcile() {} },
    './metadata': io, './instance-ownership': loadModule('lib/market/instance-ownership.ts', {
      '../incus/server': server, '../incus/operations': realOperations(server),
    }),
    '../infrastructure/oci-deployer': { containerExists: async (name: string) => incus.instances.has(name) },
    './update-provider': provider, '@/lib/admission/retained-data': data, '@/lib/admission/lifecycle': lifecycle,
    './storage': storage, './removal-inventory': inspection,
    './update-removal': { removeAfterFailedRecovery: async (name: string, op: string, work: any) => {
      if (op === 'waiting') throw Error('executor busy');
      return removal.removeAfterFailedRecovery(name, op, work, new AppUpdateJournalStore(directory),
        undefined, undefined, async (lease: any) => {
          if (interruptClosure) { interruptClosure = false; throw Error('before closure'); }
          return removal.finishVerifiedRemoval(lease);
        });
    } },
  } });
  const route = loadModule('app/api/market/uninstall/route.ts', {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth/rbac': { requireAdmin: async () => ({}) }, '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/market/uninstaller': f.uninstaller, '@/lib/events/emitter': { emitEvent() {} },
    '@/lib/market/install-tracker': { logOperationFailure() {} }, '@/lib/market/update-admission': freeLifecycle,
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    '@/lib/market/app-queue': { holdAppJobs: () => ({ cancel: () => [], release() {} }) },
    '@/lib/market/update-removal': { pendingRemovalUpdate: () => store.read(id) },
  }, { Error });
  const remove = async (keep = true) => (await route.POST(new Request('https://example.test', { method: 'POST',
    body: JSON.stringify({ appId: 'fixture', ...(!keep ? { keepData: false } : {}) }) }))).json();
  const saved = () => {
    assert.equal(dump(), row);
    assert.equal(pgdata.snapshots.get('update-' + id)?.data, row);
    assert.ok(store.isReserved(resource) && !store.read(id).verifiedRemoval && !resolved);
  };
  const refused = async (keep = true) => {
    const result = await remove(keep);
    assert.equal(result.code, 'recovery_required', JSON.stringify(result));
    assert.match(result.error, /PostgreSQL.*remove fixture --keep-data/);
    assert.equal(warning, result.error);
    assert.ok(!retained && policy.state === 'ready');
    saved();
  };
  if (attached) {
    const db = incus.instances.get(DB)!;
    assert.ok(db.expanded_devices[DATABASE_MOVE_STAGING_DEVICE]);
    if (scenario === 'attached keep') {
      incus.volumes.get('ye-fixture-main-data')!.data = 'photos-2';
      db.status = 'Running';
      await refused();
      db.status = 'Stopped';
      const device = db.expanded_devices[DATABASE_MOVE_STAGING_DEVICE];
      device.pool = 'foreign';
      await refused();
      device.pool = 'default';
    }
    for (fault of ['timeout', 'foreign label', 'foreign user']) await refused(!deleting);
    assert.ok(db.expanded_devices[DATABASE_MOVE_STAGING_DEVICE]);
    fault = 'lost detach';
    await refused(!deleting);
    assert.ok(!db.expanded_devices[DATABASE_MOVE_STAGING_DEVICE]);
    assert.equal(store.read(id).steps.find(s => s.id === 'detach-move-staging')?.state, 'intent');
  } else if (!committed && !rolledBack) {
    await refused();
    assert.equal(pgdata.data, 'pg18:fresh');
    fault = 'lost restore';
    await refused();
    assert.equal(pgdata.data, row);
    assert.equal(store.read(id).steps.find(s => s.id === 'keep-own-postgres')?.state, 'intent');
    if (scenario === 'snapshot failure') {
      for (fault of ['different cluster', 'wrong version', 'missing row']) await refused();
      // Restart while an isolated verification runtime was still running.
      const probe = [...incus.instances.values()].find(i => i.config['user.youeye.removal_probe'] === id)!;
      assert.equal(probe.status, 'Stopped');
      probe.status = 'Running';
    } else {
      // A legacy receipt has no stored counts. Never let initdb run on an
      // empty snapshot, and verify the original image and cluster on retry.
      workspace.put('database-move', Buffer.from(JSON.stringify({ schema: 'youeye.app-database-move.v1' })));
      incus.instances.delete(DB);
      fault = 'empty snapshot';
      await refused();
      assert.equal(app.events.filter(e => e.startsWith('start:')).length, 1, 'only the idle check ran');
    }
  }
  const lost = scenario === 'keep during volume' || scenario === 'unknown delete';
  const keep = scenario !== 'attached delete';
  if (deleting && keep) {
    fault = scenario;
    const attempt = await remove(false);
    assert.ok(!attempt.success && !retained && current.removalRoots?.map.state === 'ready', JSON.stringify(attempt));
    assert.equal(incus.volumes.has(VOLUME), !lost);
    assert.equal(dump(), row);
    if (!lost) saved();
    if (scenario === 'delete still present') {
      // An older interrupted deletion staged the new root before reverting.
      const root = current.removalRoots.map.roots.find((r: any) => r.sourceName === DB);
      const stale = incus.instances.get(root.retainedName)!;
      stale.config['image.id'] = stale.config['volatile.base_image'] = 'rebuilt-' + DB;
    }
  }
  if (scenario.startsWith('attached')) {
    fault = 'lost cleanup';
    const failed = await remove(keep);
    assert.equal(failed.code, 'recovery_required', JSON.stringify(failed));
    assert.ok(!incus.volumes.has(staging) && store.isReserved(resource));
    assert.equal(store.read(id).steps.find(s => s.id === 'remove-checkpoints')?.state, 'intent');
  }
  fault = '';
  const open = await remove(keep);
  assert.match(open.errors.join(), /before closure/);
  assert.ok(store.isReserved(resource) && store.read(id).verifiedRemoval && !resolved);
  const unlinked = await remove(keep);
  assert.match(unlinked.errors.join(), /after unlink/);
  assert.ok(!current && store.isReserved(resource) && !resolved);
  const done = await remove(keep);
  assert.ok(done.success, JSON.stringify(done));
  assert.ok(!current && !store.isReserved(resource) && store.read(id).endedByRemovalAt && store.read(id).cleanupComplete);
  assert.equal(resolved, 'app.fixture.update-recovery');
  assert.ok(!incus.volumes.has(staging) && ![...incus.instances.keys()].some(n => n.startsWith('ye-rollback')));
  assert.throws(() => workspace.get('plan'));
  if (!keep) {
    assert.ok(!retained && !incus.volumes.size && !incus.instances.size);
    return;
  }
  assert.equal(retained.retainedRoots.state, lost ? 'incomplete' : 'ready');
  if (lost) assert.deepEqual(retained.missingData.volumes, [VOLUME]);
  const expected = committed ? 'pg18:' + row : rolledBack ? 'rows-after-rollback|items=43' : row;
  if (!lost) assert.equal(incus.volumes.get(VOLUME)?.data, expected);
  assert.equal(incus.volumes.get('ye-fixture-main-data')?.data, 'photos-1');
  assert.ok(app.events.filter(e => e.startsWith('start:')).every(e => e.startsWith('start:ye-rollback-')));
  if (committed || rolledBack || lost) assert.ok(!app.events.some(e => e.startsWith('restore:')));
  else assert.ok(app.events.includes('restore:' + VOLUME) && store.read(id).steps.some(s => s.id === 'keep-own-postgres' && s.state === 'completed'));
  const manifest = committed ? app.target : app.plan.manifest;
  const adopt = () => data.prepareRetainedAdoption(manifest, { adoptRetainedData: true, admissionActorId: FOREIGN });
  const archive = loadModule('lib/backup/retained-apps.ts', {
    '@/lib/market/metadata': io, '@/lib/admission/retained-data': data, '@/lib/admission/retained-runtime': runtime,
    '@/lib/market/kept-source': keptSource,
    '@/lib/admission/lookups': { retainedPolicyApps: async () => ['fixture'] },
    '@/lib/market/storage': { listStorageLocations: async () => [{ id: 'default' }] },
    './storage-connected': { assertStorageConnected: async () => {} },
    '@/lib/spine/client': { spineClient: {
      prepareIncusRecovery: async () => {
        for (const v of volumes) incus.volumes.set(v.name, v);
        return { status: 'prepared', runtimes: roots.map(r => ({ name: r.name, type: 'lxd', archive_path: r.name })) };
      },
      importIncusInstance: async ({ name }: any) => incus.instances.set(name, roots.find(r => r.name === name)!),
    } },
  });
  const staged = await archive.stageRetainedApps(directory);
  const volumes = staged.volumes.map((v: any) => structuredClone(incus.volumes.get(v.name)!));
  const roots: Array<NonNullable<ReturnType<typeof incus.instances.get>>> = staged.runtimes.map((r: any) => structuredClone(incus.instances.get(r.name)!));
  await mkdir(path.join(directory, 'incus'));
  await writeFile(path.join(directory, 'incus/recovery.json'), JSON.stringify({ schema: 'youeye.backup.incus.v1', ...staged }));
  incus.instances.clear();
  incus.volumes.clear();
  retained = undefined;
  await archive.restoreRetainedApps(directory, await archive.readRetainedAppInventory(directory));
  if (lost) {
    await assert.rejects(adopt(), /whole-box backup/);
    assert.ok(!incus.volumes.has(VOLUME));
  } else {
    const adopted = await adopt();
    const root = retained.retainedRoots.roots.find((r: any) => r.sourceName === DB);
    assert.equal(adopted.retainedRuntimes[DB].name, root.retainedName);
    await runtime.copyRetainedRuntime(data.retainedBinding(retained, root), {
      devices: { pgdata: { type: 'disk', pool: 'default', source: VOLUME, path: '/var/lib/postgresql/data' } },
    });
    assert.equal(incus.instances.get(DB)?.config['image.id'], committed ? 'rebuilt-' + DB : originalImage);
    assert.equal(incus.volumes.get(VOLUME)?.data, expected);
    assert.equal(incus.instances.get(DB)?.expanded_devices.pgdata?.source, VOLUME);
    incus.instances.get(DB)!.status = 'Running';
    const result = await engine.execShell(DB, "psql -d fixture -c 'SELECT n FROM items'");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, rolledBack ? '43' : '42');
  }
});
