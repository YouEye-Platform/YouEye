/**
 * Pi-Hole FTL v6 API Client
 *
 * Handles session-based authentication and API requests for Pi-Hole FTL v6+.
 * The new FTL API uses:
 * - POST /api/auth with JSON {"password": "xxx"} to get a session ID (SID)
 * - Send X-FTL-SID on authenticated requests and sign out when idle
 *
 * API endpoints:
 * - /api/stats/summary - Dashboard stats
 * - /api/queries - Query log
 * - /api/domains - Domain lists (whitelist/blacklist)
 * - /api/dns/blocking - Enable/disable blocking
 * - /api/config/dns/hosts - Custom DNS records
 * - /api/config/dns/cnameRecords - CNAME records
 */

import { getContainerIP } from '@/lib/incus/container-ip';
import { waitForIncusOperation } from '@/lib/incus/operations';
import { getPiholePassword } from '@/lib/apps/secrets';
import { PIHOLE_MANIFEST } from '@/lib/apps/manifest';

const CONTAINER_NAME = PIHOLE_MANIFEST.containerName;

interface PiholeSession {
  sid: string;
  csrf: string;
}

// Instrumentation and route bundles share one login. Pi-hole keeps sessions
// for half an hour, even through a restart. A series of Control Panel restarts
// would otherwise exhaust its 16 seats and block the next install's DNS check.
type Login = {
  session?: PiholeSession;
  pending?: Promise<PiholeSession>;
  idle?: ReturnType<typeof setTimeout>;
  users: number;
};
const loginKey = Symbol.for('youeye.pihole.login');
const shared = globalThis as typeof globalThis & { [loginKey]?: Login };
const login: Login = shared[loginKey] ??= { users: 0 };

/**
 * Get Pi-Hole container IP
 */
async function getPiholeIP(): Promise<string> {
  const ip = await getContainerIP(CONTAINER_NAME);
  if (!ip) {
    throw new Error('Pi-Hole container not running');
  }
  return ip;
}

/**
 * Authenticate with Pi-Hole and get session
 *
 * If the stored password is rejected, the Pi-Hole password may have been
 * changed out-of-band (e.g. via pihole CLI).  In that case we re-read the
 * password from Spine and re-sync Pi-Hole, then retry once.
 */
async function authenticate(retried = false): Promise<PiholeSession> {
  const ip = await getPiholeIP();
  const password = await getPiholePassword();

  const response = await fetch(`http://${ip}:80/api/auth`, {
    signal: AbortSignal.timeout(10_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ password }),
  });

  // Pi-Hole FTL v6 returns HTTP 401 on a wrong password.
  // Older v5 returned 200 with `session.valid:false`. Treat both as
  // "password rejected" and trigger the same recovery path so the
  // self-healing `pihole setpassword` resync works on FTL v6.
  let data: { session?: { valid?: boolean; sid?: string; csrf?: string; validity?: number; message?: string } } = {};
  if (response.ok) {
    data = await response.json();
  }
  const passwordRejected =
    response.status === 401 || (response.ok && !data.session?.valid);

  if (passwordRejected) {
    if (!retried) {
      console.warn('[PiHole] Password rejected, attempting re-sync from Spine...');
      try {
        await resyncPiholePassword(ip, password);
        return authenticate(true);
      } catch (syncErr) {
        console.error('[PiHole] Password re-sync failed:', syncErr);
      }
    }
    throw new Error(
      data.session?.message || `Authentication failed: ${response.status}`
    );
  }

  if (response.status === 429) {
    await response.body?.cancel();
    throw Object.assign(new Error('Pi-hole is busy'), { name: 'PiholeBusyError' });
  }
  if (!response.ok) {
    throw new Error(`Authentication failed: ${response.status}`);
  }

  // At this point response was OK and session.valid was true, so the
  // session fields are guaranteed present.
  const session = data.session!;
  return {
    sid: session.sid as string,
    csrf: session.csrf as string,
  };
}

/**
 * Re-sync Pi-Hole password by calling `pihole setpassword` via Incus exec.
 * This handles the case where Pi-Hole's password hash gets out of sync
 * with the password stored in Spine (e.g. after a Pi-Hole update or restore).
 */
