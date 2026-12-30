import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import ts from 'typescript';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';

// Caddy, Pi-hole and PostgreSQL, which a restore holds (system-container-lock.ts).
const systemParts = {
  '@/lib/infrastructure/system-container-lock': systemContainerLock,
  '@/lib/infrastructure/system-images': { SYSTEM_IMAGES: {
    caddy: { containerName: 'youeye-caddy' }, pihole: { containerName: 'youeye-pihole' }, postgresql: { containerName: 'youeye-postgres' },
  } },
};
// The restore's checks before the removal pass (tests/app-restore-keeps-app.spec.ts covers them).
const passingPreflight = { assertRestoreGate: async () => {}, assertManifestRestorable: async () => {},
  archivedNativeRuntimes: async () => ({}) };
function loadModule(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  if (file === 'backup/app-restore.ts') mocks = { './storage-connected': { assertStorageConnected: async () => {} }, './app-restore-preflight': passingPreflight,
    '@/lib/apps/unfinished-removal': { restoreUnfinished: async () => false }, ...systemParts, ...mocks };
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, console, ...globals, require(name: string) {
    if (name in mocks) return mocks[name];
    // The UI registrations cache keeps nothing between loads here: every pass reads afresh.
    if (name === './ui-registrations-cache') return { forgetUIRegistrations() {} };
    if (name.startsWith('node:') || ['path', 'crypto'].includes(name)) return require(name);
    return new Proxy({}, { get: (_target, property) => {
      if (property === '__esModule') return true;
      return () => { throw Error(`Unexpected effect: ${name}.${String(property)}`); };
    } });
  } });
  return exports;
}
// The restored app had no connections (an app with connections is covered by tests/restore-connections.spec.ts).
const noConnections = { approvedConnectionsOf: async () => [], withoutDisconnected: async (list: unknown[]) => list,
  readBackupConnections: () => [],
  mergeConnections: (...lists: unknown[][]) => lists.flat(), restoreAppConnections: async () => [] };
const binding = { appId: 'canvas-test', name: 'app-canvas-test',
  installationId: '20000000-0000-4000-8000-000000000001',
  ownerId: '10000000-0000-4000-8000-000000000001' };
function runtime(response: unknown) {
  let reads = 0;
  const loadedModule = loadModule('admission/runtime-ownership.ts', {
    '@/lib/incus/server': { incusRequest: async () => { reads++; return response; } },
    '../../../../shared/admission': { isUuid: (s: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s) },
  });
  return { verify: loadedModule.verifyRuntimeOwnership, reads: () => reads };
}
test('restore replacement accepts positive absence, while ordinary cleanup refuses it', async () => {
  const f = runtime({ type: 'error', error_code: 404 });
  await assert.rejects(f.verify(binding), /missing or mismatched/);
  await f.verify(binding, true);
  assert.equal(f.reads(), 2);
});
test('restore replacement rejects unavailable, mismatched and foreign runtime identity', async () => {
  for (const response of [
    { type: 'error', error_code: 503 },
    { type: 'sync', metadata: { name: 'foreign', config: {} } },
    { type: 'sync', metadata: { name: binding.name, config: {} } },
    { type: 'sync', metadata: { name: binding.name, config: {
      'user.youeye.app_id': binding.appId, 'user.youeye.installation_id': binding.installationId,
      'user.youeye.data_owner_id': '10000000-0000-4000-8000-000000000002',
    } } },
  ]) await assert.rejects(runtime(response).verify(binding, true));
  const f = runtime({ type: 'error', error_code: 404 });
  await assert.rejects(f.verify({ ...binding, ownerId: 'invalid' }, true), /Invalid runtime ownership/);
  assert.equal(f.reads(), 0);
});
test('existing exact-owned runtime still verifies during restore replacement', async () => {
  await runtime({ type: 'sync', metadata: { name: binding.name, config: {
    'user.youeye.app_id': binding.appId, 'user.youeye.installation_id': binding.installationId,
    'user.youeye.data_owner_id': binding.ownerId,
  } } }).verify(binding, true);
});

