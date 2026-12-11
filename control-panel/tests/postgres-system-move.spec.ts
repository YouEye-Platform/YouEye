import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PostgresSystemMove,
  POSTGRES_MOVE_DEVICE,
  POSTGRES_MOVE_BUDGET_MS,
  POSTGRES_MOVE_DEADLINE_MS,
  postgresMoveEstimateMs,
  startPostgresSystemMove,
  readPostgresMoveReceipt,
  savedInstance,
  type PostgresInstance,
  type PostgresMoveDeps,
} from '../src/lib/infrastructure/postgres-system-move';
import {
  openPostgresMove,
  postgresMoveDir,
  postgresMoveRecordPath,
  postgresPinForData,
  readPostgresMoveRecord,
} from '../src/lib/infrastructure/postgres-major';
import { cleanPostgresMoves, readPostgresSystemStatus } from '../src/lib/infrastructure/postgres-cleanup';


// The System update's move of the system database (17 → 18), over a fake Incus and a temporary Data folder: every
// failure after the first change is undone, and the record says what happened.

const PG17 = { major: 17, version: '17.12', image: 'docker.io/library/postgres@sha256:077a1443ef005d4b796aff69027438245e61d5eebc7901c1dd8cbad43b88438f' };
const PG18 = { major: 18, version: '18.7', image: 'docker.io/library/postgres@sha256:7cfc08c81cabfd5aa1c0d7673bbabb76e87ec891e799f33cfe3ebc40e1f9e00e' };
const FP = { 17: '1'.repeat(64), 18: '2'.repeat(64) } as Record<number, string>;
const REQUEST = 'update-20261203-1';

type Database = { extensions: string[]; rows: Record<string, number> };
type Failure = 'fetch' | 'dump' | 'rebuild' | 'start' | 'restore' | 'verify' | 'undo';