async function resyncPiholePassword(ip: string, password: string): Promise<void> {
  const { incusRequest: incReq } = await import('@/lib/incus/server');

  // FTL v6 locks out `pihole setpassword` when FTLCONF_webserver_api_password
  // is set as a container env var (exits code 5). Check for and remove the
  // env var override before attempting setpassword.
  const containerResp = await incReq<{ config?: Record<string, string> }>(
    'GET',
    `/1.0/instances/${CONTAINER_NAME}`
  );
  const cfg = containerResp.metadata?.config ?? {};
  const hasEnvOverride = !!cfg['environment.FTLCONF_webserver_api_password'];
  if (hasEnvOverride) {
    console.log('[PiHole] Removing FTLCONF_webserver_api_password env var override (blocks pihole setpassword)');
    const patched = await incReq('PATCH', `/1.0/instances/${CONTAINER_NAME}`, {
      config: { 'environment.FTLCONF_webserver_api_password': '' },
    });
    await waitForIncusOperation(patched, 60, 'Removing the Pi-hole password override');
    // Restart so FTL stops reading the env var; done once Incus has started it again.
    const restarted = await incReq('PUT', `/1.0/instances/${CONTAINER_NAME}/state`, {
      action: 'restart', timeout: 30, force: false,
    });
    await waitForIncusOperation(restarted, 90, 'Restarting Pi-hole');
  }

  // The password goes in the environment, never in the command line (which any process in the container can read).
  // Pi-hole may still be starting right after its restart: a refusal is tried again twice.
  const { execShell } = await import('@/lib/incus/server');
  let result = { exitCode: -1, stdout: '', stderr: '' };
  for (let attempt = 1; attempt <= 3; attempt++) {
    result = await execShell(CONTAINER_NAME, 'pihole setpassword "$YOUEYE_PIHOLE_PASSWORD"', {
      environment: { YOUEYE_PIHOLE_PASSWORD: password },
      timeout: 30_000,
    });
    if (result.exitCode === 0) break;
    if (attempt < 3) await new Promise((r) => setTimeout(r, 2000));
  }
  if (result.exitCode !== 0) {
    throw new Error(`pihole setpassword failed (exit ${result.exitCode}): ${result.stderr.trim().slice(-300)}`);
  }

  // After `pihole setpassword` finishes, FTL has a brief window (~400-500ms
  // measured on FTL v6) where it has invalidated the old password hash but
  // hasn't loaded the new one yet — auth requests during this window return
  // HTTP 401. Wait long enough that subsequent auth attempts see the new
  // password. Without this sleep, the immediate retry inside `authenticate()`
  // (and any external `withRetry` wrapper with a zero first delay) gets a
  // spurious 401 and the recovery path fails on its first attempt.
  await new Promise((r) => setTimeout(r, 2000));

  console.log('[PiHole] Password re-synced via pihole setpassword');
}

function getSession(): Promise<PiholeSession> {
  if (login.session) return Promise.resolve(login.session);
  return login.pending ??= authenticate().then(session => login.session = session)
    .finally(() => { login.pending = undefined; });
}

async function signOut(ip: string, session: PiholeSession) {
  try {
    const response = await fetch(`http://${ip}:80/api/auth`, {
      method: 'DELETE', signal: AbortSignal.timeout(3000), redirect: 'error',
      headers: { 'X-FTL-SID': session.sid, 'X-FTL-CSRF': session.csrf },
    });
    await response.body?.cancel();
    if (!response.ok && response.status !== 401) console.warn('[PiHole] Could not release the API session');
  } catch {
    // The server may be restarting. Its session will expire on its own.
    console.warn('[PiHole] Could not release the API session');
  }
}

export async function piholeRequest<T = unknown>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const ip = await getPiholeIP();
  if (login.idle) clearTimeout(login.idle);
  login.users++;
  try {
    return await sendRequest<T>(ip, endpoint, options, true);
  } finally {
    if (--login.users === 0 && login.session) {
      const session = login.session;
      // Reuse the login across a burst of reads and writes. Detach before
      // sending DELETE so a concurrent caller never gets a closing session.
      login.idle = setTimeout(() => {
        if (login.users || login.session !== session) return;
        login.session = undefined;
        void signOut(ip, session);
      }, 1000);
      login.idle?.unref();
    }
  }
}

