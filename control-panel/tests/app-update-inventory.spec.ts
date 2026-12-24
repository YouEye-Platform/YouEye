import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addedSharedFolders, AppUpdatePreflightError, householdMountChanges, planAppUpdateInventory, type UpdateInventoryObservations,
} from '../src/lib/market/update-inventory';
import { reserveDatabaseMove } from '../src/lib/market/update-database-move';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';

function fixture() {
  const metadata = {
    appId: 'fixture', lifecycleState: 'active', databaseMode: 'shared',
    databaseName: 'fixture', databaseUser: 'fixture',
    containers: [{ name: 'main', containerName: 'app-fixture', type: 'oci' }],
    storageVolumes: [
      { appId: 'fixture', pool: 'default', name: 'ye-fixture-data', logicalName: 'data',
        containerName: 'app-fixture', containerPath: '/data', type: 'data', readOnly: true, backup: true },
      { appId: 'fixture', pool: 'default', name: 'ye-fixture-data', logicalName: 'config',
        containerName: 'app-fixture', containerPath: '/config', type: 'config', readOnly: false,
        backup: true, attachmentOnly: true, sourcePath: 'config' },
    ],
  } as InstallMetadata;
  const old = {
    metadata: { id: 'fixture' }, database: { mode: 'shared', name: '${app.id}', user: '${app.id}' },
    containers: [{ name: 'main', type: 'oci', volumes: [
      { name: 'data', type: 'data', container: '/data', read_only: true },
      { name: 'config', type: 'config', container: '/config', read_only: false,
        sourceVolume: 'data', sourcePath: 'config' },
    ] }],
  } as AppManifest;
  const target = structuredClone(old);
  const observations: UpdateInventoryObservations = {
    containers: [{ name: 'app-fixture', ownerAppId: 'fixture', state: 'Stopped', rootPool: 'default',
      oldRuntimeAvailable: true, restoreSupported: true,
      volumes: [{ pool: 'default', name: 'ye-fixture-data', readOnly: false }] }],
    volumes: [{ pool: 'default', name: 'ye-fixture-data', ownerAppId: 'fixture',
      contentType: 'filesystem', snapshotSupported: true, users: ['app-fixture'] }],
    databases: [{ engine: 'youeye-postgres', name: 'fixture', ownerAppId: 'fixture',
      ownerRole: 'fixture', logicalRestoreSupported: true, writers: ['app-fixture'] }],
    pools: [{ name: 'default', availableBytes: 1000, checkpointBytes: 500, cleanupReserveBytes: 100 }],
  };
  return { metadata, old, target, observations };
}

function rejected(f: ReturnType<typeof fixture>, code: string) {
  assert.throws(() => planAppUpdateInventory(f.metadata, f.old, f.target, f.observations),
    (error: unknown) => error instanceof AppUpdatePreflightError && error.code === code);
}

test('backing volume aliases deduplicate without discarding a writable subpath or original stopped state', () => {
  const f = fixture();
  const result = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.equal(result.resources.filter(r => r.kind === 'volume').length, 1);
  assert.equal(result.resources.find(r => r.kind === 'volume')?.mutable, true);
  // No reservation is shared with another app's update: a stuck update never blocks other apps.
  assert.deepEqual(result.resources.filter(r => r.kind === 'capacity'), []);
  assert.deepEqual(result.originalRunning, { 'app-fixture': false });
  assert.deepEqual(result.databases, [
    { mode: 'shared', engine: 'youeye-postgres', name: 'fixture', ownerRole: 'fixture' },
  ]);
});

test('unknown live attachments, missing attachments and foreign volume ownership fail before effects', () => {
  let f = fixture();
  f.observations.containers[0].volumes.push({ pool: 'default', name: 'foreign-data', readOnly: false });
  rejected(f, 'unknown-mutable-volume');
  f = fixture();
  f.observations.containers[0].volumes = [];
  rejected(f, 'missing-volume-attachment');
  f = fixture();
  f.observations.volumes[0].ownerAppId = 'other';
  rejected(f, 'foreign-volume');
});

test('writable sharing and unidentified writers refuse the finite v1 boundary', () => {
  let f = fixture();
  f.observations.volumes[0].users.push('app-other');
  rejected(f, 'unsupported-shared-resource');
  f = fixture();
  f.observations.databases[0].writers.push('unknown-client');
  rejected(f, 'unsupported-shared-resource');
});

