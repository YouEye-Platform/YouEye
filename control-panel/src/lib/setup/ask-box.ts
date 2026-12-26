/**
 * A question to this server that always ends. A phone that slept or changed networks can leave a request open for
 * good: neither an answer nor an error ever comes, and a page that waits for it looks frozen.
 */
export const BOX_ANSWER_MS = 15_000;

/** `fetch` past every cache, given up after `limitMs` (the body included), like a lost connection. */
export function askBox(url: string, init: RequestInit = {}, limitMs = BOX_ANSWER_MS): Promise<Response> {
  const limit = AbortSignal.timeout(limitMs);
  return fetch(url, { cache: 'no-store', ...init, signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit });
}
