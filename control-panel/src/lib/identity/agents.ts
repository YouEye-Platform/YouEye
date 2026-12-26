import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { identityOperation } from './internal-api';
import {
  ensureIdentitySchema, identityLockedStatementRows, identityRows, identitySql as sql, identitySqlJson as sqlJson, identityStatementRows,
  type IdentityUser,
} from './store';
import { getIdentityConfig } from './config';
import { settingsService } from '@/lib/settings';
import { createAccessToken, isIdentityAdmin, signAgentAccessToken, verifyAgentAccessToken } from './tokens';
import { agentAppsChange, agentAppsChangeSql, narrowAgentApps, offeredAgentApps, offeredAppsUnread, usableAgentApps, type AgentAppGrants, type AgentAppTool } from './agent-apps';
import {
  AGENT_TIMELINE_ONCE_HOURS, agentTimelineChoice, newSealKey, openSealKey, sealKeyFromPrivate, storeSealKey, type AgentTimelineMode, type SealKey,
} from '../../../../shared/agent-timeline-seal';
import { DashboardTimelineUnavailable, timelineStatus, wrapTimelineKey } from './agent-timeline-dashboard';

/**
 * AI agents and personal keys (docs/youeye-id.md, "AI agents"). An agent (Claude Code, Cursor, …) registers itself,
 * the person allows it on YouEye ID's consent page, and it gets an hour's access token for this box's /mcp
 * (`https://<domain>/mcp`, the token's audience) and a refresh token. A personal key (`yek_…`) is the same grant for an
 * agent or a script that can't open a browser. youeye-api asks `agents.check` on every call: nothing is cached there,
 * so a grant removed in Settings is refused from the next call. Every tool call is written to the grant's activity.
 *
 * Runs in YouEye ID; the Control Panel (Settings → Keys and access) calls the per-person operations with the signed-in
 * person's id, youeye-api only agents.check, agents.apps, agents.record and agents.site (lib/identity/internal-api.ts).
 */

/** The scopes an agent can hold. */
export const AGENT_SCOPE = {
  appsRead: 'apps:read',
  notificationsRead: 'notifications:read',
  /**
   * The timeline's size and whether it collects (list_my_timeline); its entries only when the person also typed their
   * timeline PIN for this agent, once, with a mode (lib/identity/agent-timeline.ts).
   */
  timelineRead: 'timeline:read',
  /**
   * An admin's box management through /mcp (api/internal/admintools): offered to admins only, apart and unticked; held
   * only while the person is an admin; the Control Panel's agent door checks it again at every call.
   */
  boxManage: 'box:manage',
} as const;
export type AgentScope = typeof AGENT_SCOPE[keyof typeof AGENT_SCOPE];
export const KNOWN_AGENT_SCOPES: readonly string[] = Object.values(AGENT_SCOPE);
/** What the consent page, personal keys, Settings and the metadata offer today. */
export const OFFERED_AGENT_SCOPES: readonly AgentScope[] = [AGENT_SCOPE.appsRead, AGENT_SCOPE.notificationsRead, AGENT_SCOPE.timelineRead];
/** Offered to admins only, apart, unticked and marked powerful. */
export const ADMIN_OFFERED_AGENT_SCOPES: readonly AgentScope[] = [AGENT_SCOPE.boxManage];
/** Scopes only an admin's grant carries; dropped from a person who is no longer an admin at the next check. */
export const ADMIN_ONLY_AGENT_SCOPES: readonly string[] = [AGENT_SCOPE.boxManage];

export const AGENT_CLIENT_PREFIX = 'youeye-agent-';
export const PERSONAL_KEY_PREFIX = 'yek_';
export const AGENT_ACCESS_TOKEN_SECONDS = 60 * 60;
export const AGENT_REFRESH_DAYS = 30;
export const AGENT_CODE_MINUTES = 10;
/** Personal key lifetimes Settings offers (days; null: until removed). */
export const PERSONAL_KEY_DAYS: readonly (number | null)[] = [30, 90, 365, null];
/** The most personal keys that still work a person may hold at once. */
export const PERSONAL_KEYS_MAX = 50;
/**
 * How many agents one address (an IPv6 one by its /64) may register in an hour before registration answers "try later"
 * (it needs no sign-in), so one computer cannot keep every other from registering. Registrations whose address is not
 * known (lib/auth/client-address.ts) share AGENT_REGISTRATIONS_PER_HOUR; all of them together stop at
 * AGENT_REGISTRATIONS_TOTAL_PER_HOUR.
 */
export const AGENT_REGISTRATIONS_PER_ADDRESS_PER_HOUR = 10;
export const AGENT_REGISTRATIONS_PER_HOUR = 100;
export const AGENT_REGISTRATIONS_TOTAL_PER_HOUR = 1000;

/** What registrations are counted by: an IPv4 address, an IPv6 address's /64 (one computer has many), else null. */
export function agentRegistrationSource(address: string | null | undefined): string | null {
  if (typeof address !== 'string' || address.length === 0 || address.length > 64) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return address;
  if (!/^[0-9a-fA-F:]+$/.test(address) || (address.match(/::/g) ?? []).length > 1) return null;
  const [head, tail = ''] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = address.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = address.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8 || groups.some(group => group.length === 0 || group.length > 4)) return null;
  return `${groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT_ID = /^youeye-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A request YouEye ID refuses; `code` is the OAuth error where there is one. */
export function agentRefusal(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'AgentRequestError', code });
}
export function isAgentRefusal(error: unknown): error is Error & { code: string } {
  return error instanceof Error && error.name === 'AgentRequestError';
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function secret(): string {
  return randomBytes(32).toString('base64url');
}

/** Printable text, one line, at most `max` characters. */
export function cleanLabel(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

export function isAgentClientId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_ID.test(value);
}

/**
 * The scopes a person may grant: the offered ones, and the admin ones to an admin's agent. A personal key never holds an
 * admin scope: it lives for months, and managing the box takes an agent signed in with YouEye ID (its tokens last an hour).
 */
export function grantableAgentScopes(isAdmin: boolean, kind: 'agent' | 'key' = 'agent'): string[] {
  return [...OFFERED_AGENT_SCOPES, ...(isAdmin && kind === 'agent' ? ADMIN_OFFERED_AGENT_SCOPES : [])];
}

/** `requested` narrowed to what the person may grant, in a stable order. */
export function narrowAgentScopes(requested: readonly string[], isAdmin: boolean, kind: 'agent' | 'key' = 'agent'): string[] {
  const wanted = new Set(requested);
  return grantableAgentScopes(isAdmin, kind).filter(scope => wanted.has(scope));
}

// ─── The box's addresses ───────────────────────────────────────────────────

export interface AgentSite {
  /** https://<domain>/mcp (the box's apex, beside its other apex routes): the only audience agent tokens carry. */
  resource: string;
  /** YouEye ID's issuer, https://<identity host>. */
  issuer: string;
  /** The box's domain (apps live at https://<app>.<domain>). */
  host: string;
  /** The box's own name, one line; '' when it has none or it cannot be read now. */
  name: string;
}

async function agentSiteHere(): Promise<AgentSite> {
  const config = await getIdentityConfig();
  const raw = await settingsService.getRaw().catch(() => null);
  return { resource: `https://${config.domain}/mcp`, issuer: config.issuer, host: config.domain, name: cleanLabel(raw?.site_name, 80) };
}
export const agentSite = identityOperation('agents.site', agentSiteHere);

