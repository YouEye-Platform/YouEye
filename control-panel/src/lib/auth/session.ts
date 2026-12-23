/**
 * Session Management
 * 
 * Uses JWT tokens stored in HTTP-only cookies for session management.
 * Includes CSRF protection and rate limiting.
 */

import { cookies, headers } from 'next/headers';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { createHash, randomBytes } from 'crypto';
import { getUserByUsername, isIdentitySessionActiveForUser, isUserTokenInvalidated } from '@/lib/identity/store';
import { identitySessionFromCookie, SESSION_COOKIE as ID_SESSION_COOKIE } from '@/lib/identity/tokens';
import { isIdentityUnavailable } from '@/lib/identity/internal-api';
import { hasAppServiceAuthHeaders } from '../../../../shared/app-service-credential';
import { secureCookieFor } from './mode';
import { isValidCLIToken } from './cli-token';
import { agentActingSession } from './agent-session';

// Configuration
const SESSION_COOKIE = 'ye-session';
const CSRF_COOKIE = 'ye-csrf';
const SESSION_DURATION = 60 * 60 * 24; // Local/PAM recovery session: 24 hours
const SSO_SESSION_DURATION = 60 * 60 * 24 * 30;
const SETUP_SESSION_DURATION = 60 * 60 * 2; // 2 hours in seconds

/**
 * Get JWT secret - enforces JWT_SECRET environment variable is set
 * Uses lazy initialization to allow Next.js build to succeed
 */
let jwtSecretCached: Uint8Array | null = null;

function getJWTSecret(): Uint8Array {
  if (jwtSecretCached) {
    return jwtSecretCached;
  }

  const secret = process.env.JWT_SECRET;
  
  if (!secret) {
    throw new Error(
      'JWT_SECRET environment variable is required. ' +
      'Generate one with: openssl rand -base64 64'
    );
  }
  
  if (secret.length < 32) {
    throw new Error(
      'JWT_SECRET must be at least 32 characters. ' +
      'Generate a secure secret with: openssl rand -base64 64'
    );
  }
  
  jwtSecretCached = new TextEncoder().encode(secret);
  return jwtSecretCached;
}

export interface SessionPayload extends JWTPayload {
  username: string;
  isAdmin: boolean;
  groups: string[];
  /** `agent`: an admin's AI agent through the agent door (agent-session.ts); never a cookie. */
  authMethod?: 'pam' | 'sso' | 'cli' | 'setup' | 'agent';
  identityId?: string;
  identitySessionId?: string;
  setupOwnerId?: string;
  setupSessionId?: string;
  iat: number;
  exp: number;
}

/**
 * Create a new session for an authenticated user
 */
