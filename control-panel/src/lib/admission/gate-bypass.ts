/**
 * The gate's bypass list (manifest `gate_bypass:`): the exact API paths of an app that signs in with YouEye only
 * where the app itself always checks its own API key (the *arrs' `/api/*`), so phone apps, browser extensions and
 * other servers reach them with that key while every other path stays behind YouEye sign-in.
 *
 * No database, HTTP or framework dependencies: the manifest schema, the install record and forward auth (in YouEye ID)
 * all use these rules. docs/app-admission.md, "The manifest's bypass list".
 */

export const GATE_BYPASS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export type GateBypassMethod = typeof GATE_BYPASS_METHODS[number];
/** At most this many paths in an app's whole list. */
export const MAX_GATE_BYPASS_PATHS = 16;
const MAX_PATH_LENGTH = 200;

/** One entry of the manifest's list, as the install records it. */
export interface GateBypassEntry {
  /** Absolute paths; a `*` only as the whole last segment (`/api/*`). */
  paths: string[];
  methods: GateBypassMethod[];
  /** Why the app checks these itself (shown, read-only, in the app's Access settings). */
  why: string;
}

/** One path of the list as forward auth matches it. */
export interface GateBypassRule {
  /** The path without a trailing `/*`. */
  path: string;
  /** `/api/*`: the path and everything under it, by whole segments (as admission routes match). */
  prefix: boolean;
  methods: string[];
}

// A path segment: unreserved and sub-delims characters of RFC 3986 and `:` `@`, without `;` (path parameters some
// servers read as a separator), `%` (no encoded characters in a pattern) and `*`.
const SEGMENT = /^[A-Za-z0-9._~!$&'()+,=:@-]+$/;

/**
 * Whether `value` is a bypass path a manifest may list: absolute, segments of plain characters, no `.` or `..`
 * segment, no empty segment, a `*` only as the whole last segment, and never the whole app (`/` or `/*`).
 */
export function isGateBypassPattern(value: string): boolean {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > MAX_PATH_LENGTH) return false;
  const segments = value.slice(1).split('/');
  if (segments.at(-1) === '*') segments.pop();
  if (segments.length === 0) return false;
  return segments.every((segment) => SEGMENT.test(segment) && segment !== '.' && segment !== '..');
}

/** The list's paths as forward auth matches them (the record's entries, in order). */
export function gateBypassRules(entries: readonly GateBypassEntry[] | undefined): GateBypassRule[] {
  const rules: GateBypassRule[] = [];
  for (const entry of entries ?? []) {
    for (const pattern of entry.paths) {
      if (!isGateBypassPattern(pattern)) continue;
      const prefix = pattern.endsWith('/*');
      rules.push({ path: prefix ? pattern.slice(0, -2) : pattern, prefix, methods: [...entry.methods] });
    }
  }
  return rules;
}

// Percent escapes a bypassed path may not carry: an encoded `/`, `\`, `.` or `%` (a path that means another one once
// the app decodes it), NUL and other control characters.
const UNSAFE_ESCAPE = /%(?:2[ef5]|5c|[01][0-9a-f]|7f)/i;

/**
 * The path a bypass may match, or null when the request's path is not plainly the path it says: `raw` is the path as
 * the client sent it (Caddy's `X-Forwarded-Uri`, before any `?`), `normalized` the one forward auth decides on (the
 * URL parser's, with dot segments resolved). Anything that resolves to another path (`/api/../x`, a backslash), an
 * encoded `/`, `\`, `.` or `%`, a `;`, an empty segment or a control character keeps the gate: the request then
 * goes through sign-in like any other.
 */
export function bypassablePath(raw: string, normalized: string): string | null {
  if (!raw.startsWith('/') || raw !== normalized) return null;
  if (raw.includes('//') || raw.includes('\\') || raw.includes(';') || /[\x00-\x20\x7f]/.test(raw)) return null;
  if (UNSAFE_ESCAPE.test(raw)) return null;
  if (raw.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  return raw;
}

/** Whether a request (method and a path from `bypassablePath`) is on the list. Case-sensitive, whole segments. */
export function matchGateBypass(rules: readonly GateBypassRule[], method: string, path: string): boolean {
  return rules.some((rule) => rule.methods.includes(method)
    && (path === rule.path || (rule.prefix && path.startsWith(`${rule.path}/`))));
}

/** Whether `value` is a well-formed list (the install record's, or the internal API's argument). */
export function isGateBypassList(value: unknown): value is GateBypassEntry[] {
  if (!Array.isArray(value) || value.length > MAX_GATE_BYPASS_PATHS) return false;
  let paths = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return false;
    const { paths: list, methods, why } = entry as Partial<GateBypassEntry>;
    if (!Array.isArray(list) || list.length === 0 || !list.every(isGateBypassPattern)) return false;
    if (!Array.isArray(methods) || methods.length === 0
      || !methods.every((method) => (GATE_BYPASS_METHODS as readonly string[]).includes(method))) return false;
    if (typeof why !== 'string' || !why.trim() || why.length > 500) return false;
    paths += list.length;
  }
  return paths <= MAX_GATE_BYPASS_PATHS;
}