test('a writable shared folder is updated in place: no checkpoint, reservation or budget, definition unchanged', () => {
  const f = fixture();
  f.metadata.storageVolumes!.forEach(v => { v.sharedGroup = 'media'; });
  for (const manifest of [f.old, f.target]) {
    manifest.containers[0].volumes.forEach(v => { v.storageGroup = 'media'; });
  }
  f.observations.volumes[0].sharedGroup = 'media';
  // Other apps write the same media library (sonarr, radarr, qbittorrent).
  f.observations.volumes[0].users.push('app-radarr', 'app-qbittorrent');
  const result = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(result.sharedFolders, ['media']);
  assert.equal(result.resources.some(r => r.kind === 'volume'), false, 'never a recovery or reservation resource');
  assert.deepEqual(result.volumes, []);
  f.target.containers[0].volumes[0].container = '/media';
  rejected(f, 'unsupported-storage-topology-change');
});

test('read-only shared folders are not rewound either, and changed definitions refuse', () => {
  const f = fixture();
  f.metadata.storageVolumes!.forEach(v => { v.readOnly = true; v.sharedGroup = 'media'; });
  for (const m of [f.old, f.target]) {
    m.containers[0].volumes.forEach(v => { v.read_only = true; v.storageGroup = 'media'; });
  }
  f.observations.containers[0].volumes[0].readOnly = true;
  f.observations.volumes[0].sharedGroup = 'media';
  f.observations.volumes[0].users.push('app-other');
  const result = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(result.sharedFolders, ['media']);
  assert.equal(result.resources.some(r => r.kind === 'volume'), false);
  f.target.containers[0].volumes[0].container = '/changed';
  rejected(f, 'unsupported-storage-topology-change');
});

/** The fixture with a second container, `worker` (no volumes of its own). */
function withSidecar(f: ReturnType<typeof fixture>) {
  f.metadata.containers.push({ name: 'worker', containerName: 'app-fixture-worker', type: 'oci' } as InstallMetadata['containers'][number]);
  for (const manifest of [f.old, f.target]) {
    manifest.containers.unshift({ name: 'worker', type: 'oci', volumes: [] } as unknown as AppManifest['containers'][number]);
  }
  f.observations.containers.push({ name: 'app-fixture-worker', ownerAppId: 'fixture', state: 'Stopped', rootPool: 'default',
    oldRuntimeAvailable: true, restoreSupported: true, volumes: [] });
  return f;
}
const sharedVolume = (group: string, container: string) =>
  ({ name: group, type: 'media', container, read_only: false, storageGroup: group }) as AppManifest['containers'][number]['volumes'][number];

test('an update may add a shared folder to main or to a sidecar; nothing of it is checkpointed', () => {
  const f = withSidecar(fixture());
  // `shared:` compiles first, before the app's own data.
  f.target.containers.find(c => c.name === 'main')!.volumes.unshift(sharedVolume('media', '/media'));
  f.target.containers.find(c => c.name === 'worker')!.volumes.unshift(sharedVolume('media', '/books'), sharedVolume('downloads', '/incoming'));
  const result = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(result.addedSharedFolders, [
    { container: 'main', group: 'media', containerPath: '/media' },
    { container: 'worker', group: 'media', containerPath: '/books' },
    { container: 'worker', group: 'downloads', containerPath: '/incoming' },
  ]);
  // The recovery set is the old one: the added folders are household storage, never rewound.
  const plain = planAppUpdateInventory(f.metadata, f.old, f.old, f.observations);
  assert.deepEqual(result.resources, plain.resources);
  assert.deepEqual(result.sharedFolders, []);
  assert.deepEqual(plain.addedSharedFolders, []);
});