export async function createSession(
  username: string,
  isAdmin: boolean,
  groups: string[],
  authMethod: 'pam' | 'sso' = 'pam',
  identity?: { userId: string; sessionId: string | null },
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  
  const token = await new SignJWT({
    username,
    isAdmin,
    groups,
    authMethod,
    ...(identity ? { identityId: identity.userId, identitySessionId: identity.sessionId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(now)
    .setExpirationTime(now + (authMethod === 'sso' ? SSO_SESSION_DURATION : SESSION_DURATION))
    .sign(getJWTSecret());

  return token;
}

/** Create a constrained session used only by the claimed appliance owner during setup. */
export async function createSetupSession(input: {
  ownerId: string;
  username: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    username: input.username,
    isAdmin: true,
    groups: ['youeye-users', 'admin'],
    authMethod: 'setup',
    setupOwnerId: input.ownerId,
    setupSessionId: randomBytes(24).toString('hex'),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(now)
    .setExpirationTime(now + SETUP_SESSION_DURATION)
    .sign(getJWTSecret());
}

/** How long YouEye ID's answer about a session is reused: each page makes several checks, each would be a call. */
export const SESSION_CHECK_CACHE_MS = 5_000;
const recentChecks = new Map<string, { until: number; answer: Promise<unknown> }>();

/** The answer `check` gave for `key` in the last 5 s; a failed check is not kept, so the next one asks again. */
async function recentCheck<T>(key: string, check: () => Promise<T>, now = Date.now()): Promise<T> {
  const kept = recentChecks.get(key);
  if (kept && kept.until > now) return kept.answer as Promise<T>;
  if (recentChecks.size > 2000) {
    for (const [old, entry] of recentChecks) if (entry.until <= now) recentChecks.delete(old);
    if (recentChecks.size > 2000) recentChecks.clear();
  }
  const answer = check();
  recentChecks.set(key, { until: now + SESSION_CHECK_CACHE_MS, answer });
  answer.catch(() => { if (recentChecks.get(key)?.answer === answer) recentChecks.delete(key); });
  return answer;
}

/** Sign-out and sign-out everywhere take effect at once in this process, not up to 5 s later. */
export function forgetSessionChecks(): void {
  recentChecks.clear();
}

/**
 * Verify and decode a session token
 */
export async function verifySession(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getJWTSecret());
    const session = payload as SessionPayload;
    if (session.authMethod === 'setup') return session;
    if (session.identitySessionId && session.identityId) {
      const { identitySessionId, identityId } = session;
      return await recentCheck(`session:${identitySessionId}:${identityId}`,
        () => isIdentitySessionActiveForUser(identitySessionId, identityId)) ? session : null;
    }
    if (session.iat) {
      const iat = session.iat;
      try {
        const invalidated = await recentCheck(`user:${session.username}:${iat}`, async () => {
          const user = await getUserByUsername(session.username);
          return Boolean(user && await isUserTokenInvalidated(user.id, iat));
        });
        if (invalidated) return null;
      } catch (error) {
        // The box-password sign-in is the way in while YouEye ID does not answer: its session stands without the
        // sign-out-everywhere check. Any other failure refuses it, as before.
        if (!(session.authMethod === 'pam' && isIdentityUnavailable(error))) throw error;
      }
    }
    return session;
  } catch {
    return null;
  }
}

/**
 * Get the current session from cookies, or from CLI token header.
 * CLI token grants admin-level access without a browser session.
 */
export async function getSession(): Promise<SessionPayload | null> {
  // An admin's agent acting through the agent door: that admin, while its action runs.
  const acting = agentActingSession();
  if (acting) return acting;
  // Check CLI token first
  const headerStore = await headers();
  if (hasAppServiceAuthHeaders(headerStore)) return null;
  const cliToken = headerStore.get('x-cli-token');
  if (cliToken && isValidCLIToken(cliToken)) {
    // Return a synthetic admin session for CLI access
    const now = Math.floor(Date.now() / 1000);
    return {
      username: 'cli',
      isAdmin: true,
      groups: ['sudo', 'cli'],
      authMethod: 'cli',
      iat: now,
      exp: now + 3600,
    };
  }

  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get(SESSION_COOKIE);

  if (!sessionCookie?.value) {
    return null;
  }

  const session = await verifySession(sessionCookie.value);
  if (!session || session.authMethod !== 'sso') return session;
  const idCookie = cookieStore.get(ID_SESSION_COOKIE)?.value;
  if (!idCookie) return null;
  // An SSO session needs YouEye ID to vouch for it: while it does not answer, the session is refused.
  const identity = await recentCheck(`cookie:${createHash('sha256').update(idCookie).digest('hex')}`,
    () => identitySessionFromCookie(idCookie)).catch(() => null);
  if (!identity) return null;
  if (session.identityId && session.identityId !== identity.sub) return null;
  if (session.identitySessionId && session.identitySessionId !== identity.sid) return null;
  return session;
}

/** Whether the request carries a Control Panel session cookie (valid or not). */
export async function hasSessionCookie(): Promise<boolean> {
  return Boolean((await cookies()).get(SESSION_COOKIE)?.value);
}

/**
 * Set session cookies. `Secure` follows `secureCookieFor`: always on named hosts, by scheme on a local setup host.
 */
export async function setSessionCookies(
  token: string,
  csrfToken: string,
  options: { request?: Request; maxAge?: number } = {}
): Promise<void> {
  const cookieStore = await cookies();
  const secure = secureCookieFor(options.request);
  const sameSite = secure ? 'none' : 'lax';
  const sessionAge = options.maxAge ?? SSO_SESSION_DURATION;
  
  cookieStore.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite,
    maxAge: sessionAge,
    path: '/',
  });

  // CSRF token cookie (readable by JavaScript)
  cookieStore.set(CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure,
    sameSite,
    maxAge: sessionAge,
    path: '/',
  });
}

/**
 * Clear session cookies (logout)
 */
export async function clearSessionCookies(): Promise<void> {
  const cookieStore = await cookies();
  
  cookieStore.delete(SESSION_COOKIE);
  cookieStore.delete(CSRF_COOKIE);
  // Sign-out (and sign-out everywhere, which ends here too) is not undone by a check kept from before it.
  forgetSessionChecks();
}

/**
 * Generate a CSRF token
 */
export function generateCSRFToken(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Verify CSRF token from request.
 * CLI token requests bypass CSRF (the token itself is the auth credential).
 */
export async function verifyCSRFToken(requestToken: string): Promise<boolean> {
  // The agent door checked its key, its peer and the agent's credential before the action began.
  if (agentActingSession()) return true;
  // CLI token requests bypass CSRF — the CLI token IS the credential
  const headerStore = await headers();
  const cliToken = headerStore.get('x-cli-token');
  if (cliToken && isValidCLIToken(cliToken)) {
    return true;
  }

  const cookieStore = await cookies();
  const csrfCookie = cookieStore.get(CSRF_COOKIE);

  if (!csrfCookie?.value || !requestToken) {
    return false;
  }

  // Constant-time comparison to prevent timing attacks
  if (csrfCookie.value.length !== requestToken.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < csrfCookie.value.length; i++) {
    result |= csrfCookie.value.charCodeAt(i) ^ requestToken.charCodeAt(i);
  }

  return result === 0;
}

// Rate limiting lives in `rate-limit.ts` (no Next or database imports); re-exported for existing callers.
export { checkRateLimit, resetRateLimit, resetAllRateLimits } from './rate-limit';
