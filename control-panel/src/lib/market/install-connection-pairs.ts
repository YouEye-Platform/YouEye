/**
 * The install request's `connections` (the pairs ticked in the install dialog's "Connect to"), checked before the
 * install starts. Pure: `install-connections.ts` makes them.
 */

export interface InstallConnectionPair { from: string; to: string }

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** More than any app's `connects:` and the apps that connect to it on one box. */
export const MAX_INSTALL_CONNECTIONS = 64;

/**
 * The request's `connections`, checked: a list of `{from, to}` app ids, each pair naming the app being installed on
 * one side, at most `MAX_INSTALL_CONNECTIONS`, the same pair once. Undefined stays undefined (no choice: nothing is
 * connected, as before); anything else malformed is refused.
 */
export function readInstallConnections(value: unknown, appId: string): InstallConnectionPair[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_INSTALL_CONNECTIONS) throw new Error('Invalid connections');
  const pairs: InstallConnectionPair[] = [];
  for (const entry of value) {
    const { from, to } = (entry ?? {}) as { from?: unknown; to?: unknown };
    if (typeof from !== 'string' || typeof to !== 'string' || !APP_ID.test(from) || !APP_ID.test(to) || from === to
      || (from !== appId && to !== appId)) {
      throw new Error('Invalid connections: each one is two app ids, one of them the app being installed');
    }
    if (!pairs.some((p) => p.from === from && p.to === to)) pairs.push({ from, to });
  }
  return pairs;
}
