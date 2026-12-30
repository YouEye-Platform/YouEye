import {
  evaluateAdmission, isAdmissionPolicy, isResourceOwnership, isAppId, isUuid,
  type AdmissionPolicy, type AdmissionPrincipal, type AdmissionDecision, type ResourceOwnership,
} from '../../../../shared/admission';
import {
  ensureIdentitySchema, identityRows as rows, identityCommand as command,
  identitySql as sql, identitySqlJson as json,
  identityStatementRows as statementRows, identityLockedStatementRows as lockedStatementRows,
} from '@/lib/identity/store';

import { withAppLifecycle } from '../market/update-admission';
import { identityOperation } from '../identity/internal-api';
import { clearForwardAuthCaches } from '../identity/forward-auth-cache';
import { assertRestoredAdmission } from '../backup/app-restore-intent';
import { reopenRetainedPolicySql, sinceBaselineSql, startDeletedPolicyOverSql } from './reopen-sql';
import { gateBypassRules, isGateBypassList, type GateBypassEntry, type GateBypassRule } from './gate-bypass';

export { evaluateAdmission };
const POLICY_SELECT = `
SELECT jsonb_build_object('schemaVersion', p.schema_version, 'appId', p.app_id,
  'installationId', p.installation_id, 'ownerId', p.owner_id, 'mode', p.mode,
  'userIds', p.user_ids, 'groupIds', p.group_ids, 'revision', p.revision,
  'state', p.state, 'publicAccess', p.public_access,
  'createdAt', p.created_at, 'updatedAt', p.updated_at) AS policy,
  COALESCE(o.acknowledged_revision = p.revision, false) AS reconciled
FROM admission_policies p LEFT JOIN admission_outbox o USING (installation_id)`;
function principalSelect(appId?: string) {
  return principalSelectFor(appId ? sql(appId) : null);
}
/** The people as one app sees them: `app` is an SQL expression of its id (a quoted literal, or an outer column). */
function principalSelectFor(app: string | null) {
  return `
    SELECT a.id::text, (a.active AND COALESCE(u.is_active, false)
      ${app ? `AND NOT EXISTS (SELECT 1 FROM admission_resources r JOIN admission_policies p USING (installation_id)
        WHERE p.app_id = ${app} AND r.private_user_id = a.id AND r.state = 'quarantined')` : ''}) AS active,
      a.deleted_at IS NOT NULL AS deleted, m.ui_user_id::text AS "uiUserId",
      COALESCE((SELECT jsonb_agg(g.id::text ORDER BY g.id) FROM admission_groups g
        WHERE g.deleted_at IS NULL AND u.groups ? g.group_key), '[]'::jsonb) AS "groupIds"
    FROM admission_principals a LEFT JOIN identity_users u ON u.id = a.id
    LEFT JOIN admission_ui_mappings m ON m.identity_id = a.id`;
}

async function getAdmissionPolicyHere(appId: string): Promise<AdmissionPolicy | null> {
  await ensureIdentitySchema();
  const result = await rows<{ policy: AdmissionPolicy }>(`${POLICY_SELECT} WHERE p.app_id = ${sql(appId)}`);
  return result[0]?.policy ?? null;
}
async function getAdmissionPrincipalsHere(): Promise<AdmissionPrincipal[]> {
  await ensureIdentitySchema();
  return rows<AdmissionPrincipal>(principalSelect());
}
/** Policy and membership come from one PostgreSQL statement snapshot. */
async function getAdmissionSnapshotHere(appId: string) {
  await ensureIdentitySchema();
  const [snapshot] = await rows<{ policy: AdmissionPolicy; reconciled: boolean; principals: AdmissionPrincipal[] }>(`
    WITH policy AS (${POLICY_SELECT} WHERE p.app_id = ${sql(appId)}),
      principals AS (${principalSelect(appId)})
    SELECT policy.*, COALESCE((SELECT jsonb_agg(principals) FROM principals), '[]'::jsonb) AS principals
    FROM policy`);
  return snapshot ?? null;
}
/**
 * Every app's snapshot (as getAdmissionSnapshot gives one), in one statement: what the projection loop reads each round
 * to see which apps changed, instead of one call per app.
 */
async function getAdmissionSnapshotsHere() {
  await ensureIdentitySchema();
  return rows<{ policy: AdmissionPolicy; reconciled: boolean; principals: AdmissionPrincipal[] }>(`
    SELECT policy.policy, policy.reconciled, COALESCE((SELECT jsonb_agg(principals)
      FROM (${principalSelectFor("policy.policy->>'appId'")}) principals), '[]'::jsonb) AS principals
    FROM (${POLICY_SELECT}) policy ORDER BY policy.policy->>'appId'`);
}
async function evaluateAppAdmissionHere(appId: string, identityUserId: string): Promise<AdmissionDecision> {
  if (!isAppId(appId) || !isUuid(identityUserId)) return evaluateAdmission(null, null);
  await ensureIdentitySchema();
  const [record] = await rows<{ policy: AdmissionPolicy; reconciled: boolean; principal: AdmissionPrincipal | null }>(`
    WITH policy AS (${POLICY_SELECT} WHERE p.app_id = ${sql(appId)}),
      principal AS (${principalSelect(appId)} WHERE a.id = ${sql(identityUserId)}::uuid)
    SELECT policy.*, (SELECT to_jsonb(principal) FROM principal) AS principal FROM policy`);
  return evaluateAdmission(record && !record.reconciled
    ? { ...record.policy, state: 'pending' } : record?.policy, record?.principal);
}
async function evaluateClientAdmissionHere(clientId: string, identityUserId: string): Promise<AdmissionDecision> {
  await ensureIdentitySchema();
  const mapped = await rows<{ app_id: string | null; platform_access: boolean }>(`
    SELECT p.app_id, c.platform_access FROM admission_clients c
    LEFT JOIN admission_policies p USING (installation_id) WHERE c.client_id = ${sql(clientId)}`);
  if (mapped[0]?.platform_access) {
    const principal = (await getAdmissionPrincipals()).find(u => u.id === identityUserId);
    return { allowed: Boolean(principal?.active && !principal.deleted),
      reason: principal?.active && !principal.deleted ? 'allowed' : 'inactive_user',
      installationId: null, revision: null };
  }
  return mapped[0]?.app_id ? evaluateAppAdmission(mapped[0].app_id, identityUserId)
    : { allowed: false, reason: 'unknown_app', installationId: null, revision: null };
}
async function clientTokenRevokedHere(clientId: string, userId: string, issuedAt: number): Promise<boolean> {
  await ensureIdentitySchema();
  const cutoff = await rows<{ revoked: boolean }>(`SELECT revoked_before >= to_timestamp(${sql(issuedAt)})
    AS revoked FROM admission_client_cutoffs WHERE client_id = ${sql(clientId)} AND user_id = ${sql(userId)}::uuid`);
  return Boolean(cutoff[0]?.revoked);
}

