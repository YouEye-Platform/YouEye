/**
 * Caddy API Client
 * 
 * Communicates with Caddy's admin API (port 2019).
 * Used server-side to manage reverse proxy routes and TLS.
 * 
 * Security: the admin API listens only on Caddy's static incusbr0 address
 * (`caddyAdminAddress`), never on 0.0.0.0. Caddy also has a NIC on every app
 * bridge; those NICs carry an ingress ACL that admits only TCP 80/443, and app
 * egress rejects the incusbr0 address, so no app can reach port 2019.
 * Port 2019 is NOT exposed to the host.
 */

import type {
  CaddyConfig,
  CaddyRoute,
  ProxyRoute,
  RouteFormData,
  CaddyStatus,
  HTTPServer,
  ReverseProxyHandler,
  RouteHandler,
} from './types';

import http from 'http';
import { scopedGrantHandlers } from './scoped-grant-admission';
import https from 'node:https';
import { rootCertificates } from 'node:tls';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import { getContainerIP } from '@/lib/incus/container-ip';
import { getSystemStaticIP } from '@/lib/incus/static-ips';
import { incusDownloadFile } from '@/lib/incus/server';
import { waitForIncusReady } from '@/lib/incus/readiness';
import { appRouteId } from './app-route-id';
import { withCaddyMutation } from './serial';
import { applyTlsPermission, tlsPermissionOutdated } from './tls-permission';
import { isUsableIPv4 } from '@/lib/incus/ipv4';
import { CONTROL_CONTAINER, IDENTITY_CONTAINER, IDENTITY_PORT, identityContainer, type IdentityContainer } from '@/lib/identity/location';
import { containerExists, containerPresent } from '@/lib/infrastructure/oci-deployer';
import {
  applyClientAddressListenerWrappers,
  applyControlPanelRetry,
  applyHttpGracePeriod,
  applyProxyStreamCloseDelay,
  applySetupHttpServer,
  canonicalJSON,
  clientAddressListenerWrappers,
  internalIssuer,
  mainServer,
  mainServerName,
  newMainServer,
  routeServers,
  SETUP_HTTP_SERVER,
  STRIPPED_REQUEST_HEADERS,
} from './servers';

/**
 * Default Caddy admin API URL
 * Uses the container's internal DNS name (only accessible from Incus network)
 */
const DEFAULT_CADDY_URL = `http://youeye-caddy.${CONTAINER_DOMAIN}:2019`;

/**
 * Connection timeout for Caddy API requests (ms)
 */
const REQUEST_TIMEOUT = 10000;
/** The revision (ETag) of each config read from Caddy, and what it held then (canonical), for `setConfig`. */
const configRevisions = new WeakMap<object, { etag: string; read: string }>();

/**
 * The one address Caddy's admin API listens on: Caddy's static incusbr0 IP.
 * App networks never reach it (see the file comment). `CADDY_ADMIN_URL`
 * overrides it for tests and development.
 */
export async function caddyAdminAddress(): Promise<string> {
  if (process.env.CADDY_ADMIN_URL) return new URL(process.env.CADDY_ADMIN_URL).host;
  const ip = await getSystemStaticIP('youeye-caddy');
  if (!ip) throw new Error('Caddy has no static incusbr0 address');
  return `${ip}:2019`;
}

/**
 * Resolve the Caddy admin URL: the static admin address, or the container DNS
 * name (a host record for the same address) when incusbr0 cannot be read.
 */
async function getCaddyUrl(): Promise<string> {
  const address = await caddyAdminAddress().catch(() => null);
  return address ? `http://${address}` : DEFAULT_CADDY_URL;
}

/**
 * Make an HTTP request using Node's http module.
 * We use http.request instead of fetch because Node.js fetch automatically
 * adds an empty Origin header that Caddy's admin API rejects with 403.
 */
function httpRequest(
  method: string,
  urlStr: string,
  body?: string,
  timeoutMs: number = REQUEST_TIMEOUT,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string; etag?: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...extraHeaders,
    };
    if (body) {
      headers['Content-Length'] = Buffer.byteLength(body).toString();
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: parsed.pathname + parsed.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode || 0, body: data, etag: res.headers.etag }));
      }
    );

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });

    if (body) req.write(body);
    req.end();
  });
}

/**
 * Make a request to Caddy's admin API with timeout and retry
 */
async function caddyRequest<T>(
  method: string,
  path: string,
  body?: unknown,
  retries: number = 2,
  headers: Record<string, string> = {},
): Promise<T> {
  let lastError: Error | null = null;
  
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const url = `${await getCaddyUrl()}${path}`;
      const bodyStr = body ? JSON.stringify(body) : undefined;
      const response = await httpRequest(method, url, bodyStr, REQUEST_TIMEOUT, headers);

      if (response.status >= 400) {
        throw new Error(`Caddy API error: ${response.status} - ${response.body}`);
      }

      // Some endpoints return empty response
      if (!response.body) return {} as T;

      const result = JSON.parse(response.body);
      if (method === 'GET' && path === '/config/' && response.etag && result && typeof result === 'object') {
        configRevisions.set(result, { etag: response.etag, read: canonicalJSON(result) });
      }
      return result;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      
      // Don't retry on non-network errors (like 400 Bad Request)
      if (lastError.message.includes('Caddy API error:')) {
        throw lastError;
      }
      
      // Wait before retry (exponential backoff)
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        console.log(`[Caddy] Retrying request to ${path} (attempt ${attempt + 2}/${retries + 1})`);
      }
    }
  }
  
  throw lastError || new Error('Caddy request failed');
}

/**
 * Get the full Caddy configuration
 */
export async function getConfig(): Promise<CaddyConfig> {
  return caddyRequest<CaddyConfig>('GET', '/config/');
}

/**
 * Pin Caddy's admin listener to its static incusbr0 address on a box whose saved config still listens elsewhere
 * (installed before the admin API was locked down). Route updates patch paths and never rewrite `admin`, so
 * without this an updated box keeps listening on 0.0.0.0. One full write persists through `--resume`.
 * Returns whether it rewrote the config.
 */
export async function ensureAdminListenerPinned(): Promise<boolean> {
  const config = await getConfig();
  if (config.admin?.listen === await caddyAdminAddress()) return false;
  await setConfig(config);
  return true;
}

/**
 * Put the PROXY protocol listener wrappers (`servers.ts`) on the live config's :80 and :443 servers. Every write
 * adds them (`setConfig`), but a box updated from a release without them keeps its autosaved config until the next
 * write: this converges it at every Control Panel start, before any proxy device may send a header
 * (`client-address.ts`). Returns whether it rewrote the config.
 */
export async function ensureClientAddressListenerWrappers(): Promise<boolean> {
  return withCaddyMutation(async () => {
    const config = await getConfig();
    if (!applyClientAddressListenerWrappers(structuredClone(config))) return false;
    await setConfig(config);
    return true;
  });
}

/**
 * The reload settings (`HTTP_GRACE_PERIOD`, `PROXY_STREAM_CLOSE_DELAY`, `servers.ts`) on the live config. Every write
 * adds them (`setConfig`), but Caddy stops the previous config's servers and streams with the previous config's
 * settings, so a box updated from a release without them would keep the old ones until its first write: this converges
 * them at every Control Panel start, so that write is the last one without them. Returns whether it rewrote the config.
 */
export async function ensureReloadSettings(): Promise<boolean> {
  return withCaddyMutation(async () => {
    const config = await getConfig();
    const probe = structuredClone(config);
    const grace = applyHttpGracePeriod(probe);
    if (!applyProxyStreamCloseDelay(probe) && !grace) return false;
    await setConfig(config);
    return true;
  });
}

/**
 * Set the full Caddy configuration.
 * Caddy's --resume flag auto-saves to /config/caddy/autosave.json,
 * so config survives container restarts without manual persistence.
 */
export async function setConfig(config: CaddyConfig): Promise<void> {
  // Every write pins the admin listener to Caddy's static incusbr0 address,
  // which also converges boxes whose saved config still listens on 0.0.0.0.
  // Caddy's origin check rejects the CP's requests (no matching Origin), so it
  // stays off; the listen address is what limits who can reach the API.
  // Every :80 and :443 server reads a PROXY header from 127.0.0.1 first (`servers.ts`), so no writer, a full
  // config from the API included, can leave a server the proxy devices may send headers to without the wrappers.
  // On the caller's object too, so a caller that compares what Caddy reads back sees what was written.
  applyClientAddressListenerWrappers(config);
  // Every route to the Control Panel's container rides out its restarts instead of answering 502 (`servers.ts`).
  applyControlPanelRetry(config, await currentControlPanelDials());
  // A reload lets the previous config's connections finish for at most this long, and keeps proxied streams open
  // (`servers.ts`).
  applyHttpGracePeriod(config);
  applyProxyStreamCloseDelay(config);
  const prepared = structuredClone(config);
  prepared.admin = { ...prepared.admin, listen: await caddyAdminAddress(), enforce_origin: false };
  delete prepared.admin.origins;

  await setConfigExact(prepared, configRevisions.has(config) ? config : await getConfig());
}

async function setConfigExact(config: CaddyConfig, expected: CaddyConfig): Promise<void> {
  const revision = configRevisions.get(expected);
  if (!revision) throw new Error('Caddy configuration revision unavailable; refusing an unprotected write');
  // Every write is a full reload of every server, so a write that changes nothing is not sent.
  if (canonicalJSON(config) === revision.read) return;
  // Root /config is an object replacement. If-Match covers every field and
  // protects both application writers and reconciliation/rollback.
  await caddyRequest('POST', '/config/', config, 0, { 'If-Match': revision.etag });
}

/**
 * Get Caddy status
 */
export async function getStatus(): Promise<CaddyStatus> {
  try {
    const config = await getConfig();
    return {
      running: true,
      config,
    };
  } catch {
    return {
      running: false,
    };
  }
}

/**
 * Generate a unique route ID
 */
