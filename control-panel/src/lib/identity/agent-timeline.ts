import { identityOperation } from './internal-api';
import { ensureIdentitySchema, identityRows, identitySql as sql, identityStatementRows } from './store';
import {
  AGENT_SCOPE, FAMILY_BURNED, UUID, activeUser, agentRefusal, credentialGrant, heldScopes, timelineGiven, timelineUpsertSql,
} from './agents';
import type { AgentTimelineMode } from '../../../../shared/agent-timeline-seal';

/**
 * Timeline entries for AI agents (docs/youeye-id.md, "Timeline entries for agents"). A person's timeline entries are
 * sealed under a key only their PIN makes, so `timeline:read` alone gives an agent the counts. When the person types
 * their PIN for one agent (at consent, or later in Settings → Keys and access) the dashboard wraps that key to the
 * agent's seal key (shared/agent-timeline-seal.ts), whose private half only the agent's own credential brings: YouEye
 * ID keeps the wrapped key and the mode (identity_agent_timeline), never anything that opens it alone.
 *
 * - `agents.timeline` (youeye-api, at each read): what the credential's agent may read now; a one-time read is used up
 *   by the call that takes it (one call wins, even when two arrive together).
 * - `agents.timelineForget` (youeye-api): the dashboard found the wrapped key no longer opens the entries (a new PIN).
 * - `agents.timelineAllow` / `agents.timelineStop` (the Control Panel, for the signed-in person).
 *
 * Removing the agent or its timeline:read, or the mode ending, deletes it (lib/identity/agents.ts, the daily prune).
 */

/** What an agent's read of the timeline may use. */
export type AgentTimelineTake =
  | {
    access: 'entries';
    /** The person's YouEye ID id: the dashboard finds them by it, and the wrapped key is bound to it. */
    identity: string;
    keyId: string;
    /** The seal key's private half, as the credential brought it: the dashboard unwraps with it and keeps nothing. */
    privateKey: string;
    wrapped: string;
    mode: AgentTimelineMode;
    expiresAt: string | null;
  }
  | {
    access: 'counts';
    /**
     * scope: the agent does not hold timeline:read; not-given: the person did not give it their entries, or what they
     * gave ended (used, expired, removed, a new PIN); reconnect: given to another sign-in of this agent (it signed in
     * again since), or this sign-in or personal key is from before seal keys.
     */
    reason: 'scope' | 'not-given' | 'reconnect';
  };

interface TakenRow { mode: AgentTimelineMode; expires_at: string | null; wrapped: string | null }

async function takeAgentTimelineHere(input: { credential: string; resource: string }): Promise<AgentTimelineTake | null> {
  const found = await credentialGrant({ credential: input?.credential, resource: input?.resource });
  if (!found) return null;
  const { grant, sealKey } = found;
  const id = `${sql(grant.id)}::uuid`;
  if (!heldScopes(grant.scopes, grant).includes(AGENT_SCOPE.timelineRead)) {
    // It lost timeline:read (an admin's group change, say): what the person gave goes with it.
    await identityRows(`DELETE FROM identity_agent_timeline WHERE grant_id = ${id} RETURNING 1`);
    return { access: 'counts', reason: 'scope' };
  }
  // A personal key made before seal keys can never be given the entries (only a new key can), so it is told so
  // rather than to ask for them.
  if (grant.kind === 'key' && !sealKey) return { access: 'counts', reason: 'reconnect' };
  const key = sql(sealKey?.id ?? '');
  const [row] = await identityStatementRows<TakenRow>(`
    ended AS (
      DELETE FROM identity_agent_timeline WHERE grant_id = ${id} AND expires_at <= now() RETURNING 1
    ),
    taken AS (
      -- A one-time read goes with the call that takes it: a second call waits on the row, then finds it gone.
      DELETE FROM identity_agent_timeline WHERE grant_id = ${id} AND mode = 'once' AND expires_at > now() AND wraps ? ${key}
      RETURNING mode, expires_at, wraps ->> ${key} AS wrapped
    ),
    kept AS (
      SELECT mode, expires_at, wraps ->> ${key} AS wrapped FROM identity_agent_timeline
      WHERE grant_id = ${id} AND (expires_at IS NULL OR expires_at > now()) AND (mode <> 'once' OR NOT wraps ? ${key})
    )`, 'SELECT * FROM taken UNION ALL SELECT * FROM kept');
  if (!row) return { access: 'counts', reason: 'not-given' };
  if (!sealKey || !row.wrapped) return { access: 'counts', reason: 'reconnect' };
  return {
    access: 'entries', identity: grant.user_id, keyId: sealKey.id, privateKey: sealKey.privateKey, wrapped: row.wrapped,
    mode: row.mode, expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
  };
}
export const takeAgentTimeline = identityOperation('agents.timeline', takeAgentTimelineHere);

/**
 * The dashboard answered that `wrapped` no longer opens the person's entries (they set a new PIN since): it goes.
 * Only that wrapped key: one the person gave again meanwhile stays.
 */