/** Reconcile reserved namespaces, including identities added while uninstalled. */
async function reserveAppUserDataHere(installationId: string, declare = true): Promise<void> {
  if (!isUuid(installationId)) throw new Error('Invalid installation identity');
  await ensureIdentitySchema();
  await command(`BEGIN;
    SELECT pg_advisory_xact_lock(hashtext('youeye-admission-lifecycle'));
    ${declare ? `INSERT INTO admission_user_data_contracts (installation_id)
      VALUES (${sql(installationId)}::uuid) ON CONFLICT DO NOTHING;` : ''}
    SELECT admission_register_user_data(id) FROM admission_principals
      WHERE EXISTS (SELECT 1 FROM admission_user_data_contracts
        WHERE installation_id = ${sql(installationId)}::uuid);
    COMMIT;`);
}

/** Who a newly created policy admits: the household (the default for a new install) or the owner only. */
export type InstallAccessMode = 'all_users' | 'owner';
export const isInstallAccessMode = (value: unknown): value is InstallAccessMode =>
  value === 'all_users' || value === 'owner';

/** A refusal the installer knows by its name, which travels from YouEye ID (install-tracker.ts sensitivitySafeInstallError). */
const refusal = (name: 'KeptDataOwnerError' | 'KeptDataChoiceError' | 'SetAsideAppDataError' | 'AppLeftoversError', message: string) =>
  Object.assign(new Error(message), { name });

/** Shown as it is (AppLeftoversError). */
export const appLeftoversMessage = (appId: string) => `Parts of an earlier ${appId} installation are still on this box, `
  + `so nothing was installed. Remove them first: youeye app remove ${appId} --force --delete-data (deletes its data too)`;

/** Why a removed app's record did not open: data that is set aside, else what `otherwise` says. */
async function reopenRefusal(installationId: string, otherwise: string): Promise<Error> {
  const setAside = await rows(`SELECT 1 FROM admission_resources
    WHERE installation_id = ${sql(installationId)}::uuid AND state = 'quarantined'`);
  return setAside.length ? refusal('SetAsideAppDataError', `${otherwise} (explicit data disposition)`) : new Error(otherwise);
}

/**
 * Explicit baseline/adoption; no first-user fallback. Existing policy survives
 * updates and a reinstall over kept data, which only its active owner may reopen.
 * `mode` applies when the policy is created, and again when an app removed with its data is installed: a new install
 * defaults to the whole household; a policy created
 * for an app that is already installed (`installed`, a recovery path) stays owner-only, as before 0.6.20.
 */