function generateRouteId(): string {
  return `route-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

export { appIdFromRouteId, appRouteId } from './app-route-id';

/**
 * Check if a string looks like an IP address
 */
function isIPAddress(str: string): boolean {
  // IPv4
  const ipv4Regex = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
  // IPv6 (simplified)
  const ipv6Regex = /^([0-9a-fA-F]*:)+[0-9a-fA-F]*$/;
  return ipv4Regex.test(str) || ipv6Regex.test(str);
}

function stripContainerDomain(upstream: string): string {
  if (upstream.endsWith(`.${CONTAINER_DOMAIN}`)) {
    return upstream.slice(0, -(`.${CONTAINER_DOMAIN}`).length);
  }
  if (upstream.endsWith('.incus')) {
    return upstream.slice(0, -'.incus'.length);
  }
  return upstream;
}

/**
 * Resolve an upstream into a Caddy-safe dial host.
 *
 * YouEye-managed containers should use IPv4 addresses instead of Incus DNS
 * names. Incus may return IPv6 first for names like youeye-control.youeye,
 * while the Node services are only reachable over IPv4 from Caddy.
 */
export async function resolveCaddyUpstream(upstream: string): Promise<string> {
  if (isIPAddress(upstream)) {
    if (!isUsableIPv4(upstream)) throw new Error('Caddy managed upstream requires a usable IPv4 address');
    return upstream;
  }

  const normalized = upstream.toLowerCase().replace(/\.$/, '');
  if (normalized.includes('.') && !normalized.endsWith(`.${CONTAINER_DOMAIN}`) && !normalized.endsWith('.incus')) {
    return upstream;
  }

  const containerName = stripContainerDomain(normalized);
  const ip = await getContainerIP(containerName, { required: true });
  if (!ip || !isUsableIPv4(ip)) throw new Error('Managed upstream has no usable IPv4 address');
  return ip;
}

export async function resolveCaddyUpstreamDial(upstream: string, port: number): Promise<string> {
  return `${await resolveCaddyUpstream(upstream)}:${port}`;
}

/**
 * The dials that reach the Control Panel's container (:3000, and :3001 where older configs had YouEye ID beside it),
 * by its IPv4 address (`controlIP`, when known) and by every name older configs used for it; and YouEye ID in its own
 * container (:3001, by `identityIP` when known and by its names).
 */
export function controlPanelDials(controlIP: string | null, identityIP: string | null = null): Set<string> {
  const hosts = ['youeye-control', `youeye-control.${CONTAINER_DOMAIN}`, 'youeye-control.incus'];
  if (controlIP) hosts.push(controlIP);
  const identityHosts = [IDENTITY_CONTAINER, `${IDENTITY_CONTAINER}.${CONTAINER_DOMAIN}`, `${IDENTITY_CONTAINER}.incus`];
  if (identityIP) identityHosts.push(identityIP);
  return new Set([
    ...hosts.flatMap((host) => [`${host}:3000`, `${host}:${IDENTITY_PORT}`]),
    ...identityHosts.map((host) => `${host}:${IDENTITY_PORT}`),
  ]);
}

/**
 * `controlPanelDials` with the Control Panel's and YouEye ID's static addresses (their incusbr0 subnet is read once
 * and cached, the same read the admin address needs). When Incus cannot be read, the names only: a route that dials
 * the address then keeps what it has until the next write or start.
 */
export async function currentControlPanelDials(): Promise<Set<string>> {
  const [control, identity] = await Promise.all([
    getSystemStaticIP(CONTROL_CONTAINER).catch(() => null),
    getSystemStaticIP(IDENTITY_CONTAINER).catch(() => null),
  ]);
  return controlPanelDials(control, identity);
}

/**
 * Every dial of YouEye ID that is not where it runs (`where`), mapped to where it runs: the names of both containers
 * it can run in and the other container's address. A route written before a move (or before a rollback) then follows.
 */
export async function identityDialReplacements(
  resolve: (name: string, port: number) => Promise<string>,
  where: IdentityContainer,
): Promise<{ dial: string; replacements: Map<string, string> }> {
  const dial = await resolve(where, IDENTITY_PORT);
  const replacements = new Map<string, string>();
  for (const name of [CONTROL_CONTAINER, IDENTITY_CONTAINER]) {
    for (const suffix of ['', `.${CONTAINER_DOMAIN}`, '.incus']) {
      replacements.set(`${name}${suffix}:${IDENTITY_PORT}`, dial);
    }
  }
  const other = await resolve(where === IDENTITY_CONTAINER ? CONTROL_CONTAINER : IDENTITY_CONTAINER, IDENTITY_PORT).catch(() => null);
  if (other && other !== dial) replacements.set(other, dial);
  return { dial, replacements };
}

function rewriteDial(value: unknown, replacements: Map<string, string>): number {
  let changed = 0;
  if (Array.isArray(value)) {
    for (const item of value) {
      changed += rewriteDial(item, replacements);
    }
    return changed;
  }
  if (!value || typeof value !== 'object') {
    return changed;
  }

  const record = value as Record<string, unknown>;
  if (typeof record.dial === 'string') {
    const replacement = replacements.get(record.dial);
    if (replacement) {
      record.dial = replacement;
      changed++;
    }
  }

  for (const child of Object.values(record)) {
    changed += rewriteDial(child, replacements);
  }
  return changed;
}

export async function migrateSystemUpstreamsToIPv4(): Promise<number> {
  const config = await getConfig();
  const systemUpstreams: Array<[string, number]> = [
    ['youeye-control', 3000],
    ['youeye-ui', 3000],
    ['youeye-pihole', 80],
    ['youeye-pointer', 4002],
  ];

  const replacements = new Map<string, string>();
  for (const [containerName, port] of systemUpstreams) {
    const dial = await resolveCaddyUpstreamDial(containerName, port);
    replacements.set(`${containerName}.${CONTAINER_DOMAIN}:${port}`, dial);
    replacements.set(`${containerName}.incus:${port}`, dial);
  }
  for (const [from, to] of (await identityDialReplacements(resolveCaddyUpstreamDial, await identityContainer())).replacements) {
    replacements.set(from, to);
  }

  const changed = rewriteDial(config, replacements);
  if (changed > 0) {
    await setConfig(config);
    console.log(`[Caddy] Migrated ${changed} system upstream(s) to IPv4`);
  }
  return changed;
}

/**
 * Normalize a path pattern for Caddy matching
 * Ensures paths are in the correct format: /path/* for prefix matching
 * 
 * @returns { normalized: string, warning?: string }
 */
export function normalizePathPattern(path: string | undefined): { normalized: string; warning?: string } {
  // Default to root catch-all
  if (!path || path === '/' || path === '/*') {
    return { normalized: '/*' };
  }
  
  let normalized = path.trim();
  let warning: string | undefined;
  const originalPath = normalized;
  
  // Ensure leading slash
  if (!normalized.startsWith('/')) {
    normalized = '/' + normalized;
  }
  
  // Remove trailing * for processing
  if (normalized.endsWith('*')) {
    normalized = normalized.slice(0, -1);
  }
  
  // Remove trailing slash for consistency
  if (normalized.endsWith('/') && normalized !== '/') {
    normalized = normalized.slice(0, -1);
  }
  
  // Add /* suffix for prefix matching
  // IMPORTANT: Caddy's * doesn't cross path separators!
  // /control* matches /control, /controlABC but NOT /control/dashboard
  // /control/* matches /control/, /control/dashboard, etc.
  normalized = normalized + '/*';
  
  // Generate warning if we modified the path significantly
  if (originalPath !== normalized && originalPath !== normalized.slice(0, -2) && originalPath !== normalized.slice(0, -1)) {
    warning = `Path normalized: "${originalPath}" → "${normalized}"`;
  }
  
  return { normalized, warning };
}

/**
 * Build a forward-auth handler as a reverse_proxy with handle_response.
 *
 * Caddy's `forward_auth` is a Caddyfile-only directive. In the JSON admin API
 * we replicate it as a reverse_proxy that GETs the auth-check URI, then on a
 * 2xx response copies selected headers back to the original request.
 *
 * The structure was derived from `caddy adapt` output.
 */
export function buildForwardAuthHandler(
  upstreamDial: string,
  uri: string,
  copyHeaders: string[],
): any {
  // For each header: delete first (prevent spoofing), then set from proxy
  // response if non-empty.
  const headerRoutes: Array<Record<string, unknown>> = [
    { handle: [{ handler: 'vars' }] }, // anchor for Caddy's internal plumbing
  ];

  for (const header of copyHeaders) {
    // Normalise to Title-Case (Caddy canonicalises headers)
    const canonical = header
      .split('-')
      .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
      .join('-');

    // Delete the header (prevent client spoofing)
    headerRoutes.push({
      handle: [{ handler: 'headers', request: { delete: [canonical] } }],
    });

    // Set from proxy response, only if non-empty
    headerRoutes.push({
      handle: [
        {
          handler: 'headers',
          request: { set: { [canonical]: [`{http.reverse_proxy.header.${canonical}}`] } },
        },
      ],
      match: [
        { not: [{ vars: { [`{http.reverse_proxy.header.${canonical}}`]: [''] } }] },
      ],
    });
  }

  return {
    handler: 'reverse_proxy',
    upstreams: [{ dial: upstreamDial }],
    rewrite: { method: 'GET', uri },
    headers: {
      request: {
        // Authorization is an ordinary HTTP request. App RSC metadata describes
        // a different URL and makes Next validate/redirect this rewritten URI.
        // Change only the proxy copy; the app retains its routing and upgrade.
        delete: ['Connection', 'Upgrade', 'RSC', 'Next-Router-State-Tree',
          'Next-Router-Prefetch', 'Next-Router-Segment-Prefetch', 'Next-Url', 'Next-Action'],
        set: {
          'X-Forwarded-Method': ['{http.request.method}'],
          'X-Forwarded-Uri': ['{http.request.uri}'],
          'X-Forwarded-Host': ['{http.request.host}'],
          'X-Forwarded-Proto': ['{http.request.scheme}'],
        },
      },
    },
    handle_response: [
      {
        match: { status_code: [2] },
        routes: headerRoutes,
      },
    ],
  };
}

/**
 * The response headers of a page provider's route (`provides: - type: page`), so another app on the box can show its
 * page inside itself: `X-Frame-Options` goes, and a response without a `Content-Security-Policy` of its own gets
 * `frame-ancestors` for the box's own names (an app's own policy is left as it is). Deferred: applied to the app's
 * response, after the proxy.
 */
export function pageFrameHandlers(domain: string): RouteHandler[] {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) {
    throw new Error('The box domain for a page provider\'s frame headers is not a domain name');
  }
  return [
    { handler: 'headers', response: { delete: ['X-Frame-Options'], deferred: true } },
    {
      handler: 'headers',
      response: {
        set: { 'Content-Security-Policy': [`frame-ancestors 'self' https://${domain} https://*.${domain}`] },
        // A null value matches a response without the header.
        require: { headers: { 'Content-Security-Policy': null } },
        deferred: true,
      },
    },
  ];
}

/** One of `pageFrameHandlers`' handlers. */
function isPageFrameHandler(handler: RouteHandler): boolean {
  if (handler.handler !== 'headers') return false;
  const response = (handler as { response?: { delete?: unknown; set?: Record<string, unknown> } }).response;
  if (!response) return false;
  if (Array.isArray(response.delete) && response.delete.includes('X-Frame-Options')) return true;
  const csp = response.set?.['Content-Security-Policy'];
  return Array.isArray(csp) && csp.some((value) => typeof value === 'string' && value.startsWith('frame-ancestors '));
}

/** The handlers with the page frame headers put in (before the app's proxy) or taken out (`domain` null). */
function withPageFrame(handlers: RouteHandler[], domain: string | null): RouteHandler[] {
  const rest = handlers.filter((handler) => !isPageFrameHandler(handler));
  if (!domain) return rest;
  // The app's proxy: the last reverse_proxy that is not the forward-auth check (which has handle_response).
  let index = -1;
  rest.forEach((handler, at) => {
    if (handler.handler === 'reverse_proxy' && !(handler as { handle_response?: unknown }).handle_response) index = at;
  });
  if (index < 0) return rest;
  return [...rest.slice(0, index), ...pageFrameHandlers(domain), ...rest.slice(index)];
}

/**
 * Caddy refuses a TLS configuration where two automation policies name one host ("cannot apply more than one
 * automation policy to host"). A server address change maps every policy's subjects to the new name, and a policy
 * that a concurrent writer added back for the old name then repeats another one's. Keeps each subject in the first
 * policy that names it and drops a policy left with none (a policy that never had subjects stays: it is the
 * catch-all). Changes `config` in place; returns how many subjects were dropped.
 */
export function dropRepeatedPolicySubjects(config: CaddyConfig): number {
  const policies = config.apps?.tls?.automation?.policies;
  if (!policies) return 0;
  const seen = new Set<string>();
  let dropped = 0;
  const kept = policies.filter((policy) => {
    if (!policy.subjects?.length) return true;
    const subjects = policy.subjects.filter((subject) => {
      if (seen.has(subject)) { dropped += 1; return false; }
      seen.add(subject);
      return true;
    });
    policy.subjects = subjects;
    return subjects.length > 0;
  });
  config.apps!.tls!.automation!.policies = kept;
  return dropped;
}

/**
 * The box's domain changed: page providers' frame headers (`pageFrameHandlers`) name the new one. Changes `config` in
 * place; returns how many headers changed.
 */
export function movePageFrameDomain(config: CaddyConfig, oldDomain: string, newDomain: string): number {
  let changed = 0;
  for (const server of Object.values(config.apps?.http?.servers ?? {})) {
    for (const route of server.routes || []) {
      for (const handler of route.handle || []) {
        if (!isPageFrameHandler(handler)) continue;
        const set = (handler as { response?: { set?: Record<string, unknown> } }).response?.set;
        const csp = set?.['Content-Security-Policy'];
        if (!set || !Array.isArray(csp)) continue;
        const moved = csp.map((value) => (typeof value === 'string' && value.startsWith('frame-ancestors ')
          ? value.split(' ').map((source) => (source === `https://${oldDomain}` ? `https://${newDomain}`
            : source === `https://*.${oldDomain}` ? `https://*.${newDomain}` : source)).join(' ')
          : value));
        if (JSON.stringify(moved) !== JSON.stringify(csp)) { set['Content-Security-Policy'] = moved; changed++; }
      }
    }
  }
  return changed;
}

/**
 * Put in (or take out, `domain` null) the page frame headers of the app route for `hostname`: after an update that
 * adds or drops `provides: - type: page`. Caddy's config is written only when a route changed. Returns whether one did.
 */
export async function setRoutePageFrame(hostname: string, domain: string | null): Promise<boolean> {
  const config = await getConfig();
  if (!config?.apps?.http?.servers) return false;
  let modified = false;
  for (const server of routeServers(config)) {
    for (const route of server.routes || []) {
      if (scopedGrantHandlers(route)) continue;
      const hosts = (route as { match?: Array<{ host?: string[] }> }).match?.[0]?.host || [];
      if (!hosts.includes(hostname)) continue;
      const next = withPageFrame(route.handle, domain);
      if (JSON.stringify(next) !== JSON.stringify(route.handle)) {
        route.handle = next;
        modified = true;
      }
    }
  }
  if (modified) await setConfig(config);
  return modified;
}

/**
 * Convert form data to Caddy route
 * Includes path stripping when path is not root
 */
