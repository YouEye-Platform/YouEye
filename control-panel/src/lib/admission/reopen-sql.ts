/**
 * The SQL that reopens an app's admission policy when it is installed again (`ensureAppAdmission`), on its own so the
 * database test runs the same text: a `retained` one as it was, by its owner, who adopts the kept data; a `deleted` one
 * as a new app's, by whoever installs it. The installation id stays in both (a backup is restored only onto it).
 *
 * Both refuse (no row) while the installation holds a quarantined record they can't carry over. A per-user record kept
 * for no one stays quarantined through the reopen: its person is deleted, or removed and not yet final (Restore hands
 * it back, as `active` once the app is ready again, `lib/identity/removal-sql.ts`).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: string): string {
  if (!UUID.test(value)) throw new Error('Invalid admission id');
  return `'${value}'::uuid`;
}

/** The record's person is deleted (tombstoned), or removed and not yet final. */
const GONE_OR_REMOVED_PRINCIPAL = `(EXISTS (SELECT 1 FROM admission_principals a
                  WHERE a.id = private_user_id AND a.deleted_at IS NOT NULL)
                OR EXISTS (SELECT 1 FROM identity_users u
                  WHERE u.id = private_user_id AND u.removed_at IS NOT NULL AND NOT u.is_active))`;

/** The place an app that keeps people's data itself reserved for a person who is gone: the reopen leaves it set aside. */
const placeSetAside = (installation: string) => `COALESCE(
                declaration->>'scope' = 'per_user' AND declaration->>'enforcement' = 'app_native'
                AND resource_id = 'user-data:' || private_user_id::text AND owner_id = private_user_id
                AND EXISTS (SELECT 1 FROM admission_user_data_contracts
                  WHERE installation_id = ${installation})
                AND ${GONE_OR_REMOVED_PRINCIPAL}, false)`;

/** The records in state `from` are the app's again; those of a deleted person are set aside. */
const reopenedResources = (from: 'retained' | 'deleted') => `UPDATE admission_resources r SET
          state = CASE WHEN r.private_user_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM admission_principals a WHERE a.id = r.private_user_id AND a.deleted_at IS NOT NULL)
            THEN 'quarantined' ELSE 'active' END,
          declaration = jsonb_set(declaration, '{state}', CASE WHEN r.private_user_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM admission_principals a WHERE a.id = r.private_user_id AND a.deleted_at IS NOT NULL)
            THEN '"quarantined"'::jsonb ELSE '"active"'::jsonb END)
        WHERE installation_id IN (SELECT installation_id FROM changed) AND state = '${from}'`;

/**
 * Kept data adopted by its owner: who may use the app stays as it was. Data-modifying CTEs and the output select (for
 * `identityStatementRows`): the reopened installation, or none.
 */
export function reopenRetainedPolicySql(
  policy: { installationId: string; state: 'retained'; revision: number }, actor: string,
): { ctes: string; output: string } {
  if (policy.state !== 'retained') throw new Error('Invalid policy state');
  if (!Number.isSafeInteger(policy.revision)) throw new Error('Invalid policy revision');
  const installation = uuid(policy.installationId);
  const owner = uuid(actor);
  return {
    ctes: `changed AS (
        UPDATE admission_policies SET state = 'ready', revision = revision + 1, updated_at = now()
        WHERE installation_id = ${installation} AND state = 'retained'
          AND revision = ${policy.revision}
          AND EXISTS (SELECT 1 FROM identity_users WHERE id = ${owner} AND is_active)
          AND NOT EXISTS (SELECT 1 FROM admission_resources
            WHERE installation_id = ${installation} AND state = 'quarantined' AND NOT ${placeSetAside(installation)})
        RETURNING installation_id, revision
      ), resources AS (
        ${reopenedResources('retained')}
      ), audited AS (
        INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
        SELECT installation_id, ${owner}, 'retained_data_adopted', revision, '{}'::jsonb FROM changed
      )`,
    output: 'SELECT installation_id::text FROM changed',
  };
}

