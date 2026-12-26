import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'crypto';
import { RESERVED_ROLE_CLAIMS } from './reserved-claims';
import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  exportPKCS8,
  generateKeyPair,
  importJWK,
  importPKCS8,
  SignJWT,
  jwtVerify,
  type JWK,
} from 'jose';
import { getIdentitySecret, getSigningSecret, getUserById, getIdentitySessionById, isAccessTokenRevoked, isUserTokenInvalidated, setIdentitySecretIfAbsent, getOAuthSigningKeySnapshot, rotateOAuthSigningKey, getClient, type IdentityUser, type IdentityRoleClaim } from './store';
import { getIdentityConfig } from './config';
import { identityOperation } from './internal-api';
import { getClientIssuer } from './issuer';

const SESSION_COOKIE = 'ye-id-session';
const OAUTH_RS256_PRIVATE_KEY = 'oauth-rs256-private-key';

function key(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export const IDENTITY_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

async function createIdentityTokenHere(user: IdentityUser, sessionId?: string, maxAgeSeconds = IDENTITY_SESSION_MAX_AGE_SECONDS): Promise<string> {
  const secret = await getSigningSecret();
  const config = await getIdentityConfig();
  return new SignJWT({
	preferred_username: user.username,
	name: user.name,
	given_name: user.first_name,
	family_name: user.last_name,
    email: user.email,
    groups: user.groups,
    is_admin: user.is_admin,
    ...(sessionId ? { sid: sessionId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuer(config.issuer)
    .setAudience('youeye-id')
    .setIssuedAt()
    .setExpirationTime(`${maxAgeSeconds}s`)
    .sign(key(secret));
}

/** The live session's person, or null when the token is no live session. Throws when that could not be looked up. */
async function lookUpIdentityTokenHere(token: string): Promise<IdentityUser | null> {
  const [secret, config] = [await getSigningSecret(), await getIdentityConfig()];
  const payload = await jwtVerify(token, key(secret), { issuer: config.issuer, audience: 'youeye-id' })
    .then((result) => result.payload, () => null);
  const sub = payload?.sub;
  if (!payload || !sub) return null;
  if (!payload.iat || (!payload.sid && await isUserTokenInvalidated(sub, payload.iat))) return null;
  if (payload.sid) {
    const session = await getIdentitySessionById(String(payload.sid), true);
    if (!session || session.user_id !== sub) return null;
  } else if (payload.iat < Math.floor(Date.now() / 1000) - 86400) {
    return null;
  }
  const user = await getUserById(sub);
  return user?.is_active ? user : null;
}

/** As `lookUpIdentityToken`, and null when it could not be looked up. */
async function verifyIdentityTokenHere(token: string): Promise<IdentityUser | null> {
  return lookUpIdentityTokenHere(token).catch(() => null);
}

async function identityTokenClaimsHere(token: string): Promise<{ sub: string; sid: string | null } | null> {
  try {
    const [secret, config] = await Promise.all([getSigningSecret(), getIdentityConfig()]);
    const result = await jwtVerify(token, key(secret), { issuer: config.issuer, audience: 'youeye-id' });
    return result.payload.sub ? { sub: result.payload.sub, sid: typeof result.payload.sid === 'string' ? result.payload.sid : null } : null;
  } catch {
    return null;
  }
}

async function identitySessionFromCookieHere(token: string): Promise<{ sub: string; sid: string } | null> {
  const claims = await identityTokenClaims(token);
  if (!claims?.sid) return null;
  const session = await getIdentitySessionById(claims.sid);
  return session?.user_id === claims.sub ? { sub: claims.sub, sid: claims.sid } : null;
}

async function getOAuthPrivateKeyPem(): Promise<string> {
  const existing = await getIdentitySecret(OAUTH_RS256_PRIVATE_KEY);
  if (existing) return existing;

  const { privateKey } = await generateKeyPair('RS256', { extractable: true });
  const pem = await exportPKCS8(privateKey);
  return setIdentitySecretIfAbsent(OAUTH_RS256_PRIVATE_KEY, pem);
}

async function publicJwkFromPem(pem: string): Promise<JWK> {
  const privateKey = createPrivateKey(pem);
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as JWK;
  const publicJwk: JWK = {
    kty: jwk.kty,
    n: jwk.n,
    e: jwk.e,
    alg: 'RS256',
    use: 'sig',
  };
  const thumbprint = await calculateJwkThumbprint(publicJwk);
  return { ...publicJwk, kid: thumbprint };
}

async function getOAuthPublicJwk(): Promise<JWK> {
  return publicJwkFromPem(await getOAuthPrivateKeyPem());
}

async function verificationKey(token: string) {
  const header = decodeProtectedHeader(token);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Invalid signing key header');
  await getOAuthPrivateKeyPem();
  const snapshot = await getOAuthSigningKeySnapshot();
  const candidates = [snapshot.active, ...snapshot.retired];
  for (const pem of candidates) {
    const jwk = await publicJwkFromPem(pem);
    if (jwk.kid === header.kid) return importJWK(jwk, 'RS256');
  }
  throw new Error('Unknown signing key');
}

async function rotateOAuthKeyHere(): Promise<string> {
  const previous = await getOAuthPrivateKeyPem();
  const previousKid = String((await publicJwkFromPem(previous)).kid);
  const { privateKey } = await generateKeyPair('RS256', { extractable: true });
  const replacement = await exportPKCS8(privateKey);
  if (!await rotateOAuthSigningKey(previous, replacement, previousKid)) {
    throw new Error('The signing key changed during rotation; retry after inspecting the active key');
  }
  return String((await publicJwkFromPem(replacement)).kid);
}

/** A YouEye ID admin: the `is_admin` flag or membership of the `admin` group. */
export function isIdentityAdmin(user: IdentityUser): boolean {
  return Boolean(user.is_admin) || (user.groups || []).includes('admin');
}

/**
 * The app's role claim (manifest `sso.role_claim`, stored on its OAuth client), when the granted scope asks for it:
 * `admin_value` for YouEye ID admins, `default_value` for everyone else (a list value is sent as a JSON array).
 */
export function roleClaims(user: IdentityUser, scope: string, roleClaim: IdentityRoleClaim | null | undefined): Record<string, unknown> {
  if (!roleClaim || RESERVED_ROLE_CLAIMS.has(roleClaim.claim.toLowerCase())
    || !scope.split(/\s+/).includes(roleClaim.claim)) return {};
  const value = isIdentityAdmin(user) ? roleClaim.admin_value : roleClaim.default_value;
  return { [roleClaim.claim]: Array.isArray(value) ? [...value] : value };
}

function oauthClaims(user: IdentityUser, scope: string, roleClaim: IdentityRoleClaim | null | undefined): Record<string, unknown> {
  const groups = Array.from(new Set(user.groups || []));
  const isAdmin = isIdentityAdmin(user);
  const claims: Record<string, unknown> = {
    preferred_username: user.username,
	name: user.name,
	given_name: user.first_name,
	family_name: user.last_name,
    email: user.email,
    // YouEye owns the account lifecycle and sets the email at creation, so it is
    // verified by definition. Some clients (e.g. Vaultwarden, django-allauth)
    // refuse to provision an account whose email is not marked verified.
    email_verified: true,
    groups,
    is_admin: isAdmin,
    ...roleClaims(user, scope, roleClaim),
  };
  return claims;
}

/** `lifetimeSeconds`: shorter than the hour (an AI agent's call to an app as the person, lib/identity/agents.ts). */
async function createAccessTokenHere(user: IdentityUser, clientId: string, scope = '', sessionId?: string | null,
  authorizedAt = Math.floor(Date.now() / 1000), lifetimeSeconds?: number): Promise<string> {
  const pem = await getOAuthPrivateKeyPem();
  const [privateKey, jwk] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem)]);
  const claims = { scope, client_id: clientId, token_use: 'access', ...(sessionId ? { sid: sessionId } : {}) };
  // Per-client issuer: must equal what the per-client discovery doc advertises and
  // the authority the app is configured with, or strict clients (the Rust openidconnect
  // crate, Spring Security, go-oidc) reject the token. For app clients this is the
  // clientId-derived INTERNAL authority (http://id.youeye:3002/application/o/<clientId>/),
  // so the token validates even under full network isolation; first-party clients and
  // app clients with `public_issuer` get the external authority (issuer.ts).
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid), typ: 'at+jwt' })
    .setSubject(user.id)
    .setIssuer(await getClientIssuer(clientId))
    .setAudience('youeye-userinfo')
    .setJti(randomUUID())
    .setIssuedAt(authorizedAt)
    .setExpirationTime(lifetimeSeconds && lifetimeSeconds > 0 && lifetimeSeconds < 3600
      ? Math.floor(Date.now() / 1000) + Math.floor(lifetimeSeconds) : '1h')
    .sign(privateKey);
}

