import { allowedManifestApiPrefix, REFUSED_API_PREFIXES } from './ui-manifest';

/** The management prefixes Pointer's screens call, for a Pointer whose UI manifest lists none (`api`). */
export const FALLBACK_API_PREFIXES = [
  '/api/providers',
  '/api/provider-accounts',
  '/api/catalog',
  '/api/groups',
  '/api/instances',
  '/api/keys',
  '/api/stats',
  '/api/test-model',
  '/api/connections',
  '/api/sources',
  '/api/codex-auth',
  '/api/admin',
];

const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

/**
 * Whether the AI proxy may forward `path` to Pointer: under one of `prefixes` (the UI manifest's `api`, else the
 * fallback list), never a refused route (the platform API, sign-in, identity, backups), whatever the list says.
 */
export function allowedPointerManagementPath(path: string, prefixes: readonly string[] = FALLBACK_API_PREFIXES) {
  // Model identifiers may contain slashes in query values. Apply traversal
  // checks to the route, while keeping fragments and raw backslashes forbidden.
  const route = path.split('?')[0];
  if (!path.startsWith('/api/') || /[\\#]/.test(path) || /%2e|%2f|%5c/i.test(route)
    || route.split('/').some(value => value === '.' || value === '..')) return false;
  let pathname: string;
  try {
    pathname = new URL(path, 'http://pointer.internal').pathname;
  } catch {
    return false;
  }
  if (REFUSED_API_PREFIXES.some(refused => under(pathname, refused))) return false;
  return prefixes.some((prefix) => allowedManifestApiPrefix(prefix) && under(pathname, prefix));
}