/** A box: youeye-postgres in a fake Incus, its files in a temporary folder, and what the move did, in order. */
function box(options: { major?: number | null; free?: number; bytes?: number; oldFolders?: string[]; slowRestore?: boolean; clients?: string[]; fail?: Failure; running?: boolean; identity?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pg-move-'));
  const data = join(root, 'data');
  mkdirSync(data, { mode: 0o700 });
  const major = options.major === undefined ? 17 : options.major;
  if (major !== null) writeFileSync(join(data, 'PG_VERSION'), `${major}\n`);
  for (const name of options.oldFolders ?? []) mkdirSync(join(root, name));
  const events: string[] = [];
  let clock = Date.parse('2026-12-03T10:00:00Z');
  let rebuilds = 0;
  const volume = { type: 'disk', source: '/var/lib/youeye/postgres/data', path: '/var/lib/postgresql/data', shift: 'true' };
  const instance: PostgresInstance & { status: string } = {
    status: options.running === false ? 'Stopped' : 'Running',
    config: { 'volatile.base_image': FP[17], 'volatile.uuid': 'u-1', 'environment.PG_MAJOR': '17', 'environment.PG_VERSION': '17.12',
      'environment.PATH': '/usr/local/bin:/usr/lib/postgresql/17/bin', 'environment.PGDATA': '/var/lib/postgresql/data',
      'environment.POSTGRES_USER': 'youeye', 'user.youeye.market.version': '17.12' },
    devices: { eth0: { type: 'nic', network: 'incusbr0', 'ipv4.address': '10.23.221.10' }, volume0: volume },
  };
  const original = JSON.parse(JSON.stringify(savedInstance(instance)));
  const engine = () => Number(Object.entries(FP).find(([, fp]) => fp === instance.config['volatile.base_image'])?.[0]);
  const filesMajor = () => existsSync(join(data, 'PG_VERSION')) ? Number(readFileSync(join(data, 'PG_VERSION'), 'utf8')) : null;
  const ready = () => instance.status === 'Running' && filesMajor() === engine() && !(options.fail === 'start' && engine() === 18);
  // The old engine's databases; the new one has what initdb makes until the restore.
  let databases: Record<string, Database> = {
    postgres: { extensions: ['plpgsql'], rows: {} },
    youeye_platform: { extensions: ['pgcrypto', 'plpgsql'], rows: { 'public.users': 3, 'public.settings': 12 } },
    youeye_ui: { extensions: ['plpgsql'], rows: { 'public.pages': 7 } },
    ...(options.identity ? { youeye_id: { extensions: ['plpgsql'], rows: { 'public.identity_users': 2 } } } : {}),
  };
  let dumped: Record<string, Database> | null = null;
  const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });

  const deps: PostgresMoveDeps = {
    root,
    now: () => new Date(clock),
    sleep: async ms => { clock += ms; },
    log: line => events.push(`log:${line}`),
    exec: async (_container, script) => {
      if (!ready()) return { exitCode: 2, stdout: '', stderr: 'psql: error: connection to server failed' };
      if (script.startsWith('pg_isready')) return ok();
      if (script.includes('pg_terminate_backend')) { events.push('close-connections'); return ok(); }
      if (script.includes('SHOW data_directory')) {
        return ok(['directory|/var/lib/postgresql/data', `version|${engine() === 18 ? '18.7' : '17.12'}`,
          ...Object.keys(databases).map(name => `database|${name}`), 'available|pgcrypto', 'available|plpgsql'].join('\n'));
      }
      if (script.includes('pg_database_size')) {
        return ok([`version|${engine() === 18 ? '18.7 (Debian)' : '17.12'}`, `bytes|${options.bytes ?? 40000000}`,
          ...Object.keys(databases).map(name => `database|${name}`), ...(options.clients ?? []).map(c => `client|${c}`)].join('\n'));
      }
      if (script.includes("'extension|'")) {
        const name = /-d (\S+)/.exec(script)![1].replace(/"/g, '');
        const db = databases[name];
        return ok([...db.extensions.map(e => `extension|${e}`), ...Object.entries(db.rows).map(([t, n]) => `rows|${t}|${n}`)].join('\n'));
      }
      if (script.includes('pg_dumpall')) {
        if (options.fail === 'dump') return { exitCode: 1, stdout: '', stderr: 'pg_dump: error: out of disk space' };
        dumped = JSON.parse(JSON.stringify(databases));
        events.push('dump');
        const names = ['globals.sql', ...Object.keys(databases).map((_, i) => `db-${i}.dump`)];
        return ok(names.map(n => `file|${n}|100|${'a'.repeat(64)}`).join('\n'));
      }
      if (script.includes('pg_restore')) {
        events.push('restore');
        if (options.slowRestore) clock += 101 * 60_000;
        if (options.fail === 'restore') return { exitCode: 14, stdout: '', stderr: 'pg_restore: error: could not execute query' };
        databases = JSON.parse(JSON.stringify(dumped));
        if (options.fail === 'verify') databases.youeye_platform.rows['public.users'] = 2;
        return ok();
      }
      if (script.startsWith('vacuumdb')) return ok();
      throw new Error(`unexpected script: ${script.slice(0, 80)}`);
    },
    getInstance: async () => JSON.parse(JSON.stringify({ ...instance, status: undefined })),
    putInstance: async (_name, body) => {
      events.push('put');
      instance.config = { ...body.config };
      instance.devices = { ...body.devices };
    },
    state: async () => instance.status,
    stop: async () => { events.push('stop'); instance.status = 'Stopped'; },
    start: async () => {
      events.push('start');
      instance.status = 'Running';
      // The image's entrypoint initialises empty files for its own major.
      if (filesMajor() === null) { writeFileSync(join(data, 'PG_VERSION'), `${engine()}\n`); databases = { postgres: { extensions: ['plpgsql'], rows: {} } }; }
      else if (filesMajor() === 17 && engine() === 17 && dumped) databases = JSON.parse(JSON.stringify(dumped));
    },
    rebuild: async (_name, image) => {
      assert.equal(instance.status, 'Stopped', 'rebuilt a running container');
      rebuilds++;
      if (options.fail === 'rebuild' && rebuilds === 1) throw new Error('Rebuild failed: no space left on device');
      if (options.fail === 'undo' && rebuilds === 2) throw new Error('Rebuild failed: image not found');
      events.push(`rebuild:${image.fingerprint.slice(0, 1)}`);
      instance.config = { ...instance.config, 'volatile.base_image': image.fingerprint };
    },
    fetch: async image => {
      if (options.fail === 'fetch') throw new Error('lookup registry-1.docker.io: i/o timeout');
      return { fingerprint: image === PG17.image ? FP[17] : FP[18], reference: image };
    },
    imageEnv: async () => ({ PATH: '/usr/local/bin:/usr/lib/postgresql/18/bin', PG_MAJOR: '18', PG_VERSION: '18.7',
      PGDATA: '/var/lib/postgresql/18/docker' }),
    prepareRebuilt: async () => { events.push('prepare'); },
    record: async pin => { events.push(`record:${pin.version}`); },
    freeBytes: async () => options.free ?? 50e9,
    pause: async id => { events.push(`pause:${id}`); },
    resume: async () => { events.push('resume'); },
    identityAccess: async () => { events.push('identity-access'); },
  };
  const move = new PostgresSystemMove(deps);
  const effects = () => events.filter(e => !e.startsWith('log:'));
  return { root, data, deps, move, instance, original, events, effects, filesMajor, databases: () => databases };
}

