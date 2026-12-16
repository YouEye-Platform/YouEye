/**
 * Server Reconfiguration Engine
 *
 * Handles changing YouEye's domain (server URL), site name, and subdomains after
 * initial setup. Orchestrates updates across all systems: youeye.yaml, Caddy,
 * Pi-Hole, TLS certificates, YouEye ID, Control Panel SSO, UI SSO, and every
 * installed app (native and market, LXD and OCI).
 *
 * Key design decisions:
 * - The CP orchestrates everything except its own restart. After all changes are
 *   applied, it schedules a delayed restart via Spine (restartControl), so the SSE
 *   stream completes before the process dies.
 * - App propagation uses exact string replacement of the old domain in existing
 *   env files / container env config / rendered config files. A URL change keeps
 *   every subdomain and secret identical, so replacement is semantically exact,
 *   never rotates credentials, and works even when the Market catalog is
 *   unreachable. Manifest templates are only rendered for config files that do
 *   not exist yet (e.g. a manifest gained a configFile after the app was
 *   installed).
 * - TLS follows an explicit target: selfsigned (internal CA re-issues for the new
 *   name), provider (existing BYO DNS provider re-issues via ACME DNS-01), or a
 *   names/BYO bundle applied by the post-setup import endpoints.
 */

import { identityWithName } from '@/lib/identity/name';
import { replacePlatformUrls } from './urls';
import {
  clearReconfigureJournal,
  finishReconfigure,
  processStartTime,
  clearReconfigureRequest,
  readReconfigureJournal,
  readReconfigureRequest,
  saveReconfigureJournal,
  saveReconfigureRequest,
  type ReconfigureJournal,
} from './journal';
import {
  journalRestorable,
  renameChangeRunning,
  renameRecoverySettled,
  RenameRestorePendingError,
  RenameRunningError,
  RenameUnfinishedError,
  resumeAllowed,
  scheduleRenameRecovery,
  type RecoveryResult,
} from './recovery';
import { boxWaitingMessage, namesChangeProbes, waitForBoxReady } from '@/lib/health/box-ready';
import { settingsService } from '@/lib/settings';
import { spineClient } from '@/lib/spine/client';
import * as caddy from '@/lib/caddy/client';
import { setDomainDNS } from '@/lib/apps/pihole-api';
import { listInstalledApps, saveInstallMetadata } from '@/lib/market/metadata';
import { getContainerIP } from '@/lib/incus/container-ip';
import { resolveVariables } from '@/lib/market/variables';
import {
  enforceConfigFilePermissions,
  readConfigFile,
  writeConfigFileToStorage,
} from '@/lib/market/config-writer';
import { incusRequest, execShell } from '@/lib/incus/server';
import { containerState } from '@/lib/incus/snapshot';
import { getContainerName } from '@/lib/market/engine-helpers';
import { routeVariables } from '@/lib/market/app-routes';
import { restartContainerAndWait } from '@/lib/infrastructure/oci-deployer';
import { withSystemContainerLock } from '@/lib/infrastructure/system-container-lock';
import { containerRole } from '@/lib/apps/container-order';
import { APP_EXEC_PORT, CONTAINER_DOMAIN } from '@/lib/market/constants';
import type { InstallMetadata, AppManifest, ConfigFileSpec, StorageVolumeMeta, VariableContext } from '@/lib/market/types';
import { runSetup, setupFor } from '@/lib/market/setup-runner';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { installedSetupVariables, setupContainers } from '@/lib/market/setup-context';
import {
  configureControlPanelIdentitySSO,
  configureUIIdentitySSO,
} from '@/lib/identity/core-clients';
import { invalidatePublicOidcState, getClient } from '@/lib/identity/store';
import { createOAuthClient } from '@/lib/identity/provider';
import { issueCertificateWithDnsProvider } from '@/lib/acme/client';
import { CloudflareDnsProvider } from '@/lib/dns-providers/cloudflare';
import {
  getByoDnsProviderConfig,
  saveByoDnsProviderConfig,
  clearByoDnsProviderConfig,
  createConnectionId,
} from '@/lib/dns-providers/config';
import { managedAddressNames, isPrivateIPv4 } from '@/lib/dns-providers/domain';
import { readProviderToken, writeProviderToken, deleteProviderToken } from '@/lib/dns-providers/secrets';
import { syncByoDomainDns } from '@/lib/dns-providers/sync';
import { validateDnsProvider } from '@/lib/dns-providers/validation';
import { tlsStorage } from '@/lib/acme/storage';
import { bundleCertStillValid, type NamesBundle } from '@/lib/youeye-names/bundle';
import type { ByoDomainBundle } from '@/lib/byo-domain/bundle';
import { bundleToProviderConfig, byoDomainBundleCertStillValid } from '@/lib/byo-domain/bundle';
import {
  claimName,
  getCertificateTerms,
  getCurrentCertificate,
  getLease,
  NamesBrokerError,
  requestCertificate,
  updateIp,
} from '@/lib/youeye-names/client';
import type { InstallIdentity } from '@/lib/youeye-names/identity';
import { generateCsr } from '@/lib/youeye-names/csr';
import { loadCertificateIntoCaddy } from '@/lib/youeye-names/fallback';
import {
  sameCertificateInstant,
  validateCertificateMaterial,
} from '@/lib/youeye-names/certificate';
import { configurePointerForPlatform } from '@/lib/infrastructure/deployer';
import { identityConfigFromSettings } from '@/lib/identity/config';
import { withAppLifecycle, withContainerLifecycle } from '@/lib/market/update-admission';
import { changePointerIdentity, IdentityRecoveryIncompleteError } from '@/lib/pointer/identity-rename';
import { transitionPointerIdentity } from '@/lib/pointer/identity-transition';
import { IDENTITY_CONTAINER, IDENTITY_PORT, identityContainer } from '@/lib/identity/location';

/**
 * TLS target for the new domain.
 * - 'auto'        — provider re-issue when a BYO DNS provider manages the platform
 *                   domain, otherwise self-signed (internal CA).
 * - 'selfsigned'  — internal CA; any external cert is removed so Caddy mints a
 *                   fresh certificate for the new name.
 * - 'provider'    — re-validate the configured DNS provider for the new domain,
 *                   sync records, and issue a fresh ACME certificate.
 * - 'names-bundle' — apply an imported YouEye Names bundle (programmatic only;
 *                   set by POST /api/tls/youeye-names/apply).
 * - 'byo-bundle'  — apply an imported BYO domain bundle (programmatic only;
 *                   set by POST /api/tls/domain/apply).
 */
export type ReconfigureTlsTarget = 'auto' | 'selfsigned' | 'provider' | 'names-bundle' | 'byo-bundle';

export interface ReconfigureRequest {
  site_name?: string;
  domain?: string;
  subdomains?: Record<string, string>;
  site_name_style?: Record<string, unknown>;
  identity_name?: string;
  tls?: ReconfigureTlsTarget;
  /** Programmatic only — provided by the names apply endpoint, never over the wire. */
  namesBundle?: NamesBundle;
  /** Validated imported identity used before the persistent authority is committed. */
  namesIdentity?: InstallIdentity;
  /** Programmatic only — provided by the domain apply endpoint, never over the wire. */
  byoBundle?: ByoDomainBundle;
  /** Programmatic caller bookkeeping must commit before CP restart scheduling. */
  beforeRestart?: () => Promise<void>;
  /** Native copy only: exact already-installed manifests, without catalog fetch. */
  installedManifests?: ReadonlyMap<string, AppManifest>;
  /**
   * A change a person asked for (the settings, Names and domain routes): its request is kept with its journal, so the
   * box can finish it by itself when it stops past its first stage (recovery.ts). Not for a copy, which has its own.
   */
  resumable?: boolean;
  /** Internal: the box runs an unfinished change again from its kept request (resumeUnfinishedRename). */
  resume?: boolean;
}

/** The request fields kept for finishing the change (no callbacks; the Names identity comes from its bundle). */
const SAVED_REQUEST_FIELDS = ['site_name', 'domain', 'subdomains', 'site_name_style', 'identity_name', 'tls', 'namesBundle', 'byoBundle'] as const;

/** The refusals a client can act on: the error event carries their code. */
const REFUSAL_EVENT_CODES = new Set(['box_starting', 'box_part_stopped', 'names_unreachable', 'rename_restore_pending', 'rename_unfinished', 'rename_running']);

/**
 * A progress stream's last event for a failed change: its message, and a code for the refusals a client can act on,
 * with the parts of the box a wait ended on (`parts`: still starting, or stopped) for Settings to name.
 * `httpStatus`, never `status`: progress events carry `status` as a string, and the CLI (`youeye domain set`,
 * `youeye names import`) decodes every event into one shape, so a number there would drop the event and with it the
 * reason.
 */
export function reconfigureErrorEvent(error: unknown): { error: string; code?: string; httpStatus?: number; parts?: string[] } {
  const message = error instanceof Error ? error.message : 'Unknown error';
  const code = error instanceof Error && 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && REFUSAL_EVENT_CODES.has(code)) {
    const parts = refusalParts(error);
    return { error: message, code, httpStatus: 409, ...(parts ? { parts } : {}) };
  }
  return { error: message };
}

/** The parts of the box a refusal names (BoxStartingError's `waitingFor`, BoxPartStoppedError's `parts`). */
export function refusalParts(error: unknown): string[] | undefined {
  if (!(error instanceof Error)) return undefined;
  const parts = (error as { parts?: unknown; waitingFor?: unknown }).parts ?? (error as { waitingFor?: unknown }).waitingFor;
  return Array.isArray(parts) && parts.length && parts.every((part) => typeof part === 'string') ? parts : undefined;
}

/** Refusals that leave nothing behind to settle. */
const REFUSAL_CODES = new Set(['box_starting', 'box_part_stopped', 'names_unreachable', 'rename_unfinished', 'rename_running', 'rename_nothing_left']);

/** The resumed change found its journal gone (finished or put back meanwhile): nothing to run. */
class NothingLeftToResume extends Error {
  readonly code = 'rename_nothing_left';
}

/**
 * Does this request move the box's address (or settle a change left unfinished)? Only such a change waits for the box
 * to finish starting: a server name, a title style or YouEye ID's name alone changes no route, identity or certificate.
 */