export async function formDataToRoute(data: RouteFormData): Promise<{ route: CaddyRoute; warning?: string }> {
  // Build handlers array
  const handlers: CaddyRoute['handle'] = [];

  // Forward-auth handler (prepended before all other handlers)
  if (data.forwardAuth) {
    handlers.push({ handler: 'headers', request: { delete: [
      'X-YouEye-App', 'X-YouEye-User', 'X-YouEye-Uid', 'X-YouEye-Username',
      'X-YouEye-Groups', 'X-YouEye-Email', 'X-YouEye-Name',
    ] } } as any);
    handlers.push(buildForwardAuthHandler(
      data.forwardAuth.upstreamDial,
      data.forwardAuth.uri,
      data.forwardAuth.copyHeaders,
    ));
  }

  // Normalize path pattern
  const { normalized: normalizedPath, warning } = normalizePathPattern(data.path);
  const isRootPath = normalizedPath === '/*';

  // Add path stripping rewrite if path is not root
  // This makes /control/dashboard -> /dashboard
  if (!isRootPath) {
    // Strip the /* suffix to get the prefix to strip
    const stripPrefix = normalizedPath.slice(0, -2); // Remove /*

    handlers.push({
      handler: 'rewrite',
      strip_path_prefix: stripPrefix,
    });
  }

  const upstreamDial = await resolveCaddyUpstreamDial(data.upstream, data.port);

  // A page provider's page may be shown inside another app on the box (`pageFrameHandlers`); no other route has these.
  if (data.pageFrame) handlers.push(...pageFrameHandlers(data.pageFrame.domain));

  // Add reverse proxy handler
  handlers.push({
    handler: 'reverse_proxy',
    upstreams: [
      {
        dial: upstreamDial,
      },
    ],
  });

  const route: CaddyRoute = {
    '@id': data.appId ? appRouteId(data.appId) : generateRouteId(),
    handle: handlers,
  };

  // Add match conditions
  const match: { host?: string[]; path?: string[] } = {};
  
  if (data.hostname) {
    match.host = [data.hostname];
  }
  
  // Add path matcher (already normalized with /* suffix)
  if (!isRootPath) {
    match.path = [normalizedPath];
  }

  if (Object.keys(match).length > 0) {
    route.match = [match];
  }

  return { route, warning };
}

/**
 * Parse Caddy route to simplified ProxyRoute
 */
export function routeToProxyRoute(route: CaddyRoute): ProxyRoute | null {
  // Find the reverse_proxy handler (may not be first due to rewrite handler)
  const handler = route.handle?.find(h => h.handler === 'reverse_proxy');
  if (!handler || handler.handler !== 'reverse_proxy') return null;

  // Type assertion since we've verified handler type
  const proxyHandler = handler as { handler: 'reverse_proxy'; upstreams?: Array<{ dial: string }> };
  const upstream = proxyHandler.upstreams?.[0];
  if (!upstream?.dial) return null;

  // Parse dial address (e.g., "host:port" or "host.youeye:port")
  const [host, portStr] = upstream.dial.split(':');
  const port = parseInt(portStr, 10) || 80;

  // Strip container domain suffix for display (user enters container name, we add suffix internally)
  const domainSuffix = `.${CONTAINER_DOMAIN}`;
  const displayHost = host.endsWith(domainSuffix) ? host.slice(0, -domainSuffix.length)
    : host.endsWith('.incus') ? host.slice(0, -6) : host;

  // Clean up path for display (remove trailing /* or *)
  let path = route.match?.[0]?.path?.[0] || '/*';
  // Remove /* suffix (our new format)
  if (path.endsWith('/*')) {
    path = path.slice(0, -2);
  }
  // Remove a bare * suffix
  else if (path.endsWith('*')) {
    path = path.slice(0, -1);
  }
  // Ensure we show / for root paths
  if (path === '' || path === '/') {
    path = '/*';
  }

  return {
    id: route['@id'] || generateRouteId(),
    hostname: route.match?.[0]?.host?.[0],
    path,
    upstream: displayHost,
    port,
    enabled: true,
  };
}

/**
 * Get all proxy routes
 */
export async function getRoutes(): Promise<ProxyRoute[]> {
  const config = await getConfig();
  const routes: ProxyRoute[] = [];

  for (const server of routeServers(config)) {
    for (const route of server.routes || []) {
      const proxyRoute = routeToProxyRoute(route);
      if (proxyRoute) {
        routes.push(proxyRoute);
      }
    }
  }

  return routes;
}

/**
 * Filter out default Caddy routes (file_server with no matchers)
 * These catch-all routes should be at the end, not before proxy routes
 */
function filterDefaultRoutes(routes: CaddyRoute[]): CaddyRoute[] {
  return routes.filter(route => {
    // Keep the global header strip: it has no matcher and no proxy, and dropping it here (every app install did
    // before 0.6.21) let LAN requests carry X-Youeye-*, X-Ui-Bridge-Token and X-App-Slug into the box's services.
    if (route['@id'] === 'security-header-strip') {
      return true;
    }
    // Keep routes that have matchers (host/path)
    if (route.match && route.match.length > 0) {
      return true;
    }
    // Keep routes that are reverse_proxy (user-added)
    const handler = route.handle?.[0];
    if (handler?.handler === 'reverse_proxy') {
      return true;
    }
    // Filter out catch-all file_server routes
    return false;
  });
}

/**
 * Check if a route with the same hostname and path already exists
 */
function findDuplicateRoute(routes: CaddyRoute[], hostname?: string, path?: string): CaddyRoute | undefined {
  return routes.find(route => {
    const routeHost = route.match?.[0]?.host?.[0];
    const routePath = route.match?.[0]?.path?.[0];
    
    // Normalize paths for comparison (remove trailing *)
    const normalizedRoutePath = routePath?.replace(/\*$/, '') || '/';
    const normalizedNewPath = (path || '/*').replace(/\*$/, '') || '/';
    
    // Compare hostname (both undefined = match all hosts)
    const hostnameMatch = routeHost === hostname || (!routeHost && !hostname);
    
    // Compare path
    const pathMatch = normalizedRoutePath === normalizedNewPath;
    
    return hostnameMatch && pathMatch;
  });
}

/**
 * Ensure the main server has proper HTTPS configuration.
 * Fixes servers that were created with only an HTTP listener. When the config has
 * the :80 setup server (`servers.ts`), it owns port 80 and redirects named hosts
 * to HTTPS itself, so Caddy's automatic redirects are off. Without it (a box set
 * up before the setup server existed, until `ensureSetupHttpServer` runs), Caddy's
 * own redirects stay on, so `http://<name>` still reaches HTTPS.
 */
function ensureHTTPSConfig(config: CaddyConfig, server: HTTPServer): void {
  // Ensure listen array exists before checking
  if (!server.listen) server.listen = [];

  // Only listen on :443; :80 is the setup server's (or Caddy's redirect server's).
  const has443 = server.listen.some(l => l === ':443' || l.endsWith(':443'));
  
  if (!has443) {
    server.listen.unshift(':443');
  }
  
  // Remove :80 from listen array if present
  server.listen = server.listen.filter(l => l !== ':80' && !l.endsWith(':80'));
  
  // Ensure tls_connection_policies exists (required for Caddy to enable HTTPS)
  if (!server.tls_connection_policies || server.tls_connection_policies.length === 0) {
    server.tls_connection_policies = [{}];
  }
  
  if (config.apps?.http?.servers?.[SETUP_HTTP_SERVER]) {
    if (!server.automatic_https) server.automatic_https = {};
    server.automatic_https.disable_redirects = true;
  } else if (server.automatic_https?.disable_redirects) {
    delete server.automatic_https.disable_redirects;
    if (Object.keys(server.automatic_https).length === 0) delete server.automatic_https;
  }
}

/**
 * Tell Caddy which subjects it must actively manage certificates for.
 *
 * automation.policies[].subjects only filters which policy applies after a
 * subject has been selected for management. It does not select that subject.
 * The certificates.automate loader is the explicit JSON API contract for
 * selecting known subjects. Keep the two structures in sync whenever YouEye
 * configures an internal-CA policy.
 */
function setAutomatedTLSSubjects(config: CaddyConfig, subjects: string[]): void {
  if (!config.apps) config.apps = {};
  if (!config.apps.tls) config.apps.tls = {};
  if (!config.apps.tls.certificates) config.apps.tls.certificates = {};

  config.apps.tls.certificates.automate = Array.from(new Set(subjects));
}

function addAutomatedTLSSubject(config: CaddyConfig, subject: string): void {
  const existing = config.apps?.tls?.certificates?.automate || [];
  setAutomatedTLSSubjects(config, [...existing, subject]);
}

function removeAutomatedTLSSubjects(config: CaddyConfig, subjects: string[]): void {
  const removed = new Set(subjects);
  const existing = config.apps?.tls?.certificates?.automate || [];
  setAutomatedTLSSubjects(config, existing.filter((subject) => !removed.has(subject)));
}

/**
 * Ensure TLS automation includes hostname for certificate generation
 * Uses Caddy's internal CA for self-signed certificates (local LAN only)
 * 
 * If a wildcard cert (*.domain.com) already exists, individual subdomain
 * subjects are skipped to avoid redundant per-subdomain certificates.
 */
function ensureTLSSubject(config: CaddyConfig, hostname: string): void {
  // IP addresses are not automation subjects: the on-demand internal policy
  // issues them (a client without SNI gets a certificate for the address it
  // connected to, which the PROXY header tells Caddy).
  if (isIPAddress(hostname)) {
    console.log(`[Caddy] Skipping TLS subject for IP address: ${hostname}`);
    return;
  }
  
  // Skip localhost and local domains
  if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.localhost')) {
    console.log(`[Caddy] Skipping TLS subject for local hostname: ${hostname}`);
    return;
  }
  
  if (!config.apps) config.apps = {};
  if (!config.apps.tls) config.apps.tls = {};
  if (!config.apps.tls.automation) config.apps.tls.automation = {};
  if (!config.apps.tls.automation.policies) {
    config.apps.tls.automation.policies = [];
  }
  
  // Check ALL policies — if any policy already covers this hostname (exact or
  // wildcard), skip. This prevents duplicate subjects across policies, e.g. when
  // loadExternalCert() already added the hostname to an external-cert policy.
  const policies = config.apps.tls.automation.policies;
  const exactPolicy = policies.find((policy) => policy.subjects?.includes(hostname));
  if (exactPolicy) {
    if (exactPolicy.issuers?.some((issuer) => issuer.module === 'internal')) {
      addAutomatedTLSSubject(config, hostname);
    }
    console.log(`[Caddy] Skipping TLS subject ${hostname} - already in a policy`);
    return;
  }
  const parts = hostname.split('.');
  if (parts.length >= 3) {
    const wildcardDomain = `*.${parts.slice(1).join('.')}`;
    const wildcardPolicy = policies.find((policy) => policy.subjects?.includes(wildcardDomain));
    if (wildcardPolicy) {
      if (wildcardPolicy.issuers?.some((issuer) => issuer.module === 'internal')) {
        addAutomatedTLSSubject(config, wildcardDomain);
      }
      console.log(`[Caddy] Skipping TLS subject ${hostname} - covered by wildcard ${wildcardDomain}`);
      return;
    }
  }

  // Find existing policy with internal issuer that has explicit subjects (not on_demand fallback).
  // The on_demand policy (without subjects) is a catch-all fallback for IP-based access
  // and must NOT have subjects added to it, as that would restrict its scope.
  let internalPolicy = config.apps.tls.automation.policies.find(
    p => p.issuers?.some(i => i.module === 'internal') && !p.on_demand
  );

  if (!internalPolicy) {
    internalPolicy = {
      subjects: [],
      issuers: [internalIssuer()],
    };
    config.apps.tls.automation.policies.push(internalPolicy);
  }

  if (!internalPolicy.subjects) {
    internalPolicy.subjects = [];
  }

  console.log(`[Caddy] Adding TLS subject: ${hostname}`);
  internalPolicy.subjects.push(hostname);
  addAutomatedTLSSubject(config, hostname);
}

/**
 * The routes every request meets first, in this order: the header strip (non-terminal), the host-less
 * `/api/ping`, the app-to-app grant routes (a calling app's token on an approved path of the target app), then the
 * deny route that answers 403 to any other request with an app token. Behind them come the host routes. The deny
 * route has no host matcher, so ranking by host alone put it behind every app route at the next app install, and a
 * grant token reached paths of other apps it was not granted (a public-access app let it through).
 */
export function leadingRouteRank(route: CaddyRoute): number {
  const id = route['@id'];
  if (id === 'security-header-strip') return 0;
  if (id === 'api-ping-route') return 1;
  if (id === SCOPED_APP_GRANT_DENY_ROUTE_ID) return 3;
  if (id?.startsWith('app-grant-')) return 2;
  return LEADING_ROUTE_RANKS;
}
const LEADING_ROUTE_RANKS = 4;

/** The leading routes (`leadingRouteRank`) first, in rank order, every other route after them in its own order. */
export function withLeadingRoutesFirst(routes: CaddyRoute[]): CaddyRoute[] {
  const leading = routes.filter((route) => leadingRouteRank(route) < LEADING_ROUTE_RANKS)
    .map((route, index) => ({ route, index }))
    .sort((a, b) => leadingRouteRank(a.route) - leadingRouteRank(b.route) || a.index - b.index)
    .map(({ route }) => route);
  return [...leading, ...routes.filter((route) => leadingRouteRank(route) >= LEADING_ROUTE_RANKS)];
}

