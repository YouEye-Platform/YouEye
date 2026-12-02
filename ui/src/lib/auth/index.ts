/**
 * Auth barrel export
 * Re-exports all auth utilities for convenient imports.
 */

export {
  getOAuthConfig,
  buildAuthorizeUrl,
  exchangeCodeForToken,
  fetchUserInfo,
  generateOAuthState,
  isSSOConfigured,
} from "./oauth";

export {
  createSession,
  verifySession,
  getSession,
  setSessionCookies,
  clearSessionCookies,
  generateCSRFToken,
  ID_TOKEN_COOKIE,
  ID_TOKEN_COOKIE_PATH,
  ID_TOKEN_COOKIE_MAX_VALUE,
  type SessionPayload,
} from "./session";

export { resolveServiceAuth } from "./service";
