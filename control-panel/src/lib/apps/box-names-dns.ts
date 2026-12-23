/**
 * The box's own names in DNS: Pi-hole answers the household (`address=/<domain>/<ip>`, a wildcard for the domain and
 * every name under it; the identity host on its own line when it lies outside the domain), and every app bridge
 * answers its app with the same addresses, the identity host whole (`appBoxNamesDnsConfig`). Every writer of these Pi-hole lines goes through
 * `writeBoxNamesDns`, so the bridges follow a new domain or a new address at once; the health pass writes the same
 * bridge lines from Pi-hole's (`readBoxNameAddresses`), so the two never disagree.
 *
 * Pi-hole also has a host record for each name the box serves under its domain (the identity host, the Control Panel,
 * Pi-hole's page, a dashboard on its own name, each installed app's web addresses; `syncBoxHostRecords`), so it answers their AAAA with no data instead of the upstream NXDOMAIN
 * that makes musl-based programs on the network give up on the name. Kept by a domain or address change, an install,
 * a removal, and the health pass.
 */
import { settingsService } from '@/lib/settings';
import { getIdentityIssuerOrigin } from '@/lib/identity/config';
import { writeBoxNamesToAppBridges, type BoxName } from '@/lib/incus/app-network';
import { getNameAddresses, setBoxHostRecords, setDomainDNS, setIdentityHostDNS } from './pihole-api';

function normalizeDomain(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\.+$/, '') : '';
}

/** Whether `host` is `domain` or a name under it (answered by the domain's wildcard line). */
export function isUnderDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * The box's names for the app bridges, at the address Pi-hole gives each (`address=` lines): `domain` (its wildcard),
 * and the identity issuer's host, answered whole by the bridge (`local`, app-network.ts `appBoxNamesDnsConfig`), at
 * its own line's address when it lies outside the domain, else the domain's. A name without a line is left out.
 */
async function bridgeNamesOf(domain: string): Promise<BoxName[]> {
  const issuer = await getIdentityIssuerOrigin().catch(() => null);
  const host = issuer ? new URL(issuer).hostname.toLowerCase() : '';
  const outside = host && !isUnderDomain(host, domain) ? host : '';
  const addresses = new Map((await getNameAddresses(outside ? [domain, outside] : [domain])).map(({ name, ip }) => [name, ip]));
  const names: BoxName[] = [];
  const domainIp = addresses.get(domain);
  if (domainIp) names.push({ name: domain, ip: domainIp });
  const hostIp = outside ? addresses.get(outside) : domainIp;
  if (host && host !== domain && hostIp) names.push({ name: host, ip: hostIp, local: true });
  return names;
}

/**
 * The box's names with the address Pi-hole gives each (`bridgeNamesOf`): none before setup gave the box a domain;
 * null when Pi-hole (or the settings) can't be read, so a bridge is left as it is.
 */
export async function readBoxNameAddresses(): Promise<BoxName[] | null> {
  try {
    const domain = normalizeDomain((await settingsService.getRaw()).domain);
    if (!domain) return [];
    return await bridgeNamesOf(domain);
  } catch {
    return null;
  }
}

/**
 * Point the box's names at `ip` in Pi-hole and on every app bridge: the domain's wildcard line (`oldDomain`'s goes),
 * `identityHost`'s own line when it lies outside the domain (a rename can leave the issuer under an older one), and
 * the host records of the names. A failure of the wildcard or identity line throws, as `setDomainDNS` does. A bridge
 * that fails is left for the health pass, and so are host records that can't be worked out (`hostRecordsAfterChange`).
 */
export async function writeBoxNamesDns(domain: string, ip: string, options: { oldDomain?: string; identityHost?: string | null } = {}): Promise<void> {
  await setDomainDNS(domain, ip, options.oldDomain);
  const identityHost = options.identityHost?.toLowerCase();
  if (identityHost && !isUnderDomain(identityHost, normalizeDomain(domain))) await setIdentityHostDNS(identityHost, ip);
  await syncBoxNamesToAppBridges(normalizeDomain(domain));
  await hostRecordsAfterChange();
}

/**
 * The host records after a domain or address change. Pi-hole answers a host record before the wildcard line, so
 * records that can't be worked out (an install record unreadable) are removed instead of failing the change (a
 * restore or setup goes on): the box's names then answer from the wildcard at the new address, and only their AAAA
 * miss the records until the health pass, told to run at its next turn, writes them. Throws only when Pi-hole refuses
 * even that removal, as it does for a wildcard line it refuses: records at the old address must not stay unnoticed.
 * In the host records' queue, so a health pass that read the old addresses has written before this runs.
 */
async function hostRecordsAfterChange(): Promise<void> {
  await withHostRecords(async () => {
    try {
      await syncHostRecordsNow();
      return;
    } catch (error) {
      console.warn(`[dns] Pi-hole's host records were not written after the name change; the health pass does it: ${error instanceof Error ? error.message : String(error)}`);
    }
    hostRecordsPass.checkedAt = 0;
    await setBoxHostRecords([]);
  });
}

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Pi-hole's host records for the box's names (pihole-api.ts `setBoxHostRecords`): the identity host and each installed
 * app's web addresses (`appHosts`: its own and its routes'), the Control Panel's, Pi-hole's page's and a dashboard on
 * its own name (`platformHosts`), at the address Pi-hole's own `address=` line gives it
 * (none without one). Never the domain itself: a host record answers every other type of its name locally (empty),
 * and the domain may be a zone of the owner's whose NS (the certificate's DNS check walks up to it), MX and TXT must
 * still come from its name servers. Replaces only the records YouEye previously marked as its own. Returns whether
 * Pi-hole was written; throws when it can't be read or written.
 * One at a time (`withHostRecords`).
 */