/** A route that matches `host` and nothing else (no path, header or other matcher): the host's catch-all. */
function isHostCatchAll(route: CaddyRoute, host: string): boolean {
  const match = route.match ?? [];
  return match.length === 1 && Object.keys(match[0]).every((key) => key === 'host') && (match[0].host ?? []).includes(host);
}

/**
 * `routes` with `route`, the catch-all for `host` (the dashboard's host route, `lib/ui/manager.ts`), replacing the
 * host's earlier catch-all. It goes behind the leading routes (a bare `unshift` put it before the header strip,
 * `/api/ping` and the grant routes until the next sorted write, so a LAN client's X-Youeye-User reached the dashboard)
 * and behind the host's other routes, which stay: on the platform domain those are Settings, the Market, their
 * support routes and Pointer's `/v1` (`configureControlSettingsRoutes`), which the catch-all would otherwise take.
 * With none, it goes first among the ordinary routes.
 */
export function withHostRouteFirst(routes: CaddyRoute[], route: CaddyRoute, host: string): CaddyRoute[] {
  const ordered = withLeadingRoutesFirst(routes.filter((existing) => !isHostCatchAll(existing, host)));
  const leading = ordered.filter((existing) => leadingRouteRank(existing) < LEADING_ROUTE_RANKS).length;
  let at = leading;
  ordered.forEach((existing, index) => {
    if (index >= leading && (existing.match ?? []).some((set) => (set.host ?? []).includes(host))) at = index + 1;
  });
  return [...ordered.slice(0, at), route, ...ordered.slice(at)];
}

/**
 * Sort routes for proper Caddy matching order:
 * 0. The leading routes (`leadingRouteRank`), in their order
 * 1. More specific paths first (longer paths)
 * 2. Routes with hostnames before catch-all
 * 3. Routes with paths before root paths
 */
export function sortRoutes(routes: CaddyRoute[]): CaddyRoute[] {
  return [...routes].sort((a, b) => {
    const aPath = a.match?.[0]?.path?.[0] || '/*';
    const bPath = b.match?.[0]?.path?.[0] || '/*';
    const aHost = a.match?.[0]?.host?.[0];
    const bHost = b.match?.[0]?.host?.[0];
    
    // Security middleware is non-terminal and must always run first. The host-less ping route is a deliberate global
    // path invariant and must run before a host catch-all (the UI route), otherwise setup reachability and
    // post-update health checks receive the UI's 401 response. The grant routes and their deny route next.
    const rankDifference = leadingRouteRank(a) - leadingRouteRank(b);
    if (rankDifference !== 0) return rankDifference;
    if (leadingRouteRank(a) < LEADING_ROUTE_RANKS) return 0;

    // Routes with host matchers come before ordinary catch-all routes.
    if (aHost && !bHost) return -1;
    if (!aHost && bHost) return 1;
    
    // Longer paths (more specific) come first
    const aLen = aPath.replace(/\*$/, '').length;
    const bLen = bPath.replace(/\*$/, '').length;
    if (aLen !== bLen) return bLen - aLen;
    
    // Non-wildcard paths before wildcard paths
    if (!aPath.includes('*') && bPath.includes('*')) return -1;
    if (aPath.includes('*') && !bPath.includes('*')) return 1;
    
    return 0;
  });
}

/**
 * Add a new route
 * Routes are sorted by specificity for proper Caddy matching
 * Returns the created route and optional warning message
 */
export async function addRoute(data: RouteFormData): Promise<{ route: ProxyRoute; warning?: string }> {
  console.log(`[Caddy] Adding route: ${data.hostname || '*'}${data.path || '/*'} -> ${data.upstream}:${data.port}`);
  
  const config = await getConfig();

  // Ensure server structure exists
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};
  
  const serverName = mainServerName(config);
  const server = mainServer(config);

  // Ensure server has HTTPS properly configured (fix existing servers)
  ensureHTTPSConfig(config, server);
  
  // If hostname provided, ensure TLS automation includes it
  if (data.hostname) {
    ensureTLSSubject(config, data.hostname);
  }

  // Filter out default file_server routes that would catch all requests
  const existingRoutes = filterDefaultRoutes(server.routes || []);
  
  // Check for duplicate route (same hostname + path)
  const { normalized: normalizedPath } = normalizePathPattern(data.path);
  const duplicate = findDuplicateRoute(existingRoutes, data.hostname, normalizedPath);
  if (duplicate) {
    throw new Error(`A route for ${data.hostname || '*'}${normalizedPath} already exists`);
  }
  
  const { route, warning } = await formDataToRoute(data);
  
  if (warning) {
    console.log(`[Caddy] ${warning}`);
  }
  
  // Add new route and sort all routes by specificity
  const allRoutes = [route, ...existingRoutes];
  server.routes = sortRoutes(allRoutes);
  
  console.log(`[Caddy] Total routes after add: ${server.routes.length}`);

  // Apply configuration atomically via /load endpoint
  await setConfig(config);
  
  // Verify the route was applied
  const verifyConfig = await getConfig();
  const appliedRoutes = verifyConfig.apps?.http?.servers?.[serverName]?.routes || [];
  const routeApplied = appliedRoutes.some(r => r['@id'] === route['@id']);
  
  if (!routeApplied) {
    throw new Error('Route was not applied - configuration may have been rejected');
  }
  
  console.log(`[Caddy] Route ${route['@id']} applied successfully`);

  return { route: routeToProxyRoute(route)!, warning };
}

/**
 * Remove a route by ID
 */
export async function removeRoute(id: string): Promise<void> {
  const config = await getConfig();

  for (const server of routeServers(config)) {
    server.routes = (server.routes || []).filter(r => r['@id'] !== id);
  }

  await setConfig(config);
}

/**
 * Update a route by ID
 */
export async function updateRoute(id: string, data: RouteFormData): Promise<{ route: ProxyRoute; warning?: string }> {
  await removeRoute(id);
  return addRoute(data);
}

/**
 * Generate initial configuration with internal TLS (self-signed certificates)
 * This creates a minimal working Caddy config ready for proxy routes.
 * Only listens on :443; `setDefaultRoute` adds the :80 setup server.
 */
export function generateInitialConfig(hosts: string[]): CaddyConfig {
  // Filter out invalid hosts (IPs and local domains get self-signed anyway)
  const validHosts = hosts.filter(h => !isIPAddress(h) && h !== 'localhost');

  // `admin` is set by setConfig (the static admin address).
  return {
    apps: {
      http: {
        servers: {
          srv0: {
            listen: [':443'],
            listener_wrappers: clientAddressListenerWrappers(),
            routes: [],
            tls_connection_policies: [{}],
            // The :80 setup server redirects named hosts to HTTPS.
            automatic_https: {
              disable_redirects: true,
            },
          },
        },
      },
      tls: {
        certificates: {
          automate: validHosts,
        },
        automation: {
          policies: validHosts.length > 0 ? [
            {
              subjects: validHosts,
              issuers: [internalIssuer()],
            },
          ] : [],
        },
      },
    },
  };
}

/**
 * Update TLS configuration
 */
export async function updateTLS(hosts: string[]): Promise<void> {
  const config = await getConfig();

  if (!config.apps) config.apps = {};
  if (!config.apps.tls) config.apps.tls = {};
  if (!config.apps.tls.automation) config.apps.tls.automation = {};

  config.apps.tls.automation.policies = [
    {
      subjects: hosts,
      issuers: [internalIssuer()],
    },
  ];
  setAutomatedTLSSubjects(config, hosts);

  await setConfig(config);
}

/**
 * Check Caddy health
 */
/**
 * Whether Caddy's admin API answers its config read with a 200 within `timeoutMs`: one request to the static admin
 * address, no retries and no log lines (the platform health check runs it every 30 s).
 */
export async function adminAnswers(timeoutMs = 5_000): Promise<boolean> {
  try {
    const response = await httpRequest('GET', `http://${await caddyAdminAddress()}/config/`, undefined, timeoutMs);
    return response.status === 200;
  } catch {
    return false;
  }
}

export async function checkHealth(): Promise<boolean> {
  try {
    await caddyRequest('GET', '/config/');
    return true;
  } catch {
    return false;
  }
}

/**
 * Route type for container routing
 */
export type RouteType = 'subdomain' | 'path' | 'none';

/**
 * Set up routing for a container with either subdomain or path routing
 * 
 * For path routing, this creates multiple routes:
 * 1. Main path route (e.g., /control/* -> app with path stripping)
 * 2. Static assets route (/_next/* -> app without stripping) for Next.js apps
 * 3. API route (/api/* -> app without stripping) if it's the primary app
 * 
 * @param domain - Base domain (e.g., example.com)
 * @param containerName - Container name (e.g., youeye-control)
 * @param containerPort - Port inside the container
 * @param routeType - 'subdomain', 'path', or 'none'
 * @param routeValue - Subdomain prefix (e.g., 'control') or path (e.g., '/control')
 */