async function moveOnce(b: ReturnType<typeof box>) {
  await b.move.begin(REQUEST);
  return b.move.run(REQUEST);
}

test('YouEye ID\'s database moves with the rest, and its pg_hba lines are put back on the new engine before the check', async () => {
  const b = box({ identity: true });
  const record = await moveOnce(b);
  assert.equal(record.state, 'moved', record.reason);
  assert.deepEqual(b.databases().youeye_id.rows, { 'public.identity_users': 2 });
  const effects = b.effects();
  assert.equal(effects.indexOf('identity-access'), effects.indexOf('restore') + 1, effects.join(' '));
  // A box YouEye ID has no database on yet: nothing to put back.
  const plain = box();
  await moveOnce(plain);
  assert.ok(!plain.effects().includes('identity-access'));
});

test('the system database moves to PostgreSQL 18; the old files stay beside it, and the record says so', async () => {
  const b = box();
  const record = await moveOnce(b);
  assert.equal(record.state, 'moved', record.reason);
  assert.equal(record.stage, 'done');
  assert.match(record.evidence!, /^moved 17\.12 → 18\.7: 3 databases, 3 tables, rows match \(40 MB in \d+ s\)$/);
  assert.equal(b.filesMajor(), 18);
  assert.equal(readFileSync(join(b.root, 'data-17', 'PG_VERSION'), 'utf8').trim(), '17');
  assert.equal(b.instance.config['volatile.base_image'], FP[18]);
  assert.equal(b.instance.config['environment.PG_MAJOR'], '18');
  assert.equal(b.instance.config['environment.PATH'], '/usr/local/bin:/usr/lib/postgresql/18/bin');
  assert.equal(b.instance.config['environment.PGDATA'], '/var/lib/postgresql/data', 'YouEye\'s PGDATA is kept');
  assert.equal(b.instance.devices[POSTGRES_MOVE_DEVICE], undefined, 'the move\'s mount is gone');
  assert.deepEqual(b.databases().youeye_platform.rows, { 'public.users': 3, 'public.settings': 12 });
  assert.deepEqual(b.effects(), [`pause:${REQUEST}`, 'close-connections', 'put', 'dump', 'stop', 'rebuild:2', 'prepare', 'put',
    'start', 'restore', 'put', 'record:18.7', 'resume']);
  // What the undo would need was written before anything changed.
  assert.deepEqual(record.from, { major: 17, version: '17.12', image: PG17.image, fingerprint: FP[17] });
  assert.equal(record.to!.fingerprint, FP[18]);
  assert.deepEqual(record.instance, b.original);
  assert.deepEqual(await readPostgresMoveRecord(postgresMoveRecordPath(REQUEST, join(b.root, 'upgrade'))), record);
  // A second run of the same request is refused: the record says how it ended.
  await assert.rejects(b.move.run(REQUEST), /started before/);
  assert.equal((await b.move.begin(REQUEST)).fresh, false);
});

