import assert from 'node:assert/strict';
import test from 'node:test';
import { ownDatabaseApp } from './fixtures/update-provider-app';
import { fakePostgres, type EngineScript } from './fixtures/fake-postgres';
import {
  DATABASE_MOVE_STAGES, DATABASE_MOVE_STAGING_DEVICE, databaseMoveReserveBytes, databaseMoveStagingVolume,
  contentScript, emptyScript, majorOf, missingExtensions, moveDifferences, moveIdentifier, movePath, onDatabaseVolume,
  parseContent, parseImage, parseInspection, restoreScript, type DatabaseMoveStage,
} from '../src/lib/market/update-database-move';
import * as imageVolumes from '../src/lib/incus/oci-image-volumes';
import { ociImageMetadata } from './fixtures/update-provider-harness';

const preflight = (code: string) => (error: any) => error?.name === 'AppUpdatePreflightError' && error.code === code;
const DB = 'app-fixture-postgres';
const VOLUME = 'ye-fixture-postgres-data';

/**
 * The own-database app, updating to a version whose database sidecar runs PostgreSQL 18 and declares
 * `engine_upgrade: dump-restore`; its restore point is taken (every container stopped, copies and snapshots).
 */
async function movingApp(engineOptions: Parameters<typeof fakePostgres>[1] = {}) {
  let engine!: ReturnType<typeof fakePostgres>;
  const f = ownDatabaseApp({ stubs: (incus) => {
    engine = fakePostgres(incus, engineOptions);
    return {
      '@/lib/incus/server': { incusRequest: incus.incusRequest, execShell: engine.execShell },
      '@/lib/infrastructure/oci-network-files': { replaceSymlinkedNetworkFiles: async () => {} },
      // The new image declares `VOLUME /var/lib/postgresql`, as PostgreSQL 18's does.
      '@/lib/incus/oci-image-volumes': { ...imageVolumes,
        applyImageVolumeDevices: (name: string, image: string, deps: Parameters<typeof imageVolumes.applyImageVolumeDevices>[2]) =>
          imageVolumes.applyImageVolumeDevices(name, image, { ...deps!, read: async () => ['/var/lib/postgresql'] }) },
      './platform-env': { platformVariables: async () => ({}), withPlatformVariables: (env: Record<string, string>) => env },
      './update-configuration': {
        updateEnvironment: (_old: unknown, declared: Record<string, string>, installed: Record<string, string> = {}) =>
          ({ ...installed, ...declared }),
        resolveUpdateTemplate: (value: string) => value,
      },
      './config-writer': { writeAllConfigFiles: async () => {} },
    };
  } });
  const target = structuredClone(f.plan.manifest) as any;
  target.version = '2.0.0';
  target.database.engineUpgrade = 'dump-restore';
  target.containers[3].image = 'postgres:18-vector';
  target.containers[3].environment = { POSTGRES_USER: 'postgres', PGDATA: '/var/lib/postgresql/data' };
  target.configFiles = [];
  (f.plan as any).databaseMove = { container: DB, spec: 'postgres', pool: 'default', volume: VOLUME,
    dataPath: '/var/lib/postgresql/data', adminUser: 'postgres', reservedBytes: databaseMoveReserveBytes(1 << 30) };
  await f.prepare();
  // The engine's data volume, mounted below the new image's `VOLUME /var/lib/postgresql`.
  const db = f.incus.instances.get(DB)!;
  db.devices.pgdata = { type: 'disk', pool: 'default', source: VOLUME, path: '/var/lib/postgresql/data' };
  db.expanded_devices = structuredClone(db.devices);
  f.record.phase = 'applying';
  f.events.length = 0;
  // Each stage is one step of the apply phase, recorded before it runs (transaction.mutate).
  const stage = async (name: DatabaseMoveStage) => {
    const step = { id: `database-move-${name}`, phase: 'applying', state: 'intent' };
    f.record.steps.push(step);
    const result = await f.provider.moveOwnDatabase(f.record, name, { image: 'postgres:18-vector',
      local: { fingerprint: 'pg18-fingerprint', reference: 'postgres:18-vector' }, target, context: {},
      // The new image's own variables; Incus's rebuild keeps the old image's.
      imageEnv: { PATH: '/usr/bin:/usr/lib/postgresql/18/bin', PG_MAJOR: '18', PGDATA: '/var/lib/postgresql/18/docker' } });
    step.state = 'completed';
    return result;
  };
  const staging = databaseMoveStagingVolume(VOLUME, f.record.id);
  return { ...f, engine, target, stage, staging };
}

