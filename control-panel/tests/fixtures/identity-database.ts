import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatformDatabase } from '../../src/lib/postgres/platform-transport';

/**
 * YouEye ID's own store SQL on a throwaway PostgreSQL, in a schema of its own (tests/saved/app-reinstall/run starts
 * one): YOUEYE_ADMISSION_TEST_DB_URL=postgresql://postgres:x@127.0.0.1:55432/youeye_admission_test_<x>.
 */
export const identityTestURL = process.env.YOUEYE_ADMISSION_TEST_DB_URL;

/** Runs `work` as YouEye ID's process does (its pool, its environment). */
export async function withIdentityTestDatabase(work: (database: ReturnType<typeof createPlatformDatabase>, schema: string) => Promise<void>) {
  const target = new URL(identityTestURL!);
  const databaseName = target.pathname.slice(1);
  assert.match(databaseName, /^youeye_admission_test_[a-z0-9_]+$/);
  const database = createPlatformDatabase(async () => ({ host: target.hostname, port: target.port || '5432',
    user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), database: databaseName }));
  const keys = [Symbol.for('youeye.platform-postgres'), Symbol.for('youeye.identity-postgres')];
  const state = globalThis as unknown as Record<symbol, unknown>;
  const directory = await mkdtemp(join(tmpdir(), 'admission-database-'));
  const environment: Record<string, string> = { IDENTITY_SERVICE: 'true', IDENTITY_STANDALONE: 'true', YOUEYE_APP_UPDATE_JOURNAL_DIR: directory };
  const before = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
  for (const key of keys) { assert.equal(state[key], undefined); state[key] = database; }
  Object.assign(process.env, environment);
  const schema = `admission_test_${randomUUID().replaceAll('-', '')}`;
  try {
    await database.command(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, pg_catalog;`);
    await work(database, schema);
  } finally {
    await database.command(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
    await database.close();
    for (const key of keys) delete state[key];
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
}