async function changeMovesAddress(req: ReconfigureRequest): Promise<boolean> {
  if (req.tls === 'names-bundle' || req.tls === 'byo-bundle') return true;
  if (await readReconfigureJournal()) return true;
  const current = await settingsService.getRaw();
  const domain = req.domain || current.domain;
  const subdomains = req.subdomains || current.subdomains || {};
  if (domain !== current.domain || JSON.stringify(subdomains) !== JSON.stringify(current.subdomains || {})) return true;
  return process.env.IDENTITY_URL !== identityConfigFromSettings({ domain, subdomains }).externalUrl
    || process.env.CONTROL_EXTERNAL_URL !== `https://${subdomains.control || 'control'}.${domain}`;
}

export interface ReconfigureEvent {
  step: string;
  status: 'running' | 'done' | 'error';
  message?: string;
}

export type ReconfigureEventCallback = (event: ReconfigureEvent) => void;

// NOTE: YouEye uses a HOMEGROWN OIDC provider (control-panel/src/lib/identity/*).
// App SSO re-sync goes through the `identity_clients` store + integration re-apply
// (see updateInstalledApp).

// ─── Caddy Bulk Update ────────────────────────────────────

/**
 * Update all Caddy route hostnames from old domain to new domain.
 * Also updates TLS subjects.
 */
async function updateCaddyDomain(
  oldDomain: string,
  newDomain: string,
  oldSubdomains: Record<string, string>,
  newSubdomains: Record<string, string>,
): Promise<void> {
  const config = await caddy.getConfig();
  const servers = config.apps?.http?.servers || {};

  // Build a map of old hostname -> new hostname
  const hostnameMap = new Map<string, string>();

  // Core service subdomains
  for (const [key, oldSub] of Object.entries(oldSubdomains)) {
    const newSub = newSubdomains[key] || oldSub;
    const oldHost = oldSub ? `${oldSub}.${oldDomain}` : oldDomain;
    const newHost = newSub ? `${newSub}.${newDomain}` : newDomain;
    hostnameMap.set(oldHost, newHost);
  }

  // Also map bare domain
  hostnameMap.set(oldDomain, newDomain);

  // A name already under the new domain stays as it is when the new domain lies inside the old one (old box.test,
  // new a.box.test): moving it again would nest it (x.a.a.box.test). Putting a change back runs this a second time.
  const alreadyMoved = (name: string) => newDomain.endsWith(`.${oldDomain}`)
    && (name === newDomain || name.endsWith(`.${newDomain}`) || name === `*.${newDomain}`);

  // Walk all routes and update host matchers
  for (const server of Object.values(servers)) {
    for (const route of server.routes || []) {
      if (!route.match) continue;
      for (const m of route.match) {
        if (m.host) {
          m.host = m.host.map((h: string) => {
            // Direct map match
            if (hostnameMap.has(h)) return hostnameMap.get(h)!;
            if (alreadyMoved(h)) return h;
            // Suffix match for app subdomains (e.g., searx.olddomain -> searx.newdomain)
            if (h.endsWith(`.${oldDomain}`)) {
              const sub = h.slice(0, -(oldDomain.length + 1));
              return `${sub}.${newDomain}`;
            }
            return h;
          });
        }
        // Header matchers carry the domain too — the root-domain CP-surface
        // route (control-settings-support-route) matches on
        // `Referer: *://<domain>/settings*`. Missing this left CP assets
        // falling through to the UI (404, unstyled /settings) after a rename.
        const headerMatch = (m as { header?: Record<string, unknown> }).header;
        if (headerMatch) {
          for (const [name, values] of Object.entries(headerMatch)) {
            if (Array.isArray(values)) {
              headerMatch[name] = values.map((v) =>
                typeof v === 'string' ? replaceAll(v, oldDomain, newDomain) : v,
              );
            }
          }
        }
      }
    }
  }

  // A page provider's frame headers name the box's domain (`pageFrameHandlers`): the new one now.
  caddy.movePageFrameDomain(config, oldDomain, newDomain);

  // Update TLS subjects
  if (config.apps?.tls?.automation?.policies) {
    for (const policy of config.apps.tls.automation.policies) {
      if (!policy.subjects) continue;
      policy.subjects = policy.subjects.map((s: string) => {
        if (s === `*.${oldDomain}`) return `*.${newDomain}`;
        if (s === oldDomain) return newDomain;
        if (alreadyMoved(s)) return s;
        if (s.endsWith(`.${oldDomain}`)) {
          const sub = s.slice(0, -(oldDomain.length + 1));
          return `${sub}.${newDomain}`;
        }
        return s;
      });
    }
  }
  if (config.apps?.tls?.certificates?.automate) {
    config.apps.tls.certificates.automate = config.apps.tls.certificates.automate.map((subject) => {
      if (subject === `*.${oldDomain}`) return `*.${newDomain}`;
      if (subject === oldDomain) return newDomain;
      if (alreadyMoved(subject)) return subject;
      if (subject.endsWith(`.${oldDomain}`)) {
        const sub = subject.slice(0, -(oldDomain.length + 1));
        return `${sub}.${newDomain}`;
      }
      return subject;
    });
    config.apps.tls.certificates.automate = [...new Set(config.apps.tls.certificates.automate)];
  }
  // Two policies naming one host after the move (one written back for the old name by a concurrent pass): Caddy
  // refuses the whole configuration, so each name stays in the first policy only.
  const repeated = caddy.dropRepeatedPolicySubjects(config);
  if (repeated) console.warn(`[Reconfigure] ${repeated} TLS subject(s) named twice after the move; kept once`);

  await caddy.setConfig(config);
}

// ─── Homegrown identity_clients re-sync ───────────────────

/**
 * Re-sync an installed app's homegrown OAuth client (`identity_clients`) to a new
 * domain by domain-replacing its stored `redirect_uris`, PRESERVING the client_secret.
 * (The back-channel is internal/domain-free; only redirect_uris carry the domain.)
 * Non-domain callbacks like `app://oauth` pass through unchanged. No-op if the
 * client doesn't exist. Used for env-OIDC apps; integration apps are additionally re-applied.
 */
async function resyncClientRedirectUris(
  clientId: string,
  oldDomain: string,
  newDomain: string,
): Promise<void> {
  const existing = await getClient(clientId);
  if (!existing) return;
  const newRedirectUris = (existing.redirect_uris || []).map((uri) => replaceAll(uri, oldDomain, newDomain));
  await createOAuthClient({
    clientId: existing.client_id,
    name: existing.name,
    redirectUris: newRedirectUris,
    postLogoutRedirectUris: existing.post_logout_redirect_uris.map((uri) => replaceAll(uri, oldDomain, newDomain)),
    scopes: existing.scopes,
    roleClaim: existing.role_claim,
    clientSecret: existing.client_secret, // preserve — no secret rotation on a domain change
    backchannelLogoutUri: existing.backchannel_logout_uri
      ? replaceAll(existing.backchannel_logout_uri, oldDomain, newDomain) : null,
  });
}

/** Exact, global, regex-free string replacement. */
function replaceAll(value: string, from: string, to: string): string {
  return value.split(from).join(to);
}

// ─── App Domain Update ────────────────────────────────────

/**
 * The installed app's manifest: its frozen copy (never the live catalog). Best-effort: returns
 * null when it is unreadable — env propagation does not depend on it.
 */
async function fetchAppManifest(appId: string): Promise<AppManifest | null> {
  try {
    const { readFrozenUpdateManifest } = await import('@/lib/market/frozen-manifest');
    return await readFrozenUpdateManifest(appId);
  } catch {
    return null;
  }
}

/** Resolve container entries from install metadata. */
function containerEntries(meta: InstallMetadata): Array<{ containerName: string; type?: string }> {
  return meta.containers
    .map((c) => ({ containerName: c?.containerName || '', type: c?.type }))
    .filter((c) => !!c.containerName);
}

/**
 * Replace the old domain in a container's env file (/etc/<container>.env).
 * This is how the install engine provisions LXD (native) app env — IDENTITY_URL,
 * APP_URL, <APP>_EXTERNAL_URL etc. all live here. Returns true when changed.
 * `beforeWrite` runs once a rewrite is needed, before the file changes (the caller marks the container as waiting for
 * its restart there): when it throws, the file is left as it was, so a changed file never lacks its mark.
 */
export async function updateContainerEnvFile(
  containerName: string,
  oldDomain: string,
  newDomain: string,
  identityOrigins?: [string, string],
  beforeWrite?: () => Promise<void>,
): Promise<boolean> {
  const envPath = `/etc/${containerName}.env`;
  let content = '';
  try {
    const read = await execShell(containerName, `cat ${envPath}`, { timeout: 10_000, wholeStdout: true });
    if (read.exitCode !== 0) return false;
    content = read.stdout;
  } catch {
    return false; // no env file — nothing to do
  }
  if (!content.includes(oldDomain) && !content.includes(identityOrigins?.[0] || '\0')) return false;
  const next = replacePlatformUrls(content, oldDomain, newDomain, identityOrigins);
  const b64 = Buffer.from(next).toString('base64');
  await beforeWrite?.();
  const write = await execShell(containerName, `echo '${b64}' | base64 -d > ${envPath}`, { timeout: 10_000 });
  if (write.exitCode !== 0) {
    throw new Error(`Failed to write ${envPath} in ${containerName}: ${write.stderr}`);
  }
  return true;
}

/**
 * Replace the old domain in a container's Incus `environment.*` config keys.
 * This is how OCI (market) app env is provisioned. Returns true when changed.
 */
