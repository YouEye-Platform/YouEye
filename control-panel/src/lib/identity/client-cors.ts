/**
 * CORS for what a browser-side OIDC client reads from YouEye ID itself (Grimmory's web app fetches the per-app discovery
 * document): `Access-Control-Allow-Origin` is the request's `Origin` when that origin is one of the client's
 * registered redirect origins (the app's own address), never `*` and never with credentials. Every answer varies on
 * `Origin`.
 */

/** The https/http origins of the client's redirect URIs (custom-scheme callbacks have none). */
export function clientRedirectOrigins(redirectUris: readonly string[]): Set<string> {
  const origins = new Set<string>();
  for (const redirect of redirectUris) {
    try {
      const url = new URL(redirect);
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin);
    } catch {
      // A malformed URI names no origin.
    }
  }
  return origins;
}

/** The CORS headers for a request from `origin` (the `Origin` header, or null) to a client's document. */
export function clientCorsHeaders(origin: string | null, redirectUris: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (origin && origin !== 'null' && clientRedirectOrigins(redirectUris).has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

/** A preflight's answer: the allowed origin (as `clientCorsHeaders`), GET only, the simple headers. */
export function clientPreflightHeaders(origin: string | null, redirectUris: readonly string[]): Record<string, string> {
  const headers = clientCorsHeaders(origin, redirectUris);
  if (!headers['Access-Control-Allow-Origin']) return headers;
  return {
    ...headers,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'Access-Control-Max-Age': '600',
  };
}