export async function setContainerRoute(
  domain: string,
  containerName: string,
  containerPort: number,
  routeType: RouteType,
  routeValue: string
): Promise<{ success: boolean; warning?: string; error?: string }> {
  try {
    // First, remove any existing routes for this container
    // BUT preserve the default catch-all route (it also points to CP)
    const existingRoutes = await getRoutes();
    for (const route of existingRoutes) {
      if (route.id === 'default-catchall') continue; // preserve setup catch-all
      if (route.upstream === containerName || route.upstream === `${containerName}.${CONTAINER_DOMAIN}` || route.upstream === `${containerName}.incus`) {
        await removeRoute(route.id);
      }
    }
    
    if (routeType === 'none') {
      return { success: true };
    }
    
    const warnings: string[] = [];
    
    if (routeType === 'subdomain') {
      // Subdomain routing: control.example.com -> container:port
      const hostname = routeValue ? `${routeValue}.${domain}` : domain;
      const result = await addRoute({
        hostname,
        path: '/*',
        upstream: containerName,
        port: containerPort,
      });
      if (result.warning) warnings.push(result.warning);
    } else {
      // Path routing: example.com/control/* -> container:port
      // This is complex because Next.js apps reference /_next/* with absolute paths
      
      const basePath = routeValue.startsWith('/') ? routeValue : `/${routeValue}`;
      
      // Main app route (with path stripping)
      const mainResult = await addRoute({
        hostname: domain,
        path: basePath,
        upstream: containerName,
        port: containerPort,
      });
      if (mainResult.warning) warnings.push(mainResult.warning);
      
      // For Next.js apps, also add routes for static assets
      // These don't strip the path prefix since Next.js expects /_next/* to be at root
      
      // /_next/* route (static assets - no stripping needed)
      await addRouteWithoutStripping(domain, '/_next/*', containerName, containerPort);
      
      // /favicon.ico route
      await addRouteWithoutStripping(domain, '/favicon.ico', containerName, containerPort);
      
      warnings.push(`Path routing requires DNS and TLS configured for ${domain}. Static assets (/_next/*) also routed.`);
    }
    
    return { 
      success: true, 
      warning: warnings.length > 0 ? warnings.join(' ') : undefined,
    };
  } catch (error) {
    return { 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Add a route without path stripping (for static assets).
 * Uses setConfig() to ensure admin API settings are preserved correctly.
 */
async function addRouteWithoutStripping(
  hostname: string,
  path: string,
  containerName: string,
  port: number
): Promise<void> {
  const config = await getConfig();

  // Ensure server structure exists
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};

  const serverName = mainServerName(config);

  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }

  // Ensure HTTPS is properly configured
  ensureHTTPSConfig(config, config.apps.http.servers[serverName]);

  const routes = config.apps.http.servers[serverName].routes || [];

  // Check if this exact route already exists
  const exists = routes.some((r: CaddyRoute) => {
    const match = r.match?.[0];
    return match?.host?.includes(hostname) && match?.path?.includes(path);
  });

  if (exists) return;

  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);
  const routeId = `route-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  const newRoute: CaddyRoute = {
    '@id': routeId,
    match: [{
      host: [hostname],
      path: [path],
    }],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
  };

  // Add at beginning (before catch-all routes)
  routes.unshift(newRoute);
  config.apps.http.servers[serverName].routes = routes;

  // Use setConfig() to ensure admin API settings are preserved
  await setConfig(config);
}

/**
 * Get the configured domain from Caddy's TLS automation
 * Returns the first non-wildcard domain found, or undefined
 */
export async function getConfiguredDomain(): Promise<string | undefined> {
  try {
    const config = await getConfig();
    const policies = config.apps?.tls?.automation?.policies || [];
    
    for (const policy of policies) {
      if (policy.subjects) {
        for (const subject of policy.subjects) {
          // setDomain() stores the configured platform domain itself plus
          // its wildcard. Return the full subject; leased names such as
          // misty-spring.ui.bingo must not collapse to ui.bingo.
          if (!subject.startsWith('*') && subject.includes('.')) {
            return subject;
          }
        }
      }
    }
    
    // Try to extract from existing routes
    const routes = await getRoutes();
    for (const route of routes) {
      if (route.hostname && route.hostname.includes('.')) {
        const parts = route.hostname.split('.');
        if (parts.length >= 2) {
          return parts.slice(-2).join('.');
        }
      }
    }
    
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Set a default catch-all route (no host matcher).
 * This route matches any request not caught by host-specific routes (e.g., IP-based access).
 * Used to proxy IP-based access to the Control Panel for setup flow.
 */
export async function setDefaultRoute(containerName: string, port: number): Promise<void> {
  console.log(`[Caddy] Setting default catch-all route -> ${containerName}:${port}`);
  const config = await getConfig();
  const server = mainServer(config);

  const routes = server.routes || [];
  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);

  // Remove any existing default (host-less) catch-all routes
  // This includes Caddy's built-in file_server and any prior reverse_proxy catch-alls
  const filtered = routes.filter(r => {
    const hasHost = r.match?.[0]?.host && r.match[0].host.length > 0;
    if (!hasHost) {
      const isProxy = r.handle?.some(h => h.handler === 'reverse_proxy');
      const isFileServer = r.handle?.some(h => h.handler === 'file_server');
      if (isProxy || isFileServer) return false;
    }
    return true;
  });

  // Create new default route (no host matcher = catches everything)
  const defaultRoute: CaddyRoute = {
    '@id': 'default-catchall',
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
    // No match = catches all requests not matched by other routes
  };

  // Append at end (lowest priority)
  filtered.push(defaultRoute);
  server.routes = sortRoutes(filtered);

  // Port 80: the box IP and youeye.local reach the same Control Panel over HTTP.
  // The setup server first: it decides whether Caddy's own redirects stay off.
  applySetupHttpServer(config, upstreamDial);
  ensureHTTPSConfig(config, server);

  // Ensure TLS automation has on-demand internal CA policy.
  // This allows Caddy to serve a self-signed cert for IP addresses
  // (on_demand issues certs dynamically for any incoming TLS connection).
  // Explicitly check for on_demand policy instead of just checking array length,
  // since other policies (with subjects) may exist from ensureTLSSubject/setDomain.
  if (!config.apps) config.apps = {};
  if (!config.apps.tls) config.apps.tls = {};
  if (!config.apps.tls.automation) config.apps.tls.automation = {};
  if (!config.apps.tls.automation.policies) {
    config.apps.tls.automation.policies = [];
  }

  const hasOnDemandPolicy = config.apps.tls.automation.policies.some(
    p => p.on_demand === true && !p.subjects?.length
  );
  if (!hasOnDemandPolicy) {
    console.log('[Caddy] Adding on_demand TLS fallback policy');
    config.apps.tls.automation.policies.push({
      on_demand: true,
      issuers: [internalIssuer()],
    });
  }

  // On-demand certificates only for the box's own names (Caddy 2.7+ needs a permission; `tls-permission.ts`).
  applyTlsPermission(config, upstreamDial);

  await setConfig(config);
  console.log(`[Caddy] Default catch-all route set -> ${containerName}.${CONTAINER_DOMAIN}:${port}`);
}

/**
 * Converge the :80 setup server (`servers.ts`) on a running Caddy: the box IP and
 * `youeye.local` reach the Control Panel over plain HTTP, every other host is
 * redirected to HTTPS. Writes only when something changed. Runs at every Control
 * Panel start (`setup-http-startup.ts`), so a box set up before the setup server
 * existed gets it with its first start on this version.
 */
export async function ensureSetupHttpServer(containerName: string = 'youeye-control', port: number = 3000): Promise<void> {
  const config = await getConfig();
  const before = canonicalJSON(config);
  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);
  applySetupHttpServer(config, upstreamDial);
  ensureHTTPSConfig(config, mainServer(config));
  // A box a 0.6.21 development build ran asks `/api/internal/tls-permission`, which earlier releases answer 401:
  // the permission every release answers is written back here.
  if (applyTlsPermission(config, upstreamDial)) console.log('[Caddy] on-demand certificates now ask the box-name permission');
  if (canonicalJSON(config) === before) return;
  await setConfig(config);
  console.log('[Caddy] HTTP setup server ensured on :80');
}

/**
 * Security: Ensure a global header-stripping route exists at position 0.
 *
 * Strips service-auth headers (X-YouEye-App, X-YouEye-User, X-App-Slug,
 * X-UI-Bridge-Token, X-Agent-Bridge-Token) from ALL external requests that enter
 * through Caddy. Internal traffic (app→UI via proxy devices) does NOT go
 * through Caddy, so this only affects browser/internet traffic.
 *
 * The route has NO match clause (matches all requests) and uses a non-terminal
 * "headers" handler, so it strips the headers and falls through to the next
 * route that actually proxies the request.
 */
export async function ensureHeaderStrippingRoute(): Promise<void> {
  const config = await getConfig();

  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};

  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }

  const routes = config.apps.http.servers[serverName].routes || [];

  // Non-terminal route: strips headers, then falls through to next route.
  // No "match" = matches ALL requests.
  const stripRoute: CaddyRoute = {
    '@id': 'security-header-strip',
    handle: [{
      handler: 'headers',
      request: {
        delete: [...STRIPPED_REQUEST_HEADERS],
      },
    }],
  };

  // Already there: kept, unless it is an older one without a header added since (a box's route is rewritten with the
  // full list, e.g. X-Agent-Bridge-Token).
  const existing = routes.findIndex(r => r['@id'] === 'security-header-strip');
  if (existing >= 0) {
    if (canonicalJSON(routes[existing]) === canonicalJSON(stripRoute)) return;
    routes[existing] = stripRoute;
  } else {
    // Insert at position 0 (before api-ping-route and all host-matched routes)
    routes.unshift(stripRoute);
  }
  config.apps.http.servers[serverName].routes = withLeadingRoutesFirst(routes);

  await setConfig(config);
  console.log('[Caddy] Security header-stripping route ensured at position 0');
}

/**
 * BUG-022: Ensure a /api/ping route exists that proxies to the Control Panel.
 *
 * When the root domain (e.g. johnvm.test) is routed to YE-UI, requests to
 * /api/ping go to UI (which returns 401) instead of CP. This route has no
 * host matcher and matches /api/ping on ALL hosts, forwarding to CP so Spine's
 * post-update health check works regardless of which domain is used.
 *
 * The route must be placed BEFORE host-matched routes in the sort order,
 * which sortRoutes() handles automatically because /api/ping/* is more specific
 * than /*.
 */
export async function ensurePingRoute(containerName: string = 'youeye-control', port: number = 3000): Promise<void> {
  const config = await getConfig();

  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};

  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }

  const routes = config.apps.http.servers[serverName].routes || [];

  // Remove any existing ping route
  const filtered = routes.filter(r => r['@id'] !== 'api-ping-route');
  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);

  // Create the /api/ping route (no host matcher = matches all hosts).
  // CRITICAL: This route must be FIRST in the array so it's evaluated BEFORE
  // host-matched routes. Otherwise, the root domain route (e.g. johnvm.test -> UI)
  // matches first and the request goes to the UI app which returns 401.
  const pingRoute: CaddyRoute = {
    '@id': 'api-ping-route',
    match: [{ path: ['/api/ping'] }],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
  };

  // Insert at the BEGINNING, not at the end.
  // Do NOT use sortRoutes() here because it would push this host-less route
  // after host-matched routes, defeating the purpose.
  filtered.unshift(pingRoute);
  config.apps.http.servers[serverName].routes = withLeadingRoutesFirst(filtered);

  await setConfig(config);
  console.log(`[Caddy] /api/ping route ensured at position 0 -> youeye-control.${CONTAINER_DOMAIN}:3000`);
}

/**
 * Set the base domain for routing
 * Configures TLS automation AND ensures HTTPS is properly configured on the server.
 *
 * This is critical: if the Caddy container was restarted and lost its autosave config,
 * it reverts to the default Caddyfile (:80 file_server only). setDomain must fix the
 * server config (add :443, remove :80, add TLS policies) so that subsequent addRoute
 * calls work correctly and HTTPS is functional.
 */
export async function setDomain(domain: string): Promise<void> {
  const config = await getConfig();

  // Ensure config structure
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};
  if (!config.apps.tls) config.apps.tls = {};
  if (!config.apps.tls.automation) config.apps.tls.automation = {};

  // Ensure the main server exists and has proper HTTPS configuration.
  // If Caddy reverted to default Caddyfile (e.g., container restart without persistent /config),
  // it might only listen on :80. ensureHTTPSConfig fixes this by adding :443, removing :80,
  // and adding tls_connection_policies.
  ensureHTTPSConfig(config, mainServer(config));

  // Build clean subject list: base domain + wildcard only
  // Individual subdomain subjects are redundant when wildcard exists
  const wildcard = `*.${domain}`;
  const cleanSubjects = new Set<string>();
  cleanSubjects.add(domain);
  cleanSubjects.add(wildcard);

  // Preserve any subjects from OTHER domains (not covered by this wildcard)
  for (const policy of config.apps.tls.automation.policies || []) {
    if (policy.subjects) {
      for (const subject of policy.subjects) {
        // Keep if it's a different domain entirely
        if (!subject.endsWith(`.${domain}`) && subject !== domain && subject !== wildcard) {
          cleanSubjects.add(subject);
        }
      }
    }
  }

  // Update TLS config with internal issuer (self-signed for local LAN)
  // Keep on-demand fallback policy for IP-based TLS (setup/done pages)
  config.apps.tls.automation.policies = [
    {
      subjects: Array.from(cleanSubjects),
      issuers: [internalIssuer()],
    },
    {
      on_demand: true,
      issuers: [internalIssuer()],
    },
  ];
  setAutomatedTLSSubjects(config, Array.from(cleanSubjects));

  // On-demand certificates only for the box's own names (Caddy 2.7+ needs a permission; `tls-permission.ts`).
  if (tlsPermissionOutdated(config)) applyTlsPermission(config, await resolveCaddyUpstreamDial('youeye-control', 3000));

  await setConfig(config);
}

/**
 * Ensure root-domain Control Panel surfaces route to Control Panel.
 *
 * UI and CP are both Next.js apps on the same host. CP settings pages emit
 * root /_next asset requests and reuse CP API clients with root /api paths.
 * To avoid stealing UI assets/APIs, the support route only matches requests
 * whose Referer is a root-domain Control Panel surface.
 */
export async function ensureControlSettingsRoute(
  domain: string,
  containerName: string = 'youeye-control',
  port: number = 3000
): Promise<void> {
  if (containerName === 'youeye-control' && port === 3000) {
    return reconcileManagedRoutes(domain);
  }
  const config = await getConfig();
  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);
  configureControlSettingsRoutes(config, domain, upstreamDial);
  await setConfig(config);
}

function configureControlSettingsRoutes(config: CaddyConfig, domain: string, upstreamDial: string): void {
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};

  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }

  ensureHTTPSConfig(config, config.apps.http.servers[serverName]);
  ensureTLSSubject(config, domain);

  const routes = config.apps.http.servers[serverName].routes || [];

  const settingsRoute: CaddyRoute = {
    '@id': 'control-settings-route',
    match: [{ host: [domain], path: ['/settings', '/settings/*', '/onboarding'] }],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
  };

  const marketRoute: CaddyRoute = {
    '@id': 'control-market-route',
    match: [{ host: [domain], path: ['/market', '/market/*'] }],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
  };

  const supportRoute: CaddyRoute = {
    '@id': 'control-settings-support-route',
    match: [{
      host: [domain],
      path: [
        '/_next/*',
        '/api/admin/*',
        '/api/ai/*',
        '/api/ai-proxy-test',
        '/api/ai-system',
        '/api/apps/*',
        '/api/auth/session',
        '/api/health/*',
        '/api/identity/*',
        '/api/market/*',
        '/api/people/*',
        '/api/people*',
        '/api/setup/config',
        '/api/setup/reconfigure',
        '/api/setup/reconfigure/recovery',
        '/api/ui-bridge/*',
        '/api/ui-settings/*',
        '/api/ui/*',
        '/api/user/*',
        '/api/tls/*',
        '/api/branding/*',
        '/api/bridges*',
        '/api/domain',
        '/api/dns-providers*',
        '/api/internet-grants*',
        '/api/suggestions*',
        // Settings → System → Usage: the numbers, the containers, their logs and restarts.
        '/api/usage',
        '/api/containers*',
        // The box's USB devices for the device picker (install dialog, an app's settings).
        '/api/system/*',
      ],
      header: {
        Referer: [`*://${domain}/settings*`, `*://${domain}/market*`, `*://${domain}/onboarding*`],
      },
    } as any],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
  };

  // CSS font requests refer to their stylesheet, not to /settings. These
  // public assets have their own bounded server-side allowlist.
  const pointerAssetsRoute: CaddyRoute = {
    '@id': 'control-pointer-assets-route',
    match: [{ host: [domain], path: ['/api/pointer-ui/*'] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: upstreamDial }] }],
  };
  config.apps.http.servers[serverName].routes = replaceManagedRoutes(routes, [settingsRoute, marketRoute, supportRoute, pointerAssetsRoute]);
}