async function createIdTokenHere(user: IdentityUser, clientId: string, scope = '', nonce?: string | null, sessionId?: string | null,
  authorizedAt = Math.floor(Date.now() / 1000)): Promise<string> {
  const pem = await getOAuthPrivateKeyPem();
  const [privateKey, jwk] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem)]);
  const client = await getClient(clientId);
  const claims = { ...oauthClaims(user, scope, client?.role_claim), token_use: 'id', ...(nonce ? { nonce } : {}), ...(sessionId ? { sid: sessionId } : {}) };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid), typ: 'JWT' })
    .setSubject(user.id)
    .setIssuer(await getClientIssuer(clientId, client))
    .setAudience(clientId)
    .setIssuedAt(authorizedAt)
    .setExpirationTime('1h')
    .sign(privateKey);
}

async function createLogoutTokenHere(clientId: string, userId: string, sessionId: string, issuedAt = Math.floor(Date.now() / 1000)): Promise<string> {
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0 || issuedAt > Math.floor(Date.now() / 1000)) {
    throw new Error('Invalid logout issue time');
  }
  const pem = await getOAuthPrivateKeyPem();
  const [privateKey, jwk] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem)]);
  return new SignJWT({
    sid: sessionId,
    events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
  })
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid), typ: 'logout+jwt' })
    .setIssuer(await getClientIssuer(clientId))
    .setAudience(clientId)
    .setSubject(userId)
    .setJti(randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 24 * 60 * 60)
    .sign(privateKey);
}