/** Roll the update back as the transaction does (also after a restart), then finish it. */
async function rollBack(f: Awaited<ReturnType<typeof movingApp>>) {
  f.record.phase = 'recovering';
  await f.provider.restore(f.record);
  await f.provider.verifyRestored(f.record);
  f.record.rollbackVerifiedAt = 'now';
  await f.provider.reopen(f.record);
  f.record.steps.push({ id: 'reopen-compatible-app', phase: 'cleanup', state: 'completed' });
  f.record.phase = 'cleanup';
  await f.provider.cleanup(f.record);
}

/** The old engine is back: its own image, its own files, no staging volume, every container running. */
function assertRolledBack(f: Awaited<ReturnType<typeof movingApp>>, what: string) {
  const db = f.incus.instances.get(DB)!;
  assert.equal(db.config['volatile.base_image'], `image-${DB}`, what);
  assert.equal(db.config['image.id'], `image-${DB}`, what);
  assert.equal(db.devices[DATABASE_MOVE_STAGING_DEVICE], undefined, what);
  assert.equal(db.devices['image-volume-var-lib-postgresql'], undefined, what);
  assert.equal(f.incus.volumes.get(VOLUME)!.data, 'rows-1', what);
  assert.equal(f.incus.volumes.has(f.staging), false, what);
  for (const name of f.containers) assert.equal(f.incus.instances.get(name)!.status, 'Running', `${what}: ${name}`);
}

test('the move dumps the old engine, initialises the new image on the emptied volume and loads it with every row', async () => {
  const f = await movingApp();
  const majors = [];
  for (const stage of DATABASE_MOVE_STAGES) majors.push(await f.stage(stage));
  assert.deepEqual(majors.at(-1), { from: 14, to: 18 });
  assert.deepEqual(f.engine.scripts, [
    'inspect', 'content', 'content', // the old engine: its version, databases, extensions and row counts
    'dump', 'image', 'empty', 'ready', 'initialized', 'initialized', 'drop', 'restore',
    'analyze', 'inspect', 'content', 'content',
  ]);
  // The staging volume belongs to this update, and is mounted only while the database moves.
  const rebuild = f.events.findIndex(e => e.startsWith(`rebuild:${DB}>`));
  assert.ok(rebuild > 0 && f.events.indexOf(`create-volume:${f.staging}`) < rebuild);
  assert.equal(f.events.filter(e => e.startsWith('rebuild:')).length, 1);
  assert.deepEqual(f.engine.dropped, ['fixture']);
  const staging = f.incus.volumes.get(f.staging)!;
  assert.equal(staging.config['user.youeye.kind'], 'app-update-staging');
  assert.equal(staging.config['user.youeye.update_operation'], f.record.id);
  const db = f.incus.instances.get(DB)!;
  assert.equal(db.devices[DATABASE_MOVE_STAGING_DEVICE], undefined);
  assert.equal(db.config['image.id'], `rebuilt-${DB}`);
  // The new image's `VOLUME /var/lib/postgresql` sits above the data volume: an empty tmpfs of its own there, so
  // Incus's tmpfs for it does not cover the volume.
  assert.deepEqual(db.devices['image-volume-var-lib-postgresql'], { type: 'disk', source: 'tmpfs:', path: '/var/lib/postgresql' });
  // The new version's environment, its own entrypoint back, stopped for the app's first start.
  assert.equal(db.config['environment.PGDATA'], '/var/lib/postgresql/data', 'the manifest\'s PGDATA, not the image\'s');
  assert.equal(db.config['environment.PATH'], '/usr/bin:/usr/lib/postgresql/18/bin');
  assert.equal(db.config['environment.PG_MAJOR'], '18');
  assert.equal(db.config['oci.entrypoint'], undefined);
  assert.equal(db.status, 'Stopped');
  assert.equal(f.incus.volumes.get(VOLUME)!.data, 'pg18:rows-1');
  // Nothing else of the app ran while its database moved.
  assert.ok(f.events.filter(e => e.startsWith('start:')).every(e => e === `start:${DB}`));
  const state = JSON.parse(f.payloads.get('database-move')!.toString());
  assert.equal(state.fromVersion, 140019);
  assert.equal(state.toVersion, 180001);
  assert.deepEqual(state.rows, { 'fixture|public.albums': 1, 'fixture|public.assets': 20 });

  // Committed: the cleanup deletes the dump with the update's other restore points.
  f.record.commit = { receipt: 'committed' };
  f.record.phase = 'cleanup';
  await f.provider.cleanup(f.record);
  assert.equal(f.incus.volumes.has(f.staging), false);
  assert.ok(f.events.includes(`delete-volume:${f.staging}`));
});