function replaceManagedRoutes(routes: CaddyRoute[], replacements: CaddyRoute[]): CaddyRoute[] {
  const ids = new Set(replacements.map((route) => route['@id']));
  const globals = withLeadingRoutesFirst(routes).filter((route) => leadingRouteRank(route) < LEADING_ROUTE_RANKS);
  const ordinary = routes.filter((route) => !globals.includes(route));
  const first = ordinary.findIndex((route) => ids.has(route['@id']));
  const retained = ordinary.filter((route) => !ids.has(route['@id']));
  // Keep the existing managed block's position and unrelated route precedence.
  // A missing managed block belongs before host catch-alls, after global guards.
  retained.splice(first < 0 ? 0 : first, 0, ...replacements);
  return [...globals, ...retained];
}

/** Route only Pointer's public inference contracts at the YouEye apex. */
export async function ensurePointerInferenceRoutes(
  domain: string,
  containerName: string = 'youeye-pointer',
  port: number = 4002,
): Promise<void> {
  if (containerName === 'youeye-pointer' && port === 4002) {
    return reconcileManagedRoutes(domain, {}, { pointer: true });
  }
  const config = await getConfig();
  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);
  configurePointerInferenceRoutes(config, domain, upstreamDial);
  await setConfig(config);
}

function configurePointerInferenceRoutes(config: CaddyConfig, domain: string, upstreamDial: string): void {
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};
  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }
  ensureHTTPSConfig(config, config.apps.http.servers[serverName]);
  ensureTLSSubject(config, domain);
  const routes = config.apps.http.servers[serverName].routes || [];
  const inferenceRoute: CaddyRoute = {
    '@id': 'pointer-inference-route',
    match: [{ host: [domain], path: ['/v1', '/v1/*', '/v1beta', '/v1beta/*'] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: upstreamDial }] }],
  };
  config.apps.http.servers[serverName].routes = replaceManagedRoutes(routes, [inferenceRoute]);
}

/**
 * youeye-api's apex route: AI agents' /mcp, its OAuth protected-resource metadata, and /agents.md, which tells an agent
 * how to connect itself (api/internal/server).
 */
export const AGENT_API_ROUTE_ID = 'youeye-api-route';
export const AGENT_API_PORT = 3005;
export const AGENT_API_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*', '/mcp', '/mcp/*', '/agents.md'];

/**
 * Route AI agents' paths at the apex to youeye-api when `upstreamDial` is given, whatever certificate the box shows,
 * and take the route away otherwise (no youeye-api, or no domain). It changes no certificate and no TLS setting.
 */
export function configureAgentApiRoutes(config: CaddyConfig, domain: string, upstreamDial: string | null): void {
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};
  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }
  const server = config.apps.http.servers[serverName];
  const routes = server.routes || [];
  if (!upstreamDial) {
    if (routes.some(route => route['@id'] === AGENT_API_ROUTE_ID)) {
      server.routes = routes.filter(route => route['@id'] !== AGENT_API_ROUTE_ID);
    }
    return;
  }
  ensureHTTPSConfig(config, server);
  ensureTLSSubject(config, domain);
  const agentRoute: CaddyRoute = {
    '@id': AGENT_API_ROUTE_ID,
    match: [{ host: [domain], path: [...AGENT_API_PATHS] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: upstreamDial }] }],
    terminal: true,
  };
  server.routes = replaceManagedRoutes(routes, [agentRoute]);
}

/** youeye-api's dial (its static address, so it needs no lookup) on a box with a domain, with or without a YouEye Name; else null. */
export async function agentApiDial(domain: string, staticAddress?: (container: string) => Promise<string | null>): Promise<string | null> {
  if (!domain.trim()) return null;
  const address = await (staticAddress ?? (await import('@/lib/incus/static-ips')).getSystemStaticIP)('youeye-api');
  return address && isUsableIPv4(address) ? `${address}:${AGENT_API_PORT}` : null;
}

/** Drive's WebDAV at the apex (`https://<domain>/dav/`), served by youeye-drive (api/internal/drive). */
export const DRIVE_DAV_ROUTE_ID = 'youeye-drive-dav-route';
export const DRIVE_DAV_PATHS = ['/dav', '/dav/*'];
/** Drive's own pages at `https://drive.<domain>`, served by youeye-drive too. */
export const DRIVE_WEB_ROUTE_ID = 'youeye-drive-web-route';

/**
 * Route WebDAV at the apex and Drive's pages at `drive.<domain>` to youeye-drive. Its devices sign in with their own
 * passwords (basic auth), and its pages sign people in with YouEye ID themselves, so both routes are outside the
 * YouEye sign-in, as AI agents' /mcp is. Each is taken away when its dial is null; the pages' route is kept as it is
 * when its dial is undefined (it could not be worked out now).
 */
export function configureDriveRoutes(config: CaddyConfig, domain: string, upstreamDial: string | null, webDial: string | null | undefined): void {
  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};
  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }
  const server = config.apps.http.servers[serverName];
  const wanted: CaddyRoute[] = [];
  if (upstreamDial) {
    wanted.push({
      '@id': DRIVE_DAV_ROUTE_ID,
      match: [{ host: [domain], path: [...DRIVE_DAV_PATHS] }],
      handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: upstreamDial }] }],
      terminal: true,
    });
  }
  const keptWeb = webDial === undefined ? (server.routes || []).find(route => route['@id'] === DRIVE_WEB_ROUTE_ID) : undefined;
  if (keptWeb) wanted.push(keptWeb);
  if (webDial) {
    wanted.push({
      '@id': DRIVE_WEB_ROUTE_ID,
      match: [{ host: [`drive.${domain}`] }],
      handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: webDial }] }],
      terminal: true,
    });
  }
  const ids = new Set(wanted.map(route => route['@id']));
  const routes = (server.routes || []).filter(route =>
    (route['@id'] !== DRIVE_DAV_ROUTE_ID && route['@id'] !== DRIVE_WEB_ROUTE_ID) || ids.has(route['@id']));
  if (!wanted.length) {
    if (routes.length !== (server.routes || []).length) server.routes = routes;
    return;
  }
  ensureHTTPSConfig(config, server);
  ensureTLSSubject(config, domain);
  if (webDial) ensureTLSSubject(config, `drive.${domain}`);
  server.routes = replaceManagedRoutes(routes, wanted);
}

/**
 * Bring only the `drive.<domain>` route up to date (Drive's keeper, after each pass): an app holding that address
 * that is removed, or one installed that takes it, changes it at once, not at the next start. `webDial` null takes the
 * route away. True when Caddy's config changed.
 */
export async function syncDriveWebRoute(domain: string, webDial: string | null): Promise<boolean> {
  const dialOf = (route: CaddyRoute | undefined): string | null => {
    const handler = route?.handle?.[0];
    return handler?.handler === 'reverse_proxy' ? (handler as ReverseProxyHandler).upstreams?.[0]?.dial ?? null : null;
  };
  if (webDial && !domain) throw new Error('Drive\'s pages need the box\'s domain');
  return withCaddyMutation(async () => {
    const config = await getConfig();
    const routes = config.apps?.http?.servers?.[mainServerName(config)]?.routes ?? [];
    const current = routes.find(route => route['@id'] === DRIVE_WEB_ROUTE_ID);
    if (!webDial && !current) return false;
    if (webDial && current && dialOf(current) === webDial
      && canonicalConfig(current.match) === canonicalConfig([{ host: [`drive.${domain}`] }])) return false;
    const at = routes.findIndex(route => route['@id'] === DRIVE_DAV_ROUTE_ID);
    const dav = at >= 0 ? routes[at] : undefined;
    // Only the pages' route changes: WebDAV is left out here and put back exactly as it was, where it was.
    configureDriveRoutes(config, domain, null, webDial);
    if (dav) {
      const server = config.apps!.http!.servers![mainServerName(config)];
      const after = server.routes ?? [];
      after.splice(Math.min(at, after.length), 0, dav);
      server.routes = after;
    }
    await setConfig(config);
    return true;
  });
}

/** youeye-drive's pages dial from its static address, without the app check (`ensureDriveWeb` made it). */
export async function driveWebAddressDial(): Promise<string | null> {
  const [{ getSystemStaticIP }, { DRIVE_CONTAINER, DRIVE_WEB_PORT }] = await Promise.all([
    import('@/lib/incus/static-ips'), import('@/lib/drive/constants'),
  ]);
  const address = await getSystemStaticIP(DRIVE_CONTAINER);
  return address && isUsableIPv4(address) ? `${address}:${DRIVE_WEB_PORT}` : null;
}

/** youeye-drive's WebDAV dial (its static address, so it needs no lookup); null when it has none. */
export async function driveDavDial(): Promise<string | null> {
  const [{ getSystemStaticIP }, { DRIVE_CONTAINER, DRIVE_DAV_PORT }] = await Promise.all([
    import('@/lib/incus/static-ips'), import('@/lib/drive/constants'),
  ]);
  const address = await getSystemStaticIP(DRIVE_CONTAINER);
  return address && isUsableIPv4(address) ? `${address}:${DRIVE_DAV_PORT}` : null;
}

/**
 * youeye-drive's pages dial; null when it has no address, or when an app installed before Drive had pages holds
 * `drive.<domain>` (the app keeps its address; Drive's pages are then not served).
 */
export async function driveWebDial(domain: string): Promise<string | null> {
  const { driveHostHeldByApp } = await import('@/lib/drive/web');
  if (await driveHostHeldByApp(domain)) return null;
  return driveWebAddressDial();
}

function canonicalConfig(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item);
}

/**
 * Probe the managed apex routes through Caddy. The Pointer inference contract
 * (`/v1/models` answering 401) is probed only when its route is being managed.
 */
