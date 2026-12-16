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
  /**
   * Absolute paths; a `*` only as the whole last segment (`/api/*`); `{int}` once, as a whole segment of digits that is
   * neither the last segment nor right before `*` (`/{int}/api`, Prowlarr's per-indexer feeds).
   */
  paths: string[];
  methods: GateBypassMethod[];
  /** Why the app checks these itself (shown, read-only, in the app's Access settings). */
  why: string;
}

/** One path of the list as forward auth matches it. */
export interface GateBypassRule {
  /** The path without a trailing `/*`; a `{int}` segment in it matches one segment of digits. */
  path: string;
  /** `/api/*`: the path and everything under it, by whole segments (as admission routes match). */
  prefix: boolean;
  methods: string[];
}

// A path segment: unreserved and sub-delims characters of RFC 3986 and `:` `@`, without `;` (path parameters some
// servers read as a separator), `%` (no encoded characters in a pattern) and `*`.
const SEGMENT = /^[A-Za-z0-9._~!$&'()+,=:@-]+$/;

/** The one pattern segment: a whole segment of 1 to 18 digits (an id), `{int}`. */
export const GATE_BYPASS_INT = '{int}';
const DIGITS = /^[0-9]{1,18}$/;

export const GATE_BYPASS_PATH_RULE = 'a gate_bypass path is absolute, of plain characters, without "." or "..", '
  + 'a "*" only as the whole last segment, and not "/" or "/*"';
export const GATE_BYPASS_INT_RULE = 'a gate_bypass path may hold "{int}" (one segment of digits) once, as a whole '
  + 'segment, with a fixed segment after it: never as the last segment or right before "*" (/{int}/api)';

/**
 * Why `value` is not a bypass path a manifest may list, or null when it is one: absolute, segments of plain
 * characters, no `.` or `..` segment, no empty segment, a `*` only as the whole last segment, never the whole app
 * (`/` or `/*`), and at most one `{int}`, a whole segment followed by a fixed one (`/{int}/api`; never `/{int}`,
 * `/{int}/*` or `/x{int}/api`).
 */
export function gateBypassPatternProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > MAX_PATH_LENGTH) return GATE_BYPASS_PATH_RULE;
  const segments = value.slice(1).split('/');
  if (segments.at(-1) === '*') segments.pop();
  if (segments.length === 0) return GATE_BYPASS_PATH_RULE;
  const ints = segments.filter((segment) => segment === GATE_BYPASS_INT).length;
  if (value.includes('{') || value.includes('}')) {
    // `{int}` alone in its segment, once, with a fixed segment (not `*`) after it.
    if (ints !== 1 || segments.some((segment) => segment !== GATE_BYPASS_INT && /[{}]/.test(segment))) return GATE_BYPASS_INT_RULE;
    if (segments.indexOf(GATE_BYPASS_INT) === segments.length - 1) return GATE_BYPASS_INT_RULE;
  }
  const plain = segments.every((segment) => segment === GATE_BYPASS_INT
    || (SEGMENT.test(segment) && segment !== '.' && segment !== '..'));
  return plain ? null : GATE_BYPASS_PATH_RULE;
}

/** Whether `value` is a bypass path a manifest may list (`gateBypassPatternProblem`). */
export function isGateBypassPattern(value: string): boolean {
  return gateBypassPatternProblem(value) === null;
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

/** Whether `path` is the rule's path (or under it, for a prefix): whole segments, `{int}` one segment of digits. */
function pathMatches(rule: GateBypassRule, path: string): boolean {
  if (!rule.path.includes(GATE_BYPASS_INT)) return path === rule.path || (rule.prefix && path.startsWith(`${rule.path}/`));
  const want = rule.path.split('/');
  const got = path.split('/');
  if (rule.prefix ? got.length < want.length : got.length !== want.length) return false;
  return want.every((segment, index) => segment === GATE_BYPASS_INT ? DIGITS.test(got[index]) : segment === got[index]);
}

/** Whether a request (method and a path from `bypassablePath`) is on the list. Case-sensitive, whole segments. */
export function matchGateBypass(rules: readonly GateBypassRule[], method: string, path: string): boolean {
  return rules.some((rule) => rule.methods.includes(method) && pathMatches(rule, path));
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