test('a folder main already mounts may be added to a sidecar; the same folder moved on main is still refused', () => {
  const f = withSidecar(fixture());
  f.metadata.storageVolumes!.push({ appId: 'fixture', pool: 'default', name: 'ye-shared-media', logicalName: 'media',
    containerName: 'app-fixture', containerPath: '/media', type: 'media', sharedGroup: 'media', readOnly: false, backup: true });
  for (const manifest of [f.old, f.target]) manifest.containers.find(c => c.name === 'main')!.volumes.unshift(sharedVolume('media', '/media'));
  f.observations.containers[0].volumes.push({ pool: 'default', name: 'ye-shared-media', readOnly: false, containerPath: '/media' });
  f.observations.volumes.push({ pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', contentType: 'filesystem',
    snapshotSupported: true, users: ['app-fixture', 'app-chaptarr'] });
  f.target.containers.find(c => c.name === 'worker')!.volumes.push(sharedVolume('media', '/books'));
  const result = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(result.sharedFolders, ['media']);
  assert.deepEqual(result.addedSharedFolders, [{ container: 'worker', group: 'media', containerPath: '/books' }]);
  f.target.containers.find(c => c.name === 'main')!.volumes[0].container = '/library';
  rejected(f, 'unsupported-storage-topology-change');
});

test('with a shared folder added, any other storage change is still refused', () => {
  const added = (f: ReturnType<typeof fixture>) => { f.target.containers[0].volumes.unshift(sharedVolume('media', '/media')); return f; };
  // An app-owned volume changes (its path, its kind, read-only).
  let f = added(fixture());
  f.target.containers[0].volumes[1].container = '/data2';
  rejected(f, 'unsupported-storage-topology-change');
  f = added(fixture());
  f.target.containers[0].volumes[1].read_only = false;
  rejected(f, 'unsupported-storage-topology-change');
  // One is removed.
  f = added(fixture());
  f.target.containers[0].volumes.pop();
  rejected(f, 'unsupported-storage-topology-change');
  // A new app-owned volume (not a shared folder).
  f = fixture();
  f.target.containers[0].volumes.push({ name: 'cache2', type: 'data', container: '/cache2', read_only: false });
  rejected(f, 'unsupported-storage-topology-change');
  // An added shared folder that is not what `shared:` compiles to (read-only, another name).
  f = fixture();
  f.target.containers[0].volumes.unshift({ ...sharedVolume('media', '/media'), read_only: true });
  rejected(f, 'unsupported-storage-topology-change');
  f = fixture();
  f.target.containers[0].volumes.unshift({ ...sharedVolume('media', '/media'), name: 'library' });
  rejected(f, 'unsupported-storage-topology-change');
});

test('a shared folder named like one of the app\'s own folders is refused, and the refusal says why', () => {
  // `shared: { data: /household }` on an app with `data: [/data]`: the compiler names the group first, so the app's own
  // folder becomes data-2 (another volume): the update can't take it, and says it is the name.
  const f = fixture();
  f.target.containers[0].volumes[0].name = 'data-2';
  f.target.containers[0].volumes.unshift(sharedVolume('data', '/household'));
  assert.throws(() => planAppUpdateInventory(f.metadata, f.old, f.target, f.observations),
    (error: unknown) => error instanceof AppUpdatePreflightError && error.code === 'unsupported-storage-topology-change'
      && /adds the shared folder data to main, which keeps a folder of its own named data/.test(error.message));
});

test('an added shared folder at, above or inside a path the container already mounts is refused', () => {
  for (const path of ['/data', '/data/', '/data/media', '/config/books', '/']) {
    const f = fixture();
    f.target.containers[0].volumes.unshift(sharedVolume('media', path));
    assert.throws(() => planAppUpdateInventory(f.metadata, f.old, f.target, f.observations),
      (error: unknown) => error instanceof AppUpdatePreflightError && error.code === 'shared-folder-path-in-use'
        && /shared folder media at .* in main, where it already mounts \/(data|config)/.test(error.message), path);
  }
  // Two added folders at one path.
  const f = fixture();
  f.target.containers[0].volumes.unshift(sharedVolume('media', '/media'), sharedVolume('books', '/media/books'));
  rejected(f, 'shared-folder-path-in-use');
  // A path next to another one is fine.
  const ok = fixture();
  ok.target.containers[0].volumes.unshift(sharedVolume('media', '/data-media'));
  assert.equal(planAppUpdateInventory(ok.metadata, ok.old, ok.target, ok.observations).addedSharedFolders.length, 1);
});