async function ensureAppAdmissionHere(input: {
  appId: string; actorId?: string; clientId?: string; installed?: boolean;
  adoptRetainedData?: boolean;
  mode?: InstallAccessMode;
  /** The installing administrator chose "everyone" for an app with YouEye sign-in on (where "Only me" is the
   * default): recorded in the baseline, so a later reinstall keeps it. */
  chosen?: boolean;
  /** Internal backup recovery; validated immutable bindings, never request input. */
  restoredIdentity?: { installationId: string; ownerId: string };
  routes: Array<{ host: string; pathPrefix?: string }>;
}): Promise<AdmissionPolicy> {
  if (!isAppId(input.appId) || (input.actorId && !isUuid(input.actorId))) throw new Error('Invalid installation principal');
  if (input.mode !== undefined && !isInstallAccessMode(input.mode)) throw new Error('Invalid install access mode');
  const mode: InstallAccessMode = input.mode ?? (input.installed ? 'owner' : 'all_users');
  await ensureIdentitySchema();
  if (input.restoredIdentity) {
    assertRestoredAdmission(await getAdmissionPolicy(input.appId), input.restoredIdentity);
  }
  await command(`BEGIN;
    SELECT pg_advisory_xact_lock(hashtext('youeye-admission-lifecycle'));
    WITH inserted AS (INSERT INTO admission_policies (app_id, owner_id, state, mode)
    SELECT ${sql(input.appId)}, u.id, 'ready', ${sql(mode)} FROM identity_users u
    WHERE u.is_active AND u.id = ${input.actorId ? `${sql(input.actorId)}::uuid`
      : '(SELECT owner_user_id FROM identity_appliance_claim WHERE singleton)'}
    ON CONFLICT (app_id) DO NOTHING RETURNING installation_id, owner_id, revision)
    INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
    SELECT installation_id, owner_id, 'install_baseline', revision, ${json({ mode, ...(input.chosen === true ? { chosen: true } : {}) })} FROM inserted;
    COMMIT;`);
  const policy = await getAdmissionPolicy(input.appId);
  if (!isAdmissionPolicy(policy)) throw new Error('Application needs owner resolution');
  if (input.restoredIdentity) assertRestoredAdmission(policy, input.restoredIdentity);
  if (policy.state === 'retained') {
    if (input.installed) throw new Error('Retained data requires a later authenticated adoption');
    const actor = input.actorId;
    if (actor && actor !== policy.ownerId) throw refusal('KeptDataOwnerError', 'Retained application data requires explicit owner adoption');
    if (input.adoptRetainedData !== true) throw refusal('KeptDataChoiceError', 'Retained application data requires an explicit adoption request');
    if (!actor) throw new Error('Retained application data requires explicit owner adoption');
    const { ctes, output } = reopenRetainedPolicySql(
      { installationId: policy.installationId, state: policy.state, revision: Number(policy.revision) }, actor);
    const reopened = await statementRows<{ installation_id: string }>(ctes, output);
    if (!reopened.length) throw await reopenRefusal(policy.installationId, 'Reinstall requires active owner and explicit data disposition');
  } else if (policy.state === 'deleted') {
    // Removed with its data: a new app, of whoever installs it (startDeletedPolicyOverSql).
    if (input.installed) throw new Error('Retained data requires a later authenticated adoption');
    if (!input.actorId) throw new Error('Reinstall requires a signed-in administrator');
    const { ctes, output } = startDeletedPolicyOverSql(
      { installationId: policy.installationId, revision: Number(policy.revision) }, input.actorId, { mode, chosen: input.chosen });
    const reopened = await lockedStatementRows<{ installation_id: string }>('youeye-admission-lifecycle', ctes, output);
    if (!reopened.length) throw await reopenRefusal(policy.installationId, 'Reinstall requires an active administrator and explicit data disposition');
  } else if (policy.state !== 'ready' && !(input.installed && ['pending','quarantined'].includes(policy.state))
    && !(input.restoredIdentity && policy.state === 'pending')) {
    throw policy.state === 'pending' ? refusal('AppLeftoversError', appLeftoversMessage(input.appId))
      : refusal('SetAsideAppDataError', 'Application ownership is quarantined');
  }
  for (const route of input.routes) {
    const host = route.host.toLowerCase();
    const prefix = route.pathPrefix || '/';
    if (!/^[a-z0-9.-]+$/.test(host) || !prefix.startsWith('/') || prefix.includes('?') || prefix.includes('#')) {
      throw new Error('Invalid installed route');
    }
    // A collision cannot silently move an existing route to another installation.
    await command(`INSERT INTO admission_routes (host, path_prefix, installation_id)
      VALUES (${sql(host)}, ${sql(prefix)}, ${sql(policy.installationId)}::uuid)
      ON CONFLICT (host, path_prefix) DO NOTHING`);
    const verified = await rows<{ installation_id: string }>(`SELECT installation_id::text FROM admission_routes
      WHERE host = ${sql(host)} AND path_prefix = ${sql(prefix)}`);
    if (verified[0]?.installation_id !== policy.installationId) throw new Error('Installed route belongs to another app');
  }
  if (input.clientId) {
    await command(`INSERT INTO admission_clients (client_id, installation_id)
      VALUES (${sql(input.clientId)}, ${sql(policy.installationId)}::uuid)
      ON CONFLICT (client_id) DO NOTHING`);
    const verified = await rows<{ installation_id: string }>(`SELECT installation_id::text FROM admission_clients
      WHERE client_id = ${sql(input.clientId)}`);
    if (verified[0]?.installation_id !== policy.installationId) throw new Error('Client belongs to another app');
  }
  return (await getAdmissionPolicy(input.appId))!;
}

/** Let go of these hosts of the app (a web address an update dropped, or added and then rolled back). */
async function forgetAppAdmissionRoutesHere(appId: string, hosts: readonly string[]): Promise<void> {
  if (!hosts.length) return;
  if (!isAppId(appId) || hosts.some((host) => !/^[a-z0-9.-]+$/.test(host))) throw new Error('Invalid installed route');
  const policy = await getAdmissionPolicy(appId);
  if (!policy) return;
  await command(`DELETE FROM admission_routes WHERE installation_id = ${sql(policy.installationId)}::uuid
    AND host IN (${hosts.map((host) => sql(host)).join(', ')})`);
  clearForwardAuthCaches();
}

async function resolveAdmissionRouteHere(host: string, path: string): Promise<AdmissionPolicy | null> {
  await ensureIdentitySchema();
  if (!/^[a-z0-9.-]+$/.test(host) || !path.startsWith('/')) return null;
  const match = await rows<{ app_id: string }>(`
    SELECT p.app_id FROM admission_routes r JOIN admission_policies p USING (installation_id)
    WHERE r.host = ${sql(host)} AND (${sql(path)} = r.path_prefix OR r.path_prefix = '/'
      OR left(${sql(path)}, length(r.path_prefix) + 1) = r.path_prefix || '/')
    ORDER BY length(r.path_prefix) DESC LIMIT 1`);
  return match[0] ? getAdmissionPolicy(match[0].app_id) : null;
}
/**
 * Every admission route on a host with its app's policy, for in-memory matching, and the paths of that app the gate
 * lets through on the app's own key on this host (`gateBypass`, manifest `gate_bypass:`; absent when none).
 */
