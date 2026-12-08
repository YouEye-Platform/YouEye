import { request as httpRequest } from 'node:http';
import { createLogoutToken } from './tokens';
import { getIdentityConfig } from './config';
import { appContainerAddress } from '@/lib/incus/app-network';
import { readInstallMetadata } from '@/lib/market/metadata';
import {
  enqueueLogoutDelivery,
  finishLogoutDelivery,
  getDueLogoutDeliveries,
  getClient,
  identitySessionExists,
  listSessionLogoutClients,
  listUserLogoutSessions,
  type LogoutDelivery,
} from './store';

let delivering = false;

export async function queueSessionLogout(sessionId: string): Promise<number> {
  const clients = await listSessionLogoutClients(sessionId);
  for (const client of clients) {
    const token = await createLogoutToken(client.client_id, client.user_id, sessionId);
    await enqueueLogoutDelivery({ sessionId, clientId: client.client_id, uri: client.uri, token, userId: client.user_id });
  }
  return clients.length;
}

export async function queueUserLogout(userId: string): Promise<number> {
  const sessions = await listUserLogoutSessions(userId);
  let queued = 0;
  for (const session of sessions) queued += await queueSessionLogout(session.id);
  return queued;
}

/** OpenID Back-Channel Logout: the RP answers 200 (204 is allowed too). */
function deliveredStatus(status: number): boolean {
  return status === 200 || status === 204;
}

/**
 * POSTs the logout token to an app's container on its own network, naming the app's public host: apps behind Caddy
 * check it (Nextcloud's trusted domains answer 400 to a bare address) and want to know the request came over HTTPS.
 * `fetch` can't set `Host`, so this is a plain HTTP request; a redirect is an answer like any other, never followed.
 */
function postToContainer(url: URL, appHost: string, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method: 'POST',
      headers: {
        Host: appHost,
        'X-Forwarded-Host': appHost,
        'X-Forwarded-Proto': 'https',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      signal: AbortSignal.timeout(5_000),
    }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode || 0));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * The token for this attempt. Apps refuse a logout token that is a few minutes old or whose `jti` they have seen, and
 * a retry comes 20 seconds to an hour later: each attempt is signed afresh (an admission notice keeps its cut-off
 * `iat`). A row queued by an earlier release has no `user_id` and is sent with the token it stored.
 */
async function attemptToken(delivery: LogoutDelivery): Promise<string> {
  if (!delivery.user_id) return delivery.logout_token;
  const issuedAt = delivery.issued_at === null || delivery.issued_at === undefined ? undefined : Number(delivery.issued_at);
  return createLogoutToken(delivery.client_id, delivery.user_id, delivery.session_id, issuedAt);
}

export async function deliverDueLogouts(): Promise<void> {
  if (delivering) return;
  delivering = true;
  try {
    for (const delivery of await getDueLogoutDeliveries()) {
      let delivered = false;
      try {
        // A client that no longer takes part in a session that is still there gets nothing. A session that is gone
        // went with its person (Remove now deletes them right after queueing their sign-outs):
        // the row holds all the token needs, so it is still sent, to the client and URI checked below.
        const participants = await listSessionLogoutClients(delivery.session_id);
        if (!participants.some((participant) => participant.client_id === delivery.client_id && participant.uri === delivery.uri)
          && !(delivery.user_id && !(await identitySessionExists(delivery.session_id)))) {
          await finishLogoutDelivery(delivery.id, true);
          continue;
        }
        // Reconfiguration or uninstall may remove or change a destination while
        // notifications wait in the durable queue. Never POST to a stale URL.
        const current = await getClient(delivery.client_id);
        if (!current || current.backchannel_logout_uri !== delivery.uri) {
          await finishLogoutDelivery(delivery.id, true);
          continue;
        }
        const destination = new URL(delivery.uri);
        const config = await getIdentityConfig();
        const managedHost = destination.hostname === config.domain || destination.hostname.endsWith(`.${config.domain}`);
        const managedApp = delivery.client_id.startsWith('youeye-app-');
        // A Market app's endpoint may carry a query string (mod_auth_openidc's `<redirect URI>?logout=backchannel`):
        // it is delivered to the app's own container with it.
        if (destination.username || destination.password || destination.hash
          || (destination.search && !(managedApp && destination.protocol === 'https:'))
          || (destination.protocol === 'https:' && (!managedHost || Boolean(destination.port)))
          || (destination.protocol !== 'https:' && !(destination.protocol === 'http:'
          && destination.hostname === `app-${delivery.client_id.slice('youeye-app-'.length)}.youeye`
          && destination.port === '3000' && managedApp))) {
          await finishLogoutDelivery(delivery.id, true);
          continue;
        }
        const body = new URLSearchParams({ logout_token: await attemptToken(delivery) }).toString();
        if (managedApp && destination.protocol === 'https:') {
          const appId = delivery.client_id.slice('youeye-app-'.length);
          const metadata = await readInstallMetadata(appId);
          if (!metadata || destination.hostname !== `${metadata.subdomain}.${metadata.domain}`) {
            await finishLogoutDelivery(delivery.id, true);
            continue;
          }
          const container = metadata.containers?.find(item => item.primary) || metadata.containers?.[0];
          if (!container) throw new Error('Managed app has no primary container');
          // The host-side, checked address on the app's own network: a container-reported one
          // could point the logout POST at any other service (Caddy's admin API, say).
          const ip = await appContainerAddress(container.containerName, appId);
          const target = new URL(`http://${ip}:${container.port || 3000}`);
          target.pathname = destination.pathname;
          target.search = destination.search;
          delivered = deliveredStatus(await postToContainer(target, destination.hostname, body));
        } else {
          const response = await fetch(delivery.uri, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(5_000),
          });
          delivered = deliveredStatus(response.status);
        }
      } catch { /* Retry persisted delivery later. */ }
      await finishLogoutDelivery(delivery.id, delivered);
    }
  } finally {
    delivering = false;
  }
}