test('platform database, foreign role, target identity change and unknown logical recovery are refused', () => {
  let f = fixture();
  for (const manifest of [f.old, f.target]) manifest.database!.name = 'youeye_ui';
  rejected(f, 'platform-database-excluded');
  f = fixture();
  f.observations.databases[0].ownerRole = 'other';
  rejected(f, 'foreign-or-unknown-database');
  f = fixture();
  f.target.database!.name = 'new_database';
  rejected(f, 'unsupported-database-topology-change');
  f = fixture();
  f.observations.databases[0].logicalRestoreSupported = false;
  rejected(f, 'database-recovery-unavailable');
});

test('missing pool, full capacity, unknown runtime and unavailable previous image refuse', () => {
  let f = fixture();
  f.observations.pools = [];
  rejected(f, 'insufficient-recovery-capacity');
  f = fixture();
  f.observations.pools[0].availableBytes = 599;
  rejected(f, 'insufficient-recovery-capacity');
  f = fixture();
  f.observations.containers[0].oldRuntimeAvailable = false;
  rejected(f, 'old-runtime-unavailable');
  f = fixture();
  f.observations.containers[0].state = 'Unknown' as 'Stopped';
  rejected(f, 'unknown-container-state');
});

function ownDatabaseFixture() {
  const f = fixture();
  f.metadata.databaseMode = 'own';
  delete f.metadata.databaseName;
  delete f.metadata.databaseUser;
  f.metadata.containers.push({ name: 'postgres', containerName: 'app-fixture-postgres',
    type: 'oci', role: 'database' });
  for (const manifest of [f.old, f.target]) {
    manifest.database = { mode: 'own', container: 'postgres', name: 'fixture', user: 'fixture' };
    manifest.containers.push({ name: 'postgres', type: 'oci',
      volumes: [{ name: 'data', container: '/var/lib/postgresql/data', type: 'data', read_only: false }] } as AppManifest['containers'][number]);
  }
  f.metadata.storageVolumes!.push({ appId: 'fixture', containerName: 'app-fixture-postgres',
    logicalName: 'data', name: 'ye-fixture-postgres-data', pool: 'default',
    containerPath: '/var/lib/postgresql/data', type: 'data', readOnly: false, backup: true });
  f.observations.containers.push({ name: 'app-fixture-postgres', ownerAppId: 'fixture',
    rootPool: 'default', state: 'Running', oldRuntimeAvailable: true, restoreSupported: true,
    volumes: [{ pool: 'default', name: 'ye-fixture-postgres-data', readOnly: false }] });
  f.observations.volumes.push({ pool: 'default', name: 'ye-fixture-postgres-data',
    ownerAppId: 'fixture', contentType: 'filesystem', snapshotSupported: true,
    users: ['app-fixture-postgres'] });
  // Nothing is asked of the database itself: no admin role, no catalog, no logical restore.
  f.observations.databases = [];
  return f;
}

test('an app-owned database is its engine container and mutable volumes: no database resource, no logical recovery', () => {
  const f = ownDatabaseFixture();
  const planned = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(planned.databases, []);
  assert.equal(planned.resources.some(r => r.kind === 'database'), false);
  assert.equal(planned.resources.find(r => r.kind === 'volume' && r.name === 'ye-fixture-postgres-data')!.mutable, true);
  assert.ok(planned.resources.some(r => r.kind === 'container' && r.name === 'app-fixture-postgres' && r.mutable));
  assert.equal(planned.originalRunning['app-fixture-postgres'], true);
  // The recovery declaration for backups is not needed for an update.
  assert.equal(f.old.backup, undefined);
});