async function listAdmissionHostRoutesHere(host: string): Promise<Array<{ pathPrefix: string; policy: AdmissionPolicy; gateBypass?: GateBypassRule[] }>> {
  await ensureIdentitySchema();
  if (!/^[a-z0-9.-]+$/.test(host)) return [];
  const routes = await rows<{ path_prefix: string; app_id: string }>(`
    SELECT r.path_prefix, p.app_id FROM admission_routes r JOIN admission_policies p USING (installation_id)
    WHERE r.host = ${sql(host)}`);
  const policies = new Map<string, AdmissionPolicy | null>();
  for (const appId of new Set(routes.map(route => route.app_id))) policies.set(appId, await getAdmissionPolicy(appId));
  const bypass = new Map<string, GateBypassRule[]>();
  if (routes.length) {
    for (const rule of await rows<{ installation_id: string; path: string; prefix: boolean; methods: string[] }>(`
      SELECT installation_id::text, path, prefix, methods FROM admission_gate_bypass WHERE host = ${sql(host)}
      ORDER BY installation_id, path, prefix`)) {
      if (!Array.isArray(rule.methods)) continue;
      const list = bypass.get(rule.installation_id) ?? [];
      list.push({ path: rule.path, prefix: rule.prefix === true, methods: rule.methods.filter(m => typeof m === 'string') });
      bypass.set(rule.installation_id, list);
    }
  }
  return routes.flatMap(route => {
    const policy = policies.get(route.app_id);
    if (!policy) return [];
    const gateBypass = bypass.get(policy.installationId);
    return [{ pathPrefix: route.path_prefix, policy, ...(gateBypass?.length ? { gateBypass } : {}) }];
  });
}
export async function updateAdmissionPolicy(input: {
  actorId: string; expectedRevision: number; policy: AdmissionPolicy;
}): Promise<AdmissionPolicy> {
  return withAppLifecycle(input.policy.appId, () => updateAdmissionPolicyUnderLifecycle(input));
}
async function updateAdmissionPolicyUnderLifecycleHere(input: {
  actorId: string; expectedRevision: number; policy: AdmissionPolicy;
}): Promise<AdmissionPolicy> {
  if (!isUuid(input.actorId) || !isAdmissionPolicy(input.policy)
    || input.expectedRevision !== input.policy.revision) throw new Error('Invalid admission policy');
  await ensureIdentitySchema();
  const p = input.policy;
  const changed = await statementRows<{ installation_id: string }>(`
    actor AS (
      SELECT id FROM identity_users WHERE id = ${sql(input.actorId)}::uuid AND is_admin AND is_active FOR UPDATE
    ), valid_owner AS (
      SELECT id FROM identity_users WHERE id = ${sql(p.ownerId)}::uuid AND is_active FOR UPDATE
    ), eligible AS (
      -- (Somebody chosen and then removed stays chosen: they get in nowhere, and again when they are restored.)
      SELECT * FROM admission_policies WHERE app_id = ${sql(p.appId)}
        AND installation_id = ${sql(p.installationId)}::uuid
        AND revision = ${sql(input.expectedRevision)} AND state IN ('ready','quarantined')
        -- (The owner it has stays too: an app whose owner was deactivated can still be closed, or given to somebody else.)
        AND EXISTS (SELECT 1 FROM actor) AND (owner_id = ${sql(p.ownerId)}::uuid OR EXISTS (SELECT 1 FROM valid_owner))
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${json(p.userIds)}) ids(id)
          WHERE NOT admission_policies.user_ids ? ids.id AND NOT EXISTS (SELECT 1 FROM identity_users u WHERE u.id::text = ids.id AND u.is_active))
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${json(p.groupIds)}) ids(id)
          WHERE NOT admission_policies.group_ids ? ids.id AND NOT EXISTS (SELECT 1 FROM admission_groups g WHERE g.id::text = ids.id AND g.deleted_at IS NULL))
      FOR UPDATE
    ), changed AS (
      UPDATE admission_policies SET owner_id = ${sql(p.ownerId)}::uuid, mode = ${sql(p.mode)},
        user_ids = ${json(p.userIds)}, group_ids = ${json(p.groupIds)}, public_access = ${sql(p.publicAccess)},
        revision = revision + 1, updated_at = now()
      WHERE installation_id IN (SELECT installation_id FROM eligible)
        AND (owner_id <> ${sql(p.ownerId)}::uuid OR mode <> ${sql(p.mode)}
          OR public_access <> ${sql(p.publicAccess)}
          OR NOT (user_ids @> ${json(p.userIds)} AND user_ids <@ ${json(p.userIds)})
          OR NOT (group_ids @> ${json(p.groupIds)} AND group_ids <@ ${json(p.groupIds)}))
      RETURNING installation_id, revision
    ), audited AS (
      INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT installation_id, ${sql(input.actorId)}::uuid, 'policy_changed', revision,
        ${json({ mode: p.mode, ownerId: p.ownerId, userIds: p.userIds, groupIds: p.groupIds, publicAccess: p.publicAccess })}
      FROM changed
    )`, 'SELECT installation_id::text FROM eligible');
  if (!changed.length) throw new Error('Policy conflict, invalid principal, or administrator required');
  clearForwardAuthCaches();
  return (await getAdmissionPolicy(p.appId))!;
}
/**
 * Install-time public access, called by the install that holds the app's lifecycle. `publicAccess` is the result the
 * install asks for (default true: open). The manifest default (`explicit: false`) applies only while no
 * administrator has decided this installation's access: neither changed its policy nor chose at an install (since the app was last installed new), so a
 * reinstall over kept data never overrides an earlier decision; an explicit choice by the installing administrator always applies:
 * its "Only <site> users" switch on closes a policy a reinstall kept open. An explicit choice is recorded
 * even when the policy already matched it (a closed app installed closed), so a later reinstall that takes the
 * manifest default keeps it. Returns whether public access is now on.
 */
