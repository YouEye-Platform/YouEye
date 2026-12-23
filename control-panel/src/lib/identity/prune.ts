import { identityStatementRows } from './store';
import { AGENT_PRUNE_CTES } from './agents-schema';
import { identityOperation } from './internal-api';
import { identityStandalone } from './standalone';

/**
 * YouEye ID keeps only the sign-ins that can still be used, plus a short tail (docs/youeye-id.md, "What YouEye ID
 * keeps"). Without this every sign-in left its code, session and refresh tokens behind for the life of the box.
 * Run in YouEye ID's own container, at start and then daily (`startIdentityPrune`).
 *
 * - Authorization codes (single use, 10 minutes): used or expired more than an hour ago.
 * - Sessions that ended more than a day ago (signed out or revoked, idle too long, or past their 30 days), with what
 *   goes with them (ON DELETE CASCADE): the apps that took part in them and their refresh tokens.
 * - Refresh tokens, a whole family at a time: a family goes once it was revoked more than a day ago, or once no token
 *   in it has been usable for a day (each unused one expired or was revoked, or its session ended). While any of its
 *   tokens is usable the family stays whole, used tokens included: presenting a used one again is how a stolen token
 *   is caught (identity_rotate_refresh revokes the family and the session). A token of a family that is gone is
 *   refused like any unknown token. A family with no token is left an hour (`issueRefreshToken` writes the family
 *   first, its token next), then removed: its issuance failed, or its client or person was removed with its tokens.
 * - Revoked access tokens past their own expiry: they are refused by their expiry from then on.
 * - Back-channel sign-out notices older than two days: they are sent for 23 hours at most.
 * - Admission's sign-out queue rows already handed to that queue, for sessions that are gone.
 * - AI agents (lib/identity/agents-schema.ts): codes and refresh tokens that can no longer be used, activity older
 *   than 90 days, grants removed or expired 90 days ago, and registered agents no grant names a day on.
 */
export const IDENTITY_PRUNE_CTES = `
  ended_families AS MATERIALIZED (
    SELECT f.id FROM identity_refresh_families f
    WHERE f.revoked_at < now() - interval '1 day'
      OR (NOT EXISTS (SELECT 1 FROM identity_refresh_tokens t JOIN identity_sessions s ON s.id = t.session_id
          WHERE t.family_id = f.id AND t.used_at IS NULL
            AND LEAST(t.revoked_at, t.expires_at, s.revoked_at, s.idle_expires_at, s.expires_at) > now() - interval '1 day')
        AND (EXISTS (SELECT 1 FROM identity_refresh_tokens t WHERE t.family_id = f.id)
          OR f.created_at < now() - interval '1 hour'))
  ),
  pruned_refresh_tokens AS (
    DELETE FROM identity_refresh_tokens WHERE family_id IN (SELECT id FROM ended_families) RETURNING 1
  ),
  pruned_refresh_families AS (
    DELETE FROM identity_refresh_families WHERE id IN (SELECT id FROM ended_families) RETURNING 1
  ),
  pruned_sessions AS (
    DELETE FROM identity_sessions
    WHERE LEAST(revoked_at, idle_expires_at, expires_at) < now() - interval '1 day' RETURNING id
  ),
  pruned_auth_codes AS (
    DELETE FROM identity_auth_codes WHERE LEAST(used_at, expires_at) < now() - interval '1 hour' RETURNING 1
  ),
  pruned_revoked_access_tokens AS (
    DELETE FROM identity_revoked_access_tokens WHERE expires_at < now() RETURNING 1
  ),
  pruned_logout_deliveries AS (
    DELETE FROM identity_logout_deliveries WHERE created_at < now() - interval '2 days' RETURNING 1
  ),
  pruned_logout_outbox AS (
    DELETE FROM admission_logout_outbox o WHERE o.queued
      AND (o.session_id IN (SELECT id FROM pruned_sessions)
        OR NOT EXISTS (SELECT 1 FROM identity_sessions s WHERE s.id = o.session_id))
    RETURNING 1
  ),${AGENT_PRUNE_CTES}`;

