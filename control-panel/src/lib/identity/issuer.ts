import { getIdentityConfig } from './config';
import { getClient } from './store';

const APP_CLIENT_PREFIX = 'youeye-app-';
const MANAGED_APP_IDENTITY_BASE = 'http://id.youeye:3002';

/** Managed app DNS maps this logical host to its current isolated bridge. */
export function getAppInternalIdentityBase(clientId: string): string | null {
  return clientId.startsWith(APP_CLIENT_PREFIX) ? MANAGED_APP_IDENTITY_BASE : null;
}

/**
 * Whether the client's issuer is the internal one (`http://id.youeye:3002/application/o/<id>/`): a Market app's client,
 * unless it asked for the public https issuer (manifest `sso.public_issuer`; a client that refuses an http issuer).
 * `client`: the client as read already; omitted, it is read (a client that is gone counts as internal).
 */
export async function usesInternalIssuer(clientId: string, client?: { public_issuer?: boolean } | null): Promise<boolean> {
  if (!getAppInternalIdentityBase(clientId)) return false;
  const known = client === undefined ? await getClient(clientId) : client;
  return known?.public_issuer !== true;
}

/**
 * The same per-client issuer is used for discovery, ID tokens and logout tokens: the internal one for a Market app's
 * client, the public one (`<identity externalUrl>/application/o/<id>/`) for every other client and for an app client
 * with `public_issuer`.
 */
export async function getClientIssuer(clientId: string, client?: { public_issuer?: boolean } | null): Promise<string> {
  if (await usesInternalIssuer(clientId, client)) return `${MANAGED_APP_IDENTITY_BASE}/application/o/${clientId}/`;
  const config = await getIdentityConfig();
  return `${config.externalUrl}/application/o/${clientId}/`;
}