async function applyInstallPublicAccessHere(input: {
  appId: string; actorId: string; explicit: boolean; publicAccess?: boolean;
}): Promise<boolean> {
  if (!isAppId(input.appId) || !isUuid(input.actorId)) throw new Error('Invalid installation principal');
  const target = input.publicAccess ?? true;
  await ensureIdentitySchema();
  const details = json({ publicAccess: target, source: input.explicit ? 'administrator' : 'manifest' });
  await statementRows<{ installation_id: string }>(`
    actor AS (
      SELECT id FROM identity_users WHERE id = ${sql(input.actorId)}::uuid AND is_admin AND is_active FOR UPDATE
    ), eligible AS (
      SELECT p.installation_id, p.public_access, p.revision FROM admission_policies p WHERE p.app_id = ${sql(input.appId)}
        AND p.state = 'ready' AND EXISTS (SELECT 1 FROM actor)
        ${input.explicit ? '' : `AND NOT EXISTS (SELECT 1 FROM admission_audit a
          WHERE a.installation_id = p.installation_id AND ${sinceBaselineSql('a', 'p.installation_id')}
            AND (a.action = 'policy_changed'
            OR (a.action = 'public_access_at_install' AND a.details->>'source' = 'administrator')))`}
      FOR UPDATE
    ), changed AS (
      UPDATE admission_policies SET public_access = ${sql(target)}, revision = revision + 1, updated_at = now()
      WHERE installation_id IN (SELECT installation_id FROM eligible WHERE public_access <> ${sql(target)})
      RETURNING installation_id, revision
    ), audited AS (
      INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT installation_id, ${sql(input.actorId)}::uuid, 'public_access_at_install', revision, ${details}
      FROM changed${input.explicit ? `
      UNION ALL
      SELECT installation_id, ${sql(input.actorId)}::uuid, 'public_access_at_install', revision, ${details}
      FROM eligible WHERE public_access = ${sql(target)}` : ''}
    )`, 'SELECT installation_id::text FROM changed');
  clearForwardAuthCaches();
  return (await getAdmissionPolicy(input.appId))?.publicAccess === true;
}

/**
 * SQL over the policy `p`: an "everyone" no administrator ever chose people for (closeGateForYouEyeSignIn's rule).
 * An install with YouEye sign-in that chose "everyone" (since 0.10.0 its baseline says `chosen`) counts as a choice.
 * Only the app as it is installed now counts: a choice made before it was removed with its data does not.
 */
const UNCHOSEN_EVERYONE = `(p.mode = 'all_users' AND p.user_ids = '[]'::jsonb
        AND p.group_ids = '[]'::jsonb AND NOT EXISTS (SELECT 1 FROM admission_audit i
          WHERE i.installation_id = p.installation_id AND ${sinceBaselineSql('i', 'p.installation_id')}
            AND i.action = 'install_baseline' AND i.details->>'chosen' = 'true')
        AND NOT EXISTS (SELECT 1 FROM admission_audit a
          WHERE a.installation_id = p.installation_id AND ${sinceBaselineSql('a', 'p.installation_id')}
            AND a.action = 'policy_changed'
            AND (COALESCE(a.details->>'mode', 'all_users') <> 'all_users'
              OR COALESCE(a.details->'userIds', '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb)
              OR COALESCE(a.details->'groupIds', '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb)
              OR NOT EXISTS (SELECT 1 FROM admission_audit b WHERE b.installation_id = p.installation_id
                AND ${sinceBaselineSql('b', 'p.installation_id')} AND b.action = 'install_baseline' AND b.details->>'mode' = 'all_users')
              OR EXISTS (SELECT 1 FROM admission_audit c WHERE c.installation_id = p.installation_id
                AND ${sinceBaselineSql('c', 'p.installation_id')} AND c.action = 'public_access_closed_youeye_sign_in' AND c.revision < a.revision
                AND COALESCE(c.details->>'mode', 'all_users') <> 'all_users'))))`;

/**
 * Whether the app's policy is an "everyone" nobody chose: an install or reinstall with YouEye sign-in on makes it
 * "Only me" (the reinstall dialog says so before it starts).
 */
/** SQL over the policy `p`: an install has reopened it since it was made (a reinstall over a kept policy). */
const REINSTALLED = `EXISTS (SELECT 1 FROM admission_audit r WHERE r.installation_id = p.installation_id
        AND ${sinceBaselineSql('r', 'p.installation_id')} AND r.action IN ('retained_data_adopted', 'empty_data_reinstalled'))`;

async function unchosenEveryoneHere(appId: string): Promise<boolean> {
  if (!isAppId(appId)) throw new Error('Invalid app');
  await ensureIdentitySchema();
  return (await rows(`SELECT 1 FROM admission_policies p WHERE p.app_id = ${sql(appId)} AND ${UNCHOSEN_EVERYONE}`)).length > 0;
}