/** An AI agent's access token (lib/identity/agents.ts): an hour, for one box's /mcp (`resource`), naming its grant. */
export const AGENT_TOKEN_USE = 'agent';
export interface AgentAccessClaims {
  sub: string; clientId: string; grantId: string; familyId: string; scope: string; jti: string; exp: number;
  /**
   * The private half of the sign-in's seal key (`tsk`; shared/agent-timeline-seal.ts): only the agent's tokens carry it,
   * so only its requests can open the timeline key the person wrapped for it. Null in a token made before it existed.
   */
  sealKey: string | null;
}

/** Signs one in YouEye ID (not an operation: only YouEye ID's own agent token route calls it). */
export async function signAgentAccessToken(input: { userId: string; clientId: string; grantId: string; familyId: string; scope: string;
  issuer: string; resource: string; lifetimeSeconds: number; sealKey?: string | null }): Promise<string> {
  const pem = await getOAuthPrivateKeyPem();
  const [privateKey, jwk] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem)]);
  return new SignJWT({ scope: input.scope, client_id: input.clientId, gid: input.grantId, fid: input.familyId, token_use: AGENT_TOKEN_USE,
    ...(input.sealKey ? { tsk: input.sealKey } : {}) })
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid), typ: 'at+jwt' })
    .setSubject(input.userId)
    .setIssuer(input.issuer)
    .setAudience(input.resource)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + input.lifetimeSeconds)
    .sign(privateKey);
}

/**
 * An agent access token's claims when its signature, issuer, audience (this box's /mcp only), type and lifetime hold;
 * null otherwise. The grant behind it is checked by the caller: a removed agent's token is refused at once.
 */
export async function verifyAgentAccessToken(token: string, issuer: string, resource: string): Promise<AgentAccessClaims | null> {
  try {
    const key = await verificationKey(token);
    const { payload, protectedHeader } = await jwtVerify(token, key, { audience: resource, issuer });
    if (protectedHeader.typ !== 'at+jwt' || payload.token_use !== AGENT_TOKEN_USE) return null;
    if (typeof payload.sub !== 'string' || typeof payload.client_id !== 'string' || typeof payload.gid !== 'string'
      || typeof payload.fid !== 'string' || typeof payload.scope !== 'string' || typeof payload.jti !== 'string'
      || typeof payload.exp !== 'number') return null;
    // A token for another audience next to this one (a list) is not this box's alone.
    if (Array.isArray(payload.aud) && payload.aud.length !== 1) return null;
    return { sub: payload.sub, clientId: payload.client_id, grantId: payload.gid, familyId: payload.fid, scope: payload.scope, jti: payload.jti, exp: payload.exp,
      sealKey: typeof payload.tsk === 'string' ? payload.tsk : null };
  } catch {
    return null;
  }
}

/** The audience of YouEye ID's requests to the dashboard about agents' timeline keys (lib/identity/agent-timeline.ts). */
export const DASHBOARD_TIMELINE_AUDIENCE = 'youeye-ui-agent-timeline';
export const DASHBOARD_TIMELINE_TYPE = 'youeye-agent-timeline+jwt';

/**
 * YouEye ID's signature on one request to the dashboard's /api/agent-timeline/* (not an operation: only YouEye ID's own
 * code asks it). The issuer is the dashboard's own client issuer, which it already trusts for sign-in, the audience is
 * that door only, it lasts a minute, it names the request body's SHA-256 (`bh`) and the action it is for (`act`: wrap or
 * status), so it cannot carry another body or be spent on the other action.
 */