for (const databaseMode of ['none', 'own', 'shared']) test(`restore teardown respects ${databaseMode} database ownership`, async () => {
  let metadata: any = { appId: binding.appId, containers: [], databaseMode,
    ...(databaseMode === 'shared' ? { databaseName: 'fixture_db', databaseUser: 'fixture_role', sharedDatabaseCreated: true } : {}) };
  let lease: unknown = {};
  const sql: string[][] = [];
  const pass = async (_id: unknown, action: () => unknown) => action();
  const loadedModule = loadModule('market/uninstaller.ts', {
    '../incus/server': { execCommand: async (_container: string, args: string[]) => {
      sql.push(args); return { exitCode: 0, stdout: '0' }; } },
    '../infrastructure/oci-deployer': { containerExists: async () => false },
    '../caddy/client': { getRoutes: async () => [] },
    './metadata': { readInstallMetadata: async () => metadata, saveInstallMetadata: async () => {},
      removeInstallMetadata: async () => { metadata = null; } },
    './installed-apps': { removeInstalledApp: async () => {}, getInstalledApp: async () => null },
    './reconciler': { isAppRegisteredWithUI: async () => false, keptDataRefusal: async () => null },
    '../incus/app-network': { withAppNetworkOperationLock: async (_id: string, _op: string, fn: () => unknown) => fn(),
      recordRemovalMode: async () => {},
      withRemovalRequest: async (_appId: string, work: () => unknown) => work(),
      removeSystemProxyDevices: async () => {}, removeCaddyFromAppNetwork: async () => {},
      deleteAppNetwork: async () => { lease = null; }, getAppNetworkLease: async () => lease },
    './storage': { deleteAppStorage: async () => {}, verifyAppStorageRemoval: async () => true },
    './update-admission': { withAppInventory: async (fn: () => unknown) => fn(), withAppLifecycle: pass },
    './install-tracker': { describeErrorChainForLog: (error: unknown) => String(error) },
    '../apps/service-credential-bridge': { revokeAppCredential: async () => {} },
    '@/lib/admission/retained-data': { cleanupAdoptedRetainedCopies: async () => false },
    '@/lib/admission/lifecycle': { verifyAdmissionCleanup: async (_meta: unknown, keep: boolean, restore: boolean) => {
      assert.equal(keep, false); assert.equal(restore, true); } },
    '../bridges/manager': { getBridgesForApp: async () => [], unwireAppConnections: async () => [] },
    '../incus/container-ip': { getContainerIP: async () => '192.0.2.1' },
    '@/lib/infrastructure/secrets': { deleteAllAppSecrets: async () => {}, readAppSecret: async () => null },
    './caddy-ca': { removeCaddyTrustBundle: async () => {} },
    './instance-ownership': { deleteOwnedInstance: async () => 'absent' },
    fs: { readFileSync: () => { throw Error('No fixture token file'); } },
  }, { process: { env: { UI_BRIDGE_TOKEN: 'fixture-only' } }, fetch: async () => ({ ok: true, status: 200 }) });
  // Delete-data drops the shared database this installation created, decided from install.json.
  const result = await loadedModule.uninstallApp(binding.appId, { keepData: false, preserveAdmission: true });
  assert.equal(result.success, true);
  assert.equal(result.verification.databaseDropped, databaseMode === 'shared' ? true : null);
  assert.equal(sql.length, databaseMode === 'shared' ? 5 : 0);
  if (databaseMode === 'shared') assert.ok(sql.some(args => args.includes('DROP DATABASE IF EXISTS "fixture_db" WITH (FORCE)')));
});