async function forgetAgentTimelineHere(input: { credential: string; resource: string; wrapped: string }): Promise<boolean> {
  const found = await credentialGrant({ credential: input?.credential, resource: input?.resource });
  if (!found?.sealKey || typeof input.wrapped !== 'string' || input.wrapped.length > 512) return false;
  const rows = await identityRows(`DELETE FROM identity_agent_timeline WHERE grant_id = ${sql(found.grant.id)}::uuid
    AND wraps ->> ${sql(found.sealKey.id)} = ${sql(input.wrapped)} RETURNING 1`);
  return rows.length > 0;
}
export const forgetAgentTimeline = identityOperation('agents.timelineForget', forgetAgentTimelineHere);

interface OwnGrant { id: string; kind: 'agent' | 'key'; scopes: string[]; is_admin: boolean; groups: string[]; seal: { id?: unknown; publicKey?: unknown } | null }

/** One of the person's own grants that still works, or null. */
async function ownLiveGrant(userId: string, grantId: string): Promise<OwnGrant | null> {
  if (!UUID.test(userId) || !UUID.test(grantId)) return null;
  const [grant] = await identityRows<OwnGrant>(`
    SELECT g.id::text, g.kind, g.scopes, u.is_admin, u.groups, g.seal FROM identity_agent_grants g
    JOIN identity_users u ON u.id = g.user_id
    WHERE g.id = ${sql(grantId)}::uuid AND g.user_id = ${sql(userId)}::uuid AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now()) AND u.is_active`);
  return grant ?? null;
}

/**
 * The person lets one of their agents or personal keys read their timeline entries (Settings → Keys and access):
 * their PIN, once, and the mode. The key is wrapped to every sign-in of the agent that still works (each has its own
 * seal key), or to the personal key's. Refusals: not_found, timeline_scope (it does not hold timeline:read),
 * timeline_reconnect (no sign-in with a seal key yet: the agent signs in again, or a new personal key), and those of
 * timelineGiven (lib/identity/agents.ts).
 */
async function allowAgentTimelineHere(userId: string, grantId: string, choice: { pin?: unknown; mode?: unknown; hours?: unknown }):
  Promise<{ mode: AgentTimelineMode; expiresAt: string | null }> {
  await ensureIdentitySchema();
  const grant = await ownLiveGrant(userId, grantId);
  if (!grant || !(await activeUser(userId))) throw agentRefusal('not_found', 'No such agent or key');
  if (!heldScopes(grant.scopes, grant).includes(AGENT_SCOPE.timelineRead)) {
    throw agentRefusal('timeline_scope', 'Let it see your timeline first');
  }
  const keys = grant.kind === 'key'
    ? (grant.seal && typeof grant.seal.id === 'string' && typeof grant.seal.publicKey === 'string'
      ? [{ id: grant.seal.id, publicKey: grant.seal.publicKey }] : [])
    : await identityRows<{ id: string; publicKey: string }>(`
      SELECT r.seal ->> 'id' AS id, r.seal ->> 'publicKey' AS "publicKey" FROM identity_agent_refresh_tokens r
      WHERE r.grant_id = ${sql(grant.id)}::uuid AND r.seal IS NOT NULL AND r.used_at IS NULL AND r.revoked_at IS NULL
        AND r.expires_at > now() AND NOT ${FAMILY_BURNED('r.family_id')}
      GROUP BY 1, 2 ORDER BY max(r.created_at) DESC LIMIT 20`);
  if (keys.length === 0) {
    throw agentRefusal('timeline_reconnect', grant.kind === 'key'
      ? 'This key was made before it could read timeline entries: make a new key'
      : 'Connect the agent again (or wait for its next sign-in, within the hour), then try again');
  }
  // The 20 newest sign-ins: an agent signed in from more places reconnects on the others.
  const given = await timelineGiven(userId, choice, keys);
  const [row] = await identityStatementRows<{ mode: AgentTimelineMode; expires_at: string | null }>(`
    target AS (
      SELECT id FROM identity_agent_grants WHERE id = ${sql(grant.id)}::uuid AND user_id = ${sql(userId)}::uuid AND revoked_at IS NULL
        AND scopes ? ${sql(AGENT_SCOPE.timelineRead)}
    ),
    ${timelineUpsertSql('target', userId, given)}`, 'SELECT * FROM timeline_given');
  if (!row) {
    // Gone, or its timeline:read taken away at the same moment.
    const now = await ownLiveGrant(userId, grantId);
    if (now && !now.scopes.includes(AGENT_SCOPE.timelineRead)) throw agentRefusal('timeline_scope', 'Let it see your timeline first');
    throw agentRefusal('not_found', 'No such agent or key');
  }
  return { mode: row.mode, expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null };
}
export const allowAgentTimeline = identityOperation('agents.timelineAllow', allowAgentTimelineHere);

/** The person takes back what one agent or key could read of their timeline entries: counts only again. */
async function stopAgentTimelineHere(userId: string, grantId: string): Promise<boolean> {
  if (!UUID.test(userId) || !UUID.test(grantId)) return false;
  await ensureIdentitySchema();
  const rows = await identityRows(`DELETE FROM identity_agent_timeline WHERE grant_id = ${sql(grantId)}::uuid
    AND user_id = ${sql(userId)}::uuid RETURNING 1`);
  return rows.length > 0;
}
export const stopAgentTimeline = identityOperation('agents.timelineStop', stopAgentTimelineHere);
