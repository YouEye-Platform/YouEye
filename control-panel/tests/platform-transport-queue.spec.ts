import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlatformDatabase, isPlatformDatabaseUnavailable } from '../src/lib/postgres/platform-transport';

const credentials = async () => ({ host: 'db.invalid', port: '5432', user: 'u', password: 'p', database: 'd' });

/** One fake connection with realistic per-command latency; tracks concurrency. */
function fakeDriver(latencyMs: number) {
  const stats = { connections: 0, concurrent: 0, maxConcurrent: 0, commands: 0 };
  const driver = () => {
    stats.connections++;
    return {
      unsafe: (command: string) => ({
        simple: () => ({
          raw: async () => {
            stats.commands++;
            stats.concurrent++;
            stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.concurrent);
            await new Promise(resolve => setTimeout(resolve, latencyMs));
            stats.concurrent--;
            const row = [Buffer.from(command)];
            return Object.assign([row], { columns: [] });
          },
        }),
      }),
      end: async () => undefined,
    };
  };
  return { stats, driver: driver as never };
}

test('a burst of 200 concurrent commands queues on the one connection and all succeed', async () => {
  const { stats, driver } = fakeDriver(2);
  const database = createPlatformDatabase(credentials, { driver });
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => database.command(`SELECT ${i}`)));
  assert.deepEqual(results, Array.from({ length: 200 }, (_, i) => `SELECT ${i}`));
  assert.equal(stats.connections, 1);
  assert.equal(stats.maxConcurrent, 1, 'commands stay serialised on one connection');
});

test('a caller that cannot get the connection in time fails with a clear error', async () => {
  const { driver } = fakeDriver(300);
  const database = createPlatformDatabase(credentials, { driver, waitTimeoutMs: 100 });
  const first = database.command('SELECT slow');
  await assert.rejects(database.command('SELECT queued'), (error: Error) => /Platform database wait timed out after 0\.1 s/.test(error.message) && isPlatformDatabaseUnavailable(error));
  assert.equal(await first, 'SELECT slow');
  assert.equal(await database.command('SELECT after'), 'SELECT after');
});

test('the queue bound still refuses an unbounded backlog', async () => {
  const { driver } = fakeDriver(50);
  const database = createPlatformDatabase(credentials, { driver, maxQueue: 2 });
  const accepted = [database.command('a'), database.command('b'), database.command('c')];
  await assert.rejects(database.command('d'), /Platform database is busy \(2 commands already queued\)/);
  assert.deepEqual(await Promise.all(accepted), ['a', 'b', 'c']);
});

/** A driver whose every command fails with the given driver error. */
function failingDriver(error: unknown) {
  const driver = () => ({
    unsafe: () => ({ simple: () => ({ raw: async () => { throw error; } }) }),
    end: async () => undefined,
  });
  return driver as never;
}

test('an unreachable, refusing or paused database is unavailable; a refused command is not', async () => {
  const broken = createPlatformDatabase(credentials, { driver: failingDriver(Object.assign(new Error(), { code: 'EPIPE' })) });
  await assert.rejects(broken.command('SELECT 1'), isPlatformDatabaseUnavailable);
  const unreachable = createPlatformDatabase(credentials, { driver: failingDriver(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' })) });
  await assert.rejects(unreachable.command('SELECT 1'), (error: Error) => isPlatformDatabaseUnavailable(error) && !/ECONNREFUSED|10\.0/.test(error.message));
  const login = createPlatformDatabase(credentials, { driver: failingDriver(Object.assign(new Error('password authentication failed'), { code: '28P01' })) });
  await assert.rejects(login.command('SELECT 1'), isPlatformDatabaseUnavailable);
  const noCredentials = createPlatformDatabase(async () => { throw new Error('database.url is missing'); }, { driver: failingDriver(new Error('unused')) });
  await assert.rejects(noCredentials.command('SELECT 1'), isPlatformDatabaseUnavailable);
  const paused = createPlatformDatabase(credentials, { driver: fakeDriver(0).driver, paused: async () => 'The system database is moving' });
  await assert.rejects(paused.command('SELECT 1'), (error: Error) => error.message === 'The system database is moving' && isPlatformDatabaseUnavailable(error));
  const refused = createPlatformDatabase(credentials, { driver: failingDriver(Object.assign(new Error('duplicate key'), { code: '23505' })) });
  await assert.rejects(refused.command('INSERT'), (error: Error) => error.message === 'Platform database command failed (23505)' && !isPlatformDatabaseUnavailable(error));
});