async function updateContainerEnvConfig(
  containerName: string,
  oldDomain: string,
  newDomain: string,
  identityOrigins?: [string, string],
): Promise<boolean> {
  const resp = await incusRequest<Record<string, unknown>>('GET', `/1.0/instances/${containerName}`);
  const instMeta = resp.metadata as { config?: Record<string, string> } | undefined;
  const config = instMeta?.config || {};
  const updates: Record<string, string> = {};

  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith('environment.') && typeof value === 'string' && (value.includes(oldDomain) || value.includes(identityOrigins?.[0] || '\0'))) {
      updates[key] = replacePlatformUrls(value, oldDomain, newDomain, identityOrigins);
    }
  }

  if (Object.keys(updates).length === 0) return false;
  // In the same write: the container waits for its restart until the URL change (or, when that is interrupted, the
  // next settings propagation) has restarted it.
  const { ENV_RESTART_PENDING } = await import('@/lib/market/propagation');
  const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(containerName)}`,
    { config: { ...updates, [ENV_RESTART_PENDING]: '1' } });
  if (patched.type === 'error') throw new Error(`Platform URLs of ${containerName} could not be written: ${patched.error || 'Incus refused'}`);
  return true;
}

/**
 * Build a best-effort variable context for rendering config files that don't
 * exist yet (a manifest gained a configFile after this app was installed).
 * Existing rendered files are updated via string replacement instead and never
 * need this context.
 */
async function buildRenderContext(
  manifest: AppManifest,
  meta: InstallMetadata,
  newDomain: string,
): Promise<Record<string, unknown>> {
  const fqdn = `${meta.subdomain}.${newDomain}`;
  const appUrl = `https://${fqdn}`;

  // Secrets from disk (never regenerated here)
  const secrets: Record<string, string> = {};
  const { readAppSecret } = await import('@/lib/infrastructure/secrets');
  for (const sec of manifest.secrets || []) {
    // A missing secret is left unresolved; rendering is wrapped in try/catch.
    const value = await readAppSecret(meta.appId, sec.name).catch(() => null);
    if (value) secrets[sec.name] = value;
  }

  // Sidecars (internal DNS names are domain-free)
  const sidecar: Record<string, { host: string; url?: string }> = {};
  for (const c of manifest.containers) {
    if (c.primary || manifest.containers.length === 1) continue;
    const host = `${getContainerName(meta.appId, c.name, manifest.containers.length)}.${CONTAINER_DOMAIN}`;
    sidecar[c.name] = { host, url: c.port ? `http://${host}:${c.port}` : undefined };
  }

  // Platform context — read fresh settings (the domain was already persisted)
  let locale = 'en';
  let timezone = 'UTC';
  let siteName = 'YouEye';
  try {
    const raw = await settingsService.getRaw() as Record<string, unknown>;
    locale = (raw.language as string) || 'en';
    siteName = (raw.site_name as string) || 'YouEye';
  } catch { /* defaults */ }
  // The zone apps get: the box's (youeye.yaml `timezone`), as at install (`readPlatformTimezone`).
  try {
    const { getPlatformContext } = await import('@/lib/market/platform-env');
    timezone = (await getPlatformContext()).timezone || 'UTC';
  } catch { /* UTC */ }

  // SSO client (existing credentials, never rotated here)
  let ssoClientSecret = '';
  const ssoClientId = meta.ssoClientId || meta.ssoSlug || '';
  if (ssoClientId) {
    try {
      const client = await getClient(ssoClientId);
      ssoClientSecret = client?.client_secret || '';
    } catch { /* best-effort */ }
  }

  // No lease (or no answer): ${app.network_cidr} stays unset, so a template that uses it fails to render.
  const lease = await import('@/lib/incus/app-network')
    .then(({ getAppNetworkLease }) => getAppNetworkLease(meta.appId)).catch(() => null);
  const networkCidr = lease?.cidr || undefined;
  // The Docker API stand-in on the app's gateway (manifest `exec:`); unset without a lease, like the CIDR.
  const exec = manifest.exec?.length && lease?.gateway ? { docker_host: `tcp://${lease.gateway}:${APP_EXEC_PORT}` } : undefined;
  return {
    platform: {
      domain: newDomain,
      locale,
      timezone,
      site_name: siteName,
    },
    app: {
      id: meta.appId,
      name: manifest.metadata?.name || meta.appId,
      subdomain: meta.subdomain,
      fqdn,
      url: appUrl,
      internal_url: '',
      ...(networkCidr ? { network_cidr: networkCidr } : {}),
    },
    sidecar,
    // The app's other web addresses follow the domain like its own.
    ...(manifest.routes?.length ? { route: routeVariables(manifest, meta.subdomain, newDomain) } : {}),
    secret: secrets,
    // The owner's values (`inputs:`), kept beside the secrets.
    input: await import('@/lib/market/app-inputs').then(({ readAppInputs }) => readAppInputs(meta.appId, manifest)).catch(() => ({})),
    sso: {
      slug: meta.ssoSlug || '',
      client_id: ssoClientId,
      client_secret: ssoClientSecret,
    },
    ...(exec ? { exec } : {}),
  };
}

/**
 * Refresh manifest-declared config files for the new domain.
 * - Rendered file exists → exact string replacement (secrets untouched).
 * - Rendered file missing → render fresh from the manifest template (covers
 *   manifests that gained a configFile after this app was installed, e.g. the
 *   Nextcloud trusted-domains file).
 */
/** A config file rewritten for a domain change, and the volumes it lives on (its host-side check). */
type RefreshedConfigFile = {
  containerName: string;
  spec: ConfigFileSpec;
  context: Record<string, unknown>;
  volumes?: StorageVolumeMeta[];
};

async function refreshConfigFiles(
  manifest: AppManifest,
  meta: InstallMetadata,
  oldDomain: string,
  newDomain: string,
  warn: (message: string) => void,
  identityOrigins?: [string, string],
): Promise<RefreshedConfigFile[]> {
  const configFiles: ConfigFileSpec[] = manifest.configFiles || [];
  if (configFiles.length === 0) return [];

  const refreshed: RefreshedConfigFile[] = [];
  const ctx = await buildRenderContext(manifest, meta, newDomain);
  for (const cf of configFiles) {
    const target = meta.containers.find((container) => container.name === cf.container);
    if (!target) {
      warn(`${meta.appId}: config file targets unknown container ${cf.container}`);
      continue;
    }
    let resolvedPath: string;
    try {
      resolvedPath = resolveVariables(cf.path, ctx);
    } catch {
      resolvedPath = cf.path.split('${app.id}').join(meta.appId);
    }

    const volumes = target.type === 'oci'
      ? meta.storageVolumes?.filter((volume) => volume.containerName === target.containerName)
      : undefined;
    refreshed.push({ containerName: target.containerName, spec: cf, context: ctx, volumes });
    let existing: string | null = null;
    try {
      existing = (await readConfigFile(target.containerName, cf, ctx, volumes)).toString('utf8');
    } catch {
      existing = null;
    }

    if (existing !== null) {
      if (existing.includes(oldDomain) || existing.includes(identityOrigins?.[0] || '\0')) {
        try {
          await writeConfigFileToStorage(
            target.containerName,
            cf,
            ctx,
            volumes,
            Buffer.from(replacePlatformUrls(existing, oldDomain, newDomain, identityOrigins), 'utf8'),
          );
        } catch (err) {
          throw new Error(`${meta.appId}: failed to update config file ${resolvedPath}: ${err}`);
        }
      }
    } else {
      try {
        await writeConfigFileToStorage(target.containerName, cf, ctx, volumes);
      } catch (err) {
        warn(`${meta.appId}: failed to render config file ${cf.path}: ${err}`);
      }
    }
  }
  return refreshed;
}

/**
 * Update a single installed app's domain.
 * Updates: env files (LXD), Incus env config (OCI), rendered config files,
 * identity SSO clients, install metadata. Restarts containers (honoring an
 * intentionally-stopped desiredState).
 */
async function updateInstalledApp(
  meta: InstallMetadata,
  oldDomain: string,
  newDomain: string,
  warn: (message: string) => void,
  identityOrigins?: [string, string],
  installedManifest?: AppManifest,
  platformEnv?: Record<string, string>,
): Promise<void> {
  return withAppLifecycle(meta.appId, async () => {
    // Enumeration can precede a concurrent lifecycle mutation. Re-read inside
    // admission so desired intent and metadata are current before any effects.
    const { readInstallMetadata } = await import('@/lib/market/metadata');
    const current = await readInstallMetadata(meta.appId);
    if (!current) throw new Error(`App ${meta.appId} disappeared during URL change`);
    return updateInstalledAppLocked(current, oldDomain, newDomain, warn, identityOrigins, installedManifest, platformEnv);
  });
}

