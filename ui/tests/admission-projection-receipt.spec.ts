/**
 * The dashboard's receipt of an applied app-access projection (`admission_projections`) is written when the projection
 * changes, not every 20 s when the Control Panel renews the lease: the lease lives in the dashboard's memory.
 *
 * Real PostgreSQL: runs when ADMISSION_RECEIPT_TEST_DATABASE_URL names a dedicated, throwaway database
 * (`admission_receipt_test_*`).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { AdmissionProjection } from '../../shared/admission';

const databaseUrl = process.env.ADMISSION_RECEIPT_TEST_DATABASE_URL;

test('a renewed lease leaves the receipt alone; a changed projection rewrites it', { skip: !databaseUrl }, async t => {
  if (!databaseUrl || !/^admission_receipt_test_[a-z0-9_]+$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error('The receipt test needs an isolated database');
  }
  process.env.DATABASE_URL = databaseUrl;
  const { db, ensureSchema } = await import('../src/db');
  const { saveProjectionReceipt } = await import('../src/lib/admission/store');
  await ensureSchema();
  const client = db.$client;
  await client.unsafe(`DELETE FROM admission_projections;
    DROP TABLE IF EXISTS test_receipt_writes;
    CREATE TABLE test_receipt_writes (op text);
    CREATE OR REPLACE FUNCTION test_receipt_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO test_receipt_writes VALUES (TG_OP); RETURN NULL; END $$;
    DROP TRIGGER IF EXISTS test_receipt_count ON admission_projections;
    CREATE TRIGGER test_receipt_count AFTER INSERT OR UPDATE ON admission_projections
      FOR EACH ROW EXECUTE FUNCTION test_receipt_write();`);
  t.after(async () => {
    await client.unsafe(`DROP TRIGGER IF EXISTS test_receipt_count ON admission_projections;
      DROP FUNCTION IF EXISTS test_receipt_write CASCADE; DROP TABLE IF EXISTS test_receipt_writes;
      DELETE FROM admission_projections;`);
    await client.end();
  });
  const writes = async () => {
    const rows = await client.unsafe(`SELECT op FROM test_receipt_writes ORDER BY op`);
    await client.unsafe('TRUNCATE test_receipt_writes');
    return rows.map(row => row.op);
  };

  const owner = randomUUID();
  const now = Date.now();
  const projection = (sequence: number, change: Partial<AdmissionProjection['policy']> = {}): AdmissionProjection => ({
    schemaVersion: 1, challenge: randomUUID(), sequence, issuedAt: now + sequence * 20_000,
    expiresAt: now + sequence * 20_000 + 60_000,
    policy: { schemaVersion: 1, appId: 'notes', installationId: '00000000-0000-4000-8000-0000000000a1', ownerId: owner,
      mode: 'owner', userIds: [], groupIds: [], revision: 3, state: 'ready', publicAccess: false,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...change },
    principals: [{ id: owner, active: true, deleted: false, groupIds: [], uiUserId: null }],
  });

  await saveProjectionReceipt(projection(1));
  assert.deepEqual(await writes(), ['INSERT']);
  for (let sequence = 2; sequence < 6; sequence++) await saveProjectionReceipt(projection(sequence));
  assert.deepEqual(await writes(), [], 'renewed leases (new challenge, sequence and times) write nothing');

  await saveProjectionReceipt(projection(6, { mode: 'all_users', revision: 4 }));
  assert.deepEqual(await writes(), ['UPDATE'], 'a new revision is written');
  await saveProjectionReceipt({ ...projection(7, { mode: 'all_users', revision: 4 }),
    principals: [{ id: owner, active: false, deleted: false, groupIds: [], uiUserId: null }] });
  assert.deepEqual(await writes(), ['UPDATE'], 'a person who changed is written, at the same revision too');
  await saveProjectionReceipt({ ...projection(8, { mode: 'all_users', revision: 4 }),
    principals: [{ id: owner, active: false, deleted: false, groupIds: [], uiUserId: null }] });
  assert.deepEqual(await writes(), []);
  const [stored] = await client.unsafe(`SELECT revision, snapshot FROM admission_projections WHERE app_id = 'notes'`);
  assert.equal(stored.revision, '4');
  assert.equal(stored.snapshot.policy.mode, 'all_users');
  assert.equal(stored.snapshot.principals[0].active, false);
});