test('an app-owned database must keep its files in its own declared storage and keep its declaration', () => {
  let f = ownDatabaseFixture();
  f.metadata.containers[1].role = 'sidecar';
  rejected(f, 'foreign-database-engine');

  f = ownDatabaseFixture();
  f.metadata.storageVolumes = f.metadata.storageVolumes!.filter(v => v.containerName !== 'app-fixture-postgres');
  for (const manifest of [f.old, f.target]) manifest.containers[1].volumes = [];
  f.observations.containers[1].volumes = [];
  f.observations.volumes.pop();
  rejected(f, 'own-database-storage-undeclared');

  // The engine's files mounted into another container of the app.
  f = ownDatabaseFixture();
  for (const manifest of [f.old, f.target]) {
    manifest.containers[0].volumes.push({ name: 'pgdata', container: '/pgdata', type: 'data', read_only: false,
      sourceContainer: 'postgres', sourceVolume: 'data' } as AppManifest['containers'][number]['volumes'][number]);
  }
  f.metadata.storageVolumes!.push({ appId: 'fixture', containerName: 'app-fixture', logicalName: 'pgdata',
    name: 'ye-fixture-postgres-data', pool: 'default', containerPath: '/pgdata', type: 'data', readOnly: false,
    backup: true });
  f.observations.containers[0].volumes.push({ pool: 'default', name: 'ye-fixture-postgres-data', readOnly: false });
  f.observations.volumes[1].users.push('app-fixture');
  rejected(f, 'unsupported-shared-resource');

  // A writer outside the app on the engine's volume.
  f = ownDatabaseFixture();
  f.observations.volumes[1].users.push('app-other');
  rejected(f, 'unsupported-shared-resource');

  f = ownDatabaseFixture();
  f.target.database = { mode: 'own', container: 'postgres', name: 'renamed', user: 'fixture' };
  rejected(f, 'unsupported-database-topology-change');
});

test('a root-only native runtime still requires recovery and cleanup capacity', () => {
  const f = fixture();
  f.metadata.storageVolumes = [];
  f.observations.containers[0].volumes = [];
  for (const manifest of [f.old, f.target]) {
    manifest.containers[0].type = 'lxd';
    manifest.containers[0].volumes = [];
  }
  f.metadata.containers[0].type = 'lxd';
  f.observations.pools[0].cleanupReserveBytes = 0;
  rejected(f, 'insufficient-recovery-capacity');
});

test('manifest storage cannot disappear from the install record while live inventory is empty', () => {
  const f = fixture();
  f.metadata.storageVolumes = [];
  f.observations.containers[0].volumes = [];
  f.observations.volumes = [];
  rejected(f, 'missing-declared-storage');
});

test('a sidecar mounting main\'s volume (from: main) is one volume on two of the app\'s containers', () => {
  const metadata = {
    appId: 'gramps', lifecycleState: 'active', databaseMode: 'none',
    containers: [{ name: 'worker', containerName: 'app-gramps-worker', type: 'oci' },
      { name: 'main', containerName: 'app-gramps-main', type: 'oci' }],
    storageVolumes: [
      { appId: 'gramps', pool: 'default', name: 'ye-gramps-main-gramps', logicalName: 'gramps',
        containerName: 'app-gramps-main', containerPath: '/root/.gramps', type: 'data', readOnly: false, backup: true },
      { appId: 'gramps', pool: 'default', name: 'ye-gramps-main-gramps', logicalName: 'gramps',
        containerName: 'app-gramps-worker', containerPath: '/root/.gramps', type: 'data', readOnly: false,
        backup: true, attachmentOnly: true },
    ],
  } as InstallMetadata;
  const old = {
    metadata: { id: 'gramps' }, database: { mode: 'none' },
    containers: [
      { name: 'worker', type: 'oci', volumes: [{ name: 'gramps', type: 'data', container: '/root/.gramps', read_only: false,
        sourceVolume: 'gramps', sourceContainer: 'main' }] },
      { name: 'main', type: 'oci', primary: true, volumes: [{ name: 'gramps', type: 'data', container: '/root/.gramps', read_only: false }] },
    ],
  } as unknown as AppManifest;
  const attached = { pool: 'default', name: 'ye-gramps-main-gramps', readOnly: false };
  const observations: UpdateInventoryObservations = {
    containers: ['app-gramps-worker', 'app-gramps-main'].map(name => ({ name, ownerAppId: 'gramps', state: 'Running' as const,
      rootPool: 'default', oldRuntimeAvailable: true, restoreSupported: true, volumes: [attached] })),
    volumes: [{ pool: 'default', name: 'ye-gramps-main-gramps', ownerAppId: 'gramps', contentType: 'filesystem',
      snapshotSupported: true, users: ['app-gramps-worker', 'app-gramps-main'] }],
    databases: [],
    pools: [{ name: 'default', availableBytes: 1000, checkpointBytes: 500, cleanupReserveBytes: 100 }],
  };
  const result = planAppUpdateInventory(metadata, old, structuredClone(old), observations);
  assert.deepEqual(result.resources.filter(r => r.kind === 'volume').map(r => r.name), ['ye-gramps-main-gramps']);
});