test('a move that is not due, or whose checks fail, keeps PostgreSQL as it is and changes nothing', async () => {
  for (const [options, reason, paused] of [
    [{ major: 18 }, /^already PostgreSQL 18$/, false],
    [{ major: null }, /no PostgreSQL files to move/, false],
    [{ major: 16 }, /no image for PostgreSQL 16/, false],
    [{ fail: 'fetch' as const }, /images could not be downloaded: lookup registry/, false],
    [{ running: false }, /PostgreSQL is not running/, false],
    [{ clients: ['pointer@youeye_pointer'] }, /a program still uses the database \(pointer@youeye_pointer\)/, true],
    [{ free: 100e6 }, /needs 617 MB free on the data disk and 100 MB is free/, true],
    [{ oldFolders: ['data-18'] }, /the files of an earlier move \(data-18\) are still on the disk/, false],
    [{ bytes: 20e9 }, /the database \(.+\) is too large to move within a System update/, true],
  ] as const) {
    const b = box(options);
    const record = await moveOnce(b);
    assert.equal(record.state, 'kept', JSON.stringify(options));
    assert.match(record.reason!, reason);
    assert.match(record.evidence!, /^kept PostgreSQL/);
    assert.equal(record.from, undefined, 'nothing to undo');
    assert.ok(!b.effects().some(e => /^(stop|rebuild|put|dump|record)/.test(e)), b.effects().join());
    assert.equal(b.effects().includes('resume'), paused, 'resumed exactly when paused');
    assert.equal(b.instance.status, options.running === false ? 'Stopped' : 'Running');
  }
});

test('a failure after the first change is undone: the old files, image, config and devices come back', async () => {
  for (const fail of ['dump', 'rebuild', 'start', 'restore', 'verify'] as const) {
    const b = box({ fail });
    const record = await moveOnce(b);
    assert.equal(record.state, 'kept', `${fail}: ${record.reason}`);
    assert.match(record.evidence!, /^kept PostgreSQL 17: .*; PostgreSQL 17 and its files were put back$/, fail);
    assert.equal(b.filesMajor(), 17, fail);
    assert.equal(existsSync(join(b.root, 'data-17')), false, fail);
    assert.equal(b.instance.config['volatile.base_image'], FP[17], fail);
    assert.equal(b.instance.status, 'Running', fail);
    assert.deepEqual(savedInstance(b.instance), b.original, fail);
    assert.equal(b.instance.config['volatile.uuid'], 'u-1', 'volatile keys stay');
    assert.ok(b.effects().includes('record:17.12'), `${fail}: ${b.effects().join()}`);
    assert.equal(b.effects().at(-1), 'resume');
    assert.deepEqual(b.databases().youeye_platform.rows, { 'public.users': 3, 'public.settings': 12 }, fail);
  }
  const verify = await moveOnce(box({ fail: 'verify' }));
  assert.match(verify.reason!, /the moved database differs from the old one: table youeye_platform public\.users has 2 rows, not 3/);
});

test('a move not done 100 minutes after it began undoes itself, inside the time Spine waits for it', async () => {
  assert.ok(postgresMoveEstimateMs(40e6) < POSTGRES_MOVE_BUDGET_MS && postgresMoveEstimateMs(20e9) > POSTGRES_MOVE_BUDGET_MS);
  assert.ok(POSTGRES_MOVE_BUDGET_MS < POSTGRES_MOVE_DEADLINE_MS && POSTGRES_MOVE_DEADLINE_MS < 110 * 60_000);
  const b = box({ slowRestore: true });
  const record = await moveOnce(b);
  assert.equal(record.state, 'kept', record.reason);
  assert.match(record.reason!, /the move was not done 100 minutes after it began/);
  assert.match(record.evidence!, /PostgreSQL 17 and its files were put back$/);
  assert.equal(b.filesMajor(), 17);
  assert.equal(b.instance.config['volatile.base_image'], FP[17]);
  assert.equal(b.instance.status, 'Running');
  assert.deepEqual(savedInstance(b.instance), b.original);
  assert.equal(b.effects().at(-1), 'resume');
});

