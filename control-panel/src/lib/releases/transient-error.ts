/**
 * Which failures of a download broke off on the way and may be over on another try. The code sits on the error or on
 * its `cause` (Node's `fetch` says only "fetch failed").
 */

/** The connection was there and broke off. */
const BROKEN_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE']);
/** The name was not found, or no connection came about, or `fetch` lost it. */
const UNREACHABLE_CODES = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

function someCode(error: unknown, matches: (code: string) => boolean): boolean {
  for (let current = error, depth = 0; current && depth < 4; current = (current as { cause?: unknown }).cause, depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && matches(code)) return true;
  }
  return false;
}

/**
 * Whether a failed GET broke off on the way (reset, or a TLS handshake that failed: `ERR_SSL_…`, such as an
 * "unrecognized name" alert) and may answer on another try. Certificate checks (`ERR_TLS_CERT_…`, `CERT_…`,
 * `UNABLE_TO_VERIFY_…`, self-signed), timeouts, size limits and HTTP answers are final.
 */
export function transientConnectionError(error: unknown): boolean {
  return someCode(error, (code) => BROKEN_CODES.has(code) || code.startsWith('ERR_SSL_'));
}

/** A release host, or the proxy before it, had no answer for the moment (HTTP 502, 503 or 504). */
export class ReleaseHostUnavailable extends Error {
  readonly code = 'release-host-unavailable';
  override name = 'ReleaseHostUnavailable';
}

/**
 * Whether a file's download may work on another try: the above, a failed name lookup, a connection that did not come
 * about, or HTTP 502, 503 or 504. Never a refusal, a missing file, a certificate, a size, a digest or the time limit.
 */
export function transientDownloadError(error: unknown): boolean {
  return transientConnectionError(error) || someCode(error, (code) => UNREACHABLE_CODES.has(code) || code === 'release-host-unavailable');
}