test("an own database's move reserves its dump in the pool, and the update is refused when the pool can't hold it", () => {
  const f = fixture();
  planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  // 1000 bytes free hold the 500-byte checkpoint and the 100-byte cleanup reserve, not 401 more for the move.
  reserveDatabaseMove(f.observations.pools, { pool: 'default', reservedBytes: 401 });
  assert.equal(f.observations.pools[0].checkpointBytes, 901);
  rejected(f, 'insufficient-recovery-capacity');
  assert.throws(() => reserveDatabaseMove(f.observations.pools, { pool: 'elsewhere', reservedBytes: 1 }),
    (error: unknown) => error instanceof AppUpdatePreflightError && error.code === 'unknown-recovery-capacity');
});

test('an update that adds a job passes the inventory: a job is no container of the app, its data is main\'s', () => {
  const f = fixture();
  const before = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  f.target.jobs = [{ name: 'migrate', image: 'docker.io/library/busybox@sha256:' + 'a'.repeat(64), environment: {},
    data: [{ path: '/srv', mainPath: '/data' }], when: ['update'], timeout: 600_000 }];
  const after = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(after.resources, before.resources);
  assert.deepEqual(after.originalRunning, before.originalRunning);
});

test('a native app\'s system container may become its OCI container (platform: native), never the other way', () => {
  const native = () => {
    const f = fixture();
    f.metadata.containers[0].type = 'lxd';
    f.old.containers[0].type = 'lxd';
    f.target.containers[0].type = 'oci';
    for (const manifest of [f.old, f.target]) manifest.integration = 'native';
    return f;
  };
  const f = native();
  const inventory = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.ok(inventory.resources.some((r) => r.kind === 'container' && r.name === 'app-fixture' && r.mutable));

  // Not for an app that is not native on both sides.
  const basic = native();
  basic.target.integration = 'basic';
  rejected(basic, 'unsupported-runtime-topology-change');
  // Not from an OCI container back to a system container.
  const back = native();
  back.metadata.containers[0].type = 'oci';
  back.old.containers[0].type = 'oci';
  back.target.containers[0].type = 'lxd';
  rejected(back, 'unsupported-runtime-topology-change');
  // The storage must stay as it was.
  const moved = native();
  moved.target.containers[0].volumes[0].container = '/elsewhere';
  rejected(moved, 'unsupported-storage-topology-change');
});

test('a download folder and its alias need neither snapshot nor reservation and can opt back in', () => {
  const f = fixture();
  f.metadata.storageVolumes!.forEach(v => { v.backup = false; });
  f.old.containers[0].volumes[0].backup = false;
  f.observations.volumes[0].snapshotSupported = false;
  const plan = planAppUpdateInventory(f.metadata, f.old, f.target, f.observations);
  assert.deepEqual(plan.volumes, []);
  assert.equal(plan.resources.some(r => r.kind === 'volume'), false);
  f.target.containers[0].volumes[0].type = 'cache';
  rejected(f, 'unsupported-storage-topology-change');
});

test('adding generated files through a previously excluded mount or alias needs a checkpoint first', () => {
  for (const path of ['/data/start.sh', '/config/start.sh']) {
    const f = fixture();
    f.metadata.storageVolumes![0].backup = false;
    f.old.containers[0].volumes[0].backup = false;
    f.target.configFiles = [{ container: 'main', path, template: 'exec v2', permission: '0755', directoryPermission: '0755' }];
    rejected(f, 'unprotected-config');
  }
});

test('expanded paths cannot move a generated script into a nested folder while turning its backups on', () => {
  const f = fixture();
  for (const manifest of [f.old, f.target]) {
    manifest.containers[0].volumes[0].container = '/data/fixture';
    manifest.containers[0].volumes[1].container = '/data';
  }
  f.metadata.storageVolumes![0].containerPath = '/data/fixture';
  f.metadata.storageVolumes![1].containerPath = '/data';
  f.metadata.storageVolumes![0].backup = false;
  f.old.containers[0].volumes[0].backup = false;
  // A separate, protected outer mount hides the nested destination until expansion.
  const outer = f.metadata.storageVolumes![1];
  Object.assign(outer, { name: 'ye-fixture-outer', attachmentOnly: false, sourcePath: undefined });
  for (const manifest of [f.old, f.target]) {
    const mount = manifest.containers[0].volumes[1];
    delete mount.sourceVolume;
    delete mount.sourcePath;
  }
  f.observations.containers[0].volumes[0].readOnly = true;
  f.observations.containers[0].volumes.push({ name: outer.name, pool: outer.pool, readOnly: false });
  f.observations.volumes.push({ ...f.observations.volumes[0], name: outer.name });
  for (const path of ['/data/${app.id}/start.sh', '/data/${ input.folder }/start.sh']) {
    f.target.configFiles = [{ container: 'main', path, template: 'exec v2', permission: '0755', directoryPermission: '0755' }];
    rejected(f, 'unprotected-config');
  }
});