for (const currentMode of ['none', 'own', 'shared']) test(`historical restore removes only current ${currentMode} database resources`, async () => {
  const seen: Array<Record<string, unknown>> = [];
  const loadedModule = loadModule('backup/app-restore.ts', {
    'fs/promises': { mkdir: async () => {}, rm: async () => {}, readFile: async (file: string) => {
      if (file.endsWith('backup-meta.json')) return JSON.stringify({ schema: 'youeye.backup.app-meta.v1', appId: binding.appId });
      if (file.endsWith('install.json')) return JSON.stringify({ appId: binding.appId });
      if (file.endsWith('admission.json') || file.endsWith('connections.json')) return '{}';
      if (file.endsWith('manifest.json')) return JSON.stringify({ database: { mode: currentMode === 'shared' ? 'none' : 'shared' } });
      throw Error('Unexpected file');
    } },
    fs: { existsSync: (file: string) => !file.endsWith('.sql') },
    '@/lib/spine/client': { spineClient: { restoreArchive: async () => {} } },
    '@/lib/market/metadata': { readInstallMetadata: async () => ({ appId: binding.appId, databaseMode: currentMode }) },
    '@/lib/market/uninstaller': { uninstallApp: async (_app: string, options: Record<string, unknown>) => {
      seen.push(options); throw Error('Fixture stops before destructive effects');
    } },
    './workspace': { BACKUP_STAGING_ROOT: '/fixture-only' },
    '@/lib/market/storage': { listStorageLocations: async () => [{ id: 'default' }] },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({}), assessBackupCompatibility: () => ({ compatible: true }) },
    '@/lib/market/update-admission': { withAppInventory: async (fn: () => unknown) => fn(),
      withAppLifecycle: async (_id: string, fn: () => unknown) => fn() },
    './app-restore-intent': { readAppRestoreIntent: () => ({}) },
    '@/lib/admission/store': { getAdmissionPolicy: async () => ({}) },
    './app-restore-ai': { readNotedAIChoice: async () => null, noteAIChoice: async () => {}, planRestoredAI: async () => ({ keep: [], archive: [] }) },
    '@/lib/market/app-reach': { restoredReachOf: () => undefined },
    '@/lib/market/household-folders': { assertHouseholdFoldersFit: async () => {}, keptHouseholdFolders: () => undefined, keptWholeSpaces: () => undefined },
    '@/lib/market/remote-access': { keptRemoteAccessOf: () => null },
    '@/lib/admission/backup': { validateAppAdmissionRestore: async () => ({ policy: {} }) },
    './app-connections': noConnections,
    // The backed-up registration's frozen source is compiled; the fixture supplies the model.
    '@/lib/market/frozen-manifest': { appFromFrozenRegistration: (registration: Record<string, unknown>) =>
      ({ ...registration, metadata: { id: binding.appId, name: binding.appId }, containers: [], secrets: [] }) },
  });
  await assert.rejects(loadedModule.restoreApp({ appId: binding.appId, archivePath: '/fixture-only.tar.enc', passphrase: 'fixture-only' }, () => {}, false), /Fixture stops/);
  // The current install.json (not the archive) decides what delete-data removes.
  assert.equal(seen.length, 1);
  assert.equal(seen[0].keepData, false);
  assert.equal('dropSharedDatabase' in seen[0], false);
  // The app comes back: each person's key for it stays (an app backup does not carry the vault).
  assert.equal(seen[0].keepVault, true);
});