async function updateInstalledAppLocked(
  meta: InstallMetadata, oldDomain: string, newDomain: string,
  warn: (message: string) => void, identityOrigins?: [string, string],
  installedManifest?: AppManifest,
  platformEnv?: Record<string, string>,
): Promise<void> {
  const appId = meta.appId;
  const containers = containerEntries(meta);
  const containerNames = containers.map((c) => c.containerName);

  // 1. Propagate the new domain into container environments.
  //    Exact string replacement: subdomains and secrets are untouched, and this
  //    works even when the Market catalog is unreachable. Both mechanisms are
  //    attempted for every container — LXD apps use /etc/<name>.env, OCI apps
  //    use Incus environment.* config; the other path is a cheap no-op.
  // A platform key the manifest declares for a container keeps the app's value there, as at install and in the
  // propagation step after this one.
  let platformEnvFor: ((containerName: string) => Record<string, string>) | undefined;
  if (platformEnv) {
    try {
      platformEnvFor = await (await import('@/lib/market/propagation')).platformEnvironmentFor(meta, platformEnv);
    } catch (err) {
      console.warn(`[Reconfigure] ${appId}: platform environment left to the propagation step:`, err);
    }
  }
  for (const { containerName } of containers) {
    try {
      // Marked before the file changes: a mark that can't be set leaves the file as it was.
      await updateContainerEnvFile(containerName, oldDomain, newDomain, identityOrigins, async () => {
        const { markEnvRestartPending } = await import('@/lib/market/propagation');
        await markEnvRestartPending(containerName);
      });
    } catch (err) {
      warn(`${appId}: env file update failed for ${containerName}: ${err}`);
    }
    try {
      await updateContainerEnvConfig(containerName, oldDomain, newDomain, identityOrigins);
    } catch (err) {
      warn(`${appId}: env config update failed for ${containerName}: ${err}`);
    }
    // The platform keys (site name, timezone, locale, version) ride on this restart: the propagation step after
    // the URL change then finds them in place and does not restart the app a second time.
    if (platformEnvFor) {
      try {
        const { writeContainerEnvironment } = await import('@/lib/market/propagation');
        await writeContainerEnvironment(containerName, platformEnvFor(containerName));
      } catch (err) {
        // Not this step's job: the propagation step writes them (and restarts the app once more).
        console.warn(`[Reconfigure] ${appId}: platform environment not written to ${containerName} yet:`, err);
      }
    }
  }

  // 2. Refresh manifest-declared config files (SearXNG settings.yml,
  //    Nextcloud trusted-domains file, ...).
  const manifest = installedManifest ?? await fetchAppManifest(appId);
  let refreshedConfigFiles: RefreshedConfigFile[] = [];
  if (manifest) {
    refreshedConfigFiles = await refreshConfigFiles(manifest, meta, oldDomain, newDomain, warn, identityOrigins);
  } else {
    warn(`${appId}: manifest unavailable — config file refresh skipped (env updated)`);
  }

  // 3. Restart containers so the new env takes effect — unless the owner
  //    intentionally stopped this app.
  const intentionallyStopped = meta.desiredState === 'stopped' || meta.enabled === false;
  if (!intentionallyStopped) {
    for (const container of containers) {
      await restartContainerAndWait(container.containerName, 60, { role: containerRole(meta.containers, container.containerName), reason: 'address change' });
      await envRestartDone(appId, container.containerName);
    }

    for (const configFile of refreshedConfigFiles) {
      await enforceConfigFilePermissions(configFile.containerName, configFile.spec, configFile.context, configFile.volumes);
    }

    // Wait for the primary container to be ready before running SSO steps
    if (meta.enableSSO && manifest) await waitForPrimary(appId, manifest);

    // The app's `url-change` setup file: app-specific work a URL change needs beyond
    // env/config/restart (e.g. Nextcloud trusted domains, flushing a cached OIDC
    // discovery document). Runs AFTER restart so it hits the fresh process.
    if (manifest) {
      try {
        await runSetup(manifest, 'url-change', {
          appId,
          containers: setupContainers(manifest, meta),
          variables: await installedSetupVariables(manifest, meta, { domain: newDomain }),
        });
      } catch (err) {
        logOperationFailure(`url-change setup of ${appId}`, err);
        warn(`${appId}: url-change setup failed (details in the CP log)`);
      }
    }
  }

  // A stopped app's containers read the new environment at their next start. One that runs all the same keeps its
  // mark: the next settings propagation restarts it.
  if (intentionallyStopped) {
    for (const { containerName } of containers) {
      if (await containerState(containerName) === 'Stopped') await envRestartDone(appId, containerName);
    }
  }

  // A stopped app gets its url-change (and sso) setup when it is next started (runPendingUrlChangeSetup).
  if (intentionallyStopped && manifest
    && (setupFor(manifest, 'url-change') || (meta.enableSSO && setupFor(manifest, 'sso')))) {
    meta.urlChangeSetupPending = true;
  }

  // 4. Persist the new domain to install metadata BEFORE the SSO re-sync.
  //    applyIntegration reloads metadata from disk and computes redirect_uris /
  //    authorize URLs from targetMeta.domain — it MUST see the new domain here.
  meta.domain = newDomain;
  await saveInstallMetadata(meta);

  // The dashboard's How to connect card names the app by its address: it follows the new domain.
  if (manifest && (meta.ports?.length || manifest.noWebAddress || manifest.webPage === false)) {
    try {
      const { syncAppManifestObjectToUI } = await import('@/lib/market/ui-manifest-sync');
      await syncAppManifestObjectToUI(appId, manifest as unknown as Record<string, unknown>, meta.ports ?? []);
    } catch (err) {
      warn(`${appId}: the dashboard's connect card did not follow the new domain: ${err}`);
    }
  }

  // 5. Re-sync the homegrown OIDC client(s) to the new domain.
  if (meta.enableSSO) {
    // (a) Base app client: domain-replace its redirect_uris, PRESERVING the secret.
    const baseClientId = meta.ssoClientId || meta.ssoSlug;
    if (baseClientId) {
      try {
        await resyncClientRedirectUris(baseClientId, oldDomain, newDomain);
      } catch (err) {
        warn(`${appId}: failed to re-sync redirect_uris: ${err}`);
      }
    }
    // (b) Apps whose SSO is configured by a setup file: re-run it (steps are
    //     idempotent) so the app's stored EXTERNAL authorize URL follows the new domain.
    if (manifest && setupFor(manifest, 'sso') && !intentionallyStopped) {
      try {
        await runSetup(manifest, 'sso', {
          appId,
          containers: setupContainers(manifest, meta),
          variables: await installedSetupVariables(manifest, meta, { domain: newDomain }),
        });
      } catch (err) {
        logOperationFailure(`SSO setup re-run of ${appId}`, err);
        warn(`${appId}: SSO setup re-run failed (details in the CP log)`);
      }
      // Restart so any cached OIDC client rebuilds from the re-applied config.
      for (const containerName of containerNames) {
        try {
          await restartContainerAndWait(containerName, 60, { role: containerRole(meta.containers, containerName), reason: 'sign-in setup' });
        } catch (err) { warn(`${appId}: SSO restart failed for ${containerName}: ${err}`); }
      }
    }
  }
}

/**
 * The container was restarted (or is stopped) after step 1 wrote its environment: it no longer waits for a restart.
 * A mark that could not be cleared costs one more restart at the next settings propagation, not the URL change.
 */
async function envRestartDone(appId: string, containerName: string): Promise<void> {
  try {
    const { clearEnvRestartPending } = await import('@/lib/market/propagation');
    await clearEnvRestartPending(containerName);
  } catch (err) {
    console.warn(`[Reconfigure] ${appId}: restart mark not cleared on ${containerName}:`, err);
  }
}

/** Wait (up to 60 s) until the app's primary container answers HTTP (or, with no web page, accepts its TCP port). */
async function waitForPrimary(appId: string, manifest: AppManifest): Promise<void> {
  const primary = manifest.containers.find((c) => c.primary) || manifest.containers[0];
  const primaryPort = primary?.port || 0;
  const primaryContainerName = getContainerName(appId, primary?.name || 'main', manifest.containers.length);
  // An app with no web page: its TCP health port accepting a connection is enough.
  if (primaryPort <= 0 && primary?.healthCheck?.type === 'tcp') {
    const { tcpAccepts } = await import('@/lib/market/health');
    const port = primary.healthCheck.port;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const ip = await getContainerIP(primaryContainerName).catch(() => null);
      if (ip && await tcpAccepts(ip, port, 3000)) break;
    }
    return;
  }
  // No web page and a health command: the command passing (waited for at start only, never at rest).
  if (primaryPort <= 0 && primary?.healthCheck?.type === 'command') {
    const { waitForCommandHealth } = await import('@/lib/market/health');
    await waitForCommandHealth(primaryContainerName, primary.healthCheck.command, 60_000);
    return;
  }
  if (primaryPort <= 0) return;
  // Up to 60s — after a whole-platform rename every app restarts at
  // once, so DHCP leases + app boot can take well past 30s.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const ip = await getContainerIP(primaryContainerName);
      if (!ip) continue;
      const res = await fetch(`http://${ip}:${primaryPort}/`, {
        signal: AbortSignal.timeout(3000),
      });
      // Only the status counts; an unread body would keep its connection paused.
      await res.body?.cancel().catch(() => undefined);
      if (res.ok || res.status < 500) break;
    } catch { /* not ready yet */ }
  }
}

/**
 * The box's address changed while this app was stopped (`urlChangeSetupPending`): run its
 * url-change setup file, then its sso file when sign-in is on, now that it has been started.
 * Failures are logged; the flag is cleared either way (as after an address change).
 */
export async function runPendingUrlChangeSetup(meta: InstallMetadata): Promise<void> {
  if (!meta.urlChangeSetupPending) return;
  try {
    const { readFrozenUpdateManifest } = await import('@/lib/market/frozen-manifest');
    const manifest = await readFrozenUpdateManifest(meta.appId);
    await waitForPrimary(meta.appId, manifest);
    for (const purpose of ['url-change', 'sso'] as const) {
      if (purpose === 'sso' && !meta.enableSSO) continue;
      if (!setupFor(manifest, purpose)) continue;
      try {
        await runSetup(manifest, purpose, {
          appId: meta.appId,
          containers: setupContainers(manifest, meta),
          variables: await installedSetupVariables(manifest, meta),
        });
        if (purpose === 'sso') {
          for (const name of Object.values(setupContainers(manifest, meta))) {
            await restartContainerAndWait(name, 60, { role: containerRole(meta.containers, name), reason: 'sign-in setup' });
          }
        }
      } catch (error) {
        logOperationFailure(`${purpose} setup of ${meta.appId} after an address change`, error);
      }
    }
  } catch (error) {
    logOperationFailure(`Address-change setup of ${meta.appId}`, error);
  } finally {
    delete meta.urlChangeSetupPending;
    await saveInstallMetadata(meta);
  }
}

// ─── TLS Target Handling ──────────────────────────────────

/**
 * Apply the TLS target for the new domain. Runs AFTER Caddy routes/subjects are
 * swapped (setDomain resets policies to the internal issuer, so external-cert
 * targets re-load their certificate here).
 */