export async function signDashboardTimelineRequest(subject: string, bodyHash: string, action: 'wrap' | 'status'): Promise<string> {
  const pem = await getOAuthPrivateKeyPem();
  const [privateKey, jwk, issuer] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem), getClientIssuer('youeye-ui')]);
  return new SignJWT({ bh: bodyHash, act: action })
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid), typ: DASHBOARD_TIMELINE_TYPE })
    .setIssuer(issuer)
    .setAudience(DASHBOARD_TIMELINE_AUDIENCE)
    .setSubject(subject)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(privateKey);
}

/** How long after its expiry an ID token is still accepted as a sign-out hint: the dashboard's session length. */
export const ID_TOKEN_HINT_MAX_AGE = 30 * 24 * 60 * 60;

/**
 * An ID token this provider signed for `clientId`. `acceptExpired`: for `id_token_hint` at end-session, where
 * OpenID RP-Initiated Logout lets an expired token name the session: ID tokens live an hour, a dashboard session up to
 * 30 days (`ID_TOKEN_HINT_MAX_AGE`); signature, issuer and audience are still checked, and the caller matches its
 * `sid` with the current session.
 */
async function verifyClientIdTokenHere(token: string, clientId: string, options: { acceptExpired?: boolean } = {}): Promise<{ sub: string; sid: string | null } | null> {
  try {
    const key = await verificationKey(token);
    const { payload, protectedHeader } = await jwtVerify(token, key, {
      audience: clientId,
      issuer: await getClientIssuer(clientId),
      ...(options.acceptExpired ? { clockTolerance: ID_TOKEN_HINT_MAX_AGE } : {}),
    });
    if (protectedHeader.typ !== 'JWT' || payload.token_use !== 'id' || !payload.sub) return null;
    return { sub: payload.sub, sid: typeof payload.sid === 'string' ? payload.sid : null };
  } catch {
    return null;
  }
}

async function inspectAccessTokenHere(token: string, clientId: string): Promise<{ jti: string; exp: number } | null> {
  try {
    const key = await verificationKey(token);
    const { payload, protectedHeader } = await jwtVerify(token, key, {
      audience: 'youeye-userinfo', issuer: await getClientIssuer(clientId),
    });
    if (protectedHeader.typ !== 'at+jwt' || payload.token_use !== 'access' || payload.client_id !== clientId || !payload.jti || !payload.exp) return null;
    return { jti: payload.jti, exp: payload.exp };
  } catch {
    return null;
  }
}

async function verifyBearerTokenHere(token: string): Promise<IdentityUser | null> {
  try {
    const publicKey = await verificationKey(token);
    const result = await jwtVerify(token, publicKey, { audience: 'youeye-userinfo' });
    if (result.protectedHeader.typ !== 'at+jwt' || result.payload.token_use !== 'access') return null;
    const clientId = String(result.payload.client_id || '');
    const issuer = String(result.payload.iss || '');
    if (!clientId || issuer !== await getClientIssuer(clientId)) return null;
    if (!result.payload.jti || await isAccessTokenRevoked(String(result.payload.jti))) return null;
    const sub = result.payload.sub;
    if (!sub) return null;
    const { evaluateClientAdmission, clientTokenRevoked } = await import('@/lib/admission/store');
    if (!(await evaluateClientAdmission(clientId, sub)).allowed || !result.payload.iat
      || await clientTokenRevoked(clientId, sub, result.payload.iat)) return null;
    if (!result.payload.iat || (!result.payload.sid && await isUserTokenInvalidated(sub, result.payload.iat))) return null;
    if (result.payload.sid) {
      const session = await getIdentitySessionById(String(result.payload.sid));
      if (!session || session.user_id !== sub) return null;
    }
    const user = await getUserById(sub);
    return user?.is_active ? user : null;
  } catch {
    return null;
  }
}

async function getOAuthJWKSHere(): Promise<{ keys: JWK[] }> {
  await getOAuthPrivateKeyPem();
  const snapshot = await getOAuthSigningKeySnapshot();
  const keys = await Promise.all([snapshot.active, ...snapshot.retired].map(publicJwkFromPem));
  return { keys };
}

async function getOAuthKeyIdHere(): Promise<string> {
  const jwk = await getOAuthPublicJwk();
  return String(jwk.kid || createHash('sha256').update(JSON.stringify(jwk)).digest('hex'));
}

export const POINTER_PLATFORM_AUDIENCE = 'pointer-management';
export const POINTER_PLATFORM_SUBJECT = 'youeye-control';