// ─── Registration (RFC 7591) ───────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** Agents whose own scheme is one word (they register no reverse-DNS one). */
const NAMED_APP_SCHEMES = new Set(['cursor', 'vscode', 'vscode-insiders', 'windsurf', 'zed']);
/** A reverse-DNS scheme (RFC 8252 7.1): two labels or more, letters, digits and hyphens. */
const REVERSE_DNS_SCHEME = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;

/**
 * A return address an agent may register: http on this computer (loopback, any port; RFC 8252 7.3), an app's
 * reverse-DNS scheme (`com.example.app:/…`; RFC 8252 7.1) or a known agent's own word (`cursor://…`). Never a web
 * site, and never another one-word scheme: those include browsers' own (`microsoft-edge:https://…`,
 * `googlechrome://…`, `x-safari-https://…`, `view-source:…`), which open a web site with the code. The code must stay
 * on the computer the person allows it on.
 */
export function agentRedirectAllowed(uri: string): boolean {
  if (typeof uri !== 'string' || uri.length > 2000) return false;
  let url: URL;
  try { url = new URL(uri); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === 'http') return LOOPBACK_HOSTS.has(url.hostname);
  return NAMED_APP_SCHEMES.has(scheme) || REVERSE_DNS_SCHEME.test(scheme);
}

/**
 * Where the consent page says the answer goes: a program on this computer (`localhost:33418`) or an app's scheme and
 * host (`cursor://anysphere.cursor-retrieval`). Both forms are plain text; the person reads them before Allow.
 */