async function applyTlsTarget(
  target: Exclude<ReconfigureTlsTarget, 'auto'>,
  req: ReconfigureRequest,
  newDomain: string,
  hostIP: string | undefined,
  onEvent: ReconfigureEventCallback,
): Promise<void> {
  const domains = [newDomain, `*.${newDomain}`];

  if (target === 'selfsigned') {
    onEvent({ step: 'tls', status: 'running', message: 'Switching to a self-signed certificate for the new name...' });
    const stored = await tlsStorage.getCert();
    if (stored) {
      await caddy.removeExternalCert();
      await tlsStorage.revertToInternal();
    }
    // A previously connected DNS provider manages the OLD domain — its records
    // and renewal loop are meaningless for the new name. Clear it loudly.
    const providerConfig = await getByoDnsProviderConfig();
    if (providerConfig?.mode === 'byo-provider' && providerConfig.domain !== newDomain) {
      await deleteProviderToken(providerConfig.connectionId).catch(() => {});
      await clearByoDnsProviderConfig();
      onEvent({ step: 'tls', status: 'running', message: `Disconnected the DNS provider for ${providerConfig.domain} (it does not manage ${newDomain})` });
    }
    onEvent({ step: 'tls', status: 'done', message: `Self-signed certificate active — your browser must trust the new certificate for ${newDomain}` });
    return;
  }

  if (target === 'provider') {
    const providerConfig = await getByoDnsProviderConfig();
    if (providerConfig?.mode !== 'byo-provider') {
      throw new Error('No DNS provider is connected — choose the self-signed option or connect a provider first.');
    }
    onEvent({ step: 'dns_provider', status: 'running', message: 'Updating DNS provider records...' });
    const token = await readProviderToken(providerConfig.connectionId);
    if (!token) throw new Error('DNS provider token is not available');
    if (providerConfig.provider !== 'cloudflare') throw new Error(`Unsupported DNS provider: ${providerConfig.provider}`);
    const validation = await validateDnsProvider({
      provider: providerConfig.provider,
      domain: newDomain,
      token,
      writeTest: true,
    });
    if (!validation.ok || !validation.zone) {
      throw new Error(validation.error || 'DNS provider validation failed');
    }
    await saveByoDnsProviderConfig({
      ...providerConfig,
      domain: validation.domain,
      zoneId: validation.zone.id,
      zoneName: validation.zone.name,
      managedRecords: managedAddressNames(validation.domain).map((name) => ({
        type: 'A',
        name,
        content: hostIP || providerConfig.targetIp,
      })),
      targetIp: hostIP || providerConfig.targetIp,
      lastDnsSyncError: '',
    });
    const sync = await syncByoDomainDns('reconfigure', hostIP || providerConfig.targetIp);
    if (!sync.ok) throw new Error(sync.error || 'DNS provider sync failed');
    onEvent({ step: 'dns_provider', status: 'done', message: 'DNS provider records updated' });

    onEvent({ step: 'tls', status: 'running', message: 'Issuing a certificate for the new domain...' });
    const dnsProvider = new CloudflareDnsProvider(token);
    const cert = await issueCertificateWithDnsProvider(validation.domain, dnsProvider, validation.zone, true);
    await caddy.loadExternalCert(cert.certificate, cert.privateKey, cert.domains);
    await tlsStorage.storeCert({
      mode: 'acme',
      certPem: cert.certificate,
      keyPem: cert.privateKey,
      issuer: "Let's Encrypt",
      domains: cert.domains,
      expiresAt: cert.expiresAt,
      issuedAt: new Date().toISOString(),
    });
    const expiresAt = new Date(cert.expiresAt);
    const nextRenewal = new Date(expiresAt.getTime() - 30 * 24 * 60 * 60 * 1000);
    await saveByoDnsProviderConfig({
      ...providerConfig,
      domain: validation.domain,
      zoneId: validation.zone.id,
      zoneName: validation.zone.name,
      targetIp: hostIP || providerConfig.targetIp,
      lastDnsSyncAt: new Date().toISOString(),
      lastCertRenewalAt: new Date().toISOString(),
      nextCertRenewalDueAt: nextRenewal.toISOString(),
      lastDnsSyncError: '',
    });
    onEvent({ step: 'tls', status: 'done', message: 'Certificate issued and loaded' });
    return;
  }

  if (target === 'names-bundle') {
    const bundle = req.namesBundle;
    if (!bundle) throw new Error('YouEye Names bundle missing');
    // Resume the lease + repoint the broker's DNS at this box (DNS-only).
    if (!hostIP || !isPrivateIPv4(hostIP)) {
      throw new Error('Could not determine this server’s private network address. Check its network connection and try again.');
    }
    try {
      await claimName(bundle.name, hostIP, req.namesIdentity);
    } catch (claimErr) {
      if (
        !(claimErr instanceof NamesBrokerError) ||
        claimErr.code !== 'install_already_has_active_lease'
      ) {
        throw claimErr;
      }
      await getLease(bundle.name, req.namesIdentity);
    }
    await updateIp(bundle.name, hostIP, req.namesIdentity);

    if (bundleCertStillValid(bundle)) {
      onEvent({ step: 'tls', status: 'running', message: 'Installing your saved YouEye Names certificate...' });
      await loadCertificateIntoCaddy(bundle.tls.certPem, bundle.tls.keyPem, domains);
      await tlsStorage.storeCert({
        mode: 'manual',
        certPem: bundle.tls.certPem,
        keyPem: bundle.tls.keyPem,
        issuer: 'YouEye Names',
        domains,
        expiresAt: bundle.certificate.expiresAt,
        issuedAt: bundle.certificate.issuedAt,
      });
    } else {
      onEvent({ step: 'tls', status: 'running', message: 'The saved certificate needs replacement. Requesting a fresh certificate...' });
      const terms = await getCertificateTerms();
      if (!bundle.consent.termsVersion || bundle.consent.termsVersion !== terms.version) {
        throw new NamesBrokerError({
          status: 409,
          code: 'certificate_terms_version_required',
        });
      }
      const generated = await generateCsr(bundle.fqdn);
      await requestCertificate(
        bundle.name,
        generated.csrPem,
        terms.version,
        true,
        req.namesIdentity,
      );
      const deadline = Date.now() + 180_000;
      let issued: Awaited<ReturnType<typeof getCurrentCertificate>> = null;
      let pollDelay = 2_000;
      while (Date.now() < deadline) {
        issued = await getCurrentCertificate(bundle.name, req.namesIdentity);
        if (issued) break;
        await new Promise((resolve) => setTimeout(resolve, pollDelay));
        pollDelay = Math.min(10_000, Math.round(pollDelay * 1.5));
      }
      if (!issued) throw new Error('certificate_not_ready_before_import_deadline');
      const validated = validateCertificateMaterial({
        certificateChain: issued.certificateChain,
        privateKeyPem: generated.keyPem,
        fqdn: bundle.fqdn,
      });
      if (
        validated.brokerFingerprint !== issued.fingerprint ||
        !sameCertificateInstant(validated.expiresAt, issued.expiresAt)
      ) {
        throw new Error('youeye_names_certificate_metadata_mismatch');
      }
      await loadCertificateIntoCaddy(validated.certificateChain, generated.keyPem, domains);
      await tlsStorage.storeCert({
        mode: 'manual',
        certPem: validated.certificateChain,
        keyPem: generated.keyPem,
        issuer: 'YouEye Names',
        domains,
        expiresAt: validated.expiresAt,
        issuedAt: validated.issuedAt,
      });
    }
    // A DNS provider for a previous BYO domain no longer manages this platform.
    const providerConfig = await getByoDnsProviderConfig();
    if (providerConfig?.mode === 'byo-provider') {
      await deleteProviderToken(providerConfig.connectionId).catch(() => {});
      await clearByoDnsProviderConfig();
    }
    onEvent({ step: 'tls', status: 'done', message: `YouEye Names certificate active for ${newDomain}` });
    return;
  }

  if (target === 'byo-bundle') {
    const bundle = req.byoBundle;
    if (!bundle) throw new Error('Domain bundle missing');
    if (!hostIP || !isPrivateIPv4(hostIP)) {
      throw new Error("Could not determine this server's private network IP. Check HOST_IP and try again.");
    }
    onEvent({ step: 'dns_provider', status: 'running', message: 'Restoring your DNS provider connection...' });

    const token = bundle.dnsToken.included ? (bundle.dnsToken.value || '').trim() : '';
    const connectionId = createConnectionId();
    let config = bundleToProviderConfig(bundle, connectionId, hostIP);

    if (token) {
      await writeProviderToken(connectionId, token);
      const validation = await validateDnsProvider({
        provider: bundle.provider.id,
        domain: bundle.domain,
        token,
        writeTest: true,
      });
      if (!validation.ok || !validation.zone) {
        throw new Error(validation.error || 'DNS provider validation failed');
      }
      config = {
        ...config,
        domain: validation.domain,
        zoneId: validation.zone.id,
        zoneName: validation.zone.name,
        managedRecords: managedAddressNames(validation.domain).map((name) => ({
          type: 'A',
          name,
          content: hostIP,
        })),
      };
      await saveByoDnsProviderConfig(config);
      const sync = await syncByoDomainDns('reconfigure', hostIP);
      if (!sync.ok) throw new Error(sync.error || 'DNS sync failed');
      onEvent({ step: 'dns_provider', status: 'done', message: 'DNS provider records updated' });
    } else {
      await saveByoDnsProviderConfig(config);
      onEvent({ step: 'dns_provider', status: 'done', message: 'Provider restored WITHOUT a DNS token — automatic DNS updates and certificate renewal need the token (re-export the bundle with --include-token, or connect the provider in Settings)' });
    }

    if (bundle.acme.accountKeyPem) {
      await tlsStorage.setAccountKey(bundle.acme.accountKeyPem);
    }

    if (byoDomainBundleCertStillValid(bundle)) {
      onEvent({ step: 'tls', status: 'running', message: 'Reusing your domain certificate...' });
      await tlsStorage.storeCert({
        ...bundle.tls,
        mode: 'acme',
        issuer: bundle.tls.issuer || "Let's Encrypt",
        domains,
        issuedAt: bundle.tls.issuedAt || bundle.exportedAt,
      });
      await caddy.loadExternalCert(bundle.tls.certPem, bundle.tls.keyPem, domains);
      onEvent({ step: 'tls', status: 'done', message: 'Certificate restored and loaded' });
    } else {
      if (!token) {
        throw new Error('The bundled certificate has expired and the bundle has no DNS token to issue a new one. Export a fresh bundle with --include-token.');
      }
      onEvent({ step: 'tls', status: 'running', message: 'Bundled certificate expired — issuing a fresh one...' });
      const dnsProvider = new CloudflareDnsProvider(token);
      const cert = await issueCertificateWithDnsProvider(bundle.domain, dnsProvider, {
        id: bundle.provider.zoneId,
        name: bundle.provider.zoneName,
      }, true);
      await caddy.loadExternalCert(cert.certificate, cert.privateKey, cert.domains);
      await tlsStorage.storeCert({
        mode: 'acme',
        certPem: cert.certificate,
        keyPem: cert.privateKey,
        issuer: "Let's Encrypt",
        domains: cert.domains,
        expiresAt: cert.expiresAt,
        issuedAt: new Date().toISOString(),
      });
      onEvent({ step: 'tls', status: 'done', message: 'Certificate issued and loaded' });
    }
    return;
  }
}

// ─── Main Reconfigure Function ────────────────────────────

/**
 * Reconfigure YouEye's domain, site name, and/or subdomains.
 * This is the main orchestration function.
 */
const renameState = globalThis as typeof globalThis & { youeyeReconfigureRunning?: boolean };

/**
 * Step 10's restart of the platform's PostgreSQL. It holds the database as a System part too
 * (system-container-lock.ts), taken after its container lifecycle as every holder does: the night's rebuild of
 * PostgreSQL and an app backup's dump rely on that lock, and a change the box resumes by itself (at start or on the
 * back-off) may meet them in the night window.
 */
export async function restartPlatformDatabase(): Promise<void> {
  await withContainerLifecycle('youeye-postgres', () => withSystemContainerLock('youeye-postgres',
    () => restartContainerAndWait('youeye-postgres', 60, { role: 'database' })));
}