for (const variant of ['no-manifest', 'digest-mismatch']) test(`restore refuses a backup with ${variant === 'no-manifest' ? 'no installed manifest' : 'a manifest that does not match its install record'}`, async () => {
  const uninstalled: unknown[] = [];
  const loadedModule = loadModule('backup/app-restore.ts', {
    'fs/promises': { mkdir: async () => {}, rm: async () => {}, readFile: async (file: string) => {
      if (file.endsWith('backup-meta.json')) return JSON.stringify({ schema: 'youeye.backup.app-meta.v1', appId: binding.appId });
      if (file.endsWith('install.json')) return JSON.stringify({ appId: binding.appId, manifestDigest: 'sha256:recorded' });
      if (file.endsWith('admission.json') || file.endsWith('connections.json')) return '{}';
      if (file.endsWith('manifest.json')) return JSON.stringify({});
      throw Error('Unexpected file');
    } },
    fs: { existsSync: (file: string) => !file.endsWith('.sql') && !(variant === 'no-manifest' && file.endsWith('manifest.json')) },
    '@/lib/spine/client': { spineClient: { restoreArchive: async () => {} } },
    '@/lib/market/metadata': { readInstallMetadata: async () => ({ appId: binding.appId, databaseMode: 'none' }) },
    '@/lib/market/uninstaller': { uninstallApp: async (...args: unknown[]) => { uninstalled.push(args); } },
    './workspace': { BACKUP_STAGING_ROOT: '/fixture-only' },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({}), assessBackupCompatibility: () => ({ compatible: true }) },
    '@/lib/market/update-admission': { withAppInventory: async (fn: () => unknown) => fn(),
      withAppLifecycle: async (_id: string, fn: () => unknown) => fn() },
    './app-restore-intent': { readAppRestoreIntent: () => ({}) },
    '@/lib/admission/store': { getAdmissionPolicy: async () => ({}) },
    './app-restore-ai': { readNotedAIChoice: async () => null, noteAIChoice: async () => {}, planRestoredAI: async () => ({ keep: [], archive: [] }) },
    '@/lib/market/app-reach': { restoredReachOf: () => undefined },
    '@/lib/market/household-folders': { assertHouseholdFoldersFit: async () => {}, keptHouseholdFolders: () => undefined, keptWholeSpaces: () => undefined },
    '@/lib/market/remote-access': { keptRemoteAccessOf: () => null },
    '@/lib/admission/backup': { validateAppAdmissionRestore: async () => ({ policy: {} }) },
    './app-connections': noConnections,
    '@/lib/market/frozen-manifest': { appFromFrozenRegistration: () =>
      ({ metadata: { id: binding.appId, name: binding.appId }, containers: [], secrets: [], frozen: { digest: 'sha256:other' } }) },
  });
  await assert.rejects(loadedModule.restoreApp({ appId: binding.appId, archivePath: '/fixture-only.tar.enc', passphrase: 'fixture-only' }, () => {}, false),
    variant === 'no-manifest' ? /no installed app manifest/ : /does not match the backed-up install record/);
  assert.deepEqual(uninstalled, [], 'the current app is left alone');
});