/**
 * Closes an app's gate (public access off) because the app now signs in with YouEye only: its own login is off behind
 * YouEye's proxy (manifest `gate_bypass:`, the owner's choice), so an open address would let anyone in. Called by the
 * update that moves an installed app there (before the new release runs), by every install or reinstall with YouEye
 * sign-in on, and once by the Control Panel's start after the release that added the reinstall's rule.
 * Who may enter stays as it is, except with `onlyMeUnlessChosen` (the update that moves an app there, an install or
 * reinstall that did not ask for everyone, that start): "everyone" that no administrator ever chose people for becomes
 * "Only me", because everyone let in is the app's administrator. Only a `policy_changed` row that set people counts as
 * a choice ("Only me", users or groups), or any change of a policy that did not start as "everyone" (made "Only me" at
 * install or by a recovery path: its "everyone" was chosen), or one made after YouEye sign-in left the policy on fewer
 * people than everyone (an administrator who opened it to everyone again chose it); one that only turned "Only users"
 * on or off, or changed the owner, of an install that started as "everyone" does not. Audited as
 * `public_access_closed_youeye_sign_in` (with `at` and the release) by the administrator who acts, or by the app's
 * owner for an unattended update or the start.
 */
async function closeGateForYouEyeSignInHere(input: {
  appId: string; actorId?: string; at: 'install' | 'update' | 'start'; version?: string; onlyMeUnlessChosen?: boolean;
  /** Narrow only a policy a reinstall kept (the start pass: a first install on 0.9 that chose "everyone" left no
   * mark, and an update into YouEye sign-in already narrowed the rest). */
  reinstalledOnly?: boolean;
}): Promise<{ closed: boolean; onlyMe: boolean }> {
  if (!isAppId(input.appId) || (input.actorId !== undefined && !isUuid(input.actorId))) throw new Error('Invalid app');
  await ensureIdentitySchema();
  const details = json({ publicAccess: false, at: input.at, ...(input.version ? { version: String(input.version).slice(0, 128) } : {}) });
  const actor = input.actorId
    ? `(SELECT id FROM admission_principals WHERE id = ${sql(input.actorId)}::uuid)` : 'NULL::uuid';
  const onlyMe = input.onlyMeUnlessChosen !== true ? 'false' : input.reinstalledOnly === true ? REINSTALLED : 'true';
  const changed = await statementRows<{ installation_id: string; was_public: boolean; only_me: boolean }>(`
    eligible AS (
      SELECT p.installation_id, p.public_access, ${onlyMe} AND ${UNCHOSEN_EVERYONE} AS unchosen
      FROM admission_policies p WHERE p.app_id = ${sql(input.appId)} AND p.state IN ('ready','pending','quarantined')
      FOR UPDATE OF p
    ), changed AS (
      UPDATE admission_policies p SET public_access = false,
        mode = CASE WHEN e.unchosen THEN 'owner' ELSE p.mode END, revision = p.revision + 1, updated_at = now()
      FROM eligible e WHERE p.installation_id = e.installation_id AND (e.public_access OR e.unchosen)
      RETURNING p.installation_id, p.revision, p.owner_id, p.mode, e.public_access AS was_public, e.unchosen AS only_me
    ), audited AS (
      INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT installation_id, COALESCE(${actor}, owner_id), 'public_access_closed_youeye_sign_in', revision,
        ${details} || jsonb_build_object('mode', mode)
      FROM changed
    )`, 'SELECT installation_id::text, was_public, only_me FROM changed');
  clearForwardAuthCaches();
  return { closed: changed.some(row => row.was_public === true), onlyMe: changed.some(row => row.only_me === true) };
}

/** The pass `narrowYouEyeSignInOnce` records when it has run. */
export const YOUEYE_SIGN_IN_ONLY_ME_PASS = 'youeye-sign-in-only-me';

/**
 * Once per box, at the first Control Panel start of the release that made a reinstall with YouEye sign-in start at
 * "Only me": the same rule (`closeGateForYouEyeSignIn` with `onlyMeUnlessChosen`) for each app given (the installed
 * apps that sign in with YouEye only), so a policy an earlier reinstall kept as "everyone" nobody chose is "Only me"
 * too. Only reinstalled policies: a first install on 0.9 that chose "everyone" left no mark of the choice. Audited
 * with `at: 'start'` and the release; a policy anyone chose, or one already closed and narrower, is left as it is (an
 * open gate, which YouEye sign-in never leaves, is closed). Recorded as done only when every app was checked; an error leaves it to the next start. Returns the apps
 * made "Only me", or null when the pass had already run.
 */
async function narrowYouEyeSignInOnceHere(input: { appIds: string[]; release: string }): Promise<string[] | null> {
  if (!Array.isArray(input.appIds) || !input.appIds.every(isAppId)) throw new Error('Invalid app');
  const release = String(input.release ?? '').slice(0, 128);
  if (!release) throw new Error('Invalid release');
  await ensureIdentitySchema();
  if ((await rows(`SELECT 1 FROM admission_passes WHERE name = ${sql(YOUEYE_SIGN_IN_ONLY_ME_PASS)}`)).length) return null;
  const narrowed: string[] = [];
  for (const appId of input.appIds) {
    const { onlyMe } = await closeGateForYouEyeSignInHere({ appId, at: 'start', version: release, onlyMeUnlessChosen: true,
      reinstalledOnly: true });
    if (onlyMe) narrowed.push(appId);
  }
  await command(`INSERT INTO admission_passes (name, release) VALUES (${sql(YOUEYE_SIGN_IN_ONLY_ME_PASS)}, ${sql(release)})
    ON CONFLICT (name) DO NOTHING`);
  return narrowed;
}

/**
 * The switch "Sign in with YouEye" in an app's Access settings, on the gate's side (the caller renders the app again).
 * On closes the gate (who may enter stays); off leaves it as it is: the app's own login is back and "Only users" is
 * unlocked, so an administrator may open it there. Audited as `youeye_sign_in_on` or `youeye_sign_in_off` by the
 * administrator, also when the gate did not change. Returns the gate after it.
 */