export async function reconfigure(req: ReconfigureRequest, onEvent: ReconfigureEventCallback): Promise<{ newUrl: string }> {
  // Losing the progress connection must not interrupt already-authorized work.
  const report: ReconfigureEventCallback = event => {
    try { onEvent(event); } catch { /* reconnect using the durable journal */ }
  };
  if (renameChangeRunning()) throw new RenameRunningError();
  // An address change waits for a box that is still starting (lib/health/box-ready.ts): up to 3 minutes for YouEye AI,
  // YouEye ID, Caddy, Pi-hole and the Control Panel's start-up pass, then it refuses (BoxStartingError, 409) before
  // any journal or setting is written. A Pi-hole stopped while the box ran refuses it at once (BoxPartStoppedError):
  // its DNS step needs Pi-hole running, and Spine starts it again only up to 5½ minutes later. A YouEye Name also waits
  // for the Names service (its certificate step, past the first stage, calls it; right after a boot the box's way out
  // can lag), then refuses with NamesUnreachableError.
  if (await changeMovesAddress(req)) {
    let waited = false;
    await waitForBoxReady({
      ...(req.tls === 'names-bundle' ? { probes: namesChangeProbes } : {}),
      onWaiting: (parts) => { waited = true; report({ step: 'ready', status: 'running', message: boxWaitingMessage(parts) }); },
    });
    if (waited) report({ step: 'ready', status: 'done', message: 'The box has finished starting' });
  }
  try {
    return await renameExclusive(() => reconfigureLocked(req, report));
  } catch (error) {
    // Left unfinished (stopped past its first stage, or its restore failed): the box settles it by itself, on the
    // back-off (recovery.ts).
    const code = error instanceof Error && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (typeof code !== 'string' || !REFUSAL_CODES.has(code)) {
      const left = await readReconfigureJournal().catch(() => null);
      if (left && left.phase !== 'restart-scheduled') scheduleRenameRecovery();
    }
    throw error;
  }
}

/** One server address change (or the restore of an unfinished one) at a time, holding YouEye AI's lifecycle. */
async function renameExclusive<T>(work: () => Promise<T>): Promise<T> {
  if (renameState.youeyeReconfigureRunning) throw new RenameRunningError();
  renameState.youeyeReconfigureRunning = true;
  try { return await withAppLifecycle('pointer', work); }
  finally { renameState.youeyeReconfigureRunning = false; }
}

/**
 * Put back what the first stage of an unfinished change moved (its journal at stage `identity`; recovery.ts): the
 * platform settings, Caddy's routes and certificate, and YouEye AI's identity, then YouEye AI is started on the old
 * name and the journal removed. Each step is safe to repeat: a second run changes nothing. Sessions the change ended
 * stay ended.
 */
async function restoreInterruptedRename(
  journal: ReconfigureJournal,
  onEvent: ReconfigureEventCallback,
  settingsPatch: Record<string, unknown> = {},
): Promise<void> {
  const newIdentityOrigin = identityConfigFromSettings({ domain: journal.newDomain, subdomains: journal.newSubdomains }).externalUrl;
  onEvent({ step: 'restore', status: 'running', message: `Putting back ${journal.oldDomain} after the unfinished change to ${journal.newDomain}...` });
  await settingsService.setRaw({
    ...settingsPatch,
    domain: journal.oldDomain,
    subdomains: journal.oldSubdomains,
    ...(journal.oldIdentity !== undefined ? { identity: journal.oldIdentity } : {}),
  });
  await restoreRoutes(journal);
  if (journal.oldIdentityOrigin !== newIdentityOrigin) {
    const change = { oldIssuer: journal.oldIdentityOrigin, newIssuer: newIdentityOrigin };
    if (await transitionPointerIdentity(change, true) === 'already-applied') {
      await transitionPointerIdentity({ oldIssuer: newIdentityOrigin, newIssuer: journal.oldIdentityOrigin }, false);
    }
  }
  await configurePointerForPlatform(undefined, { deferRoutes: true });
  await caddy.reconcileManagedRoutes(journal.oldDomain);
  await clearReconfigureJournal();
  renameRecoverySettled();
  onEvent({ step: 'restore', status: 'done', message: `${journal.oldDomain} is back in place` });
}

/** Caddy back on the journal's old name: routes, TLS subjects, YouEye ID's route and the stored certificate. */
async function restoreRoutes(journal: ReconfigureJournal): Promise<void> {
  await updateCaddyDomain(journal.newDomain, journal.oldDomain, journal.newSubdomains, journal.oldSubdomains);
  await caddy.setDomain(journal.oldDomain);
  await caddy.ensureIdentityRoute(new URL(journal.oldIdentityOrigin).hostname, await identityContainer(), IDENTITY_PORT);
  // setDomain puts the internal issuer on the name; the old name's own certificate (untouched by the first stage)
  // is served again, as after a subdomain-only change.
  const stored = await tlsStorage.getCert();
  if (stored && (stored.mode === 'acme' || stored.mode === 'manual')) {
    await loadCertificateIntoCaddy(stored.certPem, stored.keyPem, stored.domains);
  }
}

/**
 * Finish a change that stopped past its first stage, with the request it kept (recovery.ts): the same change, run
 * again by the box. It ends, like the first run, with the Control Panel's restart. `forward` when no request was kept.
 */
export async function resumeUnfinishedRename(onEvent: ReconfigureEventCallback = () => undefined): Promise<RecoveryResult> {
  const journal = await readReconfigureJournal();
  if (!journal) return 'none';
  if (journal.phase === 'restart-scheduled') return 'forward';
  const saved = await readReconfigureRequest();
  if (!saved) return 'forward';
  const req: ReconfigureRequest = { resumable: true, resume: true };
  for (const field of SAVED_REQUEST_FIELDS) {
    if (saved[field] !== undefined) (req as Record<string, unknown>)[field] = saved[field];
  }
  try {
    if (req.tls === 'names-bundle' && req.namesBundle) {
      const { parseNamesBundle } = await import('@/lib/youeye-names/bundle');
      const { validateStoredIdentity } = await import('@/lib/youeye-names/identity');
      const { namesBundleBeforeRestart } = await import('@/lib/youeye-names/apply');
      req.namesBundle = parseNamesBundle(req.namesBundle);
      req.namesIdentity = validateStoredIdentity(req.namesBundle.identity).identity;
      req.beforeRestart = namesBundleBeforeRestart(req.namesBundle, req.namesIdentity);
    }
    if (req.tls === 'byo-bundle' && req.byoBundle) {
      const { isByoDomainBundle } = await import('@/lib/byo-domain/bundle');
      if (!isByoDomainBundle(req.byoBundle)) throw new Error('not a domain bundle');
    }
  } catch (error) {
    // A kept request that no longer reads is dropped: running it again could only fail the same way. The owner runs
    // the same change again.
    console.error('[Reconfigure] the kept request of the unfinished change can no longer be used:', error instanceof Error ? error.message : String(error));
    await clearReconfigureRequest();
    return 'forward';
  }
  try {
    await reconfigure(req, onEvent);
  } catch (error) {
    if (error instanceof NothingLeftToResume) return 'none';
    throw error;
  }
  return 'resumed';
}

/**
 * Put the old name back after a change that stopped at its first stage (recovery.ts runs this at start, on a back-off
 * and from Settings → Network). `forward`: the journal is past that stage (the same change, run again, finishes it).
 */
export async function recoverInterruptedRename(onEvent: ReconfigureEventCallback = () => undefined): Promise<RecoveryResult> {
  return renameExclusive(async () => {
    const journal = await readReconfigureJournal();
    if (!journal) return 'none';
    if (!journalRestorable(journal, await settingsService.getRaw())) return 'forward';
    await restoreInterruptedRename(journal, onEvent);
    return 'restored';
  });
}

