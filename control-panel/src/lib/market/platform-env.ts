/**
 * Variable context for app manifests and setup files:
 * 1. buildCanonicalContext() — values for the registry's `${…}` names (docs/app-environment.md)
 * 2. resolveEnvMapping() — the app's env with those values substituted
 * 3. generateAppToken() — reads the protected installation credential for gateway access
 */

import { settingsService } from '@/lib/settings';
import { readSmtpPassword } from '@/lib/smtp/secrets';
import { getIdentityProviderConfig } from '@/lib/identity/provider';
import { getAppInternalIdentityBase } from '@/lib/identity/issuer';
import { installedRelease } from '@/lib/releases/installed-release';
import { getAppBridgeGatewayIP, provedAppProxyAddress, recordedAppNetwork } from '@/lib/incus/app-network';
import { APP_EXEC_PORT, CONTAINER_DOMAIN } from './constants';
import { getContainerName } from './engine-helpers';
import { routeVariables } from './app-routes';
import { aiModelValues } from './ai-jobs';
import type { AppManifest, InstallConfig, VariableContext } from './types';
import type { SsoClient } from './setup-context';
import { withAppLifecycle } from './update-admission';
import { resolvePath, resolveVariables } from './variables';
import { youeyeRequirementProblem } from './app-format/requires';
import { APP_NETWORK_VARIABLES, usesProxyAddress } from './app-format/variables';
import { readPlatformTimezone, timezoneWriteCount } from '@/lib/updates/auto-settings';

// ─── Platform Config Cache ────────────────────────────────

export interface PlatformContext {
  version: string;
  domain: string;
  siteName: string;
  timezone: string;
  locale: string;
}

let _platformCtx: PlatformContext | null = null;
let _platformCtxTimestamp = 0;
let _platformCtxZoneWrites = -1;
const PLATFORM_CTX_TTL = 10_000;

export async function getPlatformContext(): Promise<PlatformContext> {
  const now = Date.now();
  // A zone written since (Settings → Updates, setup) is read again at once.
  if (_platformCtx && now - _platformCtxTimestamp < PLATFORM_CTX_TTL && _platformCtxZoneWrites === timezoneWriteCount()) {
    return _platformCtx;
  }
  const zoneWrites = timezoneWriteCount();

  let version = '0.0.0';
  let siteName = 'YouEye';
  let domain = '';
  let language = 'en';

  // The installed release's version (never a version baked into Spine, which may be a reused older build).
  const release = await installedRelease();
  if (release) version = release.version;
  else console.warn('[platform-env] The installed release is unknown, using default version');

  try {
    const settings = await settingsService.getAll();
    siteName = settings.siteName || siteName;
    domain = settings.domain || domain;
    language = settings.language || language;
  } catch (err) {
    console.warn('[platform-env] Failed to fetch platform settings, using defaults:', err);
  }

  // The box's zone (youeye.yaml `timezone`), else the host's, else UTC: one reader for installs, updates, a
  // reconfigure and the propagation alike.
  const timezone = await readPlatformTimezone();

  _platformCtx = { version, domain, siteName, timezone, locale: language };
  _platformCtxTimestamp = now;
  _platformCtxZoneWrites = zoneWrites;
  return _platformCtx;
}

export function clearPlatformContextCache(): void {
  _platformCtx = null;
  _platformCtxTimestamp = 0;
}

/** The `${platform.*}` values as they are now (read fresh); `domain` falls back to the app's own when none is set. */
export async function platformRenderContext(appDomain = ''): Promise<VariableContext['platform']> {
  clearPlatformContextCache();
  const platform = await getPlatformContext();
  return {
    domain: platform.domain || appDomain,
    version: platform.version,
    locale: platform.locale,
    timezone: platform.timezone,
    site_name: platform.siteName,
  };
}

// ─── Platform variables every app container holds ─────────

/**
 * The platform variables every app container holds from its first start (install, reinstall, update) and gets
 * again after each settings change (`propagateSettingsToApps`): site name, timezone, locale and YouEye version, as
 * they are now.
 */
export async function platformVariables(): Promise<Record<string, string>> {
  clearPlatformContextCache();
  const platform = await getPlatformContext();
  return {
    YOUEYE_SITE_NAME: platform.siteName,
    YOUEYE_TIMEZONE: platform.timezone,
    YOUEYE_LOCALE: platform.locale,
    YOUEYE_PLATFORM_VERSION: platform.version,
  };
}