async function switchYouEyeSignInGateHere(input: {
  appId: string; actorId: string; on: boolean;
}): Promise<{ publicAccess: boolean }> {
  if (!isAppId(input.appId) || !isUuid(input.actorId)) throw new Error('Invalid app');
  await ensureIdentitySchema();
  // On closes the gate; off leaves it as it is (an administrator opens it with "Only users").
  const target = input.on ? 'false' : 'e.public_access';
  const rowsChanged = await statementRows<{ public_access: boolean }>(`
    eligible AS (
      SELECT installation_id, public_access, revision, owner_id FROM admission_policies
      WHERE app_id = ${sql(input.appId)} AND state IN ('ready','pending','quarantined')
      FOR UPDATE
    ), changed AS (
      UPDATE admission_policies p SET public_access = ${target}, revision = p.revision + 1, updated_at = now()
      FROM eligible e WHERE p.installation_id = e.installation_id AND p.public_access <> ${target}
      RETURNING p.installation_id, p.revision, p.public_access
    ), audited AS (
      INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT e.installation_id, COALESCE((SELECT id FROM admission_principals WHERE id = ${sql(input.actorId)}::uuid), e.owner_id),
        ${sql(input.on ? 'youeye_sign_in_on' : 'youeye_sign_in_off')}, COALESCE(c.revision, e.revision),
        jsonb_build_object('youeyeSignIn', ${input.on ? 'true' : 'false'}, 'publicAccess', COALESCE(c.public_access, e.public_access))
      FROM eligible e LEFT JOIN changed c USING (installation_id)
    )`, 'SELECT COALESCE(c.public_access, e.public_access) AS public_access FROM eligible e LEFT JOIN changed c USING (installation_id)');
  if (!rowsChanged.length) throw new Error('The app has no access policy');
  clearForwardAuthCaches();
  return { publicAccess: rowsChanged[0].public_access === true };
}

/**
 * The installation's bypass list (manifest `gate_bypass:`, from its install record) on its own host, replacing what
 * was there (another host's rows too: the address changed). Written only when it differs; forward auth in this
 * process sees a change at once, and others' caches within their 10 s.
 */
async function setGateBypassHere(installationId: string, host: string, entries: GateBypassEntry[]): Promise<void> {
  if (!isUuid(installationId) || !/^[a-z0-9.-]+$/.test(host) || !isGateBypassList(entries)) {
    throw new Error('Invalid gate bypass list');
  }
  await ensureIdentitySchema();
  const wanted = new Map<string, { path: string; prefix: boolean; methods: string[]; why: string }>();
  for (const entry of entries) {
    for (const rule of gateBypassRules([entry])) {
      const key = `${rule.path}|${rule.prefix}`;
      const known = wanted.get(key);
      // The schema refuses a path listed twice; a record that has one keeps every method it names, once.
      if (known) known.methods = [...new Set([...known.methods, ...rule.methods])];
      else wanted.set(key, { ...rule, why: entry.why });
    }
  }
  const current = await rows<{ host: string; path: string; prefix: boolean; methods: string[]; why: string }>(`
    SELECT host, path, prefix, methods, why FROM admission_gate_bypass
    WHERE installation_id = ${sql(installationId)}::uuid ORDER BY host, path, prefix`);
  const same = current.length === wanted.size && current.every(row => {
    const want = wanted.get(`${row.path}|${row.prefix}`);
    return row.host === host && want !== undefined && want.why === row.why
      && JSON.stringify(row.methods) === JSON.stringify(want.methods);
  });
  if (same) return;
  await command(`BEGIN;
    DELETE FROM admission_gate_bypass WHERE installation_id = ${sql(installationId)}::uuid;
    ${[...wanted.values()].map(rule => `INSERT INTO admission_gate_bypass (installation_id, host, path, prefix, methods, why)
      VALUES (${sql(installationId)}::uuid, ${sql(host)}, ${sql(rule.path)}, ${rule.prefix ? 'true' : 'false'},
        ${json(rule.methods)}, ${sql(rule.why)});`).join('\n    ')}
    COMMIT;`);
  clearForwardAuthCaches();
}

async function saveResourceOwnershipHere(resource: ResourceOwnership): Promise<void> {
  if (!isResourceOwnership(resource)) throw new Error('Invalid persistent resource declaration');
  await ensureIdentitySchema();
  const saved = await rows<{ resource_id: string }>(`
    INSERT INTO admission_resources (installation_id, resource_id, declaration, owner_id, private_user_id, state)
    SELECT installation_id, ${sql(resource.resourceId)}, ${json(resource)}, ${sql(resource.ownerId)}::uuid,
      ${resource.identityUserId ? `${sql(resource.identityUserId)}::uuid` : 'NULL'}, ${sql(resource.state)}
    FROM admission_policies p WHERE installation_id = ${sql(resource.installationId)}::uuid
      AND app_id = ${sql(resource.appId)} AND (
        owner_id = ${sql(resource.ownerId)}::uuid
        OR (${sql(resource.scope)} = 'per_user' AND ${sql(resource.ownerId)} = ${sql(resource.identityUserId)})
        OR EXISTS (
          SELECT 1 FROM admission_shares s WHERE s.id::text = ${sql(resource.shareId)}
            AND s.owner_id = ${sql(resource.ownerId)}::uuid AND s.deleted_at IS NULL
        ))
      AND EXISTS (SELECT 1 FROM admission_principals a WHERE a.id = ${sql(resource.ownerId)}::uuid
        AND a.active AND a.deleted_at IS NULL)
      AND (${sql(resource.identityUserId)} IS NULL OR EXISTS (
        SELECT 1 FROM admission_principals a LEFT JOIN admission_ui_mappings m ON m.identity_id = a.id
        WHERE a.id::text = ${sql(resource.identityUserId)} AND a.active AND a.deleted_at IS NULL
          AND (${sql(resource.uiUserId)} IS NULL OR m.ui_user_id::text = ${sql(resource.uiUserId)})
      ))
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${json(resource.consumerIds)}) consumer(id)
        WHERE NOT EXISTS (SELECT 1 FROM admission_policies p WHERE p.installation_id::text = consumer.id))
    ON CONFLICT (installation_id, resource_id) DO UPDATE SET declaration = EXCLUDED.declaration
      WHERE admission_resources.declaration = EXCLUDED.declaration
    RETURNING resource_id`);
  if (!saved.length) throw new Error('Resource ownership mismatch; explicit disposition required');
}

