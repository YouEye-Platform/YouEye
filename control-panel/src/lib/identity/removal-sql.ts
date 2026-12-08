/**
 * The SQL of a person's Restore (`lib/identity/removal.ts`), on its own so the database test runs the same text.
 *
 * A removal keeps the person's data by quarantining it (`retainUserPrivateData`), which writes one
 * `data_retained_quarantined` audit row per installation. Restore finds those rows written since the removal and,
 * there, hands the person's quarantined records back: `active`, or `retained` where the app was removed keeping its
 * data (as `admission_register_user_data` decides for a new record). Records `deleted` by now are lost. A removal whose
 * mark fails hands back what it kept with the same SQL, so a later removal keeps it again.
 */

/** The removal columns on `identity_users` (additive; an older release sees a removed person as disabled). */
export const IDENTITY_REMOVAL_COLUMNS_SQL = `
    ALTER TABLE identity_users ADD COLUMN IF NOT EXISTS removed_at timestamptz;
    ALTER TABLE identity_users ADD COLUMN IF NOT EXISTS removed_by uuid;
    ALTER TABLE identity_users ADD COLUMN IF NOT EXISTS removal_due_at timestamptz;
    ALTER TABLE identity_users ADD COLUMN IF NOT EXISTS removal_error text;`;

/**
 * The usernames and email addresses of people whose removal is final while YouEye keeps their data. Market apps find a
 * YouEye ID account by username or email, so a new person given either would sign in to the old account and see its
 * data: they stay held until that data is deleted (`releaseHeldNames`). A new table; an older release ignores it.
 */
export const IDENTITY_HELD_NAMES_SQL = `
    CREATE TABLE IF NOT EXISTS identity_held_names (
      removed_id uuid PRIMARY KEY,
      username text NOT NULL,
      email text NOT NULL DEFAULT '',
      since timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS identity_held_names_username ON identity_held_names (lower(username));
    CREATE INDEX IF NOT EXISTS identity_held_names_email ON identity_held_names (lower(email)) WHERE email <> '';`;

const UUID =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: string): string {
  if (!UUID.test(value)) throw new Error('Invalid person');
  return `'${value}'::uuid`;
}

function timestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid removal time');
  return `'${date.toISOString()}'::timestamptz`;
}

/** The installations whose data this removal kept, as `app_id` rows: the apps whose lifecycles Restore takes. */
export function removalAppsSql(userId: string, removedAt: string): string {
  return `SELECT DISTINCT p.app_id FROM admission_audit a JOIN admission_policies p USING (installation_id)
    WHERE a.action = 'data_retained_quarantined' AND a.details->>'principalId' = ${uuid(userId)}::text
      AND a.created_at >= ${timestamp(removedAt)} ORDER BY p.app_id`;
}

/**
 * Data-modifying CTEs and the output select (for `identityStatementRows`): each installation the removal kept data
 * in, with `restored` true where the person's records came back (the policy revision +1, audit `data_restored`).
 */
export function restoreRemovedDataSql(userId: string, actorId: string, removedAt: string): { ctes: string; output: string } {
  const person = uuid(userId);
  return {
    ctes: `kept AS (
      SELECT DISTINCT a.installation_id FROM admission_audit a
      WHERE a.action = 'data_retained_quarantined' AND a.details->>'principalId' = ${person}::text
        AND a.created_at >= ${timestamp(removedAt)}
    ), restored AS (
      UPDATE admission_resources r SET
        state = CASE WHEN p.state = 'retained' THEN 'retained' ELSE 'active' END,
        declaration = jsonb_set(r.declaration, '{state}',
          to_jsonb(CASE WHEN p.state = 'retained' THEN 'retained' ELSE 'active' END))
      FROM admission_policies p
      WHERE p.installation_id = r.installation_id AND p.state <> 'deleted'
        AND r.installation_id IN (SELECT installation_id FROM kept)
        AND r.private_user_id = ${person} AND r.state = 'quarantined'
      RETURNING r.installation_id
    ), changed AS (
      UPDATE admission_policies p SET revision = revision + 1, updated_at = now()
      WHERE installation_id IN (SELECT installation_id FROM restored)
      RETURNING installation_id, revision
    ), audited AS (
      INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT installation_id, ${uuid(actorId)}, 'data_restored', revision,
        jsonb_build_object('principalId', ${person}::text) FROM changed
    )`,
    // Handed back now, or already by a Restore since the removal that failed after its data step (tried again).
    output: `SELECT p.app_id, (c.installation_id IS NOT NULL OR EXISTS (SELECT 1 FROM admission_audit d
        WHERE d.installation_id = k.installation_id AND d.action = 'data_restored'
          AND d.details->>'principalId' = ${person}::text AND d.created_at >= ${timestamp(removedAt)})) AS restored
      FROM kept k JOIN admission_policies p USING (installation_id)
      LEFT JOIN changed c USING (installation_id) ORDER BY p.app_id`,
  };
}