for (const installRecordLeft of [false, true]) test(`a restore whose reinstall fails ${installRecordLeft
  ? 'keeps what an unfinished install rollback still maps' : 'removes the secrets and database it put in place'}`, async () => {
  const effects: string[] = [];
  let installRan = false;
  const forbidden = async () => { throw Error('Unexpected effect'); };
  const loadedModule = loadModule('backup/app-restore.ts', {
    'fs/promises': { mkdir: async () => {}, rm: async () => {}, readFile: async (file: string) => {
      if (file.endsWith('backup-meta.json')) return JSON.stringify({ schema: 'youeye.backup.app-meta.v1', appId: binding.appId });
      if (file.endsWith('install.json')) return JSON.stringify({ appId: binding.appId, databaseName: 'fixture_db', databaseUser: 'fixture_role' });
      if (file.endsWith('admission.json') || file.endsWith('connections.json')) return '{}';
      if (file.endsWith('manifest.json')) return JSON.stringify({ database: { mode: 'shared' } });
      if (file.endsWith('-shared.sql')) return 'fixture dump';
      throw Error('Unexpected file');
    } },
    // The archive holds a shared-database dump and no own-database dump.
    fs: { existsSync: (file: string) => !file.endsWith('-own.sql') },
    '@/lib/spine/client': { spineClient: {
      restoreArchive: async () => {},
      prepareIncusRecovery: async () => ({ status: 'prepared', volumes: [], runtimes: [] }),
      applyBackupVolumes: async () => { effects.push('apply-volumes'); },
    } },
    // The app is not installed when the restore starts; afterwards the variant decides.
    '@/lib/market/metadata': {
      readInstallMetadata: async () => installRan && installRecordLeft ? { appId: binding.appId, lifecycleState: 'installing' } : null,
      removeInstallMetadata: async () => { effects.push('remove-app-directory'); },
      removeInstallMetadataRecord: async () => {},
    },
    '@/lib/market/uninstaller': { uninstallApp: forbidden },
    '@/lib/market/storage': { listStorageLocations: async () => [{ id: 'default' }], deleteCreatedRecoveryStorage: forbidden },
    '@/lib/infrastructure/secrets': { appSecretNameFromFile: () => 'db_password', readAppSecret: async () => 'fixture-only',
      writeAppSecret: forbidden },
    './manifest-values': { resolveSharedDatabasePasswordFile: () => 'secrets/db_password' },
    './postgres': {
      replacePlatformAppDatabase: async (options: { database: string }) => { effects.push(`create-database:${options.database}`); },
      dropPlatformAppDatabase: async (options: { database: string; user: string }) => {
        effects.push(`drop-database:${options.database}/${options.user}`);
      },
    },
    '@/lib/market/install-tracker': { startTracking: () => ({ signal: undefined }), finishTracking: () => {}, trackEvent: () => {},
      sanitiseInstallEvent: (event: unknown) => event, logOperationFailure: () => {} },
    '@/lib/apps/service-credential-bridge': { prepareRestoredAppCredential: async () => {} },
    // Like the installer after its own rollback: containers, route and network are gone, the restored data stays.
    '@/lib/market/engine': { installApp: async () => { installRan = true; throw Error('App installation failed (installer stage failed)'); } },
    './workspace': { BACKUP_STAGING_ROOT: '/fixture-only' },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({}), assessBackupCompatibility: () => ({ compatible: true }) },
    '@/lib/market/update-admission': { withAppInventory: async (fn: () => unknown) => fn(),
      withAppLifecycle: async (_id: string, fn: () => unknown) => fn() },
    './app-restore-intent': { readAppRestoreIntent: () => ({ desiredState: 'running' }) },
    '@/lib/admission/store': { getAdmissionPolicy: async () => ({}) },
    './app-restore-ai': { readNotedAIChoice: async () => null, noteAIChoice: async () => {}, planRestoredAI: async () => ({ keep: [], archive: [] }) },
    '@/lib/market/app-reach': { restoredReachOf: () => undefined },
    '@/lib/market/household-folders': { assertHouseholdFoldersFit: async () => {}, keptHouseholdFolders: () => undefined, keptWholeSpaces: () => undefined },
    '@/lib/market/remote-access': { keptRemoteAccessOf: () => null },
    '@/lib/admission/backup': { validateAppAdmissionRestore: async () => ({ policy: {} }) },
    './app-connections': noConnections,
    '@/lib/market/frozen-manifest': { appFromFrozenRegistration: (registration: Record<string, unknown>) =>
      ({ ...registration, metadata: { id: binding.appId, name: binding.appId }, containers: [], secrets: [] }) },
  });
  await assert.rejects(loadedModule.restoreApp({ appId: binding.appId, archivePath: '/fixture-only.tar.enc', passphrase: 'fixture-only' }, () => {}, false),
    /installer stage failed/);
  // With no install the archive's secrets and database belong to nothing, and an install would refuse the app
  // ("retained data without an active install"). The data itself is still in the archive.
  assert.deepEqual(effects, installRecordLeft
    ? ['apply-volumes', 'create-database:fixture_db']
    : ['apply-volumes', 'create-database:fixture_db', 'drop-database:fixture_db/fixture_role', 'remove-app-directory']);
});

function cleanupVerifier(response: unknown) {
  const f = runtime(response);
  const lifecycle = loadModule('admission/lifecycle.ts', {
    './store': { getAdmissionPolicy: async () => ({ installationId: binding.installationId }) },
    '@/lib/identity/store': { identitySql: (value: string) => `'${value}'`, ensureIdentitySchema: async () => {},
      identityRows: async () => [{ resource_id: `runtime:${binding.name}`, owner_id: binding.ownerId, state: 'active', declaration: {} }] },
    '@/lib/identity/internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './runtime-ownership': { verifyRuntimeOwnership: f.verify },
    './retained-runtime': { runtimeExists: async () => false },
    '@/lib/market/storage': { verifyAppStorageOwnership: async () => {} },
  });
  return (metadata: Record<string, unknown>) => lifecycle.verifyAdmissionCleanup({
    appId: binding.appId, installationId: binding.installationId,
    containers: [{ name: 'main', containerName: binding.name }], storageVolumes: [], ...metadata,
  }, false);
}
test('retrying a delete-data uninstall accepts containers the first attempt already deleted', async () => {
  const absent = { type: 'error', error_code: 404 };
  await cleanupVerifier(absent)({ cleanupPending: true });
  // A first uninstall still needs the runtime it is about to delete.
  await assert.rejects(cleanupVerifier(absent)({}), /missing or mismatched/);
  // Only an exact 404 counts as absent; a present runtime still needs this installation's tags.
  await assert.rejects(cleanupVerifier({ type: 'error', error_code: 503 })({ cleanupPending: true }), /missing or mismatched/);
  await assert.rejects(cleanupVerifier({ type: 'sync', metadata: { name: binding.name, config: {} } })({ cleanupPending: true }),
    /unknown or foreign/);
});