async function getAdmissionResourceOwnersHere(appId: string): Promise<Record<string, string>> {
  await ensureIdentitySchema();
  const resources = await rows<{ resource_id: string; owner_id: string }>(`
    SELECT r.resource_id, r.owner_id::text FROM admission_resources r
    JOIN admission_policies p USING (installation_id) WHERE p.app_id = ${sql(appId)}`);
  return Object.fromEntries(resources.filter(r => r.resource_id.startsWith('volume:'))
    .map(r => [r.resource_id.slice('volume:'.length), r.owner_id]));
}
async function setAdmissionAppEnabledHere(appId: string, installationId: string, enabled: boolean) {
  await ensureIdentitySchema();
  await command(`UPDATE admission_policies SET state = ${sql(enabled ? 'ready' : 'pending')},
    revision = revision + 1, updated_at = now()
    WHERE app_id = ${sql(appId)} AND installation_id = ${sql(installationId)}::uuid
      AND state = ${sql(enabled ? 'pending' : 'ready')}`);
}
/** Who has signed in to each app with YouEye ID in a session that is still kept: the app has (or is making) their account. */
async function listAppSignInsHere(): Promise<Array<{ app_id: string; user_id: string }>> {
  await ensureIdentitySchema();
  return rows<{ app_id: string; user_id: string }>(`
    SELECT DISTINCT p.app_id, s.user_id::text AS user_id FROM identity_session_clients s
    JOIN admission_clients c USING (client_id) JOIN admission_policies p USING (installation_id)`);
}

// ─── YouEye ID's internal API (lib/identity/internal-api.ts): each runs in YouEye ID. The app locks stay the Control
// Panel's (updateAdmissionPolicy above takes the app's before it asks).
export const getAdmissionPolicy = identityOperation('admission.getAdmissionPolicy', getAdmissionPolicyHere);
export const getAdmissionPrincipals = identityOperation('admission.getAdmissionPrincipals', getAdmissionPrincipalsHere);
export const getAdmissionSnapshot = identityOperation('admission.getAdmissionSnapshot', getAdmissionSnapshotHere);
export const getAdmissionSnapshots = identityOperation('admission.getAdmissionSnapshots', getAdmissionSnapshotsHere);
export const evaluateAppAdmission = identityOperation('admission.evaluateAppAdmission', evaluateAppAdmissionHere);
export const evaluateClientAdmission = identityOperation('admission.evaluateClientAdmission', evaluateClientAdmissionHere);
export const clientTokenRevoked = identityOperation('admission.clientTokenRevoked', clientTokenRevokedHere);
export const reserveAppUserData = identityOperation('admission.reserveAppUserData', reserveAppUserDataHere);
export const ensureAppAdmission = identityOperation('admission.ensureAppAdmission', ensureAppAdmissionHere);
export const forgetAppAdmissionRoutes = identityOperation('admission.forgetAppAdmissionRoutes', forgetAppAdmissionRoutesHere);
export const resolveAdmissionRoute = identityOperation('admission.resolveAdmissionRoute', resolveAdmissionRouteHere);
export const listAdmissionHostRoutes = identityOperation('admission.listAdmissionHostRoutes', listAdmissionHostRoutesHere);
export const applyInstallPublicAccess = identityOperation('admission.applyInstallPublicAccess', applyInstallPublicAccessHere);
export const closeGateForYouEyeSignIn = identityOperation('admission.closeGateForYouEyeSignIn', closeGateForYouEyeSignInHere);
export const unchosenEveryone = identityOperation('admission.unchosenEveryone', unchosenEveryoneHere);
export const narrowYouEyeSignInOnce = identityOperation('admission.narrowYouEyeSignInOnce', narrowYouEyeSignInOnceHere);
export const switchYouEyeSignInGate = identityOperation('admission.switchYouEyeSignInGate', switchYouEyeSignInGateHere);
export const setGateBypass = identityOperation('admission.setGateBypass', setGateBypassHere);
export const saveResourceOwnership = identityOperation('admission.saveResourceOwnership', saveResourceOwnershipHere);
export const getAdmissionResourceOwners = identityOperation('admission.getAdmissionResourceOwners', getAdmissionResourceOwnersHere);
export const listAppSignIns = identityOperation('admission.listAppSignIns', listAppSignInsHere);
export const setAdmissionAppEnabled = identityOperation('admission.setAdmissionAppEnabled', setAdmissionAppEnabledHere);
const updateAdmissionPolicyUnderLifecycle = identityOperation('admission.updateAdmissionPolicy', updateAdmissionPolicyUnderLifecycleHere);
