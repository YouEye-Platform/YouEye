/**
 * Whether a request that changes something comes from the page's own origin (one helper, shared with the
 * dashboard): `Origin` must equal the scheme Caddy reports (`X-Forwarded-Proto`, else the
 * request's) with the Host as sent. Every app on the box is same-site with the Control Panel, YouEye ID and the
 * dashboard, so SameSite cookies alone would let a page on any of them post with the user's cookie.
 *
 * Without `Origin`, `Sec-Fetch-Site` decides (same-origin or none; absent: not a browser, which carries no victim
 * cookie) — unless `requireOrigin` is set: YouEye ID's own forms (consent, password sign-in, sign-out), which only a
 * browser posts and browsers post with `Origin` (the Referrer-Policy keeps it from being `null`).
 */
export interface OriginRequest {
  headers: { get(name: string): string | null };
  nextUrl: { protocol: string };
}

export function isSameOriginRequest(request: OriginRequest, options: { requireOrigin?: boolean } = {}): boolean {
  const origin = request.headers.get('origin');
  if (origin === null) {
    if (options.requireOrigin) return false;
    const site = request.headers.get('sec-fetch-site');
    return site === null || site === 'same-origin' || site === 'none';
  }
  const host = request.headers.get('host');
  if (!host) return false;
  const protocol = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    || request.nextUrl.protocol.replace(':', '');
  return origin === `${protocol}://${host}`;
}

/** A browser form post to YouEye ID from its own origin (`Origin` required). */
export function isSameOriginFormPost(request: OriginRequest): boolean {
  return isSameOriginRequest(request, { requireOrigin: true });
}
