/**
 * Where YouEye ID runs: in its own container, `youeye-id`, made by Spine from the Control Panel's image
 * (spine/internal/identityhost). Everything that addresses YouEye ID (Caddy's routes, the apps' doorways, the Control
 * Panel's own calls) asks here.
 *
 * On boxes of earlier releases YouEye ID ran beside the Control Panel, in `youeye-control`: a backup of such a box
 * restored here brings routes that still dial it, and those are rewritten to `youeye-id` (CONTROL_CONTAINER).
 */
export const IDENTITY_CONTAINER = 'youeye-id';
export const CONTROL_CONTAINER = 'youeye-control';
export const IDENTITY_PORT = 3001;
export type IdentityContainer = typeof IDENTITY_CONTAINER | typeof CONTROL_CONTAINER;

/** The container YouEye ID runs in. */
export async function identityContainer(): Promise<IdentityContainer> {
  return IDENTITY_CONTAINER;
}

/** YouEye ID's address for the Control Panel's own calls (token exchange, its signing keys). */
export async function identityInternalOrigin(
  staticIP: (name: string) => Promise<string | null> = async (name) =>
    (await import('@/lib/incus/static-ips')).getSystemStaticIP(name),
): Promise<string> {
  const ip = await staticIP(IDENTITY_CONTAINER);
  if (!ip) throw new Error('YouEye ID\'s address is unknown');
  return `http://${ip}:${IDENTITY_PORT}`;
}