export async function syncBoxHostRecords(): Promise<boolean> {
  return withHostRecords(syncHostRecordsNow);
}

/**
 * The box's own pages under its domain, as setup routes them (setup/run/route.ts, full-restore.ts): the Control Panel
 * (`subdomains.control`, `control` by default), Pi-hole's page (`subdomains.dns`, `dns`), and the dashboard when it has
 * a name of its own (`subdomains.ui`; without one it is the domain itself, which never gets a record), and Drive's
 * pages.
 */
function platformHosts(subdomains: unknown, domain: string): string[] {
  const subs = subdomains && typeof subdomains === 'object' ? subdomains as Record<string, unknown> : {};
  const label = (key: string, fallback: string) => {
    const value = subs[key];
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  };
  const ui = label('ui', '');
  // Drive's pages (`drive.<domain>`, lib/drive/web.ts) are the box's own too.
  return [`${label('control', 'control')}.${domain}`, `${label('dns', 'dns')}.${domain}`, ...(ui ? [`${ui}.${domain}`] : []),
    `drive.${domain}`];
}

async function syncHostRecordsNow(): Promise<boolean> {
  const raw = await settingsService.getRaw();
  const domain = normalizeDomain(raw.domain);
  if (!domain) return false;
  const issuer = await getIdentityIssuerOrigin().catch(() => null);
  const identityHost = issuer ? new URL(issuer).hostname.toLowerCase() : '';
  const outside = identityHost && !isUnderDomain(identityHost, domain) ? identityHost : '';
  const addresses = new Map((await getNameAddresses(outside ? [domain, outside] : [domain])).map(({ name, ip }) => [name, ip]));
  const [{ listInstalledApps }, { appHosts }] = await Promise.all([import('@/lib/market/metadata'), import('@/lib/market/app-routes')]);
  const apps = (await listInstalledApps()).flatMap((meta) => appHosts(meta, domain));
  const hosts = [...platformHosts(raw.subdomains, domain), ...apps].map((host) => host.toLowerCase()).filter((host) => DNS_NAME.test(host));
  const records: BoxName[] = [];
  for (const name of new Set([...(identityHost ? [identityHost] : []), ...hosts])) {
    if (name === domain) continue;
    const ip = addresses.get(name === outside ? outside : domain);
    if (ip) records.push({ name, ip });
  }
  return setBoxHostRecords(records);
}

/** `syncBoxHostRecords` after a change (`what`, for the log): a failure is logged, the health pass tries again. */
export async function refreshBoxHostRecords(what: string): Promise<void> {
  try {
    await syncBoxHostRecords();
  } catch (error) {
    console.warn(`[dns] Pi-hole's host records were not updated after ${what}; the health pass does it: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** How often the health pass compares Pi-hole's host records with the box's names (a read; a write only on change). */
const HOST_RECORDS_PASS_MS = 5 * 60_000;
// On globalThis: Next.js loads this module more than once, and a name change must reach the health pass's copy. `tail`:
// the host records are worked out and written one at a time, so a write from addresses read before a name change
// never lands after that change's own.
const hostRecordsPassKey = Symbol.for('youeye.box-host-records-pass');
const hostRecordsPass = (globalThis as typeof globalThis & { [hostRecordsPassKey]?: { checkedAt: number; tail: Promise<unknown> } })[
  hostRecordsPassKey] ??= { checkedAt: 0, tail: Promise.resolve() };

function withHostRecords<T>(work: () => Promise<T>): Promise<T> {
  const run = hostRecordsPass.tail.then(work, work);
  hostRecordsPass.tail = run.catch(() => undefined);
  return run;
}

/** The health pass: `syncBoxHostRecords` at most every five minutes. Throws as it does; the next pass tries again. */
export async function reconcileBoxHostRecords(now = Date.now()): Promise<boolean> {
  return withHostRecords(async () => {
    if (now - hostRecordsPass.checkedAt < HOST_RECORDS_PASS_MS) return false;
    const written = await syncHostRecordsNow();
    hostRecordsPass.checkedAt = now;
    return written;
  });
}

/** The bridges get the names as Pi-hole has them now: the lines just written, never a value of the caller's. */
async function syncBoxNamesToAppBridges(domain: string): Promise<void> {
  try {
    const { failed } = await writeBoxNamesToAppBridges(await bridgeNamesOf(domain));
    if (failed.length) console.warn(`[dns] The box's names are not on the networks of ${failed.join(', ')} yet; the health pass adds them`);
  } catch (error) {
    console.warn(`[dns] The box's names could not be written to the app networks; the health pass adds them: ${error instanceof Error ? error.message : String(error)}`);
  }
}