/**
 * `environment` with the platform variables added. A variable the app's manifest declares itself (`declared`) keeps
 * the app's value; every other platform variable takes the current one, also over an older value the container held.
 */
export function withPlatformVariables(
  environment: Record<string, string>,
  platform: Record<string, string>,
  declared: Iterable<string>,
): Record<string, string> {
  const own = new Set(declared);
  const next = { ...environment };
  for (const [key, value] of Object.entries(platform)) {
    if (!own.has(key)) next[key] = value;
  }
  return next;
}

// Runtime rendering reads a protected installation credential; it never mints.
export async function generateAppToken(appId: string): Promise<string> {
  return withAppLifecycle(appId, async () => {
  const { appServiceCredentials } = await import('../apps/service-credential-store');
  return appServiceCredentials.runtimeSecret(appId);
  });
}

// ─── Platform requirement ─────────────────────────────────

/** Refuse an app whose `requires.youeye` is newer than this box's YouEye build. */
export async function assertYouEyeRequirement(manifest: Pick<AppManifest, 'requires'>): Promise<void> {
  if (!manifest.requires) return;
  const problem = youeyeRequirementProblem(manifest.requires, (await getPlatformContext()).version);
  if (problem) throw new Error(problem);
}

// ─── Canonical Context Builder ────────────────────────────

