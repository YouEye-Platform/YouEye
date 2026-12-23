import { createHash, randomBytes } from 'crypto';
import { chmod, mkdir } from 'fs/promises';
import { dirname, join } from 'path';
import {
  DASHBOARD_PORT, DRIVE_CLIENT_ID, DRIVE_CLIENT_SECRET_FILE, DRIVE_CLIENT_SECRET_PATH, DRIVE_HEADER_KEY_PATH, DRIVE_STATE_DIR,
  DRIVE_SUBDOMAIN,
} from './constants';
import { printableName, type DriveWebConfig } from './config';
import { readPrivateFile, writePrivateFile } from './client';

/**
 * Drive's own pages (`https://drive.<domain>`, served by youeye-drive): their place in Drive's config, and their client
 * at YouEye ID. The client's secret is kept in the Control Panel's own Drive folder (Drive can't write there) and
 * copied to Drive's folder, which is where Drive reads it.
 */

const SECRET_FILE = DRIVE_CLIENT_SECRET_PATH;
const SECRET = /^[a-f0-9]{64}$/;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const LANGUAGE = /^[a-z]{2}(-[A-Za-z0-9]{2,8})?$/;

/** The pages' address for a domain. */
export function driveWebOrigin(domain: string): string {
  return `https://${DRIVE_SUBDOMAIN}.${domain}`;
}

export function driveWebHost(domain: string): string {
  return `${DRIVE_SUBDOMAIN}.${domain}`;
}

/** True when an installed (or kept) app holds `drive.<domain>`: it keeps it, and Drive's pages are not served. */
export async function driveHostHeldByApp(domain: string): Promise<boolean> {
  const [{ listInstalledApps, listRetainedApps }, { appHosts }] = await Promise.all([
    import('@/lib/market/metadata'), import('@/lib/market/app-routes'),
  ]);
  const host = driveWebHost(domain).toLowerCase();
  const apps = [...await listInstalledApps(), ...await listRetainedApps()];
  return apps.some(app => appHosts(app, domain).some(name => name.toLowerCase() === host));
}