export async function verifyManagedProxy(
  domain: string,
  config: CaddyConfig,
  port = 443,
  options: { pointer?: boolean } = {},
): Promise<void> {
  const ca = [...rootCertificates];
  try {
    ca.push((await incusDownloadFile('youeye-caddy', '/data/caddy/pki/authorities/local/root.crt')).toString('utf8'));
  } catch {
    // Public certificates use the platform trust store; internal TLS needs its installed CA.
  }
  for (const cert of config.apps?.tls?.certificates?.load_pem ?? []) {
    if (typeof cert.certificate === 'string') ca.push(cert.certificate);
  }
  const address = new URL(await getCaddyUrl()).hostname;
  const probes: Array<readonly [string, readonly number[]]> = [
    ['/settings/api/auth/mode', [200]],
    ['/settings', [200, 302, 303, 307, 308]],
    ['/market', [200, 302, 303, 307, 308]],
  ];
  if (options.pointer !== false) probes.push(['/v1/models', [401]]);
  for (const [path, expected] of probes) {
    const status = await new Promise<number>((resolve, reject) => {
      const request = https.get({
        hostname: address, port, servername: domain, path,
        headers: { Host: domain }, ca, timeout: 5_000,
      }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('error', () => reject(new Error(`Managed proxy probe failed for ${path}`)));
      request.on('timeout', () => request.destroy(new Error('Managed proxy probe timeout')));
    });
    if (!expected.includes(status)) {
      throw new Error(`Managed proxy probe failed for ${path} (HTTP ${status})`);
    }
  }
}

export interface ManagedRouteDependencies {
  ready: () => Promise<void>;
  resolve: (name: string, port: number) => Promise<string>;
  read: () => Promise<CaddyConfig>;
  write: (config: CaddyConfig, expected: CaddyConfig) => Promise<void>;
  verify: (domain: string, config: CaddyConfig, options: { pointer: boolean }) => Promise<void>;
  /** Whether the Pointer runtime is deployed; consulted only when `pointer` is not given. */
  pointerDeployed: () => Promise<boolean>;
  /** The container YouEye ID runs in (its placement record). */
  identity: () => Promise<IdentityContainer>;
  /** youeye-api's dial when AI agents are served at this domain, else null (agentApiDial). */
  agentApi: (domain: string) => Promise<string | null>;
  /** youeye-drive's WebDAV dial (driveDavDial). */
  driveDav: () => Promise<string | null>;
  /** youeye-drive's pages dial at this domain (driveWebDial). */
  driveWeb: (domain: string) => Promise<string | null>;
  /**
   * Whether a system container exists (youeye-api, youeye-drive): both are made only after an update commits, while
   * their static addresses are known before, so a route to one is written only once it is there. It throws when
   * Incus can't say (containerPresent): the route is then kept as it is, neither added nor taken away.
   */
  deployed: (name: string) => Promise<boolean>;
}

export interface ManagedRouteOptions {
  /**
   * Manage and verify Pointer's apex inference routes (`/v1/*`). `false` leaves
   * any existing Pointer route untouched and skips its probe, so Control Panel
   * routes never depend on the AI service. Default: only when Pointer is deployed.
   */
  pointer?: boolean;
}

let managedRouteTail: Promise<void> = Promise.resolve();

/**
 * Resolve every required managed address before one atomic Caddy load. All
 * control-surface callers use this operation so Pointer failure cannot leave
 * newly written Settings routes behind. Read-back and proxy checks are required.
 * Pointer's inference routes are included only when requested (or, by default,
 * when Pointer is deployed), so a missing AI service never blocks these routes.
 */
export async function reconcileManagedRoutes(
  domain: string,
  overrides: Partial<ManagedRouteDependencies> = {},
  options: ManagedRouteOptions = {},
): Promise<void> {
  const dependencies: ManagedRouteDependencies = {
    ready: () => waitForIncusReady(),
    resolve: resolveCaddyUpstreamDial, read: getConfig, write: setConfigExact,
    verify: (target, config, verifyOptions) => verifyManagedProxy(target, config, 443, verifyOptions),
    pointerDeployed: () => containerExists('youeye-pointer'),
    identity: () => identityContainer(),
    agentApi: agentApiDial,
    driveDav: driveDavDial,
    driveWeb: driveWebDial,
    deployed: containerPresent,
    ...overrides,
  };
  const operation = managedRouteTail.then(async () => {
    await dependencies.ready();
    const pointer = options.pointer ?? await dependencies.pointerDeployed();
    const replacements = new Map<string, string>();
    const dials = new Map<string, string>();
    const upstreams: Array<readonly [string, number]> = [
      ['youeye-control', 3000],
      ['youeye-ui', 3000], ['youeye-pihole', 80],
    ];
    if (pointer) upstreams.push(['youeye-pointer', 4002]);
    for (const [name, port] of upstreams) {
      const dial = await dependencies.resolve(name, port);
      if (!isUsableIPv4(dial.split(':')[0]) || dial.split(':')[1] !== String(port)) {
        throw new Error('Managed route discovery returned an invalid IPv4 dial');
      }
      dials.set(`${name}:${port}`, dial);
      for (const suffix of ['', `.${CONTAINER_DOMAIN}`, '.incus']) {
        replacements.set(`${name}${suffix}:${port}`, dial);
      }
    }
    // YouEye ID's dials follow where it runs, by name or by the other container's address.
    const identity = await identityDialReplacements(dependencies.resolve, await dependencies.identity());
    if (!isUsableIPv4(identity.dial.split(':')[0]) || identity.dial.split(':')[1] !== String(IDENTITY_PORT)) {
      throw new Error('Managed route discovery returned an invalid IPv4 dial');
    }
    for (const [from, to] of identity.replacements) replacements.set(from, to);
    const before = await dependencies.read();
    const candidate = structuredClone(before);
    configureControlSettingsRoutes(candidate, domain, dials.get('youeye-control:3000')!);
    if (pointer) configurePointerInferenceRoutes(candidate, domain, dials.get('youeye-pointer:4002')!);
    // AI agents' /mcp, on every box; its probe is not part of the check (youeye-api is optional).
    // youeye-api and youeye-drive are made after an update commits: this start may be inside an update that still
    // rolls back, so their routes are written only once the container is there (ensureCoreContainerRoutes puts them
    // in then, the health monitor's pass; Drive's keeper the pages' route).
    const core = await coreContainerDials(domain, dependencies, before);
    configureAgentApiRoutes(candidate, domain, core.agentApi);
    // Drive's WebDAV; its probe is not part of the check either.
    // The pages' route is kept as it is when its dial can't be worked out now (the app list unreadable for a moment):
    // Drive's keeper brings it up to date at its next pass.
    configureDriveRoutes(candidate, domain, core.driveDav,
      core.driveDeployed ? await dependencies.driveWeb(domain).catch(() => undefined) : null);
    rewriteDial(candidate, replacements);
    applyControlPanelRetry(candidate, controlPanelDials(dials.get('youeye-control:3000')!.split(':')[0],
      (await dependencies.resolve(IDENTITY_CONTAINER, IDENTITY_PORT).catch(() => null))?.split(':')[0] ?? null));
    // The routes it rebuilds keep their streams through a reload, as every other write gives them (`servers.ts`):
    // without it this path would take the delay off and the next write put it back, a reload at every start.
    applyProxyStreamCloseDelay(candidate);
    // This path writes with setConfigExact, so it adds the PROXY protocol wrappers itself (`servers.ts`).
    applyClientAddressListenerWrappers(candidate);
    if (canonicalConfig(await dependencies.read()) !== canonicalConfig(before)) {
      throw new Error('Caddy configuration changed during reconciliation; retry without overwriting it');
    }
    const changed = canonicalConfig(candidate) !== canonicalConfig(before);
    let attemptedWrite = false;
    try {
      if (changed) {
        attemptedWrite = true;
        await dependencies.write(candidate, before);
      }
      if (canonicalConfig(await dependencies.read()) !== canonicalConfig(candidate)) {
        throw new Error('Managed route read-back verification failed');
      }
      await dependencies.verify(domain, candidate, { pointer });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Caddy API error: 412')) {
        throw new Error('Caddy configuration changed concurrently; retry without overwriting owner routes');
      }
      if (attemptedWrite) {
        try {
          const current = await dependencies.read();
          if (canonicalConfig(current) !== canonicalConfig(before)) {
            if (canonicalConfig(current) !== canonicalConfig(candidate)) {
              throw new Error('Concurrent Caddy change detected; automatic rollback refused to preserve owner configuration');
            }
            await dependencies.write(before, current);
            if (canonicalConfig(await dependencies.read()) !== canonicalConfig(before)) {
              throw new Error('Rollback read-back failed');
            }
          }
        } catch {
          throw new Error('Managed route reconciliation failed; rollback could not be verified. Inspect Caddy configuration before retrying');
        }
      }
      throw error;
    }
  });
  managedRouteTail = operation.catch(() => undefined);
  return operation;
}

/** The reverse_proxy dial of the main server's route `id`, or null when there is no such route. */
function routeDial(config: CaddyConfig, id: string): string | null {
  const routes = config.apps?.http?.servers?.[mainServerName(config)]?.routes ?? [];
  const handler = routes.find(route => route['@id'] === id)?.handle?.[0];
  return handler?.handler === 'reverse_proxy' ? (handler as ReverseProxyHandler).upstreams?.[0]?.dial ?? null : null;
}

/** Whether the main server's route `id` already sends exactly `paths` to `dial`. */
function routeInPlace(config: CaddyConfig, id: string, dial: string, paths: string[]): boolean {
  const routes = config.apps?.http?.servers?.[mainServerName(config)]?.routes ?? [];
  const match = routes.find(route => route['@id'] === id)?.match;
  return routeDial(config, id) === dial && match?.length === 1 && JSON.stringify(match[0].path) === JSON.stringify(paths);
}

/**
 * youeye-api's and youeye-drive's WebDAV dials, each null while it can't be given or its container isn't there.
 * When Incus can't say whether a container is there, it counts as there only if `config` already routes to it: a
 * moment's Incus error neither takes a working box's route away nor adds one.
 */
async function coreContainerDials(domain: string, dependencies: Pick<ManagedRouteDependencies, 'agentApi' | 'driveDav' | 'deployed'>,
  config: CaddyConfig): Promise<{ agentApi: string | null; driveDav: string | null; driveDeployed: boolean }> {
  const there = (name: string, ...ids: string[]) =>
    dependencies.deployed(name).catch(() => ids.some(id => routeDial(config, id) !== null));
  const agentApi = await dependencies.agentApi(domain).catch(() => null);
  // Without its static address Drive has no route either (the pages' dial is the same address), so it isn't asked.
  const driveDav = await dependencies.driveDav().catch(() => null);
  // Drive's keeper may have written the pages' route before /dav: either one tells that the container was there.
  const driveDeployed = !!driveDav && await there('youeye-drive', DRIVE_DAV_ROUTE_ID, DRIVE_WEB_ROUTE_ID);
  return {
    agentApi: agentApi && await there('youeye-api', AGENT_API_ROUTE_ID) ? agentApi : null,
    driveDav: driveDeployed ? driveDav : null,
    driveDeployed,
  };
}

/**
 * Put AI agents' /mcp and Drive's WebDAV routes in once youeye-api and youeye-drive are made (after an update
 * commits, or again after one is replaced), without waiting for the next start: the start's reconciliation left them
 * out while the container was not there. It reconciles only when one of the two routes is missing, has another dial or
 * other paths (an older version's list); that reconciliation is the whole one, so it also takes away a route whose container is gone. Takes the Caddy
 * lock itself. True when it reconciled.
 */
export async function ensureCoreContainerRoutes(domain: string, overrides: Partial<ManagedRouteDependencies> = {}): Promise<boolean> {
  const dependencies = { agentApi: agentApiDial, driveDav: driveDavDial, deployed: containerPresent, read: getConfig, ...overrides };
  return withCaddyMutation(async () => {
    const config = await dependencies.read();
    const wanted = await coreContainerDials(domain, dependencies, config);
    const missing = (wanted.agentApi && !routeInPlace(config, AGENT_API_ROUTE_ID, wanted.agentApi, AGENT_API_PATHS))
      || (wanted.driveDav && !routeInPlace(config, DRIVE_DAV_ROUTE_ID, wanted.driveDav, DRIVE_DAV_PATHS));
    if (!missing) return false;
    await reconcileManagedRoutes(domain, overrides);
    return true;
  });
}

/**
 * Ensure the YouEye ID hostname routes to the identity runtime without removing
 * other routes that happen to point at the same container.
 */
/** The route that answers 404 for YouEye ID's internal API on its hostname. */
export const IDENTITY_INTERNAL_ROUTE_ID = 'youeye-id-internal-route';

export async function ensureIdentityRoute(
  hostname: string,
  containerName: string = 'youeye-control',
  port: number = 3000
): Promise<void> {
  const config = await getConfig();

  if (!config.apps) config.apps = {};
  if (!config.apps.http) config.apps.http = {};
  if (!config.apps.http.servers) config.apps.http.servers = {};

  const serverName = mainServerName(config);
  if (!config.apps.http.servers[serverName]) {
    config.apps.http.servers[serverName] = newMainServer();
  }

  ensureHTTPSConfig(config, config.apps.http.servers[serverName]);
  ensureTLSSubject(config, hostname);

  const routes = (config.apps.http.servers[serverName].routes || [])
    .filter(r => r['@id'] !== 'youeye-id-route' && r['@id'] !== IDENTITY_INTERNAL_ROUTE_ID);
  const upstreamDial = await resolveCaddyUpstreamDial(containerName, port);

  const identityRoute: CaddyRoute = {
    '@id': 'youeye-id-route',
    match: [{ host: [hostname] }],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: upstreamDial }],
    }],
  };
  // YouEye ID's internal API is the Control Panel's alone (lib/identity/internal-api.ts): never through Caddy.
  const internalRoute: CaddyRoute = {
    '@id': IDENTITY_INTERNAL_ROUTE_ID,
    match: [{ host: [hostname], path: ['/internal/*'] }],
    handle: [{ handler: 'static_response', status_code: 404 }],
    terminal: true,
  };

  config.apps.http.servers[serverName].routes = sortRoutes([internalRoute, identityRoute, ...routes]);
  await setConfig(config);
}

// ─── External Certificate Loading ────────────────────────

/**
 * Load an external PEM certificate into Caddy and configure
 * TLS automation to use it for the specified subjects.
 *
 * The cert is loaded via Caddy's `tls.certificates.load_pem` module
 * and tagged so the automation policy selects it by tag.
 * A fallback on_demand internal CA policy is preserved for
 * IP-based access and uncovered hostnames.
 */