async function sendRequest<T>(ip: string, endpoint: string, options: RequestInit, retry: boolean): Promise<T> {
  const session = await getSession();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers as Record<string, string>),
    'X-FTL-SID': session.sid,
  };

  // Add CSRF token for POST/PUT/DELETE
  if (
    options.method &&
    ['POST', 'PUT', 'DELETE', 'PATCH'].includes(options.method.toUpperCase())
  ) {
    headers['X-FTL-CSRF'] = session.csrf;
    if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
  }

  const response = await fetch(`http://${ip}:80${endpoint}`, {
    ...options, redirect: 'error',
    headers,
  });

  if (!response.ok) {
    // If unauthorized, clear session and retry once
    if (response.status === 401) {
      if (login.session === session) login.session = undefined;
      if (retry) {
        await response.body?.cancel();
        return sendRequest<T>(ip, endpoint, options, false);
      }
    }

    const errorData = await response.json().catch(() => ({}));
    throw new Error(
      errorData.error?.message || `API request failed: ${response.status}`
    );
  }

  return response.json();
}

/**
 * Pi-hole's core version from its API (`/api/info/version`), within `timeoutMs`: also the health check's proof that
 * the API answers a signed-in request. Throws when it does not.
 */
export async function getPiholeVersion(timeoutMs = 5_000): Promise<string> {
  const answer = await piholeRequest<{ version?: { core?: { local?: { version?: string } } } }>(
    '/api/info/version', { signal: AbortSignal.timeout(timeoutMs) });
  return (answer.version?.core?.local?.version ?? '').replace(/^v/, '');
}

/**
 * Get Pi-Hole stats summary
 *
 * Pi-Hole FTL v6 serves blocking status at /api/dns/blocking (not in /api/stats/summary),
 * so we fetch both endpoints in parallel.
 */
export async function getStats(): Promise<{
  domainsBlocked: number;
  queriesToday: number;
  adsBlockedToday: number;
  adsPercentage: number;
  status: string;
}> {
  const [summaryData, blockingData] = await Promise.all([
    piholeRequest<{
      queries: { total: number; blocked: number; percent_blocked: number };
      gravity: { domains_being_blocked: number };
    }>('/api/stats/summary'),
    piholeRequest<{
      blocking: string;
    }>('/api/dns/blocking').catch(() => ({ blocking: 'unknown' })),
  ]);

  return {
    domainsBlocked: summaryData.gravity?.domains_being_blocked || 0,
    queriesToday: summaryData.queries?.total || 0,
    adsBlockedToday: summaryData.queries?.blocked || 0,
    adsPercentage: summaryData.queries?.percent_blocked || 0,
    status: blockingData.blocking || 'unknown',
  };
}

/**
 * Get query log
 */
export async function getQueryLog(
  limit: number = 100
): Promise<
  Array<{
    id: number;
    timestamp: number;
    type: string;
    domain: string;
    client: string;
    status: string;
    replyTime?: number;
  }>
> {
  const data = await piholeRequest<{
    queries: Array<{
      id: number;
      time: number;
      type: string;
      domain: string;
      client: { ip: string };
      status: string;
      reply: { time: number };
    }>;
  }>(`/api/queries?length=${limit}`);

  return (data.queries || []).map((q) => ({
    id: q.id,
    timestamp: q.time,
    type: q.type,
    domain: q.domain,
    client: q.client?.ip || 'unknown',
    status: q.status,
    replyTime: q.reply?.time,
  }));
}

/**
 * Get custom DNS records
 */
export async function getDNSRecords(): Promise<
  Array<{
    ip: string;
    domain: string;
  }>
> {
  const data = await piholeRequest<{
    config: {
      dns: {
        hosts: string[];
      };
    };
  }>('/api/config/dns');

  // hosts format: "IP domain"
  return (data.config?.dns?.hosts || []).map((entry) => {
    const [ip, domain] = entry.split(' ');
    return { ip: ip || '', domain: domain || '' };
  });
}

/**
 * Add custom DNS record
 */
export async function addDNSRecord(ip: string, domain: string): Promise<void> {
  // First get existing hosts
  const current = await piholeRequest<{
    config: { dns: { hosts: string[] } };
  }>('/api/config/dns');

  const hosts = [...(current.config?.dns?.hosts || []), `${ip} ${domain}`];

  await piholeRequest('/api/config/dns', {
    method: 'PATCH',
    body: JSON.stringify({
      config: {
        dns: {
          hosts,
        },
      },
    }),
  });
}

/**
 * Remove custom DNS record
 */
