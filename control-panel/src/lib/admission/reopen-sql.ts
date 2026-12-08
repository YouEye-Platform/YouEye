/**
 * The SQL that reopens an app's retained (or deleted) admission policy when it is installed again adopting its data
 * (`ensureAppAdmission`), on its own so the database test runs the same text.
 *
 * It refuses (no row) while the installation holds a quarantined record it can't carry over. A per-user record kept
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

/** Data-modifying CTEs and the output select (for `identityStatementRows`): the reopened installation, or none. */
export function reopenRetainedPolicySql(
  policy: { installationId: string; state: 'retained' | 'deleted'; revision: number }, actor: string,
): { ctes: string; output: string } {
  if (policy.state !== 'retained' && policy.state !== 'deleted') throw new Error('Invalid policy state');
  if (!Number.isSafeInteger(policy.revision)) throw new Error('Invalid policy revision');
  const installation = uuid(policy.installationId);
  const owner = uuid(actor);
  return {
    ctes: `changed AS (
        UPDATE admission_policies SET state = 'ready', revision = revision + 1, updated_at = now()
        WHERE installation_id = ${installation} AND state = '${policy.state}'
          AND revision = ${policy.revision}
          AND EXISTS (SELECT 1 FROM identity_users WHERE id = ${owner} AND is_active)
          AND NOT EXISTS (SELECT 1 FROM admission_resources
            WHERE installation_id = ${installation} AND state = 'quarantined'
              AND NOT COALESCE(
                declaration->>'scope' = 'per_user' AND declaration->>'enforcement' = 'app_native'
                AND resource_id = 'user-data:' || private_user_id::text AND owner_id = private_user_id
                AND EXISTS (SELECT 1 FROM admission_user_data_contracts
                  WHERE installation_id = ${installation})
                AND ${GONE_OR_REMOVED_PRINCIPAL}, false))
          ${policy.state === 'deleted' ? `AND NOT EXISTS (SELECT 1 FROM admission_resources
            WHERE installation_id = ${installation} AND (
              (state <> 'deleted' AND NOT COALESCE(
                state = 'quarantined' AND declaration->>'scope' = 'per_user'
                AND declaration->>'enforcement' = 'app_native'
                AND resource_id = 'user-data:' || private_user_id::text AND owner_id = private_user_id
                AND EXISTS (SELECT 1 FROM admission_user_data_contracts
                  WHERE installation_id = ${installation})
                AND ${GONE_OR_REMOVED_PRINCIPAL}, false)) OR (
                (owner_id <> ${owner} OR (private_user_id IS NOT NULL AND private_user_id <> ${owner}))
                AND NOT COALESCE(
                  declaration->>'scope' = 'per_user' AND declaration->>'enforcement' = 'app_native'
                  AND resource_id = 'user-data:' || private_user_id::text AND owner_id = private_user_id
                  AND EXISTS (SELECT 1 FROM admission_user_data_contracts
                    WHERE installation_id = ${installation})
                  AND EXISTS (SELECT 1 FROM admission_principals a WHERE a.id = private_user_id), false))))` : ''}
        RETURNING installation_id, revision
      ), resources AS (
        UPDATE admission_resources r SET
          state = CASE WHEN r.private_user_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM admission_principals a WHERE a.id = r.private_user_id AND a.deleted_at IS NOT NULL)
            THEN 'quarantined' ELSE 'active' END,
          declaration = jsonb_set(declaration, '{state}', CASE WHEN r.private_user_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM admission_principals a WHERE a.id = r.private_user_id AND a.deleted_at IS NOT NULL)
            THEN '"quarantined"'::jsonb ELSE '"active"'::jsonb END)
        WHERE installation_id IN (SELECT installation_id FROM changed) AND state = '${policy.state}'
      ), audited AS (
        INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
        SELECT installation_id, ${owner},
          '${policy.state === 'retained' ? 'retained_data_adopted' : 'empty_data_reinstalled'}',
          revision, '{}'::jsonb FROM changed
      )`,
    output: 'SELECT installation_id::text FROM changed',
  };
}