export const IDENTITY_PRUNE_COUNTS = `SELECT
  (SELECT count(*) FROM pruned_auth_codes)::int AS auth_codes,
  (SELECT count(*) FROM pruned_sessions)::int AS sessions,
  (SELECT count(*) FROM pruned_refresh_tokens)::int AS refresh_tokens,
  (SELECT count(*) FROM pruned_refresh_families)::int AS refresh_families,
  (SELECT count(*) FROM pruned_revoked_access_tokens)::int AS revoked_access_tokens,
  (SELECT count(*) FROM pruned_logout_deliveries)::int AS logout_deliveries,
  (SELECT count(*) FROM pruned_logout_outbox)::int AS logout_outbox,
  (SELECT count(*) FROM pruned_agent_codes)::int AS agent_codes,
  (SELECT count(*) FROM pruned_agent_refresh_tokens)::int AS agent_refresh_tokens,
  (SELECT count(*) FROM pruned_agent_activity)::int AS agent_activity,
  (SELECT count(*) FROM pruned_agent_timeline)::int AS agent_timeline,
  (SELECT count(*) FROM pruned_agent_grants)::int AS agent_grants,
  (SELECT count(*) FROM pruned_agent_clients)::int AS agent_clients`;

export interface IdentityPruneCounts {
  auth_codes: number;
  sessions: number;
  refresh_tokens: number;
  refresh_families: number;
  revoked_access_tokens: number;
  logout_deliveries: number;
  logout_outbox: number;
  agent_codes: number;
  agent_refresh_tokens: number;
  agent_activity: number;
  agent_timeline: number;
  agent_grants: number;
  agent_clients: number;
}

/** One prune, in one statement: what it removed, by kind. */
async function pruneEndedSignInsHere(): Promise<IdentityPruneCounts> {
  const [counts] = await identityStatementRows<IdentityPruneCounts>(IDENTITY_PRUNE_CTES, IDENTITY_PRUNE_COUNTS);
  return counts;
}
// An operation of YouEye ID's internal API (lib/identity/internal-api.ts): it runs in YouEye ID, which starts it.
export const pruneEndedSignIns = identityOperation('identity.pruneEndedSignIns', pruneEndedSignInsHere);

export const IDENTITY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A prune that failed (the database not answering yet at start) is tried again sooner. */
export const IDENTITY_PRUNE_RETRY_MS = 60 * 60 * 1000;
const START_DELAY_MS = 60 * 1000;

/** Starts the prune in YouEye ID's own container: a minute after start, then daily. Elsewhere it does nothing. */
export function startIdentityPrune(options: {
  prune?: () => Promise<IdentityPruneCounts>; schedule?: (run: () => void, ms: number) => unknown;
} = {}): boolean {
  if (!identityStandalone()) return false;
  const prune = options.prune ?? pruneEndedSignIns;
  const schedule = options.schedule ?? ((run: () => void, ms: number) => setTimeout(run, ms).unref());
  const run = () => {
    void prune().then((counts) => {
      const removed = Object.entries(counts).filter(([, count]) => count > 0);
      if (removed.length) {
        console.log(`[identity] removed ended sign-ins: ${removed.map(([kind, count]) => `${count} ${kind.replaceAll('_', ' ')}`).join(', ')}`);
      }
      schedule(run, IDENTITY_PRUNE_INTERVAL_MS);
    }, (error: unknown) => {
      console.warn(`[identity] ended sign-ins not removed, trying again in an hour: ${error instanceof Error ? error.message : String(error)}`);
      schedule(run, IDENTITY_PRUNE_RETRY_MS);
    });
  };
  schedule(run, START_DELAY_MS);
  return true;
}