test('a failed undo ends the move failed, for the update\'s recovery to put PostgreSQL back', async () => {
  const b = box({ fail: 'undo' });
  // The first rebuild works, the restore fails, and the undo's rebuild fails.
  const record = await (async () => {
    const options = b.deps;
    const exec = options.exec;
    options.exec = async (container, script, timeout) => script.includes('pg_restore')
      ? { exitCode: 14, stdout: '', stderr: 'pg_restore: error: could not execute query' } : exec(container, script, timeout);
    return moveOnce(b);
  })();
  assert.equal(record.state, 'failed');
  assert.equal(record.stage, 'undoing');
  assert.match(record.reason!, /Loading the database into PostgreSQL 18 failed \(exit 14\).*; putting PostgreSQL 17 back failed too: Rebuild failed: image not found/);
  assert.match(record.evidence!, /^PostgreSQL move failed at undoing/);
  assert.equal(b.effects().at(-1), 'resume');
});

test('Spine starts the move once, only while its step runs; a second call answers with the same record', async () => {
  const b = box();
  await assert.rejects(startPostgresSystemMove(REQUEST, { deps: b.deps, allowed: async () => false }), /only inside a System update/);
  assert.equal(await readPostgresMoveRecord(postgresMoveRecordPath(REQUEST, join(b.root, 'upgrade'))), null);
  assert.deepEqual(await readPostgresMoveReceipt(REQUEST, b.deps), { managed: true, request_id: REQUEST, state: 'absent', running: false });

  let asked = 0;
  const first = await startPostgresSystemMove(REQUEST, { deps: b.deps, allowed: async () => { asked++; return true; } });
  assert.equal(first.state, 'started');
  assert.equal(first.running, true);
  // The move runs in the background; wait for its record to end.
  for (let i = 0; i < 200 && (await readPostgresMoveReceipt(REQUEST, b.deps)).running; i++) await new Promise(r => setTimeout(r, 5));
  const done = await readPostgresMoveReceipt(REQUEST, b.deps);
  assert.equal(done.state, 'moved');
  assert.equal(done.running, false);
  assert.match(done.evidence!, /^moved 17\.12 → 18\.7/);
  const again = await startPostgresSystemMove(REQUEST, { deps: b.deps, allowed: async () => { asked++; return true; } });
  assert.equal(again.state, 'moved');
  assert.equal(asked, 1, 'an existing record is answered without asking Spine');
  assert.equal(b.effects().filter(e => e === 'dump').length, 1, 'never a second move');
});

test('PostgreSQL is created or rebuilt only on the image of its files\' major, and not while a move is open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pg-major-'));
  const dataDir = join(root, 'data');
  const upgradeRoot = join(root, 'upgrade');
  mkdirSync(dataDir);
  assert.equal((await postgresPinForData({ dataDir, upgradeRoot })).version, '18.7', 'empty data: the newest');
  writeFileSync(join(dataDir, 'PG_VERSION'), '17\n');
  assert.equal((await postgresPinForData({ dataDir, upgradeRoot })).image, PG17.image);
  writeFileSync(join(dataDir, 'PG_VERSION'), '19\n');
  await assert.rejects(postgresPinForData({ dataDir, upgradeRoot }), /made by a newer PostgreSQL \(19\)/);
  writeFileSync(join(dataDir, 'PG_VERSION'), '17\n');
  const b = box();
  b.deps.root = root;
  await new PostgresSystemMove(b.deps).begin(REQUEST);
  assert.equal((await openPostgresMove(upgradeRoot))?.request_id, REQUEST);
  await assert.rejects(postgresPinForData({ dataDir, upgradeRoot }), /is moving to a newer PostgreSQL/);
});

