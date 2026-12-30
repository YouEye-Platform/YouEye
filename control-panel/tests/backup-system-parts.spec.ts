import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';

const SYSTEM_IMAGES = {
  caddy: { containerName: 'youeye-caddy' },
  pihole: { containerName: 'youeye-pihole' },
  postgresql: { containerName: 'youeye-postgres' },
};

/** core-backup.ts over fakes that log, in order, what reaches PostgreSQL, Caddy, Pi-hole and Spine. */
function coreBackup(staging: string, freeBytes = 2 ** 40) {
  const events: string[] = [];
  const mocks: Record<string, unknown> = {
    '@/lib/spine/client': { spineClient: {
      getConfig: async () => ({}),
      startBackup: async () => { events.push('spine-volume-copy'); return { backup_id: 'b1' }; },
      getBackupStatus: async () => ({ backup_id: 'b1', status: 'completed', archive_path: '/x', archive_size: 1 }),
    } },
    '@/lib/incus/server': { execShell: async (container: string) => {
      events.push(`read ${container}`);
      return { exitCode: 0, stdout: '[dns]\n', stderr: '' };
    } },
    '@/lib/infrastructure/system-container-lock': systemContainerLock,
    '@/lib/infrastructure/system-images': { SYSTEM_IMAGES },
    '@/lib/pointer/paired-backup': { withPairedPointerBackup: (work: () => unknown) => work() },
    '@/lib/market/update-admission': {
      withAppInventory: (work: () => unknown) => work(),
      withAppLifecycles: (_apps: string[], work: () => unknown) => work(),
    },
    '@/lib/market/metadata': { listInstalledApps: async () => [] },
    '@/lib/apps/service-credential-store': { appServiceCredentials: { projection: async () => ({}) } },
    '@/lib/caddy/client': {
      getConfig: async () => { events.push('read youeye-caddy'); return {}; },
      getRoutes: async () => [],
    },
    './leftovers': { withRestoreCopiesHint: async (reason: string) => reason },
    './workspace': { BACKUP_STAGING_ROOT: staging, runningContainers: async (names: string[]) => names,
      volumeMappings: () => [] },
    './postgres': {
      dumpPostgresDatabase: async ({ database }: { database: string }) => { events.push(`dump ${database}`); return ''; },
      platformDatabaseExists: async () => true,
      platformDatabasesBytes: async () => 1024,
      PLATFORM_DATABASES: ['youeye_ui'], REQUIRED_PLATFORM_DATABASES: ['youeye_ui'],
      PLATFORM_POSTGRES_ADMIN: 'youeye', PLATFORM_POSTGRES_CONTAINER: 'youeye-postgres',
    },
    '@/lib/spine/free-space': { stagingFreeBytes: async () => freeBytes },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({}) },
    './retained-apps': { stageRetainedApps: async () => ({ paths: [], runtimes: [], volumes: [] }) },
    './admission': { runWithBackupAdmission: (work: () => unknown, gate: (w: () => unknown) => unknown) => gate(work) },
    './market-state': { stageMarketState: async () => [], stageFileAppStore: async () => false },
    './vault-backup': { stageVault: async () => 0 },
  };
  const node = (name: string) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const real = require(name);
    return { ...real, default: real };
  };
  const source = loadSource('lib/backup/core-backup.ts', name => mocks[name] ?? node(name), {
    setTimeout: (done: () => void) => setImmediate(done),
  });
  return { events, source, backup: () => source.backupCore({ targetPath: '/backup', passphrase: 'p' }, () => undefined) };
}