async function reconfigureLocked(
  req: ReconfigureRequest,
  onEvent: ReconfigureEventCallback
): Promise<{ newUrl: string }> {
  // 1. Read current config
  onEvent({ step: 'config', status: 'running', message: 'Reading current configuration...' });
  let currentConfig = await settingsService.getRaw();
  let pending = await readReconfigureJournal();
  if (pending?.phase === 'restart-scheduled') throw new Error('Control Panel restart is scheduled; wait for recovery at the new URL before retrying');
  // An earlier change stopped at its first stage and its old name was not put back yet: put it back first, then this
  // change starts from there, whatever name it asks for.
  if (pending && journalRestorable(pending, currentConfig)) {
    await restoreInterruptedRename(pending, onEvent);
    pending = null;
    currentConfig = await settingsService.getRaw();
  }
  const newDomain = req.domain || currentConfig.domain;
  const newSubdomains = req.subdomains || currentConfig.subdomains || {} as Record<string, string>;
  if (pending && (pending.newDomain !== newDomain || JSON.stringify(pending.newSubdomains) !== JSON.stringify(newSubdomains))) {
    // Past its first stage the earlier change can only be finished (its apps or certificate moved already). The box
    // finishes it by itself when it kept the request (recovery.ts): at once now, then this change can follow.
    const kept = Boolean(await readReconfigureRequest());
    const next = !kept ? 'run-again' : resumeAllowed(pending) ? 'resuming' : 'retry';
    if (next === 'resuming') scheduleRenameRecovery(0);
    throw new RenameUnfinishedError(pending.newDomain, next);
  }
  if (req.resume) {
    // The box runs the unfinished change again (recovery.ts): counted here, under the change lock, on the journal as
    // it is now.
    if (!pending) throw new NothingLeftToResume('The unfinished change was settled meanwhile');
    pending.resumes = (pending.resumes ?? 0) + 1;
    await saveReconfigureJournal(pending);
  }
  const oldDomain = pending?.oldDomain || currentConfig.domain;
  const oldSubdomains = pending?.oldSubdomains || currentConfig.subdomains || {} as Record<string, string>;
  // A new change starts at stage `identity` (put back when it stops there); a retried one keeps its stage.
  const journal: ReconfigureJournal = {
    ...(pending || {
      oldDomain, oldSubdomains, newDomain, newSubdomains,
      oldIdentityOrigin: process.env.IDENTITY_URL || identityConfigFromSettings({ domain: oldDomain, subdomains: oldSubdomains }).externalUrl,
      stage: 'identity' as const,
      ...(currentConfig.identity !== undefined ? { oldIdentity: currentConfig.identity } : {}),
    }),
    phase: 'applying' as const,
    processStartedAt: processStartTime,
    // A person running the unfinished change again brings a new request (kept in apply below): the box may run that
    // one MAX_RESUMES times by itself too.
    ...(pending && req.resumable && !req.resume ? { resumes: 0 } : {}),
  };
  const newSiteName = req.site_name || currentConfig.site_name;
  const configuredIdentityUrl = identityConfigFromSettings({ domain: newDomain, subdomains: newSubdomains }).externalUrl;
  const staleProcess = process.env.IDENTITY_URL !== configuredIdentityUrl
    || process.env.CONTROL_EXTERNAL_URL !== `https://${newSubdomains.control || 'control'}.${newDomain}`;
  const domainChanged = newDomain !== oldDomain;
  const subdomainsChanged = JSON.stringify(newSubdomains) !== JSON.stringify(oldSubdomains);
  const reconcileRequired = domainChanged || subdomainsChanged || Boolean(pending) || staleProcess;
  onEvent({ step: 'config', status: 'done', message: 'Configuration loaded' });

  const hostIP = process.env.HOST_IP;

  const identityHost = new URL(identityConfigFromSettings({ domain: newDomain, subdomains: newSubdomains }).externalUrl).hostname;

  // Resolve the effective TLS target up front.
  let tlsTarget: Exclude<ReconfigureTlsTarget, 'auto'>;
  if (req.tls && req.tls !== 'auto') {
    tlsTarget = req.tls;
  } else {
    const providerConfig = await getByoDnsProviderConfig();
    tlsTarget = providerConfig?.mode === 'byo-provider' ? 'provider' : 'selfsigned';
  }

  // 1b. Preflight — does the new name resolve to this server? Warn, never block:
  // the local Pi-Hole rewrite is updated below, but external clients need the
  // owner's DNS to point at this box.
  if (domainChanged) {
    onEvent({ step: 'preflight', status: 'running', message: `Checking DNS for ${newDomain}...` });
    let message: string;
    try {
      const dns = await import('node:dns/promises');
      const addrs = await dns.default.resolve4(newDomain).catch(() => [] as string[]);
      if (addrs.length === 0) {
        message = `${newDomain} does not resolve yet — local DNS will be updated automatically, but external devices need your DNS to point at this server`;
      } else if (hostIP && !addrs.includes(hostIP)) {
        message = `${newDomain} currently resolves to ${addrs[0]}, not ${hostIP} — external devices may not reach the new address until DNS is updated`;
      } else {
        message = `${newDomain} resolves to this server`;
      }
    } catch {
      message = 'DNS preflight skipped';
    }
    onEvent({ step: 'preflight', status: 'done', message });
  }

  // 2. Enumerate installed apps
  onEvent({ step: 'apps', status: 'running', message: 'Enumerating installed apps...' });
  const installedApps = await listInstalledApps();
  if(req.installedManifests&&(req.installedManifests.size!==installedApps.length||installedApps.some(app=>!req.installedManifests?.has(app.appId))))throw new Error('Native copy installed manifest inventory changed');
  onEvent({ step: 'apps', status: 'done', message: `Found ${installedApps.length} installed app(s)` });

  // 3. Update youeye.yaml
  onEvent({ step: 'yaml', status: 'running', message: 'Updating site configuration...' });
  // Use patchConfig (PATCH) instead of setConfig (PUT) to preserve
  // fields not being set here — especially release_branch, which would
  // be silently wiped by a full PUT replace.
  // The server name is not here: step 9 renames the server (youeye.yaml and the dashboard together).
  const patchData: Record<string, unknown> = {
    domain: newDomain,
    subdomains: newSubdomains,
    setup_completed: true,
  };
  if (req.identity_name?.trim()) patchData.identity = identityWithName(currentConfig.identity, req.identity_name);
  const applySiteConfiguration = async () => {
    await settingsService.setRaw(patchData);
    onEvent({ step: 'yaml', status: 'done', message: 'Site configuration updated' });
    if (reconcileRequired) {
      onEvent({ step: 'caddy', status: 'running', message: 'Updating reverse proxy routes...' });
      await updateCaddyDomain(oldDomain, newDomain, oldSubdomains, newSubdomains);
      await caddy.setDomain(newDomain);
      await caddy.ensureIdentityRoute(identityHost, await identityContainer(), IDENTITY_PORT);
    }
  };
  const startPointer = async () => {
    if (reconcileRequired) {
      onEvent({ step: 'ai', status: 'running', message: 'Refreshing YouEye AI identity configuration...' });
      await configurePointerForPlatform(undefined, { deferRoutes: true });
      const activeConfig = await settingsService.getRaw();
      await caddy.reconcileManagedRoutes(activeConfig.domain);
      onEvent({ step: 'caddy', status: 'done', message: 'Reverse proxy verified' });
      onEvent({ step: 'ai', status: 'done', message: 'YouEye AI identity configuration refreshed' });
    }
  };
  let journalSaved = false;
  const apply = async () => {
    if (reconcileRequired) {
      // This change's own request, to finish it if it stops past its first stage. A person running an unfinished
      // change again (a fresh bundle for the same name) replaces the request the earlier run kept: the box's resumes
      // and Retry then run the newest one, with the box's own runs counted afresh (journal above). The box's own run
      // keeps it; a copy keeps none of its own, and leaves an earlier change's request as it is.
      if (req.resumable && !req.resume) {
        await saveReconfigureRequest(Object.fromEntries(SAVED_REQUEST_FIELDS
          .filter((field) => req[field] !== undefined).map((field) => [field, req[field]])));
      } else if (!req.resume && !pending) {
        await clearReconfigureRequest();
      }
      await saveReconfigureJournal({ ...journal, phase: 'applying' });
      journalSaved = true;
      await invalidatePublicOidcState();
    }
    await applySiteConfiguration();
  };
  const firstStage = journal.stage === 'identity';
  if (journal.oldIdentityOrigin !== configuredIdentityUrl) {
    try {
      await changePointerIdentity({ oldIssuer: journal.oldIdentityOrigin, newIssuer: configuredIdentityUrl }, {
        transition: transitionPointerIdentity,
        apply,
        restore: async () => {
          // Restoring routes and configuration never resurrects the sessions invalidated above.
          await settingsService.setRaw({ ...currentConfig, domain: oldDomain, subdomains: oldSubdomains });
          await restoreRoutes(journal);
        },
        start: startPointer,
      });
    } catch (error) {
      if (firstStage && error instanceof IdentityRecoveryIncompleteError) {
        // The box is between the two names: recovery.ts puts the old one back (the first try in a minute).
        console.error('[Reconfigure] the change failed:', error.failure, '; putting the old name back failed:', error.cause);
        scheduleRenameRecovery();
        throw new RenameRestorePendingError(oldDomain, newDomain, error);
      }
      // Put back completely (or refused before anything moved): nothing is left to retry, and any name may follow.
      if (firstStage && journalSaved) {
        await clearReconfigureJournal();
        renameRecoverySettled();
      }
      throw error;
    }
  } else {
    try {
      await apply();
      await startPointer();
    } catch (error) {
      if (firstStage && journalSaved) {
        // Put back at once what the first stage moved (no identity to transition back); a restore that fails too is
        // left to recovery.ts.
        try {
          await restoreInterruptedRename({ ...journal, phase: 'applying' }, onEvent, { ...currentConfig });
        } catch (restoreFailure) {
          console.error('[Reconfigure] the change failed:', error, '; putting the old name back failed:', restoreFailure);
          scheduleRenameRecovery();
          throw new RenameRestorePendingError(oldDomain, newDomain, error);
        }
      }
      throw error;
    }
  }
  // Past the first stage: DNS, the certificate and the apps move next, and a stop from here on is finished by running
  // the same change again.
  if (firstStage && reconcileRequired) {
    journal.stage = 'apps';
    await saveReconfigureJournal({ ...journal, phase: 'applying' });
  }

  if (reconcileRequired) {
    // 5. Update Pi-Hole DNS
    onEvent({ step: 'dns', status: 'running', message: 'Updating DNS configuration...' });
    if (hostIP) {
      try {
        await setDomainDNS(newDomain, hostIP, oldDomain);
        onEvent({ step: 'dns', status: 'done', message: `DNS updated: *.${newDomain} → ${hostIP}` });
      } catch (err) {
        console.error('[Reconfigure] DNS update failed:', err);
        onEvent({ step: 'dns', status: 'done', message: 'DNS update failed (non-critical)' });
      }
    } else {
      onEvent({ step: 'dns', status: 'done', message: 'Skipped — HOST_IP not available' });
    }

    // 6. TLS for the new name (self-signed regen / provider re-issue / bundle apply)
    if (domainChanged) {
      try {
        await applyTlsTarget(tlsTarget, req, newDomain, hostIP, onEvent);
      } catch (err) {
        console.error('[Reconfigure] TLS update failed:', err);
        onEvent({ step: 'tls', status: 'error', message: err instanceof Error ? err.message : 'TLS update failed' });
        throw err;
      }
    } else {
      // Subdomain-only change: the certificate still covers the domain +
      // wildcard, but setDomain() above reset TLS automation to the internal
      // issuer — restore a stored external cert so it keeps being served.
      const stored = await tlsStorage.getCert();
      if (stored && (stored.mode === 'acme' || stored.mode === 'manual')) {
        await loadCertificateIntoCaddy(stored.certPem, stored.keyPem, stored.domains);
      }
    }
  }

  // A recovery bundle is also an authority repair. Re-apply it even when the
  // visible domain/subdomain strings already match: the protected identity or
  // encrypted certificate may be missing, stale, or unreadable. Ordinary
  // no-change reconfigure requests still skip TLS work.
  if (
    !domainChanged &&
    !subdomainsChanged &&
    (tlsTarget === 'names-bundle' || tlsTarget === 'byo-bundle')
  ) {
    try {
      await applyTlsTarget(tlsTarget, req, newDomain, hostIP, onEvent);
    } catch (err) {
      console.error('[Reconfigure] TLS authority repair failed:', err);
      onEvent({ step: 'tls', status: 'error', message: err instanceof Error ? err.message : 'TLS authority repair failed' });
      throw err;
    }
  }

  // 7. Defer Control Panel OAuth update until the final env/restart step.
  if (reconcileRequired) {
    onEvent({ step: 'sso_cp', status: 'running', message: 'Updating Control Panel SSO...' });
    onEvent({ step: 'sso_cp', status: 'done', message: 'Control Panel SSO update deferred until restart step' });
  }

  // 8. Update YouEye ID UI OAuth2 + UI env vars
  if (reconcileRequired) {
    onEvent({ step: 'sso_ui', status: 'running', message: 'Updating UI SSO...' });
    try {
      const uiSub = newSubdomains.ui || '';
      const uiHost = uiSub ? `${uiSub}.${newDomain}` : newDomain;

      // Get existing UI SSO config to preserve secrets
      const uiSSOStatus = await spineClient.getUISSO();
      if (uiSSOStatus.configured) {
        const pgCreds = await spineClient.getPostgresCredentials();
        const dbUrl = `postgresql://${pgCreds.user}:${encodeURIComponent(pgCreds.password)}@${pgCreds.host}:${pgCreds.port}/youeye_ui`;

        // We need to read the existing secrets from env file
        const existingSecrets = await getExistingUISecrets();

        await configureUIIdentitySSO({
          uiExternalUrl: `https://${uiHost}`,
          databaseUrl: dbUrl,
          jwtSecret: existingSecrets.jwtSecret || undefined,
        });
      }
      onEvent({ step: 'sso_ui', status: 'done', message: 'UI SSO updated' });
    } catch (err) {
      console.error('[Reconfigure] UI SSO update failed:', err);
      onEvent({ step: 'sso_ui', status: 'error', message: `UI SSO update failed: ${err}` });
      throw err;
    }
  }

  // 9. The server name (and title style): youeye.yaml and the dashboard, through the one rename path
  //    (lib/ui/server-name.ts). A failure is the change's: youeye.yaml keeps its old name, the rest of the change is
  //    applied, then the change ends with the error (a retry renames again). The apps take the name in step 11c.
  let uiNameFailure: string | null = null;
  if (req.site_name || req.site_name_style) {
    onEvent({ step: 'ui_db', status: 'running', message: 'Updating the server name...' });
    try {
      const { renameServer } = await import('@/lib/ui/server-name');
      const { writeUISiteName } = await import('@/lib/ui/site-name');
      // A Title Studio design given alone takes the server's name, so the dashboard and youeye.yaml agree.
      const siteName = req.site_name || (req.site_name_style?.mytitle ? newSiteName : undefined);
      if (siteName !== undefined) {
        const renamed = await renameServer(siteName, { style: req.site_name_style }, { followers: 'caller' });
        onEvent({ step: 'ui_db', status: 'done', message: renamed.branding ? 'Server name updated' : 'Server name updated; the dashboard is not installed' });
      } else if ((await spineClient.status()).ui?.installed) {
        await writeUISiteName({ style: req.site_name_style });
        onEvent({ step: 'ui_db', status: 'done', message: 'Title updated on the dashboard' });
      } else {
        onEvent({ step: 'ui_db', status: 'done', message: 'The dashboard is not installed; skipped' });
      }
    } catch (err) {
      const { uiSiteNameFailure } = await import('@/lib/ui/site-name');
      uiNameFailure = uiSiteNameFailure(err);
      console.error('[Reconfigure] The dashboard did not take the server name:', err);
      onEvent({ step: 'ui_db', status: 'error', message: `The dashboard did not take the server name: ${uiNameFailure}` });
    }
  }

  // 10. Refresh infrastructure containers (ensures DNS/DHCP leases are valid before restarting apps)
  if (reconcileRequired && installedApps.length > 0) {
    try {
      await restartPlatformDatabase();
      // Wait for postgres to be ready
      await new Promise((resolve) => setTimeout(resolve, 5000));
    } catch {
      // Postgres restart failed — apps may still work if DNS is valid
    }
  }

  // 11. Update installed apps (native and market)
  if (reconcileRequired && installedApps.length > 0) {
    const failures: string[] = [];
    let platformEnv: Record<string, string> | undefined;
    try {
      platformEnv = await (await import('@/lib/market/propagation')).platformEnvironment();
    } catch {
      // Best-effort, as step 11c is.
    }
    for (const app of installedApps) {
      onEvent({ step: `app_${app.appId}`, status: 'running', message: `Updating ${app.appId}...` });
      const warnings: string[] = [];
      try {
        await updateInstalledApp(app, oldDomain, newDomain, (m) => {
          warnings.push(m);
          if (/failed|unknown container/.test(m)) throw new Error(m);
          console.warn(`[Reconfigure] ${m}`);
        }, [journal.oldIdentityOrigin, configuredIdentityUrl], req.installedManifests?.get(app.appId), platformEnv);
        onEvent({
          step: `app_${app.appId}`,
          status: 'done',
          message: warnings.length ? `${app.appId} updated with warnings: ${warnings.join('; ')}` : `${app.appId} updated`,
        });
      } catch (err) {
        failures.push(app.appId);
        console.error(`[Reconfigure] Failed to update app ${app.appId}:`, err);
        onEvent({ step: `app_${app.appId}`, status: 'error', message: `${app.appId} failed: ${err}` });
      }
    }
    if (failures.length) throw new Error(`App URL updates failed: ${failures.join(', ')}. Retry the same URL change.`);
    // Connect files that use another app's address (`${peer.public_url}`) run again with the new one, now that every
    // app's record holds it: links and network connections alike, at once or at their app's start. Best-effort.
    try {
      const { markConnectionsForAddressChange } = await import('@/lib/bridges/manager');
      const connections = await markConnectionsForAddressChange();
      const { markLinksForAddressChange } = await import('@/lib/bridges/link-manager');
      const links = await markLinksForAddressChange();
      if (connections.length + links.length > 0) {
        console.log(`[Reconfigure] ${connections.length + links.length} connection(s) set up again with the new address`);
      }
    } catch (error) {
      console.warn(`[Reconfigure] Connections that use an app's address could not be set up again: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 11b. Propagate system language to installed Market-installed apps
  if (installedApps.length > 0) {
    try {
      const config = await settingsService.getRaw();
      const systemLang = config.language || 'en';
      for (const app of installedApps) {
        await propagateLanguageToApp(app, systemLang);
      }
    } catch {
      // Language propagation is best-effort — don't fail reconfigure
    }
  }

  // 11c. Propagate platform env vars (site name, timezone, locale) to all installed apps. Only an app that does
  //      not hold them yet is written and restarted: none after a reconfigure that changed none of them, and
  //      none of the apps step 11 just restarted with them.
  if (installedApps.length > 0) {
    try {
      const { propagateSettingsToApps } = await import('@/lib/market/propagation');
      await propagateSettingsToApps();
    } catch {
      // Platform env propagation is best-effort
    }
  }

  // 11d. Emit settings.changed event
  try {
    const { emitEvent } = await import('@/lib/events/emitter');
    emitEvent('settings.changed', {
      siteName: uiNameFailure ? currentConfig.site_name : newSiteName,
      domain: newDomain,
      domainChanged,
      subdomainsChanged,
    });
  } catch { /* best-effort */ }

  // 12. Restart the identity service so it picks up the new domain immediately
  // (cookie domain and issuer are derived from settings per-request, but the
  // settings cache and any warm OIDC state should not straddle a rename).
  if (reconcileRequired) {
    onEvent({ step: 'identity', status: 'running', message: 'Restarting YouEye ID...' });
    try {
      // youeye-id has no shell: Spine restarts it and answers once it serves its signing keys.
      await spineClient.restartIdentity();
      onEvent({ step: 'identity', status: 'done', message: 'YouEye ID restarted' });
    } catch (err) {
      console.warn('[Reconfigure] youeye-id restart failed (non-critical):', err);
      onEvent({ step: 'identity', status: 'done', message: 'YouEye ID restart skipped (it follows settings automatically)' });
    }
  }

  // 13. Write CP configuration after every durable client/app update.
  // Everything else must be done before this point.
  if (reconcileRequired) {
    // Reconcile any old route restored by a background repair that was already
    // in flight when the migration began. App metadata now names the new domain.
    await updateCaddyDomain(oldDomain, newDomain, oldSubdomains, newSubdomains);
    onEvent({ step: 'cp_env', status: 'running', message: 'Updating Control Panel environment (will restart)...' });
    const controlSub = newSubdomains.control || 'control';
    await configureControlPanelIdentitySSO({
      controlExternalUrl: `https://${controlSub}.${newDomain}`,
      settingsExternalUrl: `https://${newDomain}/settings`,
    });
    onEvent({ step: 'cp_env', status: 'done', message: 'Control Panel environment updated' });
  }

  // 14. Build result URL — the user-facing dashboard on the new domain.
  const uiSub = newSubdomains.ui || '';
  const newUrl = uiSub ? `https://${uiSub}.${newDomain}` : `https://${newDomain}`;

  await finishReconfigure({
    beforeRestart: req.beforeRestart,
    restart: reconcileRequired,
    persist: () => saveReconfigureJournal({ ...journal, phase: 'restart-pending' }),
    schedule: async () => {
      const result = await spineClient.restartControl(5);
      if (result.status !== 'scheduled') throw new Error('Control Panel restart was not acknowledged; retry the URL change');
    },
    scheduled: () => saveReconfigureJournal({ ...journal, phase: 'restart-scheduled', scheduledAt: Date.now() }),
    failed: () => saveReconfigureJournal({ ...journal, phase: 'applying' }),
    complete: () => {
      if (!uiNameFailure) onEvent({ step: 'complete', status: 'done', message: 'Configuration applied; reconnect at the new URL to verify service recovery' });
    },
  });
  if (uiNameFailure) {
    throw new Error(`The dashboard did not take the server name (${uiNameFailure}), so the server keeps its old name. Retry the same change.`);
  }

  return { newUrl };
}