test('the moved database stops as its image says (a CHECKPOINT, then SIGINT, with its whole time), not with Incus\'s one-second stop', async () => {
  const f = await movingApp();
  for (const stage of DATABASE_MOVE_STAGES.slice(0, -1)) await f.stage(stage);
  // The new engine as Incus runs it: an OCI image whose entrypoint runs under LXC's init, `STOPSIGNAL SIGINT`.
  const image = 'd4'.repeat(32);
  const db = f.incus.instances.get(DB)!;
  Object.assign(db.config, { 'volatile.container.oci': 'true', 'image.type': 'oci', 'volatile.base_image': image });
  f.incus.imageMetadata.set(image, ociImageMetadata('SIGINT'));
  f.events.length = 0;
  await f.stage('verify');
  assert.equal(db.status, 'Stopped');
  assert.deepEqual(f.events.filter(e => e.includes(DB)), [`app-stop:${DB}:INT:120`]);
});

test('a config write that Incus answers "busy" right after a stop is asked again, and the move goes on', async () => {
  // Seen live: the idle runtime of the image check stopped, and the next stage's config write met that stop's lock.
  const f = await movingApp();
  for (const stage of ['inspect', 'dump', 'check'] as const) await f.stage(stage);
  // Right after the rebuild, before anything runs in it: the new image's PATH, never its PGDATA (the manifest's).
  assert.equal(f.incus.instances.get(DB)!.config['environment.PATH'], '/usr/bin:/usr/lib/postgresql/18/bin');
  assert.notEqual(f.incus.instances.get(DB)!.config['environment.PGDATA'], '/var/lib/postgresql/18/docker');
  let busy = 1;
  f.incus.faults.busy = (name) => name === DB && busy-- > 0;
  for (const stage of DATABASE_MOVE_STAGES.slice(3)) await f.stage(stage);
  assert.equal(f.events.filter(e => e === `busy:${DB}`).length, 1);
  assert.equal(f.incus.volumes.get(VOLUME)!.data, 'pg18:rows-1');
});

test('a failure at any stage of the move rolls the update back to the old engine and its files', async () => {
  const failing: EngineScript[] = ['inspect', 'content', 'dump', 'image', 'empty', 'initialized', 'drop', 'restore', 'analyze'];
  for (const script of failing) {
    const f = await movingApp({ faults: new Set([script]) });
    let failed: Error | undefined;
    for (const stage of DATABASE_MOVE_STAGES) {
      try { await f.stage(stage); } catch (error) { failed = error as Error; break; }
    }
    assert.match(String(failed?.message), new RegExp(`exit 1\\): ERROR:  simulated ${script} failure`), script);
    await rollBack(f);
    assertRolledBack(f, script);
  }
});

test('a Control Panel restart after any stage of the move rolls the update back', async () => {
  for (let done = 0; done <= DATABASE_MOVE_STAGES.length; done++) {
    const f = await movingApp();
    for (const stage of DATABASE_MOVE_STAGES.slice(0, done)) await f.stage(stage);
    // The update never resumes a move: recovery restores the runtime copy and the volume snapshots.
    await rollBack(f);
    assertRolledBack(f, `after ${done} stages`);
  }
});