/** Holds `container` the way a System update's rebuild does, until the returned `finish` is called. */
function rebuild(container: string, events: string[]) {
  let finish!: () => void;
  const running = systemContainerLock.withSystemContainerLock(container, async () => {
    events.push(`rebuild ${container}`);
    await new Promise<void>(done => { finish = done; });
    events.push(`rebuilt ${container}`);
  });
  return { running, finish: async () => { finish(); await running; } };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

for (const container of ['youeye-postgres', 'youeye-caddy', 'youeye-pihole']) {
  test(`a core backup that starts while ${container} is rebuilt waits for the rebuild, then reads it`, async () => {
    const staging = mkdtempSync(path.join(tmpdir(), 'core-backup-'));
    try {
      const world = coreBackup(staging);
      const night = rebuild(container, world.events);
      await settle();
      const backup = world.backup();
      await new Promise(resolve => setTimeout(resolve, 300));
      const during = [...world.events];
      await night.finish();
      await backup;
      assert.deepEqual(during, [`rebuild ${container}`], 'nothing is dumped, read or copied during the rebuild');
      assert.deepEqual(world.events, [`rebuild ${container}`, `rebuilt ${container}`, 'dump youeye_ui',
        'read youeye-caddy', 'read youeye-pihole', 'spine-volume-copy']);
      for (const name of Object.values(SYSTEM_IMAGES)) {
        assert.equal(systemContainerLock.systemContainerBusy(name.containerName), false);
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });
}

test('a rebuild asked for during a core backup waits until Spine has copied the volumes', async () => {
  const staging = mkdtempSync(path.join(tmpdir(), 'core-backup-'));
  try {
    const world = coreBackup(staging);
    const backup = world.backup();
    await settle();
    for (const name of Object.values(SYSTEM_IMAGES)) {
      assert.equal(systemContainerLock.systemContainerBusy(name.containerName), true, `${name.containerName} is held`);
    }
    const night = systemContainerLock.withSystemContainerLock('youeye-postgres', () => { world.events.push('rebuild youeye-postgres'); });
    await backup;
    await night;
    assert.deepEqual(world.events, ['dump youeye_ui', 'read youeye-caddy', 'read youeye-pihole', 'spine-volume-copy',
      'rebuild youeye-postgres']);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test('the containers are taken in one order, so two holders of several never wait on each other', async () => {
  const order: string[] = [];
  const a = systemContainerLock.withSystemContainerLocks(['youeye-postgres', 'youeye-caddy'], async () => { order.push('a'); await settle(); });
  const b = systemContainerLock.withSystemContainerLocks(['youeye-caddy', 'youeye-postgres', 'youeye-caddy'], () => { order.push('b'); });
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(systemContainerLock.systemContainerBusy('youeye-caddy'), false);
  assert.equal(systemContainerLock.systemContainerBusy('youeye-postgres'), false);
});

test('a full restore holds the three containers it rewrites; its check holds none (server-restore-in-place.spec.ts)', () => {
  const restore = readFileSync(path.join(process.cwd(), 'src/lib/backup/full-restore.ts'), 'utf8');
  assert.match(restore, /config\.checkOnly \? restore\(\)\s*: withSystemContainerLocks\(Object\.values\(SYSTEM_IMAGES\)\.map\(image => image\.containerName\), restore\)/);
});

test('within one operation the containers it holds are taken again at once; another operation waits, or is refused', async () => {
  const order: string[] = [];
  let finish!: () => void;
  const outer = systemContainerLock.withSystemContainerLocks(['youeye-caddy', 'youeye-pihole', 'youeye-postgres'], async () => {
    // A full restore's app restore backs the app up first: it holds PostgreSQL again and goes on.
    await systemContainerLock.withSystemContainerLock('youeye-postgres', () => { order.push('inner'); });
    await new Promise<void>(done => { finish = done; });
    order.push('outer');
  });
  await settle();
  assert.deepEqual(order, ['inner']);
  const other = systemContainerLock.withSystemContainerLock('youeye-postgres', () => { order.push('other'); });
  await assert.rejects(systemContainerLock.withSystemContainerLock('youeye-postgres', () => { order.push('night'); }, { wait: false }),
    { name: 'SystemContainerBusyError', code: 'system-container-busy' });
  await settle();
  assert.deepEqual(order, ['inner'], 'another operation waits for the holder');
  finish();
  await Promise.all([outer, other]);
  assert.deepEqual(order, ['inner', 'outer', 'other']);
  // Free again: one that would not wait takes it.
  assert.equal(await systemContainerLock.withSystemContainerLock('youeye-postgres', () => 'night', { wait: false }), 'night');
});

test('an app backup dumps its database from the platform PostgreSQL while it holds it', () => {
  const backup = readFileSync(path.join(process.cwd(), 'src/lib/backup/app-backup.ts'), 'utf8');
  assert.match(backup, /const dump = await withSystemContainerLock\(PLATFORM_POSTGRES_CONTAINER, \(\) => dumpPostgresDatabase\(\{/);
});

test('the night does not wait for a container a backup or a restore holds: it is busy, and asks again on its next tick', () => {
  const update = readFileSync(path.join(process.cwd(), 'src/lib/apps/system-container-update.ts'), 'utf8');
  assert.match(update, /allowDatabaseUpdate: true,\s*\}, onEvent, false\);/);
  const updater = readFileSync(path.join(process.cwd(), 'src/lib/infrastructure/system-updater.ts'), 'utf8');
  assert.match(updater, /withSystemContainerLock\(containerName, update, \{ wait: options\.waitForContainer !== false \}\)/);
});

test('work an operation left running after its hold ended waits like anyone else', async () => {
  let escaped!: () => Promise<string>;
  await systemContainerLock.withSystemContainerLock('youeye-postgres', () => {
    // A timer or a promise made inside the hold keeps its context after the release.
    escaped = () => systemContainerLock.withSystemContainerLock('youeye-postgres', () => 'escaped', { wait: false });
  });
  let finish!: () => void;
  const next = systemContainerLock.withSystemContainerLock('youeye-postgres', () => new Promise<void>(done => { finish = done; }));
  await settle();
  await assert.rejects(escaped(), { code: 'system-container-busy' }, 'it does not slip in beside the next holder');
  finish();
  await next;
  assert.equal(await escaped(), 'escaped');
});

test('a core backup needs room on Data, outside the system reserve, for its dumps twice and a margin', async () => {
  const staging = mkdtempSync(path.join(tmpdir(), 'core-backup-space-'));
  try {
    const { coreBackupSpaceShortfall } = coreBackup(staging).source;
    const GIB = 1024 ** 3;
    const asked: string[] = [];
    const free = (bytes: number) => async (folder: string) => { asked.push(folder); return bytes; };
    assert.equal(await coreBackupSpaceShortfall('/stage', async () => GIB, free(3 * GIB)), null);
    assert.deepEqual(asked, ['/stage']);
    assert.match(await coreBackupSpaceShortfall('/stage', async () => GIB, free(3 * GIB - 1)) ?? '',
      /not enough free space on Data for a backup \(needs about 3\.0 GB, 2\.9 GB free\)/);
    // A full disk: only the reserve is left, which this never counts.
    assert.match(await coreBackupSpaceShortfall('/stage', async () => 80 * 1024 ** 2, free(0)) ?? '', /needs about 1\.2 GB, 0\.0 GB free/);
    // Sizes that can't be read count as none.
    assert.equal(await coreBackupSpaceShortfall('/stage', async () => { throw new Error('psql'); }, free(GIB)), null);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test('a core backup on a full disk is refused before anything is dumped, its staging removed', async () => {
  const staging = mkdtempSync(path.join(tmpdir(), 'core-backup-full-'));
  try {
    const { events, backup } = coreBackup(staging, 0);
    await assert.rejects(backup(), /not enough free space on Data for a backup/);
    assert.deepEqual(events.filter(event => event.startsWith('dump') || event.startsWith('spine')), []);
    assert.deepEqual(readdirSync(path.join(staging, 'create')), []);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});