export function agentReturnAddress(uri: string): { kind: 'computer' | 'app'; address: string } {
  const url = new URL(uri);
  if (url.protocol === 'http:') return { kind: 'computer', address: url.host };
  return { kind: 'app', address: `${url.protocol}${url.host ? `//${url.host}` : ''}` };
}

/** A refusal as an authorization error code (RFC 6749 4.1.2.1, RFC 8707): the agent can tell what went wrong. */
export function agentAuthorizationError(code: string): string {
  if (code === 'access_denied' || code === 'invalid_scope' || code === 'invalid_target') return code;
  if (code === 'invalid_client') return 'unauthorized_client';
  return 'invalid_request';
}

/** Whether `given` is one of `registered`: exactly, or a loopback address that differs only in its port. */
export function agentRedirectMatches(registered: readonly string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let target: URL;
  try { target = new URL(given); } catch { return false; }
  if (target.protocol !== 'http:' || !LOOPBACK_HOSTS.has(target.hostname)) return false;
  return registered.some(entry => {
    try {
      const url = new URL(entry);
      return url.protocol === 'http:' && url.hostname === target.hostname && url.pathname === target.pathname
        && url.search === target.search && !target.hash;
    } catch { return false; }
  });
}

export interface AgentClient {
  client_id: string;
  name: string;
  redirect_uris: string[];
  client_uri: string | null;
  software_id: string | null;
  software_version: string | null;
  created_at: string;
}

/** The registration answer for `metadata`; throws an AgentRequestError (invalid_redirect_uri, invalid_client_metadata). */
async function registerAgentClientHere(metadata: Record<string, unknown>, from: string | null = null): Promise<Record<string, unknown>> {
  await ensureIdentitySchema();
  const redirects = metadata.redirect_uris;
  // Those it may use are kept and the rest dropped (RFC 7591 3.2.1: the answer lists what was registered): VS Code,
  // for one, sends a web address beside its loopback one. None it may use: refused.
  const allowed = Array.isArray(redirects) && redirects.length <= 10
    ? redirects.filter((uri): uri is string => typeof uri === 'string' && agentRedirectAllowed(uri)) : [];
  if (allowed.length === 0) {
    throw agentRefusal('invalid_redirect_uri',
      'Return addresses must be on this computer (http://localhost or http://127.0.0.1) or an app\'s own reverse-DNS scheme (com.example.app:/callback).');
  }
  const method = metadata.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') throw agentRefusal('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") may register.');
  const grants = metadata.grant_types ?? ['authorization_code'];
  if (!Array.isArray(grants) || grants.some(grant => grant !== 'authorization_code' && grant !== 'refresh_token')) {
    throw agentRefusal('invalid_client_metadata', 'Only the authorization_code and refresh_token grants are supported.');
  }
  const responses = metadata.response_types ?? ['code'];
  if (!Array.isArray(responses) || responses.some(type => type !== 'code')) {
    throw agentRefusal('invalid_client_metadata', 'Only the "code" response type is supported.');
  }
  const clientUri = typeof metadata.client_uri === 'string' && /^https:\/\/[^\s]{1,500}$/.test(metadata.client_uri) ? metadata.client_uri : null;
  const name = cleanLabel(metadata.client_name, 80) || 'An AI agent';
  const softwareId = cleanLabel(metadata.software_id, 120) || null;
  const softwareVersion = cleanLabel(metadata.software_version, 60) || null;
  const source = agentRegistrationSource(from);
  const clientId = `${AGENT_CLIENT_PREFIX}${randomUUID()}`;
  const uris = Array.from(new Set(allowed));
  // The count and the insert under one lock: registrations sent at once are counted one after another.
  const [row] = await identityLockedStatementRows<{ created: number }>('youeye-agent-registration', `
    recent AS (
      SELECT count(*) FILTER (WHERE registered_from IS NOT DISTINCT FROM ${sql(source)}) AS mine, count(*) AS total
      FROM identity_agent_clients WHERE created_at > now() - interval '1 hour'
    ),
    made AS (
      INSERT INTO identity_agent_clients (client_id, name, redirect_uris, client_uri, software_id, software_version, registered_from)
      SELECT ${sql(clientId)}, ${sql(name)}, ${sqlJson(uris)}, ${sql(clientUri)}, ${sql(softwareId)}, ${sql(softwareVersion)}, ${sql(source)}
      FROM recent
      WHERE recent.mine < ${source ? AGENT_REGISTRATIONS_PER_ADDRESS_PER_HOUR : AGENT_REGISTRATIONS_PER_HOUR}
        AND recent.total < ${AGENT_REGISTRATIONS_TOTAL_PER_HOUR}
      RETURNING extract(epoch FROM created_at)::bigint AS created
    )`, 'SELECT created FROM made');
  if (!row) throw agentRefusal('temporarily_unavailable', 'Too many agents registered in the last hour; try again later.');
  return {
    client_id: clientId,
    client_id_issued_at: row.created,
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(clientUri ? { client_uri: clientUri } : {}),
    ...(softwareId ? { software_id: softwareId } : {}),
    ...(softwareVersion ? { software_version: softwareVersion } : {}),
  };
}
export const registerAgentClient = identityOperation('agents.registerClient', registerAgentClientHere);

async function getAgentClientHere(clientId: string): Promise<AgentClient | null> {
  if (!isAgentClientId(clientId)) return null;
  await ensureIdentitySchema();
  const [row] = await identityRows<AgentClient>(`
    SELECT client_id, name, redirect_uris, client_uri, software_id, software_version, created_at
    FROM identity_agent_clients WHERE client_id = ${sql(clientId)}`);
  return row ?? null;
}
export const getAgentClient = identityOperation('agents.client', getAgentClientHere);

// ─── Consent, codes and tokens ─────────────────────────────────────────────

/**
 * What the person allowed on the consent page: their agent grant for this client (made, or its scopes replaced), and
 * a code for the agent to exchange. Returns the code.
 */
async function allowAgentHere(input: {
  userId: string; clientId: string; scopes: string[]; apps?: unknown; shownApps?: unknown; redirectUri: string; resource: string; codeChallenge: string;
  /** The person's timeline PIN and the mode, when they let it read their entries (lib/identity/agent-timeline.ts). */
  timeline?: { pin?: unknown; mode?: unknown; hours?: unknown } | null;
}): Promise<string> {
  await ensureIdentitySchema();
  if (!UUID.test(input.userId)) throw agentRefusal('invalid_request', 'Unknown person');
  const client = await getAgentClientHere(input.clientId);
  if (!client) throw agentRefusal('invalid_client', 'Unknown agent');
  if (!agentRedirectAllowed(input.redirectUri) || !agentRedirectMatches(client.redirect_uris, input.redirectUri)) {
    throw agentRefusal('invalid_request', 'Unknown return address');
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) throw agentRefusal('invalid_request', 'PKCE S256 is required');
  const site = await agentSiteHere();
  if (input.resource !== site.resource) throw agentRefusal('invalid_target', 'Tokens are only for this box\'s /mcp');
  const user = await activeUser(input.userId);
  if (!user) throw agentRefusal('access_denied', 'This account cannot allow agents');
  const scopes = narrowAgentScopes(input.scopes, isIdentityAdmin(user));
  // The apps it may use as the person, and read or change in each (only what the person may open and the app offers);
  // a tick the grant holds for an app not offered now stays. Apps that cannot be read now change nothing: the agent
  // still connects, with the apps it had.
  const appsChange = await agentAppsChange(input.apps, user.id, input.shownApps)
    .catch((error: unknown) => { offeredAppsUnread(error); return { apps: {}, replaces: [] }; });
  const code = secret();
  // Every sign-in has a seal key; its private half is kept sealed under the code, then under each refresh token.
  const sealKey = newSealKey();
  // The timeline entries, when the person typed their PIN: wrapped to this sign-in's seal key now, so a wrong PIN
  // changes nothing (the page asks again). A consent without them ends what the grant had: the page decides.
  const entries = input.timeline && scopes.includes(AGENT_SCOPE.timelineRead)
    ? await timelineGiven(user.id, input.timeline, [sealKey])
    : null;
  await identityStatementRows(`
    granted AS (
      INSERT INTO identity_agent_grants (user_id, kind, client_id, name, scopes, apps)
      VALUES (${sql(user.id)}::uuid, 'agent', ${sql(client.client_id)}, ${sql(client.name)}, ${sqlJson(scopes)}, ${sqlJson(appsChange.apps)})
      ON CONFLICT (user_id, client_id) WHERE kind = 'agent' AND revoked_at IS NULL
      DO UPDATE SET scopes = EXCLUDED.scopes, apps = ${agentAppsChangeSql('identity_agent_grants.apps', appsChange)}, name = EXCLUDED.name, updated_at = now()
      RETURNING id
    ),
    coded AS (
      INSERT INTO identity_agent_codes (code_hash, client_id, grant_id, redirect_uri, resource, scope, code_challenge, expires_at, seal)
      SELECT ${sql(sha256(code))}, ${sql(client.client_id)}, id, ${sql(input.redirectUri)}, ${sql(site.resource)},
        ${sql(scopes.join(' '))}, ${sql(input.codeChallenge)}, now() + interval '${AGENT_CODE_MINUTES} minutes', ${sqlJson(storeSealKey(sealKey, code))}
      FROM granted RETURNING 1
    ),
    ${entries ? timelineUpsertSql('granted', user.id, entries) : `timeline_ended AS (
      DELETE FROM identity_agent_timeline WHERE grant_id IN (SELECT id FROM granted) RETURNING 1
    )`}`, 'SELECT count(*)::int AS n FROM coded');
  return code;
}

// ─── Timeline entries (docs/youeye-id.md, "Timeline entries for agents") ───

/** What the person gave: the mode, when it ends, the PIN epoch and the timeline key wrapped to each seal key. */
export interface TimelineGiven { mode: AgentTimelineMode; hours: number | null; epoch: string; wraps: Record<string, string> }

/**
 * The person's PIN checked by the dashboard and their timeline key wrapped to `keys` (it keeps nothing). Refusals:
 * timeline_choice (no such mode), timeline_pin (wrong PIN), timeline_wait (too many wrong PINs), timeline_no_pin (no
 * timeline PIN yet), timeline_unavailable (the dashboard did not answer).
 */
export async function timelineGiven(userId: string, choice: { pin?: unknown; mode?: unknown; hours?: unknown }, keys: Pick<SealKey, 'id' | 'publicKey'>[]): Promise<TimelineGiven> {
  const picked = agentTimelineChoice(choice.mode, choice.hours);
  if (!picked) throw agentRefusal('timeline_choice', 'Choose how long the agent may read your timeline');
  if (typeof choice.pin !== 'string' || choice.pin.length === 0 || choice.pin.length > 1024) throw agentRefusal('timeline_pin', 'Type your timeline PIN');
  let answer;
  try {
    answer = await wrapTimelineKey(userId, choice.pin, keys.map(key => ({ id: key.id, publicKey: key.publicKey })));
  } catch (error) {
    if (error instanceof DashboardTimelineUnavailable) throw agentRefusal('timeline_unavailable', 'The dashboard could not check your PIN. Try again in a moment.');
    throw error;
  }
  if (answer.status === 'wrong-pin') throw agentRefusal('timeline_pin', 'That is not your timeline PIN');
  if (answer.status === 'wait') throw agentRefusal('timeline_wait', 'Too many wrong PINs. Try again in a few minutes.');
  if (answer.status !== 'ok') throw agentRefusal('timeline_no_pin', 'Set a timeline PIN in your dashboard first');
  return { mode: picked.mode, hours: picked.mode === 'once' ? AGENT_TIMELINE_ONCE_HOURS : picked.hours, epoch: answer.epoch, wraps: answer.wraps };
}

/**
 * A CTE `timeline_given` writing what the person gave to the grant `from` names (a CTE with `id`): it replaces what the
 * grant had. Returns the row's mode and end.
 */
export function timelineUpsertSql(from: string, userId: string, given: TimelineGiven): string {
  return `timeline_given AS (
      INSERT INTO identity_agent_timeline (grant_id, user_id, mode, expires_at, epoch, wraps)
      SELECT id, ${sql(userId)}::uuid, ${sql(given.mode)}, ${given.hours === null ? 'NULL' : `now() + interval '${Number(given.hours)} hours'`},
        ${sql(given.epoch)}, ${sqlJson(given.wraps)}
      FROM ${from}
      ON CONFLICT (grant_id) DO UPDATE SET mode = EXCLUDED.mode, expires_at = EXCLUDED.expires_at, epoch = EXCLUDED.epoch,
        wraps = EXCLUDED.wraps, created_at = now()
      RETURNING mode, expires_at
    )`;
}
export const allowAgent = identityOperation('agents.allow', allowAgentHere);

export interface AgentTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

interface LiveGrant { id: string; user_id: string; client_id: string | null; scopes: string[]; is_admin: boolean; groups: string[] }

/** What a grant holds now: the scopes YouEye knows, an admin-only one only while its person is an admin. */
export function heldScopes(scopes: string[], person: { is_admin: boolean; groups: string[] }): string[] {
  const admin = isIdentityAdmin({ is_admin: person.is_admin, groups: person.groups } as IdentityUser);
  return scopes.filter(scope => KNOWN_AGENT_SCOPES.includes(scope) && (admin || !ADMIN_ONLY_AGENT_SCOPES.includes(scope)));
}

/** A grant that still works: not removed, not expired, its person active. */
const LIVE_GRANT = `g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now()) AND u.is_active`;

/** A family with a revoked token was burned (or its grant removed): it gets no new token, its access tokens are refused. */
export const FAMILY_BURNED = (family: string) =>
  `EXISTS (SELECT 1 FROM identity_agent_refresh_tokens burnt WHERE burnt.family_id = ${family} AND burnt.revoked_at IS NOT NULL)`;

/**
 * The next pair of the family, with the grant's scopes as they are now (the person may have changed them in Settings
 * since the consent); null when the family was burned meanwhile (a stolen copy presented at the same time).
 */
async function issueTokens(grant: LiveGrant, clientId: string, resource: string, familyId: string, sealKey: SealKey): Promise<AgentTokens | null> {
  const site = await agentSiteHere();
  const scope = heldScopes(grant.scopes, grant).join(' ');
  const refresh = secret();
  // The seal key goes on sealed under the new refresh token only, and in clear in the access token the agent holds.
  const [inserted] = await identityRows<{ ok: number }>(`
    INSERT INTO identity_agent_refresh_tokens (token_hash, family_id, grant_id, client_id, resource, scope, expires_at, seal)
    SELECT ${sql(sha256(refresh))}, ${sql(familyId)}::uuid, ${sql(grant.id)}::uuid, ${sql(clientId)}, ${sql(resource)},
      ${sql(scope)}, now() + interval '${AGENT_REFRESH_DAYS} days', ${sqlJson(storeSealKey(sealKey, refresh))}
    WHERE NOT ${FAMILY_BURNED(`${sql(familyId)}::uuid`)}
    RETURNING 1 AS ok`);
  if (!inserted) return null;
  const accessToken = await signAgentAccessToken({
    userId: grant.user_id, clientId, grantId: grant.id, familyId, scope, issuer: site.issuer, resource, lifetimeSeconds: AGENT_ACCESS_TOKEN_SECONDS,
    sealKey: sealKey.privateKey,
  });
  return { access_token: accessToken, token_type: 'Bearer', expires_in: AGENT_ACCESS_TOKEN_SECONDS, refresh_token: refresh, scope };
}

function pkceMatches(challenge: string, verifier: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The token endpoint's authorization_code grant: null is invalid_grant. */
async function exchangeAgentCodeHere(input: {
  code: string; clientId: string; redirectUri: string; codeVerifier: string; resource?: string | null;
}): Promise<AgentTokens | null> {
  if (!isAgentClientId(input.clientId) || typeof input.code !== 'string' || input.code.length > 200) return null;
  await ensureIdentitySchema();
  const hash = sha256(input.code);
  const familyId = randomUUID();
  const [used] = await identityStatementRows<{ grant_id: string; redirect_uri: string; resource: string; scope: string; code_challenge: string; seal: unknown }>(`
    presented AS (
      SELECT code_hash, seal FROM identity_agent_codes
      WHERE code_hash = ${sql(hash)} AND client_id = ${sql(input.clientId)}
        AND used_at IS NULL AND expires_at > now()
      FOR UPDATE
    ),
    used AS (
      -- A used code keeps only its seal key's id and public half: the sealed private half would open with the code
      -- alone. The id stays so a burn of this sign-in finds its wrapped key (UNWRAP_FAMILIES).
      UPDATE identity_agent_codes c SET used_at = now(), family_id = ${sql(familyId)}::uuid, seal = c.seal - 'sealed'
      FROM presented p WHERE c.code_hash = p.code_hash AND c.used_at IS NULL
      RETURNING c.grant_id::text, c.redirect_uri, c.resource, c.scope, c.code_challenge, p.seal
    )`, 'SELECT * FROM used');
  if (!used) {
    await burnReplayedCode(hash, input);
    return null;
  }
  if (!used || used.redirect_uri !== input.redirectUri || !pkceMatches(used.code_challenge, input.codeVerifier)) return null;
  if (input.resource && input.resource !== used.resource) return null;
  const site = await agentSiteHere();
  if (used.resource !== site.resource) return null;
  const grant = await liveGrant(used.grant_id);
  if (!grant || grant.client_id !== input.clientId) return null;
  // A code made before seal keys (or by an older YouEye ID after a rollback) starts the sign-in with a new one.
  return issueTokens(grant, input.clientId, used.resource, familyId, openSealKey(used.seal, input.code) ?? newSealKey());
}
export const exchangeAgentCode = identityOperation('agents.exchangeCode', exchangeAgentCodeHere);

/**
 * CTEs that take a burned sign-in's timeline key away: the key wrapped to the seal key of each family `families` (a
 * uuid, or a subquery of family ids) names. A stolen refresh token's access tokens then read no more entries.
 */
const UNWRAP_FAMILIES = (families: string) => `burned_seals AS (
      -- Spent codes and tokens keep the id too: a replay racing the rotation that made the newest token still finds it.
      SELECT DISTINCT grant_id, seal->>'id' AS id FROM identity_agent_refresh_tokens
      WHERE family_id IN (${families}) AND seal ? 'id'
      UNION
      SELECT grant_id, seal->>'id' FROM identity_agent_codes WHERE family_id IN (${families}) AND seal ? 'id'
    ),
    unwrapped AS (
      UPDATE identity_agent_timeline t SET wraps = t.wraps - ARRAY(SELECT b.id FROM burned_seals b WHERE b.grant_id = t.grant_id)
      WHERE t.grant_id IN (SELECT grant_id FROM burned_seals) RETURNING 1
    )`;

/**
 * A code presented again (RFC 6749 4.1.2): the family its first use began is burned, so the tokens it gave end. Only
 * with the code's own verifier and return address, so the code alone (seen in a log, say) cannot sign the person's
 * agent out. Its own statement, after the first one found the code used: that one waited for a use running at the
 * same moment, so this one sees it. A revoked marker row in the family burns it also when its first token is being
 * written right now (FAMILY_BURNED).
 */
async function burnReplayedCode(hash: string, input: { clientId: string; redirectUri: string; codeVerifier: string }): Promise<void> {
  const [first] = await identityRows<{ family_id: string; redirect_uri: string; code_challenge: string }>(`
    SELECT family_id::text, redirect_uri, code_challenge FROM identity_agent_codes
    WHERE code_hash = ${sql(hash)} AND client_id = ${sql(input.clientId)} AND used_at IS NOT NULL AND family_id IS NOT NULL`);
  if (!first || first.redirect_uri !== input.redirectUri || !pkceMatches(first.code_challenge, input.codeVerifier)) return;
  await identityStatementRows(`
    replayed AS (
      INSERT INTO identity_agent_refresh_tokens (token_hash, family_id, grant_id, client_id, resource, scope, expires_at, revoked_at)
      SELECT 'replayed-code:' || c.code_hash, c.family_id, c.grant_id, c.client_id, c.resource, c.scope,
        now() + interval '${AGENT_REFRESH_DAYS} days', now()
      FROM identity_agent_codes c
      WHERE c.code_hash = ${sql(hash)} AND c.family_id = ${sql(first.family_id)}::uuid
      ON CONFLICT (token_hash) DO NOTHING
      RETURNING 1
    ),
    burned AS (
      UPDATE identity_agent_refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), seal = NULL
      WHERE family_id = ${sql(first.family_id)}::uuid RETURNING 1
    ),
    ${UNWRAP_FAMILIES(sql(first.family_id) + '::uuid')}`, 'SELECT 1');
}

/**
 * The token endpoint's refresh_token grant: a new pair, the old refresh token used. A used one presented again
 * revokes its whole family and the access tokens it gave (a stolen copy was used); the grant stays, so the person's
 * other sign-ins go on.
 */
async function refreshAgentTokenHere(input: { refreshToken: string; clientId: string; resource?: string | null }): Promise<AgentTokens | null> {
  if (!isAgentClientId(input.clientId) || typeof input.refreshToken !== 'string' || input.refreshToken.length > 200) return null;
  await ensureIdentitySchema();
  const hash = sha256(input.refreshToken);
  const [row] = await identityStatementRows<{ family_id: string; grant_id: string; resource: string; scope: string; reused: boolean; seal: unknown }>(`
    presented AS (
      SELECT family_id, grant_id, resource, scope, used_at IS NOT NULL AS reused, seal
      FROM identity_agent_refresh_tokens t
      WHERE token_hash = ${sql(hash)} AND client_id = ${sql(input.clientId)}
        AND revoked_at IS NULL AND expires_at > now() AND NOT ${FAMILY_BURNED('t.family_id')}
      FOR UPDATE
    ),
    marked AS (
      -- A used refresh token keeps only its seal key's id and public half (as a used code): the next one carries it on.
      UPDATE identity_agent_refresh_tokens SET used_at = now(), seal = seal - 'sealed'
      WHERE token_hash = ${sql(hash)} AND used_at IS NULL AND EXISTS (SELECT 1 FROM presented) RETURNING 1
    ),
    burned AS (
      UPDATE identity_agent_refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), seal = NULL
      WHERE family_id IN (SELECT family_id FROM presented WHERE reused) RETURNING 1
    ),
    ${UNWRAP_FAMILIES('SELECT family_id FROM presented WHERE reused')}`, 'SELECT family_id::text, grant_id::text, resource, scope, reused, seal FROM presented');
  if (!row || row.reused) return null;
  if (input.resource && input.resource !== row.resource) return null;
  const site = await agentSiteHere();
  if (row.resource !== site.resource) return null;
  const grant = await liveGrant(row.grant_id);
  if (!grant || grant.client_id !== input.clientId) return null;
  // A sign-in from before seal keys gets one now: from then on its person can give it their timeline entries.
  return issueTokens(grant, input.clientId, row.resource, row.family_id, openSealKey(row.seal, input.refreshToken) ?? newSealKey());
}
export const refreshAgentToken = identityOperation('agents.refresh', refreshAgentTokenHere);

async function liveGrant(id: string): Promise<LiveGrant | null> {
  if (!UUID.test(id)) return null;
  const [grant] = await identityRows<LiveGrant>(`
    SELECT g.id::text, g.user_id::text, g.client_id, g.scopes, u.is_admin, u.groups FROM identity_agent_grants g
    JOIN identity_users u ON u.id = g.user_id
    WHERE g.id = ${sql(id)}::uuid AND ${LIVE_GRANT}`);
  return grant ?? null;
}

export async function activeUser(id: string): Promise<IdentityUser | null> {
  const [user] = await identityRows<IdentityUser>(`
    SELECT id::text, username, name, first_name, last_name, email, groups, is_admin, is_active
    FROM identity_users WHERE id = ${sql(id)}::uuid AND is_active`);
  return user ?? null;
}

// ─── youeye-api's check ────────────────────────────────────────────────────

/** Who stands behind a credential, as youeye-api reads it (api/internal/auth/caller.go). */
export interface AgentCaller {
  subject: string;
  username: string;
  name: string;
  admin: boolean;
  kind: 'agent' | 'key';
  grantId: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  apps: Record<string, 'read' | 'change'>;
  expiresAt: string | null;
}

interface CheckedGrant {
  id: string; user_id: string; kind: 'agent' | 'key'; client_id: string | null; name: string; scopes: string[];
  apps: Record<string, 'read' | 'change'>; expires_at: string | null; seal: unknown;
  username: string; person_name: string; first_name: string; groups: string[]; is_admin: boolean;
}

/**
 * The live grant behind a credential presented to `resource`, and the seal key it brings (the access token's `tsk`,
 * or the personal key's own one opened with the key); null when the credential is not valid here.
 */
export async function credentialGrant(input: { credential: string; resource: string }): Promise<{ grant: CheckedGrant; clientId: string | null; sealKey: SealKey | null } | null> {
  const credential = typeof input?.credential === 'string' ? input.credential : '';
  if (!credential || credential.length > 4096) return null;
  await ensureIdentitySchema();
  const site = await agentSiteHere();
  if (input.resource !== site.resource) return null;
  let where: string;
  let clientId: string | null = null;
  let sealKey: SealKey | null = null;
  if (credential.startsWith(PERSONAL_KEY_PREFIX)) {
    where = `g.kind = 'key' AND g.key_hash = ${sql(sha256(credential))}`;
  } else {
    const claims = await verifyAgentAccessToken(credential, site.issuer, site.resource);
    if (!claims || !UUID.test(claims.grantId) || !UUID.test(claims.sub) || !UUID.test(claims.familyId)) return null;
    // A refresh token used twice burns its family (a stolen copy was used): the access tokens it gave end with it.
    where = `g.kind = 'agent' AND g.id = ${sql(claims.grantId)}::uuid AND g.user_id = ${sql(claims.sub)}::uuid
      AND g.client_id = ${sql(claims.clientId)} AND NOT ${FAMILY_BURNED(`${sql(claims.familyId)}::uuid`)}`;
    clientId = claims.clientId;
    sealKey = claims.sealKey ? sealKeyFromPrivate(claims.sealKey) : null;
  }
  const [grant] = await identityStatementRows<CheckedGrant>(`
    found AS (
      SELECT g.id::text, g.user_id::text, g.kind, g.client_id, g.name, g.scopes, g.apps, g.expires_at, g.seal,
        u.username, u.name AS person_name, u.first_name, u.groups, u.is_admin
      FROM identity_agent_grants g JOIN identity_users u ON u.id = g.user_id
      WHERE ${where} AND ${LIVE_GRANT}
    ),
    touched AS (
      UPDATE identity_agent_grants SET last_used_at = now()
      WHERE id IN (SELECT id::uuid FROM found) AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute'
        OR last_used_at < (SELECT max(k.used_at) FROM identity_agent_codes k WHERE k.grant_id = identity_agent_grants.id))
      RETURNING 1
    )`, 'SELECT * FROM found');
  if (!grant) return null;
  if (grant.kind === 'key') sealKey = openSealKey(grant.seal, credential);
  return { grant, clientId, sealKey };
}

/**
 * A bearer credential presented to `resource` (youeye-api passes the address it serves): an agent's access token or
 * a personal key. Null when it is not valid here. The grant is read each time and its scopes decide (not the token's
 * `scope`, which says what the grant held when the token was made): a removal, a narrowed or a widened scope holds
 * from the next call. Its last use is noted at most once a minute, and at its first call after a sign-in.
 */
async function checkAgentCredentialHere(input: { credential: string; resource: string }): Promise<AgentCaller | null> {
  const found = await credentialGrant(input);
  if (!found) return null;
  const { grant, clientId } = found;
  const admin = isIdentityAdmin({ is_admin: grant.is_admin, groups: grant.groups } as IdentityUser);
  const held = heldScopes(grant.scopes, grant);
  return {
    subject: grant.user_id,
    username: grant.username,
    name: grant.person_name || grant.first_name || grant.username,
    admin,
    kind: grant.kind,
    grantId: grant.id,
    clientId: clientId ?? '',
    clientName: grant.name,
    scopes: held,
    apps: grant.apps && typeof grant.apps === 'object' ? grant.apps : {},
    expiresAt: grant.expires_at ? new Date(grant.expires_at).toISOString() : null,
  };
}
export const checkAgentCredential = identityOperation('agents.check', checkAgentCredentialHere);

/** A YouEye ID token for an app, made for one agent call: it ends after five minutes. */
export const AGENT_APP_TOKEN_SECONDS = 5 * 60;

/** One app an agent may use now, as youeye-api reads it (api/internal/apptools). */
export interface AgentAppUse {
  id: string;
  name: string;
  access: 'read' | 'change';
  url: string;
  auth: { id: string; scheme: string; provision: 'setup' | 'manual' | 'identity' };
  tools: AgentAppTool[];
  mcp?: { url: string };
  /** With `token: true`, for an app signed in to with YouEye ID: an access token as the person, for this call. */
  token?: string;
}

/**
 * The apps the grant behind `credential` may use now (youeye-api, at each call): those it was given, that are
 * installed with tools for agents, and that the person may open now (the app's access rules are asked each time, so
 * an app the person was taken off is refused from the next call). `app`: only that one. `token`: also a YouEye ID
 * token as the person for an app signed in to that way. `others`: also the apps offered to this person that the grant
 * does not hold (`others`, id and name), only when the grant holds apps:read: without it the agent must not learn of
 * apps the person kept back. Null when the credential is not valid here (as agents.check).
 */
async function agentAppsHere(input: {
  credential: string; resource: string; app?: unknown; token?: unknown; others?: unknown;
}): Promise<{ apps: AgentAppUse[]; others?: { id: string; name: string }[] } | null> {
  const caller = await checkAgentCredentialHere({ credential: input?.credential, resource: input?.resource });
  if (!caller) return null;
  const only = typeof input.app === 'string' ? input.app : null;
  const apps = await usableAgentApps(caller.subject, caller.apps, only);
  const person = input.token === true && apps.some(app => app.auth.provision === 'identity') ? await activeUser(caller.subject) : null;
  const answer: AgentAppUse[] = [];
  for (const app of apps) {
    const use: AgentAppUse = { id: app.id, name: app.name, access: app.access, url: app.url, auth: app.auth, tools: app.tools,
      ...(app.mcp ? { mcp: app.mcp } : {}) };
    if (person && app.auth.provision === 'identity' && app.clientId) {
      use.token = await createAccessToken(person, app.clientId, 'openid profile email', null, Math.floor(Date.now() / 1000), AGENT_APP_TOKEN_SECONDS);
    }
    answer.push(use);
  }
  if (input.others !== true || !caller.scopes.includes(AGENT_SCOPE.appsRead)) return { apps: answer };
  const others = (await offeredAgentApps(caller.subject))
    .filter(app => !Object.hasOwn(caller.apps, app.id) && (!only || app.id === only))
    .map(app => ({ id: app.id, name: app.name }));
  return { apps: answer, others };
}
export const agentApps = identityOperation('agents.apps', agentAppsHere);

/**
 * Whether a grant still holds `scope` for its person, as `agents.check` would answer now (live, the person active, an
 * admin-only scope only for an admin): the Control Panel asks it when a person allows an agent's waiting request,
 * which runs without the agent's credential. Null when the grant is gone or not that person's.
 */
async function agentGrantHoldsHere(input: { grantId: string; userId: string; scope: string }): Promise<{ clientName: string } | null> {
  if (!UUID.test(input?.grantId ?? '') || !UUID.test(input?.userId ?? '') || typeof input.scope !== 'string') return null;
  await ensureIdentitySchema();
  const grant = await liveGrant(input.grantId);
  if (!grant || grant.user_id !== input.userId || !heldScopes(grant.scopes, grant).includes(input.scope)) return null;
  const [named] = await identityRows<{ name: string }>(`SELECT name FROM identity_agent_grants WHERE id = ${sql(grant.id)}::uuid`);
  return { clientName: named?.name ?? '' };
}
export const agentGrantHolds = identityOperation('agents.grantHolds', agentGrantHoldsHere);

export interface AgentActivityInput { tool?: unknown; app?: unknown; action?: unknown; outcome?: unknown; detail?: unknown; entries?: unknown }
const OUTCOMES = new Set(['ok', 'error', 'refused']);

/** A timeline entry a read returned, as its activity line keeps it: only what the dashboard holds in clear. */
export interface AgentActivityEntry { id: string; part: 'history' | 'future' | 'imported'; added: string | null }
const TIMELINE_PARTS = new Set(['history', 'future', 'imported']);
/** The most entries one line keeps (a read returns 50 at most). */
export const ACTIVITY_ENTRIES_MAX = 50;

/** The entries of an activity line as youeye-api sent them: well-formed ones only, at most ACTIVITY_ENTRIES_MAX. */
export function activityEntries(value: unknown): AgentActivityEntry[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: AgentActivityEntry[] = [];
  for (const item of value.slice(0, ACTIVITY_ENTRIES_MAX)) {
    if (!item || typeof item !== 'object') continue;
    const { id, part, added } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !UUID.test(id) || typeof part !== 'string' || !TIMELINE_PARTS.has(part)) continue;
    const when = typeof added === 'string' && added.length <= 40 && !Number.isNaN(Date.parse(added)) ? new Date(added).toISOString() : null;
    out.push({ id, part: part as AgentActivityEntry['part'], added: when });
  }
  return out.length ? out : null;
}

/** One line of a grant's activity, written by youeye-api for every tool call. */
async function recordAgentActivityHere(input: { grantId: string; activity: AgentActivityInput }): Promise<boolean> {
  if (!UUID.test(input?.grantId ?? '')) throw agentRefusal('invalid_request', 'Unknown grant');
  const activity = input.activity ?? {};
  const tool = cleanLabel(activity.tool, 80);
  const outcome = typeof activity.outcome === 'string' && OUTCOMES.has(activity.outcome) ? activity.outcome : '';
  if (!tool || !outcome) throw agentRefusal('invalid_request', 'An activity line names its tool and its outcome');
  const entries = activityEntries(activity.entries);
  await ensureIdentitySchema();
  const rows = await identityRows<{ id: string }>(`
    INSERT INTO identity_agent_activity (grant_id, user_id, tool, app, action, outcome, detail, entries)
    SELECT g.id, g.user_id, ${sql(tool)}, ${sql(cleanLabel(activity.app, 80) || null)}, ${sql(cleanLabel(activity.action, 80) || null)},
      ${sql(outcome)}, ${sql(cleanLabel(activity.detail, 300) || null)}, ${entries ? `${sqlJson(entries)}` : 'NULL'}
    FROM identity_agent_grants g WHERE g.id = ${sql(input.grantId)}::uuid
    RETURNING id::text`);
  return rows.length > 0;
}
export const recordAgentActivity = identityOperation('agents.record', recordAgentActivityHere);

// ─── The person's own list (Settings → Keys and access) ────────────────────

export interface AgentGrantView {
  id: string;
  kind: 'agent' | 'key';
  name: string;
  clientId: string | null;
  software: string | null;
  scopes: string[];
  apps: Record<string, 'read' | 'change'>;
  keyHint: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  expired: boolean;
  /**
   * When this agent last finished a sign-in the person allowed (its code exchanged for tokens), as far as YouEye ID
   * still knows (about an hour); null otherwise, and for a personal key. Settings → Connect an agent waits for it:
   * neither an edit of the grant nor an Allow whose answer never reached the agent changes it.
   */
  signedInAt: string | null;
  /** What it may read of the person's timeline entries now (lib/identity/agent-timeline.ts); null: counts only. */
  timeline: { mode: AgentTimelineMode; expiresAt: string | null } | null;
  /**
   * Whether the person can give it their timeline entries now: it has a sign-in with a seal key (an agent signed in
   * before this existed gets one at its next refresh, within the hour; a personal key made before never does).
   */
  timelineReady: boolean;
}

/** A grant as Settings shows it; `ended` names a CTE of the same statement whose grant_ids lost their timeline row. */
const grantView = (ended?: string) => `g.id::text AS id, g.kind, g.name, g.client_id AS "clientId",
  NULLIF(concat_ws(' ', c.software_id, c.software_version), '') AS software,
  g.scopes, g.apps, g.key_hint AS "keyHint", g.created_at AS "createdAt", g.updated_at AS "updatedAt",
  g.last_used_at AS "lastUsedAt", g.expires_at AS "expiresAt", (g.expires_at IS NOT NULL AND g.expires_at <= now()) AS expired,
  (SELECT max(k.used_at) FROM identity_agent_codes k WHERE k.grant_id = g.id
    AND EXISTS (SELECT 1 FROM identity_agent_refresh_tokens f WHERE f.family_id = k.family_id)) AS "signedInAt",
  (SELECT json_build_object('mode', t.mode, 'expiresAt', t.expires_at) FROM identity_agent_timeline t
    WHERE t.grant_id = g.id AND (t.expires_at IS NULL OR t.expires_at > now())${ended ? ` AND t.grant_id NOT IN (SELECT grant_id FROM ${ended})` : ''}) AS timeline,
  CASE WHEN g.kind = 'key' THEN g.seal IS NOT NULL
    ELSE EXISTS (SELECT 1 FROM identity_agent_refresh_tokens r WHERE r.grant_id = g.id AND r.seal IS NOT NULL
      AND r.used_at IS NULL AND r.revoked_at IS NULL AND r.expires_at > now() AND NOT ${FAMILY_BURNED('r.family_id')}) END AS "timelineReady"`;
const GRANT_VIEW = grantView();

/** The person's agents and personal keys that are not removed, newest first. */
async function listAgentGrantsHere(userId: string): Promise<AgentGrantView[]> {
  if (!UUID.test(userId)) return [];
  await ensureIdentitySchema();
  await forgetOldTimelinePin(userId);
  return identityRows<AgentGrantView>(`
    SELECT ${GRANT_VIEW} FROM identity_agent_grants g LEFT JOIN identity_agent_clients c ON c.client_id = g.client_id
    WHERE g.user_id = ${sql(userId)}::uuid AND g.revoked_at IS NULL
    ORDER BY g.created_at DESC LIMIT 200`);
}
export const listAgentGrants = identityOperation('agents.list', listAgentGrantsHere);

/**
 * A PIN changed since the person gave an agent their timeline entries: the key it was given opens nothing now (the
 * entries are sealed under the new PIN's key), and it goes. Asked of the dashboard only when the person has given
 * entries to an agent; when it does not answer, nothing changes (the agent's next read finds it out the same way).
 */
async function forgetOldTimelinePin(userId: string): Promise<void> {
  const [given] = await identityRows<{ n: number }>(`SELECT count(*)::int AS n FROM identity_agent_timeline WHERE user_id = ${sql(userId)}::uuid`);
  if (!given?.n) return;
  const status = await timelineStatus(userId).catch(() => null);
  if (!status) return;
  await identityRows(`DELETE FROM identity_agent_timeline WHERE user_id = ${sql(userId)}::uuid
    ${status.pinSet && status.epoch ? `AND epoch <> ${sql(status.epoch)}` : ''} RETURNING 1`);
}

/** The person changes what one of their grants may do (Details → Save changes). Returns the grant, or null. */
async function updateAgentGrantHere(userId: string, grantId: string, change: { scopes?: unknown; name?: unknown; apps?: unknown; shownApps?: unknown }): Promise<AgentGrantView | null> {
  if (!UUID.test(userId) || !UUID.test(grantId)) return null;
  await ensureIdentitySchema();
  const user = await activeUser(userId);
  if (!user) return null;
  const sets: string[] = ['updated_at = now()'];
  let kept: string[] = [];
  if (change.scopes !== undefined) {
    if (!Array.isArray(change.scopes) || change.scopes.some(scope => typeof scope !== 'string')) {
      throw agentRefusal('invalid_scope', 'Scopes are a list');
    }
    const admin = isIdentityAdmin(user);
    // A grant's kind never changes: a personal key is offered fewer scopes than an agent.
    const [grant] = await identityRows<{ kind: 'agent' | 'key' }>(`SELECT kind FROM identity_agent_grants
      WHERE id = ${sql(grantId)}::uuid AND user_id = ${sql(userId)}::uuid AND revoked_at IS NULL`);
    if (!grant) return null;
    const grantable = grantableAgentScopes(admin, grant.kind);
    // A scope the grant holds that the person can no longer give (an admin's, after they stopped being one) may be
    // kept or taken away, never added again: the update holds only while the grant still has every such scope it keeps
    // (read in the same statement, so a Save that took one away at the same time wins).
    const requested = change.scopes as string[];
    kept = Array.from(new Set(requested.filter(scope => !grantable.includes(scope))));
    if (kept.some(scope => !KNOWN_AGENT_SCOPES.includes(scope))) throw agentRefusal('invalid_scope', 'Unknown scope');
    sets.push(`scopes = ${sqlJson([...narrowAgentScopes(requested, admin, grant.kind), ...kept])}`);
  }
  if (change.name !== undefined) {
    const name = cleanLabel(change.name, 60);
    if (!name) throw agentRefusal('invalid_request', 'A name is needed');
    sets.push(`name = ${sql(name)}`);
  }
  if (change.apps !== undefined) {
    if (!change.apps || typeof change.apps !== 'object' || Array.isArray(change.apps)) throw agentRefusal('invalid_request', 'Apps are a list of app and access');
    // Only the apps offered now, and of those the ones the Settings page showed, are changed: a tick for an app
    // that is away, or that was away when the page loaded, stays.
    sets.push(`apps = ${agentAppsChangeSql('apps', await agentAppsChange(change.apps, userId, change.shownApps))}`);
  }
  const [row] = await identityStatementRows<AgentGrantView>(`
    changed AS (
      UPDATE identity_agent_grants SET ${sets.join(', ')}
      WHERE id = ${sql(grantId)}::uuid AND user_id = ${sql(userId)}::uuid AND revoked_at IS NULL
        AND scopes @> ${sqlJson(kept)}
      RETURNING *
    ),
    timeline_ended AS (
      -- Without timeline:read it reads nothing of the timeline: what it was given of the entries goes too.
      DELETE FROM identity_agent_timeline WHERE grant_id IN (SELECT id FROM changed WHERE NOT scopes ? ${sql(AGENT_SCOPE.timelineRead)})
      RETURNING grant_id
    )`, `SELECT ${grantView('timeline_ended')} FROM changed g LEFT JOIN identity_agent_clients c ON c.client_id = g.client_id`);
  if (!row && kept.length > 0) {
    // Not changed: tell a scope it no longer holds (or never held) from a grant that is not there.
    const [still] = await identityRows<{ n: number }>(`SELECT 1 AS n FROM identity_agent_grants
      WHERE id = ${sql(grantId)}::uuid AND user_id = ${sql(userId)}::uuid AND revoked_at IS NULL`);
    if (still) throw agentRefusal('invalid_scope', 'Unknown scope');
  }
  return row ?? null;
}
export const updateAgentGrant = identityOperation('agents.update', updateAgentGrantHere);

/** Remove: the grant, its tokens and its codes stop at once. True when there was one to remove. */
async function revokeAgentGrantHere(userId: string, grantId: string): Promise<boolean> {
  if (!UUID.test(userId) || !UUID.test(grantId)) return false;
  await ensureIdentitySchema();
  const [row] = await identityStatementRows<{ n: number }>(`
    revoked AS (
      UPDATE identity_agent_grants SET revoked_at = now(), updated_at = now(), key_hash = NULL, seal = NULL
      WHERE id = ${sql(grantId)}::uuid AND user_id = ${sql(userId)}::uuid AND revoked_at IS NULL
      RETURNING id
    ),
    tokens AS (
      UPDATE identity_agent_refresh_tokens SET revoked_at = COALESCE(revoked_at, now()), seal = NULL
      WHERE grant_id IN (SELECT id FROM revoked) RETURNING 1
    ),
    codes AS (
      DELETE FROM identity_agent_codes WHERE grant_id IN (SELECT id FROM revoked) RETURNING 1
    ),
    timeline AS (
      DELETE FROM identity_agent_timeline WHERE grant_id IN (SELECT id FROM revoked) RETURNING 1
    )`, 'SELECT count(*)::int AS n FROM revoked');
  return (row?.n ?? 0) > 0;
}
export const revokeAgentGrant = identityOperation('agents.revoke', revokeAgentGrantHere);

/** A new personal key: shown once (`key`); YouEye keeps only its SHA-256 and its last four characters. */
async function createPersonalKeyHere(userId: string, input: { name?: unknown; scopes?: unknown; days?: unknown; apps?: unknown }): Promise<{ key: string; grant: AgentGrantView }> {
  if (!UUID.test(userId)) throw agentRefusal('invalid_request', 'Unknown person');
  await ensureIdentitySchema();
  const user = await activeUser(userId);
  if (!user) throw agentRefusal('access_denied', 'This account cannot make keys');
  const name = cleanLabel(input.name, 60);
  if (!name) throw agentRefusal('invalid_request', 'A name is needed');
  const admin = isIdentityAdmin(user);
  const grantable = grantableAgentScopes(admin, 'key');
  if (!Array.isArray(input.scopes) || input.scopes.some(scope => typeof scope !== 'string' || !grantable.includes(scope))) {
    throw agentRefusal('invalid_scope', 'Unknown scope');
  }
  const days = input.days ?? null;
  if (!PERSONAL_KEY_DAYS.includes(days as number | null)) throw agentRefusal('invalid_request', 'Unknown lifetime');
  // Keys that still work count; an expired one (still listed until it is revoked or pruned) does not.
  const [{ n: live } = { n: 0 }] = await identityRows<{ n: number }>(`
    SELECT count(*)::int AS n FROM identity_agent_grants WHERE user_id = ${sql(userId)}::uuid AND kind = 'key' AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())`);
  if (live >= PERSONAL_KEYS_MAX) throw agentRefusal('key_limit', `Revoke a key you no longer use first (${PERSONAL_KEYS_MAX} at most)`);
  const apps: AgentAppGrants = await narrowAgentApps(input.apps, userId);
  const key = `${PERSONAL_KEY_PREFIX}${secret()}`;
  const [grant] = await identityStatementRows<AgentGrantView>(`
    made AS (
      INSERT INTO identity_agent_grants (user_id, kind, name, scopes, apps, key_hash, key_hint, expires_at, seal)
      VALUES (${sql(userId)}::uuid, 'key', ${sql(name)}, ${sqlJson(narrowAgentScopes(input.scopes as string[], admin, 'key'))}, ${sqlJson(apps)},
        ${sql(sha256(key))}, ${sql(key.slice(-4))}, ${days === null ? 'NULL' : `now() + interval '${Number(days)} days'`},
        ${sqlJson(storeSealKey(newSealKey(), key))})
      RETURNING *
    )`, `SELECT ${GRANT_VIEW} FROM made g LEFT JOIN identity_agent_clients c ON c.client_id = g.client_id`);
  return { key, grant };
}
export const createPersonalKey = identityOperation('agents.createKey', createPersonalKeyHere);

export interface AgentActivityLine {
  id: string;
  grantId: string;
  tool: string;
  app: string | null;
  action: string | null;
  outcome: 'ok' | 'error' | 'refused';
  detail: string | null;
  /** The timeline entries a read returned (agent-timeline reads only). */
  entries: AgentActivityEntry[] | null;
  at: string;
}

const ACTIVITY_VIEW = `a.id::text AS id, a.grant_id::text AS "grantId", a.tool, a.app, a.action, a.outcome, a.detail, a.entries, a.created_at AS at`;

/**
 * One of the person's grants' latest activity ("Lately"), newest first, at most 100 lines. `before`: the id of the
 * oldest line read so far, for the ones before it.
 */
async function agentActivityHere(userId: string, grantId: string, limit = 20, before?: string | null): Promise<AgentActivityLine[]> {
  if (!UUID.test(userId) || !UUID.test(grantId) || (before && !UUID.test(before))) return [];
  await ensureIdentitySchema();
  const count = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  return identityRows<AgentActivityLine>(`
    SELECT ${ACTIVITY_VIEW} FROM identity_agent_activity a
    WHERE a.grant_id = ${sql(grantId)}::uuid AND a.user_id = ${sql(userId)}::uuid
    ${before ? `AND (a.created_at, a.id) < (SELECT b.created_at, b.id FROM identity_agent_activity b
      WHERE b.id = ${sql(before)}::uuid AND b.grant_id = a.grant_id AND b.user_id = a.user_id)` : ''}
    ORDER BY a.created_at DESC, a.id DESC LIMIT ${count}`);
}
export const agentActivity = identityOperation('agents.activity', agentActivityHere);

/**
 * Every person's agents' activity, newest first, for the box's admins (the Control Panel only; youeye-api cannot ask
 * it). `before`: an ISO time, for the next page.
 */
async function allAgentActivityHere(input: { limit?: number; before?: string | null } = {}): Promise<(AgentActivityLine & { userId: string; username: string; grantName: string; kind: string })[]> {
  await ensureIdentitySchema();
  const count = Math.max(1, Math.min(500, Math.floor(Number(input.limit) || 100)));
  const before = typeof input.before === 'string' && !Number.isNaN(Date.parse(input.before)) ? new Date(input.before).toISOString() : null;
  return identityRows(`
    SELECT ${ACTIVITY_VIEW}, a.user_id::text AS "userId", u.username, g.name AS "grantName", g.kind
    FROM identity_agent_activity a JOIN identity_agent_grants g ON g.id = a.grant_id JOIN identity_users u ON u.id = a.user_id
    ${before ? `WHERE a.created_at < ${sql(before)}::timestamptz` : ''}
    ORDER BY a.created_at DESC LIMIT ${count}`);
}
export const allAgentActivity = identityOperation('agents.allActivity', allAgentActivityHere);