// ── Household folders (docs/market.md "Household folders") ──

function household() {
  const f = fixture();
  const whole = { name: 'media', type: 'media', container: '/data', read_only: false, storageGroup: 'media' };
  const folder = (kind: string, container: string, readOnly = true, group = 'media') => ({ name: `folder-${kind}`, type: 'media', container,
    read_only: readOnly, householdFolder: kind, storageGroup: group, sourcePath: `${group}/${kind}` });
  const at = (manifest: AppManifest) => manifest.containers[0].volumes as unknown[];
  return { ...f, whole, folder, at };
}
const mounts = (f: ReturnType<typeof household>) => householdMountChanges(f.old, f.target);

test('a whole mount replaced by folders of that space inside its path: the whole one dropped, each folder added read-only', () => {
  const f = household();
  f.at(f.old).push(f.whole);
  f.at(f.target).push(f.folder('movies', '/data/media/movies'), f.folder('tv', '/data/media/tv'));
  assert.deepEqual(addedSharedFolders(f.old, f.target), []);
  assert.deepEqual(mounts(f), [{ container: 'main', drop: [{ group: 'media', containerPath: '/data' }], add: [
    { kind: 'movies', logicalName: 'folder-movies', group: 'media', sourcePath: 'media/movies', containerPath: '/data/media/movies', readOnly: true },
    { kind: 'tv', logicalName: 'folder-tv', group: 'media', sourcePath: 'media/tv', containerPath: '/data/media/tv', readOnly: true },
  ] }]);
});

test('a folder that becomes its whole space at the same path: the space added, the folder dropped, in the same container', () => {
  const f = household();
  f.at(f.old).push(f.folder('movies', '/films'));
  f.at(f.target).push({ ...f.whole, container: '/films' });
  assert.deepEqual(addedSharedFolders(f.old, f.target), [{ container: 'main', group: 'media', containerPath: '/films' }]);
  assert.deepEqual(mounts(f), [{ container: 'main', add: [], drop: [{ group: 'media', sourcePath: 'media/movies', containerPath: '/films' }] }]);
});

test('a whole mount dropped for folders outside its path, or for another space, is still a storage change that is refused', () => {
  for (const replacement of [['movies', '/films', 'media'], ['photos', '/data/photos', 'personal']] as const) {
    const f = household();
    f.at(f.old).push(f.whole);
    f.at(f.target).push(f.folder(replacement[0], replacement[1], true, replacement[2]));
    assert.throws(() => addedSharedFolders(f.old, f.target), (error: unknown) => error instanceof AppUpdatePreflightError
      && error.code === 'unsupported-storage-topology-change', replacement.join());
  }
});

test('folders added, dropped, or changed from read-only; an unchanged one is left; a moved place is refused', () => {
  const f = household();
  f.at(f.old).push(f.folder('movies', '/m'), f.folder('tv', '/t'), f.folder('music', '/music'));
  f.at(f.target).push(f.folder('movies', '/m', false), f.folder('music', '/music'), f.folder('books', '/b'));
  const [change] = mounts(f);
  assert.deepEqual(change.add.map((mount) => [mount.kind, mount.readOnly]), [['movies', false], ['books', true]]);
  assert.deepEqual(change.drop.map((mount) => mount.sourcePath), ['media/movies', 'media/tv']);
  assert.deepEqual(addedSharedFolders(f.old, f.target), []);
  const moved = household();
  moved.at(moved.old).push(moved.folder('movies', '/m'));
  moved.at(moved.target).push({ ...moved.folder('movies', '/m'), sourcePath: 'elsewhere' });
  assert.throws(() => mounts(moved), /moves the folder movies to another place/);
});