/**
 * An app removed with its data is a new app: any active administrator may install it and becomes its owner, with this
 * install's `mode` and nobody chosen, and a new `install_baseline` starts its history (`sinceBaselineSql`). The records
 * of what the removal deleted (its containers, volumes and database) go, so the install writes its own; people's places
 * are active again, and a shared folder keeps its owner. Refuses (no row) while anything else is set aside, or holds a
 * record the removal did not close. Run it with `identityLockedStatementRows('youeye-admission-lifecycle', …)`.
 */
export function startDeletedPolicyOverSql(
  policy: { installationId: string; revision: number }, actor: string, install: { mode: 'all_users' | 'owner'; chosen?: boolean },
): { ctes: string; output: string } {
  if (!Number.isSafeInteger(policy.revision)) throw new Error('Invalid policy revision');
  if (install.mode !== 'all_users' && install.mode !== 'owner') throw new Error('Invalid install access mode');
  const installation = uuid(policy.installationId);
  const owner = uuid(actor);
  const details = JSON.stringify({ mode: install.mode, ...(install.chosen === true ? { chosen: true } : {}), reinstalled: true });
  return {
    ctes: `changed AS (
        UPDATE admission_policies SET state = 'ready', owner_id = ${owner}, mode = '${install.mode}',
          user_ids = '[]'::jsonb, group_ids = '[]'::jsonb, public_access = false,
          revision = revision + 1, updated_at = now()
        WHERE installation_id = ${installation} AND state = 'deleted'
          AND revision = ${policy.revision}
          AND EXISTS (SELECT 1 FROM identity_users WHERE id = ${owner} AND is_active AND is_admin)
          AND NOT EXISTS (SELECT 1 FROM admission_resources
            WHERE installation_id = ${installation} AND state <> 'deleted'
              AND NOT (state = 'quarantined' AND ${placeSetAside(installation)}))
        RETURNING installation_id, revision
      ), gone AS (
        DELETE FROM admission_resources WHERE installation_id IN (SELECT installation_id FROM changed)
          AND state = 'deleted' AND declaration->>'scope' = 'app_global'
      ), resources AS (
        ${reopenedResources('deleted')} AND declaration->>'scope' <> 'app_global'
      ), audited AS (
        INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
        SELECT installation_id, ${owner}, 'install_baseline', revision, '${details}'::jsonb FROM changed
      )`,
    output: 'SELECT installation_id::text FROM changed',
  };
}

const APP_ID = /^[a-z0-9-]+$/;
function appLiteral(appId: string): string {
  if (!APP_ID.test(appId)) throw new Error('Invalid app ID');
  return `'${appId}'`;
}

/**
 * Before a new install closes the record an earlier installation left open: what that record held (its state, owner, who
 * may use the app, and what it owned), kept in the app's history, so a new install that fails can put it back
 * (`putBackAbandonedRecordSql`). A restore that failed needs the record as it was to run again.
 */
export function keepAbandonedRecordSql(appId: string): string {
  return `INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT p.installation_id, p.owner_id, 'abandoned_record_closed', p.revision, jsonb_build_object(
        'state', p.state, 'ownerId', p.owner_id, 'mode', p.mode, 'userIds', p.user_ids, 'groupIds', p.group_ids,
        'publicAccess', p.public_access, 'resources', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', r.resource_id,
          'declaration', r.declaration, 'ownerId', r.owner_id, 'privateUserId', r.private_user_id, 'state', r.state))
          FROM admission_resources r WHERE r.installation_id = p.installation_id AND r.state <> 'quarantined'), '[]'::jsonb))
      FROM admission_policies p WHERE p.app_id = ${appLiteral(appId)} AND p.state IN ('ready', 'pending');`;
}

/**
 * The new install failed and left nothing: the record is again what it was before that install closed it. Only for the
 * install that closed it: one that came after another install since (which worked, whatever became of the app) finds
 * nothing to put back, and what was put back once is not put back again: a clean-up that runs once more finds the open
 * record it put back (`again`) and leaves it. What was set aside meanwhile stays set aside.
 * Run it with `identityLockedStatementRows('youeye-admission-lifecycle', …)`: the installation, or no row.
 */