export async function removeDNSRecord(
  ip: string,
  domain: string
): Promise<void> {
  const current = await piholeRequest<{
    config: { dns: { hosts: string[] } };
  }>('/api/config/dns');

  const hosts = (current.config?.dns?.hosts || []).filter(
    (entry) => entry !== `${ip} ${domain}`
  );

  await piholeRequest('/api/config/dns', {
    method: 'PATCH',
    body: JSON.stringify({
      config: {
        dns: {
          hosts,
        },
      },
    }),
  });
}

/**
 * Get CNAME records
 */
export async function getCNAMERecords(): Promise<
  Array<{
    domain: string;
    target: string;
  }>
> {
  const data = await piholeRequest<{
    config: {
      dns: {
        cnameRecords: string[];
      };
    };
  }>('/api/config/dns');

  // cnameRecords format: "domain,target"
  return (data.config?.dns?.cnameRecords || []).map((entry) => {
    const [domain, target] = entry.split(',');
    return { domain: domain || '', target: target || '' };
  });
}

/**
 * Add CNAME record
 */
export async function addCNAMERecord(
  domain: string,
  target: string
): Promise<void> {
  const current = await piholeRequest<{
    config: { dns: { cnameRecords: string[] } };
  }>('/api/config/dns');

  const cnameRecords = [
    ...(current.config?.dns?.cnameRecords || []),
    `${domain},${target}`,
  ];

  await piholeRequest('/api/config/dns', {
    method: 'PATCH',
    body: JSON.stringify({
      config: {
        dns: {
          cnameRecords,
        },
      },
    }),
  });
}

/**
 * Remove CNAME record
 */
export async function removeCNAMERecord(
  domain: string,
  target: string
): Promise<void> {
  const current = await piholeRequest<{
    config: { dns: { cnameRecords: string[] } };
  }>('/api/config/dns');

  const cnameRecords = (current.config?.dns?.cnameRecords || []).filter(
    (entry) => entry !== `${domain},${target}`
  );

  await piholeRequest('/api/config/dns', {
    method: 'PATCH',
    body: JSON.stringify({
      config: {
        dns: {
          cnameRecords,
        },
      },
    }),
  });
}

/**
 * Enable/disable blocking
 * @param enabled - true to enable blocking, false to disable
 * @param timer - optional duration in seconds to disable (only for disable)
 */