export async function loadExternalCert(
  certPem: string,
  keyPem: string,
  subjects: string[],
): Promise<void> {
  const config = await getConfig();

  if (!config.apps) config.apps = {};
  if (!config.apps.tls) config.apps.tls = {};

  // Load PEM cert with tag
  config.apps.tls.certificates = {
    ...config.apps.tls.certificates,
    load_pem: [
      {
        certificate: certPem,
        key: keyPem,
        tags: ['external'],
      },
    ],
  };
  removeAutomatedTLSSubjects(config, subjects);

  // Update automation policies:
  // 1. Tagged policy for our subjects (uses the loaded cert)
  // 2. Fallback on_demand internal CA for everything else
  if (!config.apps.tls.automation) config.apps.tls.automation = {};

  // Filter out any previous external-cert policy (has subjects, no issuers, not on_demand)
  const filteredPolicies = (config.apps.tls.automation.policies || []).filter(
    (p) => !(p.subjects?.length && !p.issuers?.length && !p.on_demand),
  );

  // Keep on_demand fallback, remove old subject-based internal policies for these subjects
  const otherPolicies = filteredPolicies.filter((p) => {
    if (p.on_demand) return true;
    // Keep policies whose subjects don't overlap with ours
    if (p.subjects?.length) {
      const remaining = p.subjects.filter((s) => !subjects.includes(s));
      if (remaining.length === 0) return false;
      p.subjects = remaining;
      return true;
    }
    return true;
  });

  // Ensure on_demand fallback exists
  const hasOnDemand = otherPolicies.some((p) => p.on_demand && !p.subjects?.length);
  if (!hasOnDemand) {
    otherPolicies.push({
      on_demand: true,
      issuers: [internalIssuer()],
    });
  }

  // Policy with just subjects (no issuers) — Caddy 2.11 matches the pre-loaded
  // PEM cert by subject automatically; certificate_selection is not a valid field.
  config.apps.tls.automation.policies = [
    {
      subjects,
    },
    ...otherPolicies,
  ];

  // Pin cert selection at the TLS handshake so the tagged loaded cert wins over
  // any on-demand internal cert Caddy may have cached for these names. Without
  // this, the bare apex (hit on-demand during the deploy window, before the cert
  // is loaded) keeps serving Caddy's internal cert even though the loaded cert's
  // SAN covers it. First-match-wins: our SNI policy goes first, a catch-all stays
  // last so IP / uncovered hosts still negotiate on_demand internal.
  if (subjects.length) {
    if (!config.apps.http) config.apps.http = {};
    if (!config.apps.http.servers) config.apps.http.servers = {};
    const serverName = mainServerName(config);
    const server = config.apps.http.servers[serverName];
    if (server) {
      const kept = (server.tls_connection_policies ?? []).filter(
        (p) => !p.certificate_selection?.any_tag?.includes('external'),
      );
      const hasFallback = kept.some((p) => !p.match && !p.certificate_selection);
      server.tls_connection_policies = [
        { match: { sni: subjects }, certificate_selection: { any_tag: ['external'] } },
        ...kept,
        ...(hasFallback ? [] : [{}]),
      ];
    }
  }

  await setConfig(config);
  console.log(`[Caddy] External cert loaded for: ${subjects.join(', ')}`);
}

/**
 * Remove external certificate and revert to internal CA for all subjects.
 */
export async function removeExternalCert(): Promise<void> {
  const config = await getConfig();

  if (!config.apps?.tls) return;

  const externalSubjects = (config.apps.tls.automation?.policies || [])
    .filter((policy) => policy.subjects?.length && !policy.issuers?.length && !policy.on_demand)
    .flatMap((policy) => policy.subjects || []);

  // Remove load_pem entries
  if (config.apps.tls.certificates) {
    delete config.apps.tls.certificates.load_pem;
  }

  // Remove the external-cert policy (has subjects, no issuers, not on_demand)
  if (config.apps.tls.automation?.policies) {
    config.apps.tls.automation.policies = config.apps.tls.automation.policies.filter(
      (p) => !(p.subjects?.length && !p.issuers?.length && !p.on_demand),
    );

    // Ensure at least an on_demand fallback remains
    const hasOnDemand = config.apps.tls.automation.policies.some(
      (p) => p.on_demand && !p.subjects?.length,
    );
    if (!hasOnDemand) {
      config.apps.tls.automation.policies.push({
        on_demand: true,
        issuers: [internalIssuer()],
      });
    }

    if (externalSubjects.length) {
      let internalPolicy = config.apps.tls.automation.policies.find(
        (policy) => policy.issuers?.some((issuer) => issuer.module === 'internal') && !policy.on_demand,
      );
      if (!internalPolicy) {
        internalPolicy = { subjects: [], issuers: [internalIssuer()] };
        config.apps.tls.automation.policies.unshift(internalPolicy);
      }
      internalPolicy.subjects = Array.from(new Set([
        ...(internalPolicy.subjects || []),
        ...externalSubjects,
      ]));
      setAutomatedTLSSubjects(config, [
        ...(config.apps.tls.certificates?.automate || []),
        ...externalSubjects,
      ]);
    }
  }

  // Strip our cert-selection connection policy — otherwise it would force
  // selecting a now-missing external cert and break the handshake.
  if (config.apps.http?.servers) {
    const serverName = mainServerName(config);
    const server = config.apps.http.servers[serverName];
    if (server?.tls_connection_policies) {
      server.tls_connection_policies = server.tls_connection_policies.filter(
        (p) => !p.certificate_selection?.any_tag?.includes('external'),
      );
      if (server.tls_connection_policies.length === 0) {
        server.tls_connection_policies = [{}];
      }
    }
  }

  await setConfig(config);
  console.log('[Caddy] External cert removed, reverted to internal CA');
}

// ─── Forward-Auth Toggle ─────────────────────────────────

/**
 * Add forward_auth handler to an existing route (by hostname).
 */
export async function addForwardAuthToRoute(
  hostname: string,
  forwardAuthConfig: { upstreamDial: string; uri: string; copyHeaders: string[] }
): Promise<void> {
  const config = await getConfig();
  if (!config?.apps?.http?.servers) return;

  let modified = false;
  for (const server of routeServers(config)) {
    for (const route of server.routes || []) {
      if (scopedGrantHandlers(route)) continue;
      const hosts = (route as any).match?.[0]?.host || [];
      if (hosts.includes(hostname)) {
        // Remove any existing forward-auth handler (identified by handle_response on reverse_proxy)
        route.handle = route.handle.filter((h: any) => !(h.handler === 'reverse_proxy' && (h as any).handle_response));
        // Prepend new one
        route.handle.unshift(buildForwardAuthHandler(
          forwardAuthConfig.upstreamDial,
          forwardAuthConfig.uri,
          forwardAuthConfig.copyHeaders,
        ));
        modified = true;
      }
    }
  }

  if (modified) {
    await setConfig(config);
  }
}

/**
 * Remove forward_auth handler from an existing route (by hostname).
 */
export async function removeForwardAuthFromRoute(hostname: string): Promise<void> {
  const config = await getConfig();
  if (!config?.apps?.http?.servers) return;

  let modified = false;
  for (const server of routeServers(config)) {
    for (const route of server.routes || []) {
      if (scopedGrantHandlers(route)) continue;
      const hosts = (route as any).match?.[0]?.host || [];
      if (hosts.includes(hostname)) {
        const before = route.handle.length;
        route.handle = route.handle.filter((h: any) => !(h.handler === 'reverse_proxy' && (h as any).handle_response));
        if (route.handle.length !== before) modified = true;
      }
    }
  }

  if (modified) {
    await setConfig(config);
  }
}

export interface ScopedAppGrantRoute {
  id: string;
  hostname: string;
  upstreamDial: string;
  paths: string[];
  methods?: string[];
  appToken?: string;
}

const SCOPED_APP_GRANT_DENY_ROUTE_ID = 'app-grant-token-deny';

/**
 * What a scoped grant route deletes before the target app: the calling app's token (the grant's match key only) and
 * every service-auth header. Grant routes sat before `security-header-strip` before 0.6.21, so without this a calling app could
 * send `X-Youeye-User`/`X-Youeye-Groups` of its choosing to the target app.
 */
const SCOPED_APP_GRANT_DELETED_HEADERS = ['X-Youeye-App-Token', ...STRIPPED_REQUEST_HEADERS];

/** A grant route written before 0.6.21 deleted only the token: give its proxy handlers the full list. */
function withScopedGrantHeaderStrip(route: CaddyRoute): CaddyRoute {
  if (!route['@id']?.startsWith('app-grant-') || route['@id'] === SCOPED_APP_GRANT_DENY_ROUTE_ID) return route;
  return {
    ...route,
    handle: (route.handle ?? []).map((handler): RouteHandler => {
      if (handler?.handler !== 'reverse_proxy') return handler;
      const proxy = handler as ReverseProxyHandler;
      return { ...proxy, headers: { ...proxy.headers, request: { ...proxy.headers?.request, delete: [...SCOPED_APP_GRANT_DELETED_HEADERS] } } };
    }),
  };
}

function upsertScopedAppGrantDenyRoute(routes: CaddyRoute[]): CaddyRoute[] {
  const filtered = routes.filter((r: any) => r['@id'] !== SCOPED_APP_GRANT_DENY_ROUTE_ID);
  const denyRoute: CaddyRoute = {
    '@id': SCOPED_APP_GRANT_DENY_ROUTE_ID,
    match: [{
      header: { 'X-Youeye-App-Token': ['*'] },
    } as any],
    handle: [{
      handler: 'static_response',
      status_code: 403,
      body: 'App token is not allowed for this route',
    }],
    terminal: true,
  };

  // Behind the grants, in front of every host route (`leadingRouteRank`).
  return withLeadingRoutesFirst([...filtered, denyRoute]);
}

/**
 * Deny app-token Caddy requests unless an earlier scoped app grant route
 * explicitly matched the caller, target host, and path.
 */
export async function ensureScopedAppGrantDenyRoute(): Promise<void> {
  const cfg = await getConfig();
  if (!cfg?.apps?.http?.servers) return;

  let modified = false;
  for (const server of routeServers(cfg)) {
    // Compared without key order: Caddy answers with its own, so a plain comparison wrote at every start.
    const before = canonicalJSON(server.routes || []);
    server.routes = upsertScopedAppGrantDenyRoute((server.routes || []).map(withScopedGrantHeaderStrip));
    if (canonicalJSON(server.routes) !== before) modified = true;
  }

  if (modified) {
    await setConfig(cfg);
  }
}

/** The requests a scoped grant route takes: the target's host, the approved paths and methods, the caller's token. */
function scopedAppGrantMatch(route: ScopedAppGrantRoute): Record<string, unknown> {
  return {
    host: [route.hostname],
    path: route.paths,
    method: route.methods?.length ? route.methods : ['GET'],
    ...(route.appToken ? { header: { 'X-Youeye-App-Token': [route.appToken] } } : {}),
  };
}

/** The live grant route `id` (one small read by its id, never the whole configuration), or null when there is none. */
export async function readScopedAppGrantRoute(id: string): Promise<CaddyRoute | null> {
  try {
    return await caddyRequest<CaddyRoute>('GET', `/id/${encodeURIComponent(id)}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Caddy API error: 404')) return null;
    throw error;
  }
}

/** Whether the live grant route takes the same requests to the same address as `route` would. */
export function scopedAppGrantRouteMatches(live: CaddyRoute | null, route: ScopedAppGrantRoute): boolean {
  if (!live) return false;
  const proxy = live.handle?.find((handler) => handler?.handler === 'reverse_proxy') as ReverseProxyHandler | undefined;
  return canonicalJSON(live.match ?? []) === canonicalJSON([scopedAppGrantMatch(route)])
    && canonicalJSON((proxy?.upstreams ?? []).map((upstream) => upstream.dial)) === canonicalJSON([route.upstreamDial]);
}

/**
 * Add a narrow app-to-app Caddy grant route.
 *
 * This intentionally bypasses browser forward-auth only for traffic that:
 * - targets the approved app hostname,
 * - matches the approved path list,
 * - uses an approved HTTP method,
 * - presents the approved app token header.
 */
export async function addScopedAppGrantRoute(route: ScopedAppGrantRoute): Promise<void> {
  const cfg = await getConfig();
  if (!cfg?.apps?.http?.servers || Object.keys(cfg.apps.http.servers).length === 0) {
    throw new Error('Caddy has no HTTP server for the scoped app grant');
  }

  const server = mainServer(cfg);
  server.routes = server.routes || [];

  server.routes = server.routes.filter((candidate) => candidate['@id'] !== route.id);

  const grantRoute: CaddyRoute = {
    '@id': route.id,
    match: [scopedAppGrantMatch(route)],
    handle: [{
      handler: 'reverse_proxy',
      upstreams: [{ dial: route.upstreamDial }],
      // The calling app's token is only the match key: the target app must never receive the caller's credential,
      // nor service-auth headers the caller made up.
      headers: { request: { delete: [...SCOPED_APP_GRANT_DELETED_HEADERS] } },
    }],
    terminal: true,
  };

  server.routes.unshift(grantRoute);
  server.routes = upsertScopedAppGrantDenyRoute(server.routes);

  await setConfig(cfg);
  const readBack = await getConfig();
  const persisted = Object.values(readBack.apps?.http?.servers ?? {}).some((server) =>
    (server.routes ?? []).some((candidate) => candidate['@id'] === route.id));
  if (!persisted) throw new Error('Scoped app grant did not read back after creation');
}

export async function removeScopedAppGrantRoute(id: string): Promise<void> {
  const cfg = await getConfig();
  if (!cfg?.apps?.http?.servers) return;

  let modified = false;
  for (const server of routeServers(cfg)) {
    const before = server.routes?.length ?? 0;
    server.routes = (server.routes || []).filter((candidate) => candidate['@id'] !== id);
    if ((server.routes?.length ?? 0) !== before) modified = true;
  }

  if (modified) {
    await setConfig(cfg);
  }
  const readBack = await getConfig();
  const remains = Object.values(readBack.apps?.http?.servers ?? {}).some((server) =>
    (server.routes ?? []).some((candidate) => candidate['@id'] === id));
  if (remains) throw new Error('Scoped app grant remains after removal');
}