export async function buildCanonicalContext(
  manifest: AppManifest,
  config: Pick<InstallConfig, 'appId' | 'subdomain' | 'domain' | 'aiSettings'> & Partial<Pick<InstallConfig, 'youeyeSignIn' | 'remoteAccess' | 'aiModels'>>,
  ssoResult?: SsoClient,
  dbPassword?: string,
  appToken?: string,
  /** If true, system services are at the app bridge gateway via proxy devices (per-app bridge model) */
  useProxyDevices?: boolean,
): Promise<Partial<VariableContext>> {
  const platform = await getPlatformContext();
  const domain = platform.domain || config.domain;
  const fqdn = `${config.subdomain}.${domain}`;
  const appUrl = `https://${fqdn}`;
  const containerCount = manifest.containers.length;

  const primaryContainer = manifest.containers.find(c => c.primary) || manifest.containers[0];
  const primaryContainerName = getContainerName(config.appId, primaryContainer?.name || 'main', containerCount);
  const primaryPort = primaryContainer?.port || 3000;

  // Sidecars: every container except the app's own.
  const sidecar: VariableContext['sidecar'] = {};
  for (const c of manifest.containers) {
    if (c === primaryContainer) continue;
    const host = `${getContainerName(config.appId, c.name, containerCount)}.${CONTAINER_DOMAIN}`;
    sidecar[c.name] = { host, url: c.port ? `http://${host}:${c.port}` : undefined };
  }

  const identity = await getIdentityProviderConfig();
  let systemProxyHost = '';
  let networkCidr: string | undefined;
  let proxyAddress: string | undefined;
  if (useProxyDevices) {
    systemProxyHost = await getAppBridgeGatewayIP(config.appId) || '';
    if (!systemProxyHost) {
      throw new Error(`Cannot build app network context for ${config.appId}: app bridge gateway not found`);
    }
    // An installation keeps its lease; only a new installation (reinstall, restore) gets another, rendered afresh.
    // No lease: ${app.network_cidr} stays unset, and a template that uses it fails to render (never renders '').
    networkCidr = (await recordedAppNetwork(config.appId))?.cidr || undefined;
    // Only read here; an install and an update make it first (`reserveAppProxyAddress`). Not proved: it stays unset too.
    if (usesProxyAddress(manifest)) proxyAddress = await provedAppProxyAddress(config.appId) ?? undefined;
  }
  const identityInternalUrl = useProxyDevices && ssoResult
    ? getAppInternalIdentityBase(ssoResult.slug) || `http://${systemProxyHost}:3002`
    : useProxyDevices ? `http://${systemProxyHost}:3002` : identity.internalUrl;
  const aiEnabled = config.aiSettings?.enabled === true;
  const pointerInferenceBase = aiEnabled && systemProxyHost
    ? `http://${systemProxyHost}:3003`
    : '';

  // The issuer kind of the app's client when it is known (an installed client keeps its kind until an update changes
  // it, or, for an app whose sign-in is a setup file, until sign-in is turned off and on), else the manifest's.
  const ssoIssuerBase = (ssoResult?.publicIssuer ?? manifest.sso?.public_issuer === true) ? identity.externalUrl : identityInternalUrl;
  const identityDisplayName = identity.name || `${platform.siteName || 'YouEye'} ID`;
  const ssoSlug = ssoResult?.slug || `youeye-app-${config.appId}`;
  const sharedDbHost = useProxyDevices ? systemProxyHost : `youeye-postgres.${CONTAINER_DOMAIN}`;

  const ctx: Partial<VariableContext> = {
    platform: {
      domain,
      version: platform.version,
      locale: platform.locale,
      timezone: platform.timezone,
      site_name: platform.siteName,
    },
    app: {
      id: config.appId,
      name: manifest.metadata.name,
      subdomain: config.subdomain,
      fqdn,
      url: appUrl,
      internal_url: `http://${primaryContainerName}.${CONTAINER_DOMAIN}:${primaryPort}`,
      ...(networkCidr ? { network_cidr: networkCidr } : {}),
      ...(proxyAddress ? { proxy_address: proxyAddress } : {}),
    },
    sidecar,
    ...(manifest.routes?.length ? { route: routeVariables(manifest, config.subdomain, domain) } : {}),
    secret: {},
    youeye: {
      // The per-app bridge gateway carries app→UI traffic. Control Panel owns
      // host-bound proxy devices on that gateway.
      gateway_url: useProxyDevices
        ? `http://${systemProxyHost}:3001/api/apps/v1`
        : 'http://localhost:3001/api/apps/v1',
      app_token: appToken || '',
    },
    database: { url: '', host: sharedDbHost, port: '5432', name: '', user: '', password: '' },
    sso: {
      slug: ssoSlug,
      // Split-channel OIDC. Back-channel (issuer/discovery) rides the app's INTERNAL
      // identity DNAT (http://<app-gw>:3002): domain-free, CA-free, isolation-proof.
      // Front-channel (authorize_url/logout_url) stays external for the browser.
      // A client with `public_issuer` (an OIDC client that refuses an http issuer) has the public https issuer
      // (identity/issuer.ts), reached through the box's own address and trusted through the box's CA bundle.
      issuer: ssoResult ? `${ssoIssuerBase}/application/o/${ssoSlug}/` : '',
      discovery_url: ssoResult ? `${ssoIssuerBase}/application/o/${ssoSlug}/.well-known/openid-configuration` : '',
      authorize_url: ssoResult ? `${identity.externalUrl}/application/o/authorize` : '',
      client_id: ssoResult?.clientId || '',
      client_secret: ssoResult?.clientSecret || '',
      callback_url: manifest.sso
        ? ssoResult?.callbackUrl ?? `${appUrl}${manifest.sso.callback_path.replace(/\$\{sso\.slug\}/g, ssoSlug)}`
        : '',
      logout_url: ssoResult ? `${identity.externalUrl}/application/o/${ssoSlug}/end-session/` : '',
      admin_group: manifest.sso?.admin_group ?? 'admin',
    },
    identity: {
      name: identityDisplayName,
      external_url: identity.externalUrl,
      internal_url: identityInternalUrl,
    },
    ai: {
      openai_base_url: pointerInferenceBase ? `${pointerInferenceBase}/v1` : '',
      anthropic_base_url: pointerInferenceBase,
      google_base_url: pointerInferenceBase,
      api_key: aiEnabled ? config.aiSettings?.runtimeCredential || '' : '',
      // Every ${ai.*} is empty while AI Settings are off (docs/app-environment.md).
      default_model: aiEnabled ? 'default' : '',
      utility_model: aiEnabled ? 'utility' : '',
      ...aiModelValues(aiEnabled ? config.aiModels : undefined),
    },
  };

  // The Docker API stand-in: Spine serves it on the app's gateway, only for apps with `exec:`.
  // No gateway (no app network): ${exec.docker_host} stays unset, so a template that uses it fails to render.
  if (manifest.exec?.length && systemProxyHost) {
    ctx.exec = { docker_host: `tcp://${systemProxyHost}:${APP_EXEC_PORT}` };
  }

  // An office app's server reaches Drive on the same gateway (port DRIVE_WOPI_PORT, lib/drive/container.ts). Office suites
  // open documents only from hosts their own settings name.
  if (manifest.opens?.wopi && systemProxyHost) ctx.opens = { wopi_host: systemProxyHost };

  // The credentials entries' user names (`${credential.<id>.username}`): chosen by the owner (app-sign-in.ts), else the
  // entry's. No file is read for an app whose entries have no id.
  if (manifest.credentials?.some((entry) => entry.id)) {
    const { readSignIn } = await import('./app-sign-in');
    ctx.credential = await readSignIn(config.appId, manifest);
  }

  // The app's notifications into YouEye: its addresses while they are on (app-notify.ts), every value empty otherwise.
  if (manifest.notify) {
    const { readNotifyVariables } = await import('./app-notify');
    ctx.notify = await readNotifyVariables(config.appId, systemProxyHost);
  }

  // YouEye sign-in only (`gate_bypass:`): the caller's choice (an install, an update, the switch), else the record's.
  if (manifest.gateBypass?.length) {
    let on = config.youeyeSignIn;
    if (on === undefined) {
      const [{ readInstallMetadata }, { youeyeSignInOn }] = await Promise.all([import('./metadata'), import('./public-access')]);
      on = youeyeSignInOn(await readInstallMetadata(config.appId));
    }
    ctx.access = { youeye_sign_in: on ? 'true' : 'false' };
  }

  // The box's home network (`${platform.lan_*}`) and an away-from-home app's switches (`${remote_access.*}`): absent
  // values stay unset, so a template that uses one fails to render (an install refuses earlier, remote-access.ts).
  const remoteAccess = manifest.capabilities?.remote_access;
  if (remoteAccess || /\$\{\s*(?:platform\.lan_|remote_access\.)/.test(JSON.stringify([manifest.env_mapping, manifest.containers, manifest.configFiles]))) {
    const homeNetwork = await import('./remote-access');
    const home = await homeNetwork.readHomeNetwork();
    Object.assign(ctx.platform!, homeNetwork.homeNetworkPlatform(home));
    if (remoteAccess) {
      let record = config.remoteAccess;
      if (!record) {
        const { readInstallMetadata } = await import('./metadata');
        record = homeNetwork.remoteAccessRecordOf(await readInstallMetadata(config.appId));
      }
      ctx.remote_access = homeNetwork.remoteAccessVariables(remoteAccess, record, home);
    }
  }

  // Database: the shared YouEye PostgreSQL, or the app's own database sidecar.
  const database = manifest.database;
  if (database?.mode === 'shared' && database.name && database.user) {
    const pw = dbPassword || '';
    ctx.database = {
      url: `postgresql://${database.user}:${pw}@${sharedDbHost}:5432/${database.name}`,
      host: sharedDbHost, port: '5432', name: database.name, user: database.user, password: pw,
    };
  } else if (database?.mode === 'own' && database.container && database.name) {
    const host = sidecar[database.container]?.host ?? '';
    const user = database.user || database.name;
    const pw = dbPassword || '';
    ctx.database = {
      url: `postgresql://${user}:${pw}@${host}:5432/${database.name}`,
      host, port: '5432', name: database.name, user, password: pw,
    };
  }

  // SMTP: only for apps that declare `smtp:`.
  if (manifest.capabilities?.smtp) {
    try {
      const settings = await settingsService.getAll();
      const smtpPassword = await readSmtpPassword();
      ctx.smtp = {
        host: settings.smtpHost || '',
        port: String(settings.smtpPort || 587),
        user: settings.smtpUsername || '',
        password: smtpPassword,
        from: settings.smtpFrom || '',
        security: settings.smtpRequireTls ? 'starttls' : 'none',
      };
    } catch {}
  }

  return ctx;
}

// ─── Env Mapping Resolver ─────────────────────────────────

/**
 * Resolve env_mapping: substitute ${...} references with canonical values.
 * Returns flat Record<string, string> ready for container injection.
 */
export function resolveEnvMapping(
  mapping: Record<string, string>,
  ctx: Partial<VariableContext>,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [envVar, template] of Object.entries(mapping)) {
    resolved[envVar] = template.replace(/\$\{([^}]+)\}/g, (match, path: string) => {
      const value = resolvePath(path.trim(), ctx);
      if (value === undefined) {
        // What an app trusts is never left as text: it says why there is no value.
        if ((APP_NETWORK_VARIABLES as readonly string[]).includes(path.trim())) return resolveVariables(match, ctx);
        console.warn(`[env_mapping] Unresolved variable: ${match} for env var ${envVar}`);
        return match; // Leave unresolved rather than crashing
      }
      return value;
    });
  }
  return resolved;
}

// ─── Env File Formatting ──────────────────────────────────

export function envToString(env: Record<string, string>): string {
  return (
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n'
  );
}