// An app archive written before shared folders left app backups lists `ye-shared-media` (qBittorrent's /data), on
// `archivePool`; `live` is where the box has the folder now.
class FixtureSpineAPIError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}
function sharedArchiveRestore({ prepared, live = [{ pool: 'default' }], archivePool = 'default', prepareError }: {
  prepared: Array<{ pool: string; name: string; created?: boolean }>; live?: Array<{ pool: string }>; archivePool?: string;
  prepareError?: Error;
}) {
  const effects: string[] = [];
  const events: string[] = [];
  const prepares: unknown[][] = [];
  const loadedModule = loadModule('backup/app-restore.ts', {
    'fs/promises': { mkdir: async () => {}, rm: async () => {}, readFile: async (file: string) => {
      if (file.endsWith('backup-meta.json')) return JSON.stringify({ schema: 'youeye.backup.app-meta.v1', appId: 'qbittorrent' });
      if (file.endsWith('install.json')) return JSON.stringify({ appId: 'qbittorrent', storageVolumes: [
        { pool: 'default', name: 'ye-app-qbittorrent-config', logicalName: 'config' },
        { pool: archivePool, name: 'ye-shared-media', logicalName: 'media', sharedGroup: 'media' },
        { pool: archivePool, name: 'ye-shared-media', logicalName: 'media', sharedGroup: 'media', containerName: 'app-qbittorrent-2' },
      ] });
      if (file.endsWith('admission.json') || file.endsWith('connections.json')) return '{}';
      if (file.endsWith('manifest.json')) return JSON.stringify({});
      throw Error('Unexpected file');
    } },
    fs: { existsSync: (file: string) => !file.endsWith('.sql') },
    '@/lib/spine/client': { SpineAPIError: FixtureSpineAPIError, spineClient: {
      restoreArchive: async () => {},
      prepareIncusRecovery: async (...args: unknown[]) => {
        prepares.push(args);
        if (prepareError) throw prepareError;
        return { status: 'prepared', volumes: prepared, runtimes: [] };
      },
      applyBackupVolumes: async () => { effects.push('apply-volumes'); },
    } },
    '@/lib/market/metadata': { readInstallMetadata: async () => null, removeInstallMetadata: async () => {},
      removeInstallMetadataRecord: async () => {} },
    '@/lib/market/uninstaller': { uninstallApp: async () => { throw Error('Unexpected effect'); } },
    '@/lib/market/storage': { listStorageLocations: async () => [{ id: 'default' }, { id: 'tank' }],
      listSharedFolderVolumes: async () => live.map(({ pool }) => ({ group: 'media', pool, name: 'ye-shared-media', usedBy: [], sizeBytes: 1 })),
      deleteCreatedRecoveryStorage: async (_appId: string, refs: Array<{ name: string }>) => {
        effects.push(`delete-created:${refs.map(ref => ref.name).join(',')}`);
      } },
    '@/lib/market/install-tracker': { startTracking: () => ({ signal: undefined }), finishTracking: () => {}, trackEvent: () => {},
      sanitiseInstallEvent: (event: unknown) => event, logOperationFailure: () => {} },
    '@/lib/apps/service-credential-bridge': { prepareRestoredAppCredential: async () => {} },
    '@/lib/market/engine': { installApp: async () => { effects.push('install'); throw Error('fixture stops after the install starts'); } },
    './workspace': { BACKUP_STAGING_ROOT: '/fixture-only' },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({}), assessBackupCompatibility: () => ({ compatible: true }) },
    '@/lib/market/update-admission': { withAppInventory: async (fn: () => unknown) => fn(),
      withAppLifecycle: async (_id: string, fn: () => unknown) => fn() },
    './app-restore-intent': { readAppRestoreIntent: () => ({ desiredState: 'running' }) },
    '@/lib/admission/store': { getAdmissionPolicy: async () => ({}) },
    './app-restore-ai': { readNotedAIChoice: async () => null, noteAIChoice: async () => {}, planRestoredAI: async () => ({ keep: [], archive: [] }) },
    '@/lib/market/app-reach': { restoredReachOf: () => undefined },
    '@/lib/market/household-folders': { assertHouseholdFoldersFit: async () => {}, keptHouseholdFolders: () => undefined, keptWholeSpaces: () => undefined },
    '@/lib/market/remote-access': { keptRemoteAccessOf: () => null },
    '@/lib/admission/backup': { validateAppAdmissionRestore: async () => ({ policy: {} }) },
    './app-connections': noConnections,
    '@/lib/market/frozen-manifest': { appFromFrozenRegistration: () =>
      ({ metadata: { id: 'qbittorrent', name: 'qBittorrent' }, containers: [], secrets: [] }) },
  });
  const run = loadedModule.restoreApp({ appId: 'qbittorrent', archivePath: '/fixture-only.tar.enc', passphrase: 'fixture-only' },
    (event: { message: string }) => { events.push(event.message); }, false);
  return { run, effects, events, prepares };
}