export interface PointerLifecycleActor {
  id: string;
  name: string;
  isAdmin: boolean;
}

export const POINTER_SYSTEM_LIFECYCLE_ACTOR: PointerLifecycleActor = {
  id: 'youeye-system-lifecycle',
  name: 'YouEye system lifecycle',
  isAdmin: true,
};

/**
 * Mint the short-lived, user-attributed assertion used only on Pointer's
 * private management listener. The stable YouEye identity UUID is the actor
 * subject; username is presentation only and can change safely.
 */
async function createPointerManagementAssertionHere(user: IdentityUser): Promise<string> {
  const [pem, identity] = await Promise.all([getOAuthPrivateKeyPem(), getIdentityConfig()]);
  const [privateKey, jwk] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem)]);
  const permissions = [
    'management.read',
    'providers.manage',
    'groups.manage',
    'applications.provision',
    'usage.read',
    'test.inference',
    ...(user.is_admin ? ['settings.manage'] : []),
  ];
  return new SignJWT({
    pointer_admin: user.is_admin,
    pointer_owner_scope: 'actor',
    pointer_permissions: permissions,
    act: {
      iss: identity.issuer,
      sub: user.id,
      name: user.name || user.username,
    },
  })
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid) })
    .setIssuer(identity.issuer)
    .setAudience(POINTER_PLATFORM_AUDIENCE)
    .setSubject(POINTER_PLATFORM_SUBJECT)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);
}

/**
 * Mint a service-authority assertion for the narrowly scoped application
 * lifecycle API. The actor remains explicit for audit and, during install or
 * takeover, becomes the application's routing owner only when the request asks
 * Pointer to do so.
 */
async function createPointerLifecycleAssertionHere(
  actor: PointerLifecycleActor
): Promise<string> {
  if (!actor.isAdmin || !actor.id.trim() || !actor.name.trim()) {
    throw new Error('Pointer application lifecycle requires an exact administrator actor');
  }
  const [pem, identity] = await Promise.all([getOAuthPrivateKeyPem(), getIdentityConfig()]);
  const [privateKey, jwk] = await Promise.all([importPKCS8(pem, 'RS256'), publicJwkFromPem(pem)]);
  return new SignJWT({
    pointer_admin: true,
    pointer_permissions: ['management.read', 'applications.provision'],
    act: {
      iss: identity.issuer,
      sub: actor.id,
      name: actor.name,
    },
  })
    .setProtectedHeader({ alg: 'RS256', kid: String(jwk.kid) })
    .setIssuer(identity.issuer)
    .setAudience(POINTER_PLATFORM_AUDIENCE)
    .setSubject(POINTER_PLATFORM_SUBJECT)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);
}

export { SESSION_COOKIE };

// ─── YouEye ID's internal API: signed and verified where the keys are (lib/identity/internal-api.ts) ───
export const createIdentityToken = identityOperation('tokens.createIdentityToken', createIdentityTokenHere);
export const lookUpIdentityToken = identityOperation('tokens.lookUpIdentityToken', lookUpIdentityTokenHere);
export const verifyIdentityToken = identityOperation('tokens.verifyIdentityToken', verifyIdentityTokenHere);
export const identityTokenClaims = identityOperation('tokens.identityTokenClaims', identityTokenClaimsHere);
export const identitySessionFromCookie = identityOperation('tokens.identitySessionFromCookie', identitySessionFromCookieHere);
export const rotateOAuthKey = identityOperation('tokens.rotateOAuthKey', rotateOAuthKeyHere);
export const createAccessToken = identityOperation('tokens.createAccessToken', createAccessTokenHere);
export const createIdToken = identityOperation('tokens.createIdToken', createIdTokenHere);
export const createLogoutToken = identityOperation('tokens.createLogoutToken', createLogoutTokenHere);
export const verifyClientIdToken = identityOperation('tokens.verifyClientIdToken', verifyClientIdTokenHere);
export const inspectAccessToken = identityOperation('tokens.inspectAccessToken', inspectAccessTokenHere);
export const verifyBearerToken = identityOperation('tokens.verifyBearerToken', verifyBearerTokenHere);
export const getOAuthJWKS = identityOperation('tokens.getOAuthJWKS', getOAuthJWKSHere);
export const getOAuthKeyId = identityOperation('tokens.getOAuthKeyId', getOAuthKeyIdHere);
export const createPointerManagementAssertion = identityOperation('tokens.createPointerManagementAssertion', createPointerManagementAssertionHere);
export const createPointerLifecycleAssertion = identityOperation('tokens.createPointerLifecycleAssertion', createPointerLifecycleAssertionHere);