export function putBackAbandonedRecordSql(appId: string): { ctes: string; output: string } {
  return {
    ctes: `earlier AS (
        SELECT a.id, a.installation_id, a.details, p.state AS now FROM admission_audit a JOIN admission_policies p USING (installation_id)
        WHERE p.app_id = ${appLiteral(appId)} AND a.action = 'abandoned_record_closed' ORDER BY a.id DESC LIMIT 1
      ), due AS (
        SELECT e.* FROM earlier e WHERE (SELECT count(*) FROM admission_audit b WHERE b.installation_id = e.installation_id
            AND b.action = 'install_baseline' AND b.id > e.id)
          = CASE WHEN e.now = 'deleted' THEN 0 WHEN e.now IN ('ready', 'pending') THEN 1 ELSE -1 END
      ), again AS (
        SELECT p.installation_id FROM admission_policies p JOIN LATERAL (SELECT a.id, a.action FROM admission_audit a
            WHERE a.installation_id = p.installation_id AND a.action IN ('abandoned_record_closed', 'abandoned_record_put_back')
            ORDER BY a.id DESC LIMIT 1) newest ON newest.action = 'abandoned_record_put_back'
        WHERE p.app_id = ${appLiteral(appId)} AND p.state IN ('ready', 'pending') AND NOT EXISTS (SELECT 1 FROM admission_audit b
            WHERE b.installation_id = p.installation_id AND b.action = 'install_baseline' AND b.id > newest.id)
      ), changed AS (
        UPDATE admission_policies p SET state = d.details->>'state', owner_id = (d.details->>'ownerId')::uuid,
          mode = d.details->>'mode', user_ids = d.details->'userIds', group_ids = d.details->'groupIds',
          public_access = (d.details->>'publicAccess')::boolean, revision = p.revision + 1, updated_at = now()
        FROM due d WHERE p.installation_id = d.installation_id RETURNING p.installation_id
      ), owned AS (
        SELECT d.installation_id, r.value AS was FROM due d, LATERAL jsonb_array_elements(d.details->'resources') r
      ), resources AS (
        INSERT INTO admission_resources (installation_id, resource_id, declaration, owner_id, private_user_id, state)
        SELECT installation_id, was->>'id', was->'declaration', (was->>'ownerId')::uuid, (was->>'privateUserId')::uuid, was->>'state' FROM owned
        ON CONFLICT (installation_id, resource_id) DO UPDATE SET declaration = EXCLUDED.declaration, owner_id = EXCLUDED.owner_id,
          private_user_id = EXCLUDED.private_user_id, state = EXCLUDED.state WHERE admission_resources.state <> 'quarantined'
      ), made AS (
        DELETE FROM admission_resources r USING due d WHERE r.installation_id = d.installation_id AND r.state <> 'quarantined'
          AND r.declaration->>'scope' = 'app_global' AND NOT EXISTS (SELECT 1 FROM owned o WHERE o.was->>'id' = r.resource_id)
      ), routes AS (
        DELETE FROM admission_routes r USING due d WHERE r.installation_id = d.installation_id
      ), bypass AS (
        DELETE FROM admission_gate_bypass g USING due d WHERE g.installation_id = d.installation_id
      ), history AS (
        UPDATE admission_audit a SET action = CASE WHEN a.id = d.id THEN 'abandoned_record_put_back' ELSE 'failed_install_baseline' END
        FROM due d WHERE a.installation_id = d.installation_id AND (a.id = d.id OR (a.id > d.id AND a.action = 'install_baseline'))
      )`,
    output: 'SELECT installation_id::text FROM changed UNION SELECT installation_id::text FROM again',
  };
}

/**
 * SQL over the audit row `row` of the installation `installation` (an SQL expression): it belongs to the app that is
 * installed now, not to one removed with its data before. An older policy without a baseline has one history.
 */
export function sinceBaselineSql(row: string, installation: string): string {
  return `${row}.id >= COALESCE((SELECT max(baseline.id) FROM admission_audit baseline
          WHERE baseline.installation_id = ${installation}
            AND baseline.action IN ('install_baseline', 'owner_only_baseline')), 0)`;
}