export async function setBlocking(enabled: boolean, timer?: number): Promise<void> {
  const body: { blocking: boolean; timer?: number } = { blocking: enabled };
  if (!enabled && timer && timer > 0) {
    body.timer = timer;
  }
  
  await piholeRequest('/api/dns/blocking', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Get domain lists (whitelist/blacklist)
 */
export async function getDomainLists(): Promise<{
  whitelist: string[];
  blacklist: string[];
}> {
  const [whiteData, blackData] = await Promise.all([
    piholeRequest<{ domains: Array<{ domain: string }> }>(
      '/api/domains/allow/exact'
    ),
    piholeRequest<{ domains: Array<{ domain: string }> }>(
      '/api/domains/deny/exact'
    ),
  ]);

  return {
    whitelist: (whiteData.domains || []).map((d) => d.domain),
    blacklist: (blackData.domains || []).map((d) => d.domain),
  };
}

// ─── Wildcard DNS via dnsmasq address= directives ────────────────────────────

/**
 * Get current custom dnsmasq lines from Pi-Hole config
 */
async function getDnsmasqLines(): Promise<string[]> {
  const data = await piholeRequest<{
    config: { misc: { dnsmasq_lines: string[] } };
  }>('/api/config/misc');
  return data.config?.misc?.dnsmasq_lines || [];
}

const IPV4_ADDRESS = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * The address Pi-hole gives each of `names` (YouEye's `address=/<name>/<ip>` line for it), in the order asked; a name
 * without such a line is left out. App bridges answer the box's names with the same address (`box-names-dns.ts`).
 * Throws when Pi-hole can't be read.
 */
export async function getNameAddresses(names: readonly string[]): Promise<Array<{ name: string; ip: string }>> {
  const lines = await getDnsmasqLines();
  const found: Array<{ name: string; ip: string }> = [];
  for (const name of new Set(names)) {
    const prefix = `address=/${name.toLowerCase()}/`;
    const line = lines.find((candidate) => candidate.toLowerCase().startsWith(prefix));
    const ip = line?.slice(prefix.length);
    // Only a well-formed IPv4 address: a bad line is left out rather than written to every app bridge (whose writer
    // refuses it, and would stop the network pass of every app).
    if (ip && IPV4_ADDRESS.test(ip)) found.push({ name, ip });
  }
  return found;
}

/**
 * One read and write of the dnsmasq lines at a time: the Control Panel is their only writer, and two changes at once
 * (a domain change while the health pass writes the host records) would otherwise drop one of them. One queue per
 * process, on `globalThis`: Next.js loads this module more than once (instrumentation, where the health pass runs,
 * and each route bundle, where a domain or address change runs), and two module-local queues would not wait for
 * each other.
 */
const dnsmasqLinesKey = Symbol.for('youeye.pihole-dnsmasq-lines');
const dnsmasqLinesGlobal = globalThis as typeof globalThis & { [dnsmasqLinesKey]?: { tail: Promise<unknown> } };
const dnsmasqLinesQueue = dnsmasqLinesGlobal[dnsmasqLinesKey] ??= { tail: Promise.resolve() };

function withDnsmasqLines<T>(work: () => Promise<T>): Promise<T> {
  const run = dnsmasqLinesQueue.tail.then(work, work);
  dnsmasqLinesQueue.tail = run.catch(() => undefined);
  return run;
}

/** How long FTL may take to load a `pihole-FTL --config` change before the write counts as failed. */
const DNSMASQ_LINES_APPLY_MS = 15_000;

/**
 * Set custom dnsmasq lines in Pi-Hole config.
 *
 * Pi-hole refuses `misc.dnsmasq_lines` through its API from FTL 6.7.1 on (image 2026.09.0): it is written with
 * `pihole-FTL --config` inside the container, which every FTL v6 accepts. The running FTL sees the changed
 * `pihole.toml`, loads it and restarts its resolver; the write counts once the API shows the new lines.
 */
async function setDnsmasqLines(lines: string[]): Promise<void> {
  const { execCommand } = await import('@/lib/incus/server');
  const result = await execCommand(CONTAINER_NAME,
    ['pihole-FTL', '--config', 'misc.dnsmasq_lines', JSON.stringify(lines)], { timeout: 30_000 });
  if (result.exitCode !== 0) {
    const reason = `${result.stderr || ''}\n${result.stdout || ''}`.trim().split('\n').slice(-3).join(' ');
    throw new Error(`Pi-hole did not take the DNS lines (pihole-FTL --config exited ${result.exitCode}${reason ? `: ${reason}` : ''})`);
  }
  const want = JSON.stringify(lines);
  const deadline = Date.now() + DNSMASQ_LINES_APPLY_MS;
  for (;;) {
    const now = await getDnsmasqLines().catch(() => null);
    if (now && JSON.stringify(now) === want) return;
    if (Date.now() >= deadline) throw new Error('Pi-hole wrote the DNS lines but has not loaded them');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

/**
 * Set wildcard DNS for a domain pointing to the server's LAN IP.
 * Uses dnsmasq `address=/domain/IP` which resolves the domain AND all subdomains.
 * Automatically removes previous entries for the old domain if provided.
 */
export async function setDomainDNS(
  domain: string,
  serverIP: string,
  oldDomain?: string
): Promise<void> {
  return withDnsmasqLines(async () => {
    const lines = await getDnsmasqLines();

    // Domains to clean up
    const domainsToRemove = new Set([domain]);
    if (oldDomain && oldDomain !== domain) {
      domainsToRemove.add(oldDomain);
    }

    // Filter out old YouEye address= entries for these domains
    const filtered = lines.filter((line) => {
      for (const d of domainsToRemove) {
        if (line.startsWith(`address=/${d}/`)) {
          return false;
        }
      }
      return true;
    });

    // Add new entry: address=/domain.com/IP resolves domain.com AND *.domain.com
    filtered.push(`address=/${domain}/${serverIP}`);

    await setDnsmasqLines(filtered);
  });
}

/** Keep the portable OIDC authority pointed at this appliance after a site rename or restore. */
export async function setIdentityHostDNS(hostname: string, serverIP: string): Promise<void> {
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname)) throw new Error('Invalid identity hostname');
  return withDnsmasqLines(async () => {
    const lines = await getDnsmasqLines();
    const entry = `address=/${hostname}/${serverIP}`;
    const filtered = lines.filter(line => !line.startsWith(`address=/${hostname}/`));
    filtered.push(entry);
    if (filtered.join('\n') !== lines.join('\n')) await setDnsmasqLines(filtered);
  });
}

const BOX_HOST_RECORD_MARK = ' # YouEye box host record';
const BOX_HOST_RECORD = /^host-record=[a-z0-9.-]+,[0-9.]+ # YouEye box host record$/;

/**
 * Pi-hole's `host-record=<name>,<ip>` lines for the box's own names (box-names-dns.ts `syncBoxHostRecords`). With
 * only the wildcard `address=` line, Pi-hole sends a name's AAAA question upstream, whose NXDOMAIN makes musl-based
 * programs (Alpine images) give up on the name; with a host record it answers no data (NOERROR) itself. A, every other
 * name and `_acme-challenge.*` are answered as before; other types of these exact names (TXT, MX, NS) are answered
 * empty, so a zone's own name never gets one.
 *
 * The comment marks lines YouEye owns across restarts, renames and restores. Owner records (including aliases) take
 * precedence. Written only when the managed set changes (each write reloads Pi-hole's DNS).
 */
export async function setBoxHostRecords(records: ReadonlyArray<{ name: string; ip: string }>): Promise<boolean> {
  const normalized = records.map(({ name, ip }) => {
    const host = name.toLowerCase();
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) || !IPV4_ADDRESS.test(ip)) {
      throw new Error(`Invalid host record for Pi-hole: ${name}`);
    }
    return { host, line: `host-record=${host},${ip}${BOX_HOST_RECORD_MARK}` };
  });
  return withDnsmasqLines(async () => {
    const lines = await getDnsmasqLines();
    const ours = (line: string) => BOX_HOST_RECORD.test(line);
    const other = lines.filter(line => !ours(line));
    const occupied = new Set(other.flatMap(line => {
      const record = /^\s*host-record\s*=\s*([^#]+)/.exec(line)?.[1];
      return record?.split(',').map(field => field.trim().toLowerCase().replace(/\.$/, '')) ?? [];
    }));
    const wanted = [...new Set(normalized.filter(({ host }) => !occupied.has(host)).map(({ line }) => line))].sort();
    const current = lines.filter(ours).sort();
    if (current.length === wanted.length && current.every((line, i) => line === wanted[i])) return false;
    await setDnsmasqLines([...other, ...wanted]);
    return true;
  });
}

/**
 * Remove all DNS address= entries for a domain
 */
export async function removeDomainDNS(domain: string): Promise<void> {
  return withDnsmasqLines(async () => {
    const lines = await getDnsmasqLines();
    const filtered = lines.filter(
      (line) => !line.startsWith(`address=/${domain}/`)
    );
    if (filtered.length !== lines.length) {
      await setDnsmasqLines(filtered);
    }
  });
}

// ─── Domain lists ────────────────────────────────────────────────────────────

/**
 * Add domain to list
 */
export async function addDomain(
  domain: string,
  list: 'whitelist' | 'blacklist'
): Promise<void> {
  const type = list === 'whitelist' ? 'allow' : 'deny';
  await piholeRequest(`/api/domains/${type}/exact`, {
    method: 'POST',
    body: JSON.stringify({ domain }),
  });
}

/**
 * Remove domain from list
 */
export async function removeDomain(
  domain: string,
  list: 'whitelist' | 'blacklist'
): Promise<void> {
  const type = list === 'whitelist' ? 'allow' : 'deny';
  await piholeRequest(`/api/domains/${type}/exact/${encodeURIComponent(domain)}`, {
    method: 'DELETE',
  });
}

// ─── Upstream DNS servers ───────────────────────────────────────────────────

/**
 * Get current upstream DNS servers
 */
export async function getUpstreamDNS(): Promise<string[]> {
  const data = await piholeRequest<{
    config: { dns: { upstreams: string[] } };
  }>('/api/config/dns');
  return data.config?.dns?.upstreams || [];
}

/**
 * Set upstream DNS servers (replaces the full list)
 */
export async function setUpstreamDNS(servers: string[]): Promise<string[]> {
  const data = await piholeRequest<{
    config: { dns: { upstreams: string[] } };
  }>('/api/config/dns', {
    method: 'PATCH',
    body: JSON.stringify({
      config: {
        dns: {
          upstreams: servers,
        },
      },
    }),
  });
  return data.config?.dns?.upstreams || [];
}
