/**
 * YouEye ID's tables for AI agents and personal keys (lib/identity/agents.ts; docs/youeye-id.md, "AI agents"). Part of
 * IDENTITY_SCHEMA_SQL: new tables only, so an older YouEye ID (after a System rollback) runs beside them unchanged.
 *
 * - identity_agent_clients: agents that registered themselves (OAuth dynamic client registration): public clients,
 *   loopback or app-scheme return addresses only, with the address they registered from (for its hourly limit). One
 *   that no grant names is removed a day after it registered.
 * - identity_agent_grants: what one person let one agent (kind 'agent') or one personal key (kind 'key') do: the
 *   scopes, per-app access for later plans (`apps`: app id → 'read' or 'change'), an optional expiry. A key is kept as
 *   its SHA-256 only, with its last four characters to tell keys apart. Removing one sets revoked_at: its tokens and
 *   key are refused from the next call.
 * - identity_agent_codes: authorization codes (10 minutes, single use, PKCE S256), kept as their SHA-256, with the
 *   family their tokens began (`family_id`): a code presented again burns that family (RFC 6749 4.1.2).
 * - identity_agent_refresh_tokens: rotating refresh tokens (30 days from their last use), kept as their SHA-256; a used
 *   one presented again revokes its family, and a family with a revoked token gets no new one and its access tokens
 *   (their `fid`) are refused.
 * - identity_agent_activity: one line per tool call (the tool, the app, the outcome), 90 days.
 * - identity_agent_apps: the installed apps that offer agents tools (lib/identity/agent-apps.ts), as the Control Panel
 *   last sent them: each app's address on its network, its sign-in for agents and its tools.
 * - `seal` on codes, refresh tokens and personal keys' grants: the sign-in's seal key (shared/agent-timeline-seal.ts),
 *   its private half sealed under that code, token or key only (lib/identity/agent-timeline.ts).
 * - identity_agent_timeline: what a person let one grant read of their timeline entries: the mode (once, expires,
 *   always) and its end, the PIN epoch it was given under, and the timeline key wrapped to each of the grant's seal keys
 *   (`wraps`: seal key id → wrapped key). Removing the grant, its timeline:read or the mode ending deletes it.
 * - `entries` on activity lines: the timeline entries a read returned (their ids, parts and when they were added).
 */
