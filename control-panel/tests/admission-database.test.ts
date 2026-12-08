import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ADMISSION_SCHEMA_SQL } from '../src/lib/admission/schema';
import { IDENTITY_REMOVAL_COLUMNS_SQL, removalAppsSql, restoreRemovedDataSql } from '../src/lib/identity/removal-sql';
import { reopenRetainedPolicySql } from '../src/lib/admission/reopen-sql';

const sshTarget = process.env.YOUEYE_ADMISSION_TEST_SSH_TARGET;
test('PostgreSQL migration, membership revocation, ownership guards and tombstones', { skip: !sshTarget }, () => {
  // One rolled-back isolated schema, no reads/writes of the appliance's live
  // identities. Explicit opt-in selects an authorized test database host.
  const schema = `admission_test_${randomUUID().replaceAll('-', '')}`;
  const sql = `
    BEGIN;
    CREATE SCHEMA ${schema};
    SET LOCAL search_path = ${schema}, pg_catalog;
    CREATE TABLE identity_users (id uuid PRIMARY KEY, groups jsonb NOT NULL DEFAULT '[]', is_active boolean NOT NULL,
      is_admin boolean NOT NULL DEFAULT false);
    CREATE TABLE identity_appliance_claim (owner_user_id uuid);
    CREATE TABLE identity_clients (client_id text PRIMARY KEY);
    CREATE TABLE identity_session_clients (session_id uuid, client_id text, user_id uuid);
    CREATE TABLE identity_auth_codes (code text PRIMARY KEY, client_id text, user_id uuid);
    CREATE TABLE identity_refresh_tokens (client_id text, user_id uuid, revoked_at timestamptz);
    INSERT INTO identity_users (id, groups, is_active) VALUES
      ('10000000-0000-4000-8000-000000000001','["family","admin"]',true),
      ('10000000-0000-4000-8000-000000000002','["family"]',true),
      ('10000000-0000-4000-8000-000000000003','["other"]',true);
    INSERT INTO identity_clients VALUES ('youeye-control'), ('youeye-ui'), ('client-a'), ('client-b');
    UPDATE identity_users SET is_admin=true WHERE id='10000000-0000-4000-8000-000000000001';
    INSERT INTO identity_appliance_claim VALUES ('10000000-0000-4000-8000-000000000001');
    ${ADMISSION_SCHEMA_SQL}
    ${ADMISSION_SCHEMA_SQL}
    INSERT INTO admission_policies (app_id, owner_id, state) VALUES
      ('app-a','10000000-0000-4000-8000-000000000001','ready'),
      ('app-b','10000000-0000-4000-8000-000000000001','ready');
    INSERT INTO identity_refresh_tokens VALUES ('client-a','10000000-0000-4000-8000-000000000003',NULL);
    INSERT INTO identity_auth_codes VALUES ('unbound-code','client-a','10000000-0000-4000-8000-000000000003');
    INSERT INTO identity_session_clients VALUES
      ('40000000-0000-4000-8000-000000000003','client-a','10000000-0000-4000-8000-000000000003');
    INSERT INTO admission_clients (client_id, installation_id)
      SELECT 'client-a', installation_id FROM admission_policies WHERE app_id='app-a';
    INSERT INTO admission_clients (client_id, installation_id)
      SELECT 'client-b', installation_id FROM admission_policies WHERE app_id='app-b';
    DO $assertions$
    BEGIN
      IF EXISTS (SELECT 1 FROM identity_auth_codes WHERE code='unbound-code')
        OR EXISTS (SELECT 1 FROM identity_refresh_tokens WHERE user_id='10000000-0000-4000-8000-000000000003'
          AND revoked_at IS NULL) THEN RAISE EXCEPTION 'Initial client binding retained denied grants'; END IF;
      IF NOT EXISTS (SELECT 1 FROM admission_logout_outbox WHERE user_id='10000000-0000-4000-8000-000000000003')
        THEN RAISE EXCEPTION 'Initial binding omitted participating logout'; END IF;
    END $assertions$;
    DO $assertions$
    DECLARE p admission_policies; uid uuid := '10000000-0000-4000-8000-000000000002';
    BEGIN
      SELECT * INTO p FROM admission_policies WHERE app_id='app-a';
      IF admission_granted(p, uid) THEN RAISE EXCEPTION 'Owner-only admitted household user'; END IF;
      p.mode := 'users'; p.user_ids := jsonb_build_array(uid::text);
      IF NOT admission_granted(p, uid) THEN RAISE EXCEPTION 'Selected user denied'; END IF;
      p.mode := 'all_users';
      IF NOT admission_granted(p, uid) THEN RAISE EXCEPTION 'Active user denied'; END IF;
      p.mode := 'groups'; p.group_ids := (SELECT jsonb_agg(id::text) FROM admission_groups WHERE group_key='family');
      IF NOT admission_granted(p, uid) THEN RAISE EXCEPTION 'Group user denied'; END IF;
      p.group_ids := '[]';
      IF admission_granted(p, uid) THEN RAISE EXCEPTION 'Empty group selection admitted user'; END IF;
      p.state := 'quarantined';
      IF admission_granted(p, p.owner_id) THEN RAISE EXCEPTION 'Quarantined owner admitted'; END IF;
    END $assertions$;
    UPDATE admission_policies SET mode='groups',
      group_ids=(SELECT jsonb_agg(id::text) FROM admission_groups WHERE group_key='family'), revision=revision+1
      WHERE app_id='app-a';
    INSERT INTO identity_refresh_tokens VALUES
      ('client-a','10000000-0000-4000-8000-000000000002',NULL),
      ('client-a','10000000-0000-4000-8000-000000000001',NULL),
      ('client-b','10000000-0000-4000-8000-000000000001',NULL);
    INSERT INTO identity_auth_codes VALUES ('issued-before-revocation','client-a','10000000-0000-4000-8000-000000000002');
    INSERT INTO identity_session_clients VALUES
      ('40000000-0000-4000-8000-000000000001','client-a','10000000-0000-4000-8000-000000000002');
    UPDATE identity_users SET groups='["other"]' WHERE id='10000000-0000-4000-8000-000000000002';
    DO $assertions$
    BEGIN
      IF EXISTS (SELECT 1 FROM identity_auth_codes) THEN RAISE EXCEPTION 'Revoked code remained redeemable'; END IF;
      IF EXISTS (SELECT 1 FROM identity_refresh_tokens WHERE user_id='10000000-0000-4000-8000-000000000002' AND revoked_at IS NULL)
        THEN RAISE EXCEPTION 'Refresh grant survived membership removal'; END IF;
      IF EXISTS (SELECT 1 FROM identity_refresh_tokens WHERE user_id='10000000-0000-4000-8000-000000000001' AND revoked_at IS NOT NULL)
        THEN RAISE EXCEPTION 'Other users/apps were revoked'; END IF;
      IF NOT EXISTS (SELECT 1 FROM admission_outbox o JOIN admission_policies p USING(installation_id)
        WHERE p.app_id='app-a' AND o.revision=3 AND o.acknowledged_revision=0) THEN RAISE EXCEPTION 'Revocation not pending'; END IF;
      IF (SELECT revision FROM admission_policies WHERE app_id='app-b') <> 1 THEN RAISE EXCEPTION 'Unaffected app revision changed'; END IF;
      IF NOT EXISTS (SELECT 1 FROM admission_logout_outbox WHERE client_id='client-a' AND NOT queued)
        THEN RAISE EXCEPTION 'Participating logout was not durably queued'; END IF;
      BEGIN
        DELETE FROM identity_users WHERE id='10000000-0000-4000-8000-000000000001';
        RAISE EXCEPTION 'Owner deletion succeeded';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM='Owner deletion succeeded' THEN RAISE; END IF;
      END;
    END $assertions$;
    INSERT INTO admission_resources (installation_id,resource_id,declaration,owner_id,private_user_id,state)
      SELECT installation_id,'private-rows','{}',owner_id,'10000000-0000-4000-8000-000000000002','active'
      FROM admission_policies WHERE app_id='app-a';
    DO $assertions$
    BEGIN
      BEGIN
        DELETE FROM identity_users WHERE id='10000000-0000-4000-8000-000000000002';
        RAISE EXCEPTION 'Private resource deletion succeeded';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM='Private resource deletion succeeded' THEN RAISE; END IF;
      END;
    END $assertions$;
    UPDATE admission_resources SET state='quarantined' WHERE resource_id='private-rows';
    DELETE FROM identity_users WHERE id='10000000-0000-4000-8000-000000000002';
    DO $assertions$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM admission_principals WHERE id='10000000-0000-4000-8000-000000000002'
        AND deleted_at IS NOT NULL AND NOT active) THEN RAISE EXCEPTION 'Missing deletion tombstone'; END IF;
      IF (SELECT revision FROM admission_policies WHERE app_id='app-b') <> 1
        THEN RAISE EXCEPTION 'Deletion changed an unrelated app lease'; END IF;
      BEGIN
        INSERT INTO identity_users (id,groups,is_active) VALUES ('10000000-0000-4000-8000-000000000002','[]',true);
        RAISE EXCEPTION 'Deleted UUID reused';
      EXCEPTION WHEN raise_exception THEN IF SQLERRM='Deleted UUID reused' THEN RAISE; END IF; END;
      BEGIN
        UPDATE admission_policies SET schema_version=2, revision=revision+1 WHERE app_id='app-a';
        RAISE EXCEPTION 'Unsupported policy schema accepted';
      EXCEPTION WHEN check_violation THEN NULL; END;
    END $assertions$;
    ROLLBACK;
  `;
  const result = spawnSync('ssh', [sshTarget!, 'incus', 'exec', 'youeye-postgres', '--', 'psql',
    '-U', 'youeye', '-d', 'youeye', '-v', 'ON_ERROR_STOP=1', '-q'], { input: sql, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message || 'PostgreSQL test failed');
});

test('a removed person\'s Restore: only what the removal kept comes back, revisions and audit, then the grant', { skip: !sshTarget }, () => {
  const schema = `admission_test_${randomUUID().replaceAll('-', '')}`;
  const owner = '10000000-0000-4000-8000-000000000001', tester = '10000000-0000-4000-8000-000000000002';
  const removedAt = '2026-12-01T10:00:00.000Z';
  const restore = restoreRemovedDataSql(tester, owner, removedAt);
  const sql = `
    BEGIN;
    CREATE SCHEMA ${schema};
    SET LOCAL search_path = ${schema}, pg_catalog;
    CREATE TABLE identity_users (id uuid PRIMARY KEY, groups jsonb NOT NULL DEFAULT '[]', is_active boolean NOT NULL,
      is_admin boolean NOT NULL DEFAULT false);
    ${IDENTITY_REMOVAL_COLUMNS_SQL}
    ${IDENTITY_REMOVAL_COLUMNS_SQL}
    CREATE TABLE identity_appliance_claim (owner_user_id uuid);
    CREATE TABLE identity_clients (client_id text PRIMARY KEY);
    CREATE TABLE identity_session_clients (session_id uuid, client_id text, user_id uuid);
    CREATE TABLE identity_auth_codes (code text PRIMARY KEY, client_id text, user_id uuid);
    CREATE TABLE identity_refresh_tokens (client_id text, user_id uuid, revoked_at timestamptz);
    INSERT INTO identity_users (id, is_active, is_admin) VALUES ('${owner}', true, true), ('${tester}', true, false);
    INSERT INTO identity_appliance_claim VALUES ('${owner}');
    ${ADMISSION_SCHEMA_SQL}
    INSERT INTO admission_policies (app_id, owner_id, state, mode) VALUES
      ('notes','${owner}','ready','all_users'), ('wiki','${owner}','retained','all_users'),
      ('photos','${owner}','ready','all_users'), ('cinema','${owner}','ready','all_users');
    INSERT INTO admission_user_data_contracts SELECT installation_id FROM admission_policies;
    -- Photos: retained in its Access settings a day before the removal (not this removal's).
    UPDATE admission_resources SET state = 'quarantined', declaration = jsonb_set(declaration, '{state}', '"quarantined"')
      WHERE private_user_id = '${tester}'
      AND installation_id = (SELECT installation_id FROM admission_policies WHERE app_id = 'photos');
    INSERT INTO admission_audit (installation_id, actor_id, action, revision, details, created_at)
      SELECT installation_id, '${owner}', 'data_retained_quarantined', revision,
        jsonb_build_object('principalId', '${tester}'), '2026-11-30T10:00:00Z' FROM admission_policies WHERE app_id = 'photos';
    -- The removal: Notes, Wiki and Cinema kept (quarantined, audited), then the mark.
    UPDATE admission_resources SET state = 'quarantined', declaration = jsonb_set(declaration, '{state}', '"quarantined"')
      WHERE private_user_id = '${tester}' AND state IN ('active','retained')
      AND installation_id IN (SELECT installation_id FROM admission_policies WHERE app_id IN ('notes','wiki','cinema'));
    INSERT INTO admission_audit (installation_id, actor_id, action, revision, details, created_at)
      SELECT installation_id, '${owner}', 'data_retained_quarantined', revision,
        jsonb_build_object('principalId', '${tester}'), '2026-12-01T10:00:01Z' FROM admission_policies
      WHERE app_id IN ('notes','wiki','cinema');
    UPDATE identity_users SET is_active = false, removed_at = '${removedAt}', removed_by = '${owner}',
      removal_due_at = '2026-12-08T10:00:00Z' WHERE id = '${tester}';
    -- Cinema was removed with its data meanwhile: lost.
    UPDATE admission_resources SET state = 'deleted', declaration = jsonb_set(declaration, '{state}', '"deleted"')
      WHERE private_user_id = '${tester}'
      AND installation_id = (SELECT installation_id FROM admission_policies WHERE app_id = 'cinema');
    CREATE TEMP TABLE kept_apps (app_id text);
    INSERT INTO kept_apps ${removalAppsSql(tester, removedAt)};
    CREATE TEMP TABLE revisions AS SELECT app_id, revision FROM admission_policies;
    DO $assertions$
    BEGIN
      IF (SELECT string_agg(app_id, ',' ORDER BY app_id) FROM kept_apps) <> 'cinema,notes,wiki'
        THEN RAISE EXCEPTION 'Restore would take the wrong apps'; END IF;
      IF admission_granted((SELECT p FROM admission_policies p WHERE app_id = 'notes'), '${tester}')
        THEN RAISE EXCEPTION 'A removed person is granted'; END IF;
    END $assertions$;
    CREATE TEMP TABLE restore_result (app_id text, restored boolean);
    WITH ${restore.ctes}, result AS (${restore.output}) INSERT INTO restore_result SELECT * FROM result;
    UPDATE identity_users SET is_active = true, removed_at = NULL, removed_by = NULL, removal_due_at = NULL,
      removal_error = NULL WHERE id = '${tester}';
    DO $assertions$
    DECLARE state_of text;
    BEGIN
      IF (SELECT string_agg(app_id || ':' || restored, ',' ORDER BY app_id) FROM restore_result)
        <> 'cinema:false,notes:true,wiki:true' THEN RAISE EXCEPTION 'Wrong restore answer'; END IF;
      SELECT string_agg(p.app_id || ':' || r.state || ':' || (r.declaration->>'state'), ',' ORDER BY p.app_id) INTO state_of
        FROM admission_resources r JOIN admission_policies p USING (installation_id) WHERE r.private_user_id = '${tester}';
      IF state_of <> 'cinema:deleted:deleted,notes:active:active,photos:quarantined:quarantined,wiki:retained:retained'
        THEN RAISE EXCEPTION 'Records after restore: %', state_of; END IF;
      IF EXISTS (SELECT 1 FROM admission_resources r JOIN admission_policies p USING (installation_id)
        WHERE r.private_user_id = '${owner}' AND r.state <> 'active' AND p.app_id <> 'wiki')
        THEN RAISE EXCEPTION 'Another person''s records changed'; END IF;
      IF EXISTS (SELECT 1 FROM admission_policies p JOIN revisions o USING (app_id)
        WHERE p.revision <> o.revision + CASE WHEN p.app_id IN ('notes','wiki') THEN 2 ELSE 1 END)
        THEN RAISE EXCEPTION 'Revisions: restore +1 where data came back, enabling +1 where the person is admitted'; END IF;
      IF (SELECT count(*) FROM admission_audit WHERE action = 'data_restored' AND details->>'principalId' = '${tester}') <> 2
        THEN RAISE EXCEPTION 'Restore audit rows missing'; END IF;
      IF NOT admission_granted((SELECT p FROM admission_policies p WHERE app_id = 'notes'), '${tester}')
        THEN RAISE EXCEPTION 'Notes not granted back after restore'; END IF;
      IF admission_granted((SELECT p FROM admission_policies p WHERE app_id = 'photos'), '${tester}')
        THEN RAISE EXCEPTION 'Photos, retained before the removal, granted back'; END IF;
    END $assertions$;
    ROLLBACK;
  `;
  const result = spawnSync('ssh', [sshTarget!, 'incus', 'exec', 'youeye-postgres', '--', 'psql',
    '-U', 'youeye', '-d', 'youeye', '-v', 'ON_ERROR_STOP=1', '-q'], { input: sql, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message || 'PostgreSQL test failed');
});

test('reinstalling an app that kept its data while a person with data in it is removed: their record waits for Restore', { skip: !sshTarget }, () => {
  const schema = `admission_test_${randomUUID().replaceAll('-', '')}`;
  const owner = '10000000-0000-4000-8000-000000000001', tester = '10000000-0000-4000-8000-000000000002';
  const other = '10000000-0000-4000-8000-000000000003';
  const notes = '20000000-0000-4000-8000-000000000001', wiki = '20000000-0000-4000-8000-000000000002';
  const removedAt = '2026-12-01T10:00:00.000Z';
  // The policy's revision is the one read just before (psql variables): the reopen takes it as ensureAppAdmission does.
  const atRevision = (sql: { ctes: string; output: string }, variable: string) =>
    ({ ...sql, ctes: sql.ctes.replace('AND revision = 1\n', `AND revision = :${variable}\n`) });
  const reopenNotes = atRevision(reopenRetainedPolicySql({ installationId: notes, state: 'retained', revision: 1 }, owner), 'notes_revision');
  const reopenWiki = atRevision(reopenRetainedPolicySql({ installationId: wiki, state: 'retained', revision: 1 }, owner), 'wiki_revision');
  assert.match(reopenNotes.ctes, /AND revision = :notes_revision\n/);
  const restore = restoreRemovedDataSql(tester, owner, removedAt);
  const sql = `
    BEGIN;
    CREATE SCHEMA ${schema};
    SET LOCAL search_path = ${schema}, pg_catalog;
    CREATE TABLE identity_users (id uuid PRIMARY KEY, groups jsonb NOT NULL DEFAULT '[]', is_active boolean NOT NULL,
      is_admin boolean NOT NULL DEFAULT false);
    ${IDENTITY_REMOVAL_COLUMNS_SQL}
    CREATE TABLE identity_appliance_claim (owner_user_id uuid);
    CREATE TABLE identity_clients (client_id text PRIMARY KEY);
    CREATE TABLE identity_session_clients (session_id uuid, client_id text, user_id uuid);
    CREATE TABLE identity_auth_codes (code text PRIMARY KEY, client_id text, user_id uuid);
    CREATE TABLE identity_refresh_tokens (client_id text, user_id uuid, revoked_at timestamptz);
    INSERT INTO identity_users (id, is_active, is_admin) VALUES
      ('${owner}', true, true), ('${tester}', true, false), ('${other}', true, false);
    INSERT INTO identity_appliance_claim VALUES ('${owner}');
    ${ADMISSION_SCHEMA_SQL}
    -- Notes and Wiki were uninstalled keeping their data.
    INSERT INTO admission_policies (installation_id, app_id, owner_id, state, mode) VALUES
      ('${notes}','notes','${owner}','retained','all_users'), ('${wiki}','wiki','${owner}','retained','all_users');
    INSERT INTO admission_user_data_contracts SELECT installation_id FROM admission_policies;
    -- Tester is removed: their records kept (quarantined, audited), then the mark.
    UPDATE admission_resources SET state = 'quarantined', declaration = jsonb_set(declaration, '{state}', '"quarantined"')
      WHERE private_user_id = '${tester}';
    INSERT INTO admission_audit (installation_id, actor_id, action, revision, details, created_at)
      SELECT installation_id, '${owner}', 'data_retained_quarantined', revision,
        jsonb_build_object('principalId', '${tester}'), '2026-12-01T10:00:01Z' FROM admission_policies;
    UPDATE identity_users SET is_active = false, removed_at = '${removedAt}', removed_by = '${owner}',
      removal_due_at = '2026-12-08T10:00:00Z' WHERE id = '${tester}';
    -- Wiki also holds a record retained in its Access settings for a person who is not removed: still a decision.
    UPDATE admission_resources SET state = 'quarantined', declaration = jsonb_set(declaration, '{state}', '"quarantined"')
      WHERE private_user_id = '${other}' AND installation_id = '${wiki}';
    SELECT revision AS notes_revision FROM admission_policies WHERE app_id = 'notes' \\gset
    SELECT revision AS wiki_revision FROM admission_policies WHERE app_id = 'wiki' \\gset
    CREATE TEMP TABLE before_reopen AS SELECT app_id, revision FROM admission_policies;
    DO $assertions$
    BEGIN
      IF (SELECT count(*) FROM admission_resources WHERE private_user_id = '${tester}' AND state = 'quarantined') <> 2
        THEN RAISE EXCEPTION 'Setup: the removed person has no kept records'; END IF;
    END $assertions$;
    CREATE TEMP TABLE reopened (installation_id text);
    WITH ${reopenNotes.ctes}, result AS (${reopenNotes.output}) INSERT INTO reopened SELECT * FROM result;
    WITH ${reopenWiki.ctes}, result AS (${reopenWiki.output}) INSERT INTO reopened SELECT * FROM result;
    DO $assertions$
    DECLARE state_of text;
    BEGIN
      IF (SELECT string_agg(installation_id, ',') FROM reopened) IS DISTINCT FROM '${notes}'
        THEN RAISE EXCEPTION 'Reopened: %', (SELECT string_agg(installation_id, ',') FROM reopened); END IF;
      SELECT string_agg(p.app_id || ':' || p.state || ':+' || (p.revision - o.revision), ',' ORDER BY p.app_id) INTO state_of
        FROM admission_policies p JOIN before_reopen o USING (app_id);
      IF state_of <> 'notes:ready:+1,wiki:retained:+0' THEN RAISE EXCEPTION 'Policies after reopen: %', state_of; END IF;
      SELECT string_agg(p.app_id || ':' || CASE r.private_user_id WHEN '${owner}' THEN 'owner' WHEN '${tester}' THEN 'tester'
          ELSE 'other' END || ':' || r.state || ':' || (r.declaration->>'state'), ',' ORDER BY p.app_id, r.private_user_id)
        INTO state_of FROM admission_resources r JOIN admission_policies p USING (installation_id)
        WHERE r.private_user_id IS NOT NULL;
      IF state_of <> 'notes:owner:active:active,notes:tester:quarantined:quarantined,notes:other:active:active,'
        || 'wiki:owner:retained:retained,wiki:tester:quarantined:quarantined,wiki:other:quarantined:quarantined'
        THEN RAISE EXCEPTION 'Records after reopen: %', state_of; END IF;
      IF (SELECT count(*) FROM admission_audit WHERE action = 'retained_data_adopted') <> 1
        THEN RAISE EXCEPTION 'Reopen audit row missing'; END IF;
    END $assertions$;
    -- Restore within the 7 days: Notes is ready again, so the record comes back active.
    CREATE TEMP TABLE restore_result (app_id text, restored boolean);
    WITH ${restore.ctes}, result AS (${restore.output}) INSERT INTO restore_result SELECT * FROM result;
    UPDATE identity_users SET is_active = true, removed_at = NULL, removed_by = NULL, removal_due_at = NULL,
      removal_error = NULL WHERE id = '${tester}';
    DO $assertions$
    DECLARE state_of text;
    BEGIN
      IF (SELECT string_agg(app_id || ':' || restored, ',' ORDER BY app_id) FROM restore_result)
        <> 'notes:true,wiki:true' THEN RAISE EXCEPTION 'Wrong restore answer'; END IF;
      SELECT string_agg(p.app_id || ':' || r.state, ',' ORDER BY p.app_id) INTO state_of
        FROM admission_resources r JOIN admission_policies p USING (installation_id) WHERE r.private_user_id = '${tester}';
      IF state_of <> 'notes:active,wiki:retained' THEN RAISE EXCEPTION 'Records after restore: %', state_of; END IF;
      IF NOT admission_granted((SELECT p FROM admission_policies p WHERE app_id = 'notes'), '${tester}')
        THEN RAISE EXCEPTION 'Notes not granted back after restore'; END IF;
    END $assertions$;
    -- Tried again (the identity step failed before): nothing changes, and both apps still count as restored.
    TRUNCATE restore_result;
    CREATE TEMP TABLE revisions AS SELECT app_id, revision FROM admission_policies;
    WITH ${restore.ctes}, result AS (${restore.output}) INSERT INTO restore_result SELECT * FROM result;
    DO $assertions$
    BEGIN
      IF (SELECT string_agg(app_id || ':' || restored, ',' ORDER BY app_id) FROM restore_result)
        <> 'notes:true,wiki:true' THEN RAISE EXCEPTION 'A Restore tried again names an app as lost'; END IF;
      IF EXISTS (SELECT 1 FROM admission_policies p JOIN revisions o USING (app_id) WHERE p.revision <> o.revision)
        THEN RAISE EXCEPTION 'A Restore tried again changed a policy'; END IF;
    END $assertions$;
    ROLLBACK;
  `;
  const result = spawnSync('ssh', [sshTarget!, 'incus', 'exec', 'youeye-postgres', '--', 'psql',
    '-U', 'youeye', '-d', 'youeye', '-v', 'ON_ERROR_STOP=1', '-q'], { input: sql, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message || 'PostgreSQL test failed');
});