test('an app restore leaves the box\'s shared folder alone: Spine skips it where it is, and is told to leave it elsewhere', async () => {
  const here = sharedArchiveRestore({ prepared: [{ pool: 'default', name: 'ye-app-qbittorrent-config', created: true }] });
  await assert.rejects(here.run, /fixture stops/);
  assert.equal(JSON.stringify(here.prepares[0].slice(1)), JSON.stringify([{}, []]), 'Spine imports only what is not there');
  assert.ok(here.events.includes('The shared folder media is not restored with qbittorrent; pick it under Shared folders to restore it'),
    here.events.join('\n'));
  assert.deepEqual(here.effects.slice(0, 2), ['apply-volumes', 'install']);

  const elsewhere = sharedArchiveRestore({ prepared: [{ pool: 'default', name: 'ye-app-qbittorrent-config', created: true }], archivePool: 'tank' });
  await assert.rejects(elsewhere.run, /fixture stops/);
  assert.equal(JSON.stringify(elsewhere.prepares[0].slice(1)), JSON.stringify([{}, [{ pool: 'tank', name: 'ye-shared-media' }]]),
    'a second copy on another storage location is left out (once)');
});

test('an app restore onto a box that lost the shared folder brings the folder back from the app\'s archive', async () => {
  const f = sharedArchiveRestore({ prepared: [{ pool: 'default', name: 'ye-shared-media', created: true }], live: [] });
  await assert.rejects(f.run, /fixture stops/);
  assert.equal(JSON.stringify(f.prepares[0].slice(1)), JSON.stringify([{}, []]));
  assert.ok(f.events.includes('The shared folder media is not on this box, so it comes back from the backup of qbittorrent'), f.events.join('\n'));
  assert.deepEqual(f.effects.slice(0, 2), ['apply-volumes', 'install']);
});

test('an older Spine that refuses the exclusion, or imports what was excluded, stops the restore before any volume is applied', async () => {
  const refused = sharedArchiveRestore({ prepared: [], archivePool: 'tank',
    prepareError: new FixtureSpineAPIError('invalid Incus recovery request', 400) });
  await assert.rejects(refused.run, /cannot leave the shared folder ye-shared-media out of the restore of qbittorrent; restore refused/);
  assert.deepEqual(refused.effects, []);

  const imported = sharedArchiveRestore({ archivePool: 'tank', prepared: [
    { pool: 'default', name: 'ye-app-qbittorrent-config', created: true },
    { pool: 'tank', name: 'ye-shared-media', created: true },
  ] });
  await assert.rejects(imported.run, /would restore a shared folder/);
  assert.deepEqual(imported.effects, ['delete-created:ye-app-qbittorrent-config,ye-shared-media']);
});