/** Drive's client secret, made once. */
export async function driveClientSecret(file = SECRET_FILE, registered?: string | null): Promise<string> {
  let kept: string | null = null;
  try {
    const secret = (await readPrivateFile(file)).trim();
    if (SECRET.test(secret)) kept = secret;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // YouEye ID's own record wins: an independent copy gives the client a new secret there, and the file copied from
  // the source box must never write the source's secret back.
  const secret = registered && SECRET.test(registered) ? registered : kept ?? randomBytes(32).toString('hex');
  if (secret === kept) return secret;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await chmod(dirname(file), 0o700);
  await writePrivateFile(file, `${secret}\n`);
  return secret;
}

/**
 * The key Drive's server shows the dashboard to read a person's header (`X-YouEye-App: drive`), made once and kept in
 * the Control Panel's own Drive folder; Drive gets it in its config, the dashboard only its SHA-256. It is never
 * renewed by a pass: a pass that can't reach the dashboard leaves both sides as they were.
 */
export async function driveHeaderKey(file = DRIVE_HEADER_KEY_PATH): Promise<string> {
  try {
    const key = (await readPrivateFile(file)).trim();
    if (SECRET.test(key)) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32).toString('hex');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await chmod(dirname(file), 0o700);
  await writePrivateFile(file, `${key}\n`);
  return key;
}

/** What the dashboard is told of the header key. */
export function headerKeySha256(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Where Drive's server reaches the dashboard (its static address on the box's network). */
export function dashboardInternalUrl(address: string | null): string | null {
  return address && /^\d{1,3}(\.\d{1,3}){3}$/.test(address) ? `http://${address}:${DASHBOARD_PORT}` : null;
}

/** The secret where Drive reads it, written when it is not that already. */
export async function writeDriveClientSecret(secret: string, dir = DRIVE_STATE_DIR): Promise<void> {
  const file = join(dir, DRIVE_CLIENT_SECRET_FILE);
  const before = await readPrivateFile(file).catch(() => null);
  if (before?.trim() === secret) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writePrivateFile(file, `${secret}\n`);
}

export interface DriveWebInputs {
  domain: string;
  /** The dashboard's address (`identityConfigFromSettings().dashboardUrl`). */
  dashboard: string;
  /** YouEye ID for the browser, and where Drive reaches it on the box's network. */
  identityUrl: string;
  identityInternalUrl: string;
  siteName?: string | null;
  language?: string | null;
  /** The dashboard on the box's network, and the key Drive's server shows it (both or neither reach the config). */
  dashboardInternalUrl?: string | null;
  headerKey?: string | null;
}

/** Drive's pages section of its config; null when the domain can't carry them. */
export function buildDriveWebConfig(input: DriveWebInputs): DriveWebConfig | null {
  const domain = input.domain.toLowerCase();
  if (!DOMAIN.test(domain) || domain.length > 200) return null;
  const siteName = printableName((input.siteName ?? '').normalize('NFC'), 64);
  const language = (input.language ?? '').trim();
  return {
    origin: driveWebOrigin(domain),
    domain,
    dashboard: input.dashboard,
    ...(siteName ? { site_name: siteName } : {}),
    identity_url: input.identityUrl,
    identity_internal_url: input.identityInternalUrl,
    client_id: DRIVE_CLIENT_ID,
    ...(LANGUAGE.test(language) ? { language } : {}),
    ...(input.dashboardInternalUrl && input.headerKey && SECRET.test(input.headerKey)
      && /^http:\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(input.dashboardInternalUrl)
      ? { dashboard_internal_url: input.dashboardInternalUrl, header_key: input.headerKey } : {}),
  };
}

/** The client Drive's pages sign in with, as YouEye ID should have it. */
export function driveClientRegistration(web: DriveWebConfig, secret: string) {
  return {
    clientId: DRIVE_CLIENT_ID,
    name: 'Drive',
    redirectUris: [`${web.origin}/auth/callback`],
    postLogoutRedirectUris: [web.dashboard],
    clientSecret: secret,
    scopes: ['openid', 'profile', 'email', 'groups'],
  };
}

function sameList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return !!a && a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
}

/**
 * Drive's pages for the box as it is now, with their client at YouEye ID made or brought up to date (its addresses
 * follow the domain) and its secret where Drive reads it. Null before the box has a domain and YouEye ID.
 */
export async function ensureDriveWeb(): Promise<DriveWebConfig | null> {
  const [{ settingsService }, { identityConfigFromSettings }, { identityInternalOrigin }, { getSystemStaticIP }] = await Promise.all([
    import('@/lib/settings/service'), import('@/lib/identity/config'), import('@/lib/identity/location'),
    import('@/lib/incus/static-ips'),
  ]);
  const raw = await settingsService.getRaw();
  if (typeof raw.domain !== 'string' || !raw.domain || !raw.subdomains?.identity) return null;
  const identity = identityConfigFromSettings(raw);
  const web = buildDriveWebConfig({
    domain: identity.domain,
    dashboard: identity.dashboardUrl,
    identityUrl: identity.externalUrl,
    identityInternalUrl: await identityInternalOrigin(),
    siteName: raw.site_name,
    language: typeof raw.language === 'string' ? raw.language : null,
    dashboardInternalUrl: dashboardInternalUrl(await getSystemStaticIP('youeye-ui')),
    headerKey: await driveHeaderKey(),
  });
  if (!web || await driveHostHeldByApp(web.domain)) return null;
  const { getClient } = await import('@/lib/identity/store');
  const current = await getClient(DRIVE_CLIENT_ID);
  const secret = await driveClientSecret(SECRET_FILE, current?.client_secret);
  const registration = driveClientRegistration(web, secret);
  if (!current || current.client_secret !== secret || !sameList(current.redirect_uris, registration.redirectUris)
    || !sameList(current.post_logout_redirect_uris, registration.postLogoutRedirectUris)
    || !sameList(current.scopes, registration.scopes) || current.name !== registration.name) {
    const { createOAuthClient } = await import('@/lib/identity/provider');
    await createOAuthClient(registration);
  }
  await writeDriveClientSecret(secret);
  return web;
}