// ─── Helper: Get existing UI SSO secrets ──────────────────

async function getExistingUISecrets(): Promise<{
  clientId: string;
  clientSecret: string;
  jwtSecret: string;
}> {
  try {
    const { readFile } = await import('fs/promises');
    const content = await readFile('/var/lib/youeye/ui/.env', 'utf-8');
    // As Spine writes it (values in single quotes once Spine rewrote the file), or bare.
    const { parseSavedEnv } = await import('@/lib/infrastructure/ui-configuration');
    const vars: Record<string, string> = Object.fromEntries(parseSavedEnv(content));
    return {
      clientId: vars.IDENTITY_CLIENT_ID || 'youeye-ui',
      clientSecret: vars.IDENTITY_CLIENT_SECRET || '',
      jwtSecret: vars.JWT_SECRET || '',
    };
  } catch {
    return { clientId: 'youeye-ui', clientSecret: '', jwtSecret: '' };
  }
}

// ─── Helper: Propagate language env var to a Market-installed app ──

/**
 * Read the app's frozen manifest, check if it has a language config,
 * and if so, update the container's environment variable via incus config set.
 */
async function propagateLanguageToApp(
  app: InstallMetadata,
  systemLang: string
): Promise<void> {
  try {
    // Language reaches the app via env_mapping with ${platform.locale}; the env mapping goes
    // to the main container only. The installed app's frozen copy, never the live catalog.
    const manifest = await fetchAppManifest(app.appId);
    const envMapping = manifest?.env_mapping ?? {};
    const localeEntry = Object.entries(envMapping).find(([, v]) => v.includes('${platform.locale'));
    if (!manifest || !localeEntry) return;

    const [envVar] = localeEntry;
    const main = manifest.containers.find((c) => c.primary) ?? manifest.containers[0];
    const containerName = getContainerName(app.appId, main.name, manifest.containers.length);
    const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(containerName)}`, {
      config: { [`environment.${envVar}`]: systemLang },
    });
    if (patched.type === 'error') throw new Error(patched.error || 'Incus refused');
  } catch {
    // Best-effort — app may not be running or manifest may not be available
  }
}