// ── The cleanup after a move (the health monitor's 6-hour pass) ─────────────────────────────────────────────────────

function movedBox() {
  const root = mkdtempSync(join(tmpdir(), 'pg-clean-'));
  for (const [dir, major] of [['data', 18], ['data-17', 17]] as const) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'PG_VERSION'), `${major}\n`);
  }
  const write = (request: string, record: Record<string, unknown>, dumps = true) => {
    const dir = postgresMoveDir(request, join(root, 'upgrade'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'move.json'), JSON.stringify({ schema: 'youeye.postgres-move.v1', request_id: request, stage: 'done', ...record }));
    if (dumps) for (const name of ['globals.sql', 'db-0.dump', 'db-1.dump', 'restore.log']) writeFileSync(join(dir, name), 'x');
    return dir;
  };
  const kept = write('update-a', { state: 'kept', reason: 'it needs 2 GB free', started_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', finished_at: '2026-11-01T00:10:00Z' });
  const failed = write('update-b', { state: 'failed', reason: 'undo failed', started_at: '2026-11-10T00:00:00Z', updated_at: '2026-11-10T00:00:00Z' });
  const moved = write('update-c', { state: 'moved', started_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:20:00Z', finished_at: '2026-12-01T00:20:00Z',
    from: { major: 17, version: '17.12', image: PG17.image, fingerprint: FP[17] }, to: { major: 18, version: '18.7', image: PG18.image, fingerprint: FP[18] },
    database_bytes: 300e6, dump_bytes: 120e6 });
  return { root, kept, failed, moved, write };
}

test('the old files go 14 days after a move, the dumps of a kept move at the next pass; never during an update', async () => {
  const b = movedBox();
  const lines: string[] = [];
  let busy = false;
  let now = new Date('2026-12-10T00:00:00Z');
  const deps = { root: b.root, now: () => now, coreBusy: async () => busy, log: (line: string) => lines.push(line) };

  const before = await readPostgresSystemStatus(b.root);
  assert.deepEqual(before, { major: 18, newestMajor: 18, moveDue: false,
    previousKept: { major: 17, until: '2026-12-15T00:20:00.000Z', bytes: 420e6 } });

  busy = true;
  assert.deepEqual(await cleanPostgresMoves(deps), []);
  assert.ok(existsSync(join(b.kept, 'globals.sql')), 'nothing during a System update');
  busy = false;

  // Day 9: the kept move's dumps go; the moved one's old files stay.
  assert.deepEqual(await cleanPostgresMoves(deps), ['removed the dumps of a PostgreSQL move that was kept']);
  assert.ok(!existsSync(join(b.kept, 'globals.sql')) && existsSync(join(b.kept, 'move.json')));
  assert.ok(existsSync(join(b.root, 'data-17')) && existsSync(join(b.moved, 'db-0.dump')));
  assert.ok(existsSync(join(b.failed, 'globals.sql')), 'a failed move is left for the recovery');

  // An open move holds everything.
  now = new Date('2026-12-20T00:00:00Z');
  const open = b.write('update-d', { state: 'started', stage: 'dumping', started_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' }, false);
  assert.deepEqual(await cleanPostgresMoves(deps), []);
  rmSync(open, { recursive: true });

  assert.deepEqual(await cleanPostgresMoves(deps), ['removed PostgreSQL 17\'s files and the dumps of the move to 18']);
  assert.ok(!existsSync(join(b.root, 'data-17')));
  assert.ok(!existsSync(join(b.moved, 'db-0.dump')) && existsSync(join(b.moved, 'move.json')));
  assert.equal(JSON.parse(readFileSync(join(b.moved, 'move.json'), 'utf8')).cleaned_at, '2026-12-20T00:00:00.000Z');
  assert.equal(readFileSync(join(b.root, 'data', 'PG_VERSION'), 'utf8').trim(), '18');
  assert.deepEqual(await cleanPostgresMoves(deps), [], 'a second pass does nothing');
  assert.deepEqual(await readPostgresSystemStatus(b.root), { major: 18, newestMajor: 18, moveDue: false });
});

test('after a way back by hand the next move waits for the newer files to go, and no cleanup takes a later move\'s way back', async () => {
  const b = movedBox();
  const lines: string[] = [];
  let now = new Date('2026-12-05T00:00:00Z');
  const deps = { root: b.root, now: () => now, coreBusy: async () => false, log: (line: string) => lines.push(line) };
  // The way back as troubleshooting.md writes it: the files swapped, the record closed.
  renameSync(join(b.root, 'data'), join(b.root, 'data-18'));
  renameSync(join(b.root, 'data-17'), join(b.root, 'data'));
  const recordPath = join(b.moved, 'move.json');
  writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), state: 'rolled-back', stage: 'done',
    reason: 'PostgreSQL 17 was put back by hand', updated_at: now.toISOString(), finished_at: now.toISOString() }));
  assert.ok((await cleanPostgresMoves(deps)).includes('removed the dumps of a PostgreSQL move that was rolled back'));
  assert.ok(existsSync(join(b.root, 'data-18')), 'the newer files are the owner\'s to remove');
  assert.equal((await readPostgresSystemStatus(b.root)).major, 17);

  // An update now keeps PostgreSQL 17 while data-18 is there.
  const kept = box({ oldFolders: ['data-18'] });
  assert.match((await moveOnce(kept)).reason!, /the files of an earlier move \(data-18\) are still on the disk/);

  // A record left "moved" by a way back that did not close it, then data-18 removed and a later move from 17: the
  // first record's 14 days end first and take only its dumps; data-17 is the later move's and stays its 14 days.
  const c = movedBox();
  const later = c.write('update-e', { state: 'moved', started_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-08T00:20:00Z',
    finished_at: '2026-12-08T00:20:00Z', from: { major: 17, version: '17.12', image: PG17.image, fingerprint: FP[17] },
    to: { major: 18, version: '18.7', image: PG18.image, fingerprint: FP[18] } });
  const cdeps = { ...deps, root: c.root };
  now = new Date('2026-12-16T00:00:00Z');
  assert.ok((await cleanPostgresMoves(cdeps)).includes('removed the dumps of an earlier move to 18 (a later move keeps its own files)'));
  assert.ok(existsSync(join(c.root, 'data-17')) && existsSync(join(later, 'db-0.dump')));
  assert.ok(!existsSync(join(c.moved, 'db-0.dump')));
  assert.equal((await readPostgresSystemStatus(c.root)).previousKept?.until, '2026-12-22T00:20:00.000Z');
  now = new Date('2026-12-23T00:00:00Z');
  assert.deepEqual(await cleanPostgresMoves(cdeps), ['removed PostgreSQL 17\'s files and the dumps of the move to 18']);
  assert.ok(!existsSync(join(c.root, 'data-17')));
});

test('a box still on 17 says the move is due, and why the last one did not happen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pg-status-'));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'data', 'PG_VERSION'), '17\n');
  assert.deepEqual(await readPostgresSystemStatus(root), { major: 17, newestMajor: 18, moveDue: true });
  const dir = postgresMoveDir('update-a', join(root, 'upgrade'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'move.json'), JSON.stringify({ schema: 'youeye.postgres-move.v1', request_id: 'update-a', state: 'kept', stage: 'done',
    reason: 'it needs 2.1 GB free on the data disk and 900 MB is free', started_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:01:00Z', finished_at: '2026-12-02T00:01:00Z' }));
  assert.deepEqual((await readPostgresSystemStatus(root)).lastKept,
    { reason: 'it needs 2.1 GB free on the data disk and 900 MB is free', at: '2026-12-02T00:01:00Z' });
});
