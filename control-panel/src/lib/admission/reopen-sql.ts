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

/**
 * SQL over the audit row `row` of the installation `installation` (an SQL expression): it belongs to the app that is
 * installed now, not to one removed with its data before. An older policy without a baseline has one history.
 */
export function sinceBaselineSql(row: string, installation: string): string {
  return `${row}.id >= COALESCE((SELECT max(baseline.id) FROM admission_audit baseline
          WHERE baseline.installation_id = ${installation}
            AND baseline.action IN ('install_baseline', 'owner_only_baseline')), 0)`;
}