test('a database extension the new image lacks is refused before anything is emptied', async () => {
  const f = await movingApp({ imageExtensions: ['plpgsql', 'vector'] });
  await f.stage('inspect');
  await f.stage('dump');
  await assert.rejects(f.stage('check'), (error: any) => preflight('database-extension-missing')(error)
    && /uses the extension vchord, which the new version's PostgreSQL 18 does not have/.test(error.message));
  assert.ok(!f.engine.scripts.includes('empty'));
  assert.equal(f.incus.volumes.get(VOLUME)!.data, 'rows-1');
  await rollBack(f);
  assertRolledBack(f, 'missing extension');
});

test('a new image with an older PostgreSQL is refused before anything is emptied', async () => {
  const f = await movingApp({ newVersion: 130016 });
  await f.stage('inspect');
  await f.stage('dump');
  await assert.rejects(f.stage('check'), preflight('database-engine-downgrade'));
  assert.ok(!f.engine.scripts.includes('empty'));
  assert.equal(f.incus.volumes.get(VOLUME)!.data, 'rows-1');
});

test('the move refuses what it cannot finish safely', async () => {
  // A new engine that keeps its files outside the data volume (PGDATA unset in an image that moved it).
  const elsewhere = await movingApp({ directory: '/var/lib/postgresql/18/docker' });
  for (const stage of ['inspect', 'dump', 'check', 'empty'] as const) await elsewhere.stage(stage);
  await assert.rejects(elsewhere.stage('initialize'), /must set PGDATA to \/var\/lib\/postgresql\/data/);
  await rollBack(elsewhere);
  assertRolledBack(elsewhere, 'PGDATA');

  // A folder in the data volume is on it: Immich's image initialises an empty PGDATA in `$PGDATA/<major>`.
  const folder = await movingApp({ directory: '/var/lib/postgresql/data/18' });
  for (const stage of DATABASE_MOVE_STAGES) await folder.stage(stage);
  assert.ok(onDatabaseVolume('/var/lib/postgresql/data/18/', '/var/lib/postgresql/data'));
  assert.ok(!onDatabaseVolume('/var/lib/postgresql/data2', '/var/lib/postgresql/data'));
  assert.ok(!onDatabaseVolume('/var/lib/postgresql/data/../18', '/var/lib/postgresql/data'));

  // A row lost on the way.
  const lost = await movingApp({ restoredRows: { 'public.assets': 19, 'public.albums': 1 } });
  for (const stage of DATABASE_MOVE_STAGES.slice(0, -1)) await lost.stage(stage);
  await assert.rejects(lost.stage('verify'), /differs from the old one: table fixture public.assets has 19 rows, not 20/);
  await rollBack(lost);
  assertRolledBack(lost, 'row count');

  // An administrator that is no superuser, and a stage out of order.
  const plain = await movingApp({ superuser: false });
  await assert.rejects(plain.stage('inspect'), /is not a superuser/);
  const early = await movingApp();
  await assert.rejects(early.stage('dump'), /stage dump out of order/);
});

test('the preflight reads where the database keeps its files and reserves the dump and the new files', async () => {
  const f = ownDatabaseApp();
  f.incus.volumes.get(VOLUME)!.usage = 10 * 1024 ** 3;
  const target = structuredClone(f.plan.manifest) as any;
  target.database.engineUpgrade = 'dump-restore';
  target.containers[3].image = 'postgres:18-vector';
  const instance = f.plan.instances.find(i => i.name === DB)!;
  instance.config['environment.POSTGRES_USER'] = 'fixture';
  target.containers[3].environment = { POSTGRES_USER: '${app.id}' };
  assert.deepEqual(await f.planDatabaseMove(f.plan.metadata, target, f.plan.instances), {
    container: DB, spec: 'postgres', pool: 'default', volume: VOLUME, dataPath: '/var/lib/postgresql/data',
    adminUser: 'fixture', reservedBytes: databaseMoveReserveBytes(10 * 1024 ** 3),
  });
  // A new superuser, PGDATA moved off the data volume, or PGDATA on no volume of the database's own: refused.
  target.containers[3].environment = { POSTGRES_USER: 'postgres' };
  await assert.rejects(f.planDatabaseMove(f.plan.metadata, target, f.plan.instances), preflight('database-move-unsupported'));
  target.containers[3].environment = { POSTGRES_USER: 'fixture', PGDATA: '/var/lib/postgresql/18/docker' };
  await assert.rejects(f.planDatabaseMove(f.plan.metadata, target, f.plan.instances), preflight('database-move-unsupported'));
  delete target.containers[3].environment.PGDATA;
  instance.config['environment.PGDATA'] = '/var/lib/postgresql/data/pgdata';
  await assert.rejects(f.planDatabaseMove(f.plan.metadata, target, f.plan.instances),
    (error: any) => preflight('database-move-unsupported')(error) && /PGDATA \(\/var\/lib\/postgresql\/data\/pgdata\)/.test(error.message));
});

test('the move scripts and what they print', () => {
  assert.equal(majorOf(140019), 14);
  assert.equal(majorOf(180001), 18);
  assert.deepEqual(parseImage('postgres|postgres (PostgreSQL) 18.1 (Debian 18.1-1.pgdg13+2)\nextension|vector\nextension|vchord\n'),
    { major: 18, version: 'postgres (PostgreSQL) 18.1 (Debian 18.1-1.pgdg13+2)', extensions: ['vchord', 'vector'] });
  assert.throws(() => parseInspection('version|90624\nsuperuser|t\nbytes|1\n'), /before 10/);
  assert.deepEqual(parseContent('extension|vector\nrows|public.a|b|3\n', 'app'),
    { extensions: ['vector'], rows: { 'app|public.a|b': 3 } });
  // The row counts are statements generated by one query and run by a second psql from its input: each one ends
  // with `;`, or psql reads them as one statement (a syntax error at the second SELECT, found on a box).
  assert.match(contentScript('immich', 'immich'), /format\('SELECT %L \|\| count\(\*\) FROM %I\.%I;'/);
  assert.deepEqual(missingExtensions({ a: ['plpgsql', 'vector', 'vchord'], b: ['plpgsql'] }, ['vector']), ['vchord']);
  assert.deepEqual(moveDifferences(
    { schema: 'youeye.app-database-move.v1', databases: ['a'], extensions: { a: ['vector'] }, rows: { 'a|public.t': 2, 'a|public.u': 1 } },
    { databases: ['a'], extensions: { a: [] }, rows: { 'a|public.t': 1, 'a|public.v': 0 } }),
  ['extension vector is missing in a', 'table a public.t has 1 rows, not 2', 'table a public.u is missing', 'table a public.v is new']);
  // The staging volume's name: the data volume's and the update's, within Incus's 63 characters.
  assert.equal(databaseMoveStagingVolume('ye-immich-pgdata', '12345678-1234-4234-8234-123456789abc'), 'ye-immich-pgdata-move-123456781234');
  assert.ok(databaseMoveStagingVolume('x'.repeat(80), '12345678-1234').length <= 63);
  assert.equal(databaseMoveReserveBytes(1000 * 1024 * 1024), Math.ceil(1200 * 1024 * 1024) + 64 * 1024 * 1024 + 1000 * 1024 * 1024);
  assert.throws(() => moveIdentifier('bad"name', 'administrator'), /can't be moved automatically/);
  assert.throws(() => movePath('/var/lib/../etc'), /Unsupported/);
  assert.throws(() => emptyScript('/'), /Refusing/);
  assert.throws(() => restoreScript('postgres', { sha256: 'not-a-digest' }), /digest is invalid/);
  // Only the bootstrap superuser's CREATE ROLE line is left out of the dump.
  assert.match(restoreScript('immich', { sha256: 'a'.repeat(64) }), /grep -v -x -e 'CREATE ROLE immich;' -e 'CREATE ROLE "immich";'/);
});