export const AGENT_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS identity_agent_clients (
      client_id text PRIMARY KEY,
      name text NOT NULL,
      redirect_uris jsonb NOT NULL,
      client_uri text,
      software_id text,
      software_version text,
      registered_from text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE identity_agent_clients ADD COLUMN IF NOT EXISTS registered_from text;
    CREATE TABLE IF NOT EXISTS identity_agent_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES identity_users(id) ON DELETE CASCADE,
      kind text NOT NULL CHECK (kind IN ('agent', 'key')),
      client_id text REFERENCES identity_agent_clients(client_id) ON DELETE SET NULL,
      name text NOT NULL,
      scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
      apps jsonb NOT NULL DEFAULT '{}'::jsonb,
      expires_at timestamptz,
      key_hash text UNIQUE,
      key_hint text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz,
      revoked_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS identity_agent_grants_user_idx ON identity_agent_grants(user_id, revoked_at);
    CREATE UNIQUE INDEX IF NOT EXISTS identity_agent_grants_live_client_idx ON identity_agent_grants(user_id, client_id)
      WHERE kind = 'agent' AND revoked_at IS NULL;
    CREATE TABLE IF NOT EXISTS identity_agent_codes (
      code_hash text PRIMARY KEY,
      client_id text NOT NULL REFERENCES identity_agent_clients(client_id) ON DELETE CASCADE,
      grant_id uuid NOT NULL REFERENCES identity_agent_grants(id) ON DELETE CASCADE,
      redirect_uri text NOT NULL,
      resource text NOT NULL,
      scope text NOT NULL,
      code_challenge text NOT NULL,
      expires_at timestamptz NOT NULL,
      used_at timestamptz
    );
    ALTER TABLE identity_agent_codes ADD COLUMN IF NOT EXISTS family_id uuid;
    CREATE TABLE IF NOT EXISTS identity_agent_refresh_tokens (
      token_hash text PRIMARY KEY,
      family_id uuid NOT NULL,
      grant_id uuid NOT NULL REFERENCES identity_agent_grants(id) ON DELETE CASCADE,
      client_id text NOT NULL,
      resource text NOT NULL,
      scope text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      revoked_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS identity_agent_refresh_family_idx ON identity_agent_refresh_tokens(family_id);
    CREATE INDEX IF NOT EXISTS identity_agent_refresh_grant_idx ON identity_agent_refresh_tokens(grant_id);
    CREATE TABLE IF NOT EXISTS identity_agent_activity (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      grant_id uuid NOT NULL REFERENCES identity_agent_grants(id) ON DELETE CASCADE,
      user_id uuid NOT NULL,
      tool text NOT NULL,
      app text,
      action text,
      outcome text NOT NULL,
      detail text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS identity_agent_activity_grant_idx ON identity_agent_activity(grant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS identity_agent_activity_time_idx ON identity_agent_activity(created_at);
    ALTER TABLE identity_agent_codes ADD COLUMN IF NOT EXISTS seal jsonb;
    ALTER TABLE identity_agent_refresh_tokens ADD COLUMN IF NOT EXISTS seal jsonb;
    ALTER TABLE identity_agent_grants ADD COLUMN IF NOT EXISTS seal jsonb;
    ALTER TABLE identity_agent_activity ADD COLUMN IF NOT EXISTS entries jsonb;
    CREATE TABLE IF NOT EXISTS identity_agent_timeline (
      grant_id uuid PRIMARY KEY REFERENCES identity_agent_grants(id) ON DELETE CASCADE,
      user_id uuid NOT NULL,
      mode text NOT NULL CHECK (mode IN ('once', 'expires', 'always')),
      expires_at timestamptz,
      epoch text NOT NULL,
      wraps jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS identity_agent_timeline_user_idx ON identity_agent_timeline(user_id);
    CREATE TABLE IF NOT EXISTS identity_agent_apps (
      app_id text PRIMARY KEY,
      entry jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
`;

/** Removes what agents left that can no longer be used; part of YouEye ID's daily prune (lib/identity/prune.ts). */
export const AGENT_PRUNE_CTES = `
  pruned_agent_codes AS (
    DELETE FROM identity_agent_codes WHERE LEAST(used_at, expires_at) < now() - interval '1 hour' RETURNING 1
  ),
  pruned_agent_refresh_tokens AS (
    DELETE FROM identity_agent_refresh_tokens
    WHERE ((LEAST(revoked_at, expires_at) < now() - interval '1 day' OR used_at < now() - interval '1 day')
      -- A family goes whole once none of its tokens is usable: a burned family's revoked rows stay while a token made
      -- at the same moment as the burn is still there, so that token and its access tokens stay refused.
      AND NOT EXISTS (SELECT 1 FROM identity_agent_refresh_tokens live
        WHERE live.family_id = identity_agent_refresh_tokens.family_id AND live.used_at IS NULL
          AND live.revoked_at IS NULL AND live.expires_at > now()))
      -- A used token of a live family, once past its own end: it can no longer be presented (so no reuse to catch),
      -- and a family that refreshes every hour would otherwise keep a row per refresh for ever.
      OR (revoked_at IS NULL AND expires_at < now() - interval '1 day')
    RETURNING 1
  ),
  pruned_agent_activity AS (
    DELETE FROM identity_agent_activity WHERE created_at < now() - interval '90 days' RETURNING 1
  ),
  pruned_agent_timeline AS (
    -- An ended one, and one an older YouEye ID left behind when it removed the grant or its timeline:read (after a
    -- System rollback).
    DELETE FROM identity_agent_timeline t WHERE t.expires_at <= now()
      OR NOT EXISTS (SELECT 1 FROM identity_agent_grants g WHERE g.id = t.grant_id AND g.revoked_at IS NULL
        AND g.scopes ? 'timeline:read')
    RETURNING 1
  ),
  pruned_agent_grants AS (
    DELETE FROM identity_agent_grants WHERE revoked_at < now() - interval '90 days'
      OR expires_at < now() - interval '90 days' RETURNING 1
  ),
  pruned_agent_clients AS (
    DELETE FROM identity_agent_clients c WHERE c.created_at < now() - interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM identity_agent_grants g WHERE g.client_id = c.client_id)
    RETURNING 1
  )`;
