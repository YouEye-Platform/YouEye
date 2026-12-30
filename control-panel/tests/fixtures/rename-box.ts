/**
 * A box with one app for rename tests (rename-render.spec.ts): install, rename, interrupt and put back; and for the
 * language change (tests/saved/app-language), which renders the app the same way.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path, { join } from 'node:path';
import ts from 'typescript';
import { containerOrder, fakeIncus, loadSource } from './update-provider-harness';
import { appFixture, nativeFixture } from './app-format';
import * as variables from '../../src/lib/market/variables';
import * as updateConfiguration from '../../src/lib/market/update-configuration';
import * as urls from '../../src/lib/reconfigure/urls';
import * as command from '../../src/lib/market/app-format/command';
import * as formatVariables from '../../src/lib/market/app-format/variables';
import * as environmentBase from '../../src/lib/bridges/environment-base';
import type { AppManifest } from '../../src/lib/market/types';

const PENDING = 'user.youeye.env-restart-pending';
const CLIENT = 'youeye-app-demo';

type Client = { redirect_uris: string[]; post_logout_redirect_uris: string[]; backchannel_logout_uri: string | null };
export type Case = {
  oldDomain: string; newDomain: string; oldSite: string; newSite: string; password: string; username: string;
  sso: 'on' | 'off' | 'none'; native: boolean; subdomain: string;
  /** More env declarations, and the gateway token the box keeps for the app. */
  env?: Record<string, string>; appToken?: string; ai?: Record<string, string>;
  /** The app is connected to YouEye AI and was given these models besides chat (its record's `aiModels`). */
  aiModels?: Record<string, string>;
  /** AI Settings on, with this state of the connection and this stored key (null: it cannot be read). */
  aiConnection?: { state: 'active' | 'disabled'; key: string | null };
  /** More lines at the end of the config file template. */
  file?: string[];
  /** The sign-in callbacks, when not the fixture's (`/oidc/${platform.domain}/${app.id}`, `/login`, an app scheme). */
  callback?: string; extraCallbacks?: string[];
  /** More declared secrets, and the ones no YouEye wrote (the store has no value for them). */
  secrets?: Record<string, { length: number }>; lost?: string[]; unreadable?: string[];
  /** The config file's path, when not `/config/app.yaml` (inside the app's `/config`). */
  filePath?: string;
  /**
   * OCI only: each container's `/config` is a custom volume (as a Market app's data folder), so its config files are
   * written through the volume, with their modes kept (`modes`).
   */
  volumes?: boolean;
};

const ENV = {
  AUTH: '${identity.external_url}', APP_URL: '${app.url}', PASS: '${secret.password}', USER: '${credential.signin.username}',
  COMPOSED: 'https://${app.subdomain}.${platform.domain}', CHOSEN: '${secret.password}:${app.url}:${platform.site_name}',
  NAME: '${identity.name}', SITE: '${platform.site_name}',
};
const SSO_ENV = {
  CALLBACK: '${sso.callback_url}', MIX: '${app.url},${sso.callback_url},${sso.authorize_url}', ISSUER: '${sso.issuer}',
  LOGOUT: '${sso.logout_url}', CLIENT_SECRET: '${sso.client_secret}', CHOSEN_CALLBACK: '${secret.password},${sso.callback_url}',
  EXTRA: '${app.url}/cb/${platform.domain}',
};
const FILE = [
  '# ${platform.site_name}', 'url: ${app.url}', 'password: ${secret.password}', 'user: ${credential.signin.username}',
  'hosts:', '  ${platform.site_name}: ${platform.domain}', '  ${app.id}: ${secret.password}',
  'block: |', '  root_url = ${app.url}', '  secret = ${secret.password}', '  name = ${platform.site_name}',
  'mixed: "${secret.password}@${app.fqdn}#${platform.site_name}"', 'identity: ${identity.external_url}',
];
const SSO_FILE = ['callback: ${sso.callback_url}', 'issuer: ${sso.issuer}', '"${sso.callback_url}": ${secret.password}'];

export function manifestFor(c: Case): AppManifest {
  const env = { ...ENV, ...(c.sso === 'none' ? {} : SSO_ENV), ...c.env };
  const template = [...FILE, ...(c.sso === 'none' ? [] : SSO_FILE), ...(c.file ?? []), ''].join('\n');
  const changes = {
    env, secrets: { password: { length: 24 }, ...c.secrets }, data: ['/config'],
    credentials: [{ id: 'signin', username: 'owner@example.com', password: 'password', label: 'Admin',
      choose: { username: 'email', password: true, change: 'restart' } }],
    files: [{ path: c.filePath ?? '/config/app.yaml', template }],
    ...(c.ai ? { ai: { env: c.ai } } : {}),
    ...(c.sso === 'none' ? {} : { sso: { callback: c.callback ?? '/oidc/${platform.domain}/${app.id}',
      extra_callbacks: c.extraCallbacks ?? ['/login', `app://oauth/${c.oldDomain}`], backchannel_logout: '/logout', public_issuer: true } }),
  };
  return c.native ? nativeFixture(changes)
    : appFixture({ ...changes, sidecars: [{ name: 'worker', image: `ghcr.io/example/worker@sha256:${'a'.repeat(64)}`, env }] });
}

/** A box with one app on it: its settings, stores, containers, files and OAuth client. */
export function box(c: Case, manifest: AppManifest = manifestFor(c)) {
  const settings = { domain: c.oldDomain, siteName: c.oldSite, language: 'en', smtpHost: 'smtp.mail.example', smtpUsername: 'mailer',
    smtpFrom: 'Box <box@mail.example>' };
  const identityUrl = () => `https://auth.${settings.domain}`;
  const signedIn = c.sso === 'on';
  const meta = {
    appId: 'demo', subdomain: c.subdomain, domain: c.oldDomain, desiredState: 'stopped',
    containers: manifest.containers.map(spec => ({ name: spec.name, containerName: `app-demo-${spec.name}`, type: spec.type })),
    credentials: manifest.credentials,
    // An app with its own network (`${app.network_cidr}`) keeps its lease.
    ...(JSON.stringify(manifest).includes('network_cidr') ? { usePerAppBridge: true } : {}),
    ...(c.aiConnection ? { aiConnection: { state: c.aiConnection.state }, usePerAppBridge: true } : {}),
    ...(signedIn ? { enableSSO: true, hasSSO: true, ssoClientId: CLIENT, ssoSlug: CLIENT } : {}),
    ...(c.aiModels ? { aiConnection: { externalInstallationId: 'market:demo:1', state: 'active' }, aiModels: c.aiModels } : {}),
    ...(c.volumes ? { storageVolumes: manifest.containers.map(spec => ({ appId: 'demo', name: `vol-app-demo-${spec.name}`, logicalName: 'config',
      pool: 'default', containerName: `app-demo-${spec.name}`, containerPath: '/config', type: 'config' as const, readOnly: false, backup: true })) } : {}),
  };
  const store: { password: string | null; username: string } = { password: c.password, username: c.username };
  const incus = fakeIncus();
  /** The containers' stops and starts, in order. */
  const restarts: string[] = [];
  /** Files inside containers: `${container}:${path}`. */
  const files = new Map<string, string>();
  /** The modes of files and folders on the containers' volumes (`volumes`), by the same keys; absent: as created. */
  const modes = new Map<string, string>();
  const volumeKey = (volume: string, at: string) => `${volume.replace(/^vol-/, '')}:/config${at === '/' ? '' : at}`;
  /** Faults: an env write, a file write, a container's start or the mode check after it refused. */
  const refuse = { envOf: '', fileOf: '', startOf: '', startOnceOf: '', modeOf: '' };
  let client: Client | undefined;
  const server = {
    incusRequest: async (method: string, path: string, body?: { config: Record<string, string> }) => {
      if (method === 'PATCH' && path.endsWith(`/${refuse.envOf}`)) return { type: 'error', error: 'test env write refused' };
      return incus.incusRequest(method, path, body);
    },
    incusDownloadFile: async (container: string, path: string) => {
      const content = files.get(`${container}:${path}`);
      if (content === undefined) throw new Error(`no ${path} in ${container}`);
      return Buffer.from(content);
    },
    incusUploadFile: async (container: string, path: string, content: Buffer) => {
      if (container === refuse.fileOf && path !== `/etc/${container}.env`) throw new Error('test file write refused');
      files.set(`${container}:${path}`, content.toString('utf8'));
    },
    execShell: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    // The mode check after a container's start (config-writer.ts enforceConfigFilePermissions): chmod, then stat.
    execInImagePath: async (container: string, args: string[]) => {
      if (args[0] === 'chmod') {
        if (container === refuse.modeOf) return { exitCode: 1, stdout: '', stderr: 'test chmod refused' };
        modes.set(`${container}:${args[2]}`, args[1]);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      const mode = modes.get(`${container}:${args.at(-1)}`);
      return mode ? { exitCode: 0, stdout: `${mode.replace(/^0+/, '')}\n`, stderr: '' } : { exitCode: 1, stdout: '', stderr: 'no such file' };
    },
    // A container's `/config` volume (`volumes`): its files are the container's, at `/config` + the volume path.
    incusInspectVolumeFile: async (_pool: string, volume: string, at: string) => {
      const key = volumeKey(volume, at);
      const content = files.get(key);
      if (content !== undefined) return { type: 'file', mode: modes.get(key) ?? '0644', size: Buffer.byteLength(content) };
      if (at === '/' || modes.has(key) || [...files.keys()].some(name => name.startsWith(`${key}/`))) {
        return { type: 'directory', mode: modes.get(key) ?? '0700' };
      }
      return null;
    },
    incusCreateVolumeDirectory: async (_pool: string, volume: string, at: string, mode: string) => { modes.set(volumeKey(volume, at), mode); },
    incusUploadVolumeFile: async (_pool: string, volume: string, at: string, content: Buffer, options?: { mode?: string }) => {
      const key = volumeKey(volume, at);
      if (key.startsWith(`${refuse.fileOf}:`)) throw new Error('test file write refused');
      files.set(key, content.toString('utf8'));
      // As Incus: a mode applies when the file is created.
      if (!modes.has(key)) modes.set(key, options?.mode ?? '0644');
    },
    incusDownloadVolumeFile: async (_pool: string, volume: string, at: string) => {
      const content = files.get(volumeKey(volume, at));
      if (content === undefined) throw new Error(`no ${at} in ${volume}`);
      return Buffer.from(content);
    },
  };
  const propagation = {
    ENV_RESTART_PENDING: PENDING,
    // As propagation.ts: a platform key every container gets, unless the manifest declares it for that container.
    getsPlatformKey: (app: { containers: Array<{ name: string; containerName: string }> }, m: AppManifest | null, containerName: string, key: string) => {
      const spec = m?.containers.find(c => c.name === app.containers.find(ct => ct.containerName === containerName)?.name);
      if (!m || !spec) return true;
      const own = { ...(spec.primary || m.containers.length === 1 ? m.env_mapping ?? {} : {}), ...(spec.environment ?? {}) };
      return !(key in own);
    },
    // The real one, over this box's Incus.
    writeContainerEnvironment: loadSource('lib/market/propagation.ts', (name) => name === '@/lib/incus/server' ? server : {}).writeContainerEnvironment,
    markEnvRestartPending: async (name: string) => {
      const patched = await server.incusRequest('PATCH', `/1.0/instances/${name}`, { config: { [PENDING]: '1' } });
      if (patched.type === 'error') throw new Error(patched.error);
    },
    clearEnvRestartPending: async (name: string) => {
      await server.incusRequest('PATCH', `/1.0/instances/${name}`, { config: { [PENDING]: '' } });
    },
  };
  const identityStore = { getClient: async () => client && {
    client_id: CLIENT, name: 'Demo', client_secret: 'client-secret', public_issuer: true, scopes: [], role_claim: null, ...client } };
  /** The app's other stored secrets (its own, its database password): fixed values that hold the old domain. */
  const aiKey = () => c.aiConnection ? c.aiConnection.key : c.aiModels ? 'ptr_key' : null;
  const stored = (name: string) => name === 'pointer_api_key' ? aiKey() : name === 'password' ? store.password : c.lost?.includes(name) ? null
    : name === 'db_password' && manifest.database || manifest.secrets.some(spec => spec.name === name) ? `${name}-${c.oldDomain}-K3y` : null;
  const secrets = { readAppSecret: async (_app: string, name: string) => {
    if (c.unreadable?.includes(name)) throw new Error(`EACCES: permission denied, open '${name}'`);
    return stored(name);
  } };
  /** The owner's values (`inputs:`) as the box keeps them. */
  const inputs = Object.fromEntries((manifest.inputs ?? []).map(input => [input.name, `given-${input.name}`]));
  /** The installs running now (install-tracker.ts), by app id; unreadable: the tracker cannot read its records. */
  const installing: string[] & { unreadable?: boolean } = [];
  /** The app queue's running job (app-queue.ts `runningAppJob`): an install, a bundle with its member apps, an update. */
  const queue: { running: { kind: 'install' | 'bundle' | 'update'; apps: string[] } | null } = { running: null };
  const stubs: Record<string, unknown> = {
    '@/lib/market/app-queue': { runningAppJob: () => queue.running && structuredClone(queue.running) },
    '@/lib/market/install-tracker': { getAllActiveInstalls: () => {
      if (installing.unreadable) throw new Error('test: an install record cannot be read');
      return installing.map(appId => ({ appId }));
    }, logOperationFailure: () => undefined },
    '@/lib/updates/auto-settings': { readPlatformTimezone: async () => 'UTC', timezoneWriteCount: () => 0 },
    '@/lib/settings': { settingsService: { getAll: async () => ({ ...settings }), getRaw: async () => ({ site_name: settings.siteName }) } },
    '@/lib/releases/installed-release': { installedRelease: async () => ({ version: '0.11.0' }) },
    '@/lib/identity/provider': {
      getIdentityProviderConfig: async () => ({ externalUrl: identityUrl(), internalUrl: 'http://id.youeye', name: '' }),
      createOAuthClient: async (next: { redirectUris: string[]; postLogoutRedirectUris: string[]; backchannelLogoutUri: string | null }) => {
        client = { redirect_uris: next.redirectUris, post_logout_redirect_uris: next.postLogoutRedirectUris,
          backchannel_logout_uri: next.backchannelLogoutUri };
      },
    },
    '@/lib/identity/store': identityStore,
    '@/lib/apps/service-credential-store': { appServiceCredentials: { runtimeSecret: async () => {
      if (!c.appToken) throw new Error('App service integration is not ready');
      return c.appToken;
    } } },
    '@/lib/infrastructure/secrets': secrets,
    '@/lib/incus/server': server,
    '../incus/server': server,
    // The containers' states as the fake Incus holds them; a stop and a start are logged (`restarts`).
    '@/lib/incus/snapshot': {
      containerState: async (name: string) => incus.instances.get(name)?.status ?? 'Stopped',
      stopContainerOrForce: async (name: string) => { restarts.push(`stop:${name}`); incus.instances.get(name)!.status = 'Stopped'; },
      startContainer: async (name: string) => {
        if (name === refuse.startOf) { restarts.push(`start-failed:${name}`); throw new Error(`test start of ${name} refused`); }
        if (name === refuse.startOnceOf) { refuse.startOnceOf = ''; restarts.push(`start-failed:${name}`); throw new Error(`test start of ${name} refused`); }
        restarts.push(`start:${name}`);
        incus.instances.get(name)!.status = 'Running';
      },
      waitForRunning: async () => undefined,
      stopTimeoutSec: () => 10,
    },
    '@/lib/apps/container-order': containerOrder(),
    '../incus/snapshot': { waitForContainerExec: async () => ({ shell: true }) },
    './engine-helpers': { getContainerName: (_id: string, name: string) => `app-demo-${name}` },
    '@/lib/market/engine-helpers': { getContainerName: (_id: string, name: string) => `app-demo-${name}` },
    './app-sign-in': { readSignIn: async () => ({ signin: { username: store.username } }) },
    './variables': variables,
    '@/lib/market/variables': variables,
    './update-configuration': updateConfiguration,
    '@/lib/market/update-configuration': updateConfiguration,
    './app-inputs': { appInputStore: {}, readStoredInputs: async () => ({}) },
    '@/lib/market/app-inputs': { readAppInputs: async () => ({ ...inputs }) },
    './propagation': propagation,
    '@/lib/market/propagation': propagation,
    '@/lib/market/update-admission': { withAppLifecycle: async (_id: string, work: () => Promise<unknown>) => work() },
    '@/lib/market/metadata': {
      readInstallMetadata: async () => structuredClone(meta),
      saveInstallMetadata: async (next: typeof meta) => { meta.domain = next.domain; },
    },
    './app-format/command': command,
    './app-format/variables': formatVariables,
    '@/lib/market/frozen-manifest': { readFrozenUpdateManifest: async () => frozen.manifest },
    '@/lib/smtp/secrets': { readSmtpPassword: async () => 'smtp-password' },
    '@/lib/identity/issuer': { getAppInternalIdentityBase: () => 'http://id.youeye:3002' },
    '@/lib/incus/app-network': { getAppBridgeGatewayIP: async () => '10.76.0.33', recordedAppNetwork: async () => ({ cidr: '10.76.0.32/27' }), provedAppProxyAddress: async () => '10.76.0.62' },
    '@/lib/market/ui-manifest-sync': { syncAppManifestObjectToUI: async () => {} },
    '@/lib/spine/client': { spineClient: { getLanParent: async () => ({ address: '192.168.1.10', prefix: 24 }) } },
    '@/lib/market/setup-runner': { setupFor: () => undefined },
    './urls': urls,
    '@/lib/bridges/environment-base': environmentBase,
    path: { default: path },
  };
  const resolve = (name: string) => stubs[name] ?? {};
  stubs['./metadata'] = stubs['@/lib/market/metadata'];
  stubs['./public-access'] = loadSource('lib/market/public-access.ts', resolve);
  stubs['./remote-access'] = loadSource('lib/market/remote-access.ts', resolve);
  stubs['../infrastructure/secrets'] = secrets;
  stubs['@/lib/market/manifest-secrets'] = loadSource('lib/market/manifest-secrets.ts', resolve);
  /** The installed manifest as the box reads it (null: it cannot be read). */
  const frozen: { manifest: AppManifest | null } = { manifest };
  const platform = loadSource('lib/market/platform-env.ts', resolve);
  stubs['./platform-env'] = platform;
  stubs['@/lib/market/platform-env'] = platform;
  stubs['./config-writer'] = stubs['@/lib/market/config-writer'] = loadSource('lib/market/config-writer.ts', resolve);
  stubs['@/lib/market/app-inputs-settings'] = loadSource('lib/market/app-inputs-settings.ts', resolve);
  // The engine under test: this tree's, or another commit's (`RENAME_ENGINE_SOURCE`, the differential check).
  const source = readFileSync(process.env.RENAME_ENGINE_SOURCE || join(import.meta.dirname, '../../src/lib/reconfigure/index.ts'), 'utf8');
  // Step 11b of an older engine (the language written into each app after step 11 rendered it) runs after each rename.
  const exported = ['updateInstalledApp', ...['renamePreflight', 'propagateLanguageToApp', 'applyLanguageToApp']
    .filter(name => new RegExp(`function ${name}\\(`).test(source))];
  const code = ts.transpileModule(`${source}\nexport { ${exported.join(', ')} };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const reconfigure: { updateInstalledApp?: (...args: unknown[]) => Promise<void>; renamePreflight?: (...args: unknown[]) => Promise<void>;
    propagateLanguageToApp?: (app: unknown, language: string) => Promise<void>;
    applyLanguageToApp?: (appId: string, locale: string) => Promise<boolean>;
    reconfigureErrorEvent?: (error: unknown) => { error: string; code?: string; httpStatus?: number; parts?: string[] } } = {};
  new Function('require', 'exports', code)(resolve, reconfigure);

  /** What an install on the box's current names renders with the stored values: env by container, files, client. */
  async function installRender() {
    platform.clearPlatformContextCache();
    const at = { appId: 'demo', subdomain: c.subdomain, domain: settings.domain,
      ...(aiKey() ? { aiSettings: { enabled: true, runtimeCredential: aiKey()! } } : {}), ...(c.aiModels ? { aiModels: c.aiModels } : {}) };
    const appUrl = `https://${c.subdomain}.${settings.domain}`;
    const dbPassword = stored('db_password') ?? undefined;
    const secret = Object.fromEntries(manifest.secrets.map(spec => [spec.name, stored(spec.name)]));
    const bridge = meta.usePerAppBridge === true;
    const prelim = await platform.buildCanonicalContext(manifest, at, undefined, dbPassword, c.appToken, bridge);
    prelim.secret = secret;
    prelim.input = { ...inputs };
    const callbacks = manifest.sso ? [manifest.sso.callback_path, ...manifest.sso.additional_callbacks]
      .map(callback => callback.startsWith('/') ? appUrl + variables.resolveVariables(callback, prelim) : callback) : [];
    const ctx = await platform.buildCanonicalContext(manifest, at,
      signedIn ? { clientId: CLIENT, clientSecret: 'client-secret', slug: CLIENT, publicIssuer: true, callbackUrl: callbacks[0] } : undefined,
      dbPassword, c.appToken, bridge);
    ctx.secret = secret;
    ctx.input = { ...inputs };
    if (c.sso === 'off') ctx.sso.callback_url = callbacks[0];
    const env: Record<string, Record<string, string>> = {};
    for (const spec of manifest.containers) {
      env[spec.name] = { ...(spec.primary ? platform.resolveEnvMapping(manifest.env_mapping, ctx) : {}),
        ...variables.resolveEnvironment(spec.environment ?? {}, ctx) };
    }
    const configs = Object.fromEntries(manifest.configFiles.map(spec => [configKey(spec, ctx), variables.resolveVariables(spec.template, ctx)]));
    const backchannel = manifest.sso?.backchannel_logout_path;
    const registered: Client | undefined = signedIn ? { redirect_uris: callbacks,
      post_logout_redirect_uris: [`https://${settings.domain}/`, `${appUrl}/`], backchannel_logout_uri: backchannel ? `${appUrl}${backchannel}` : null }
      : undefined;
    return { env, file: Object.values(configs)[0] ?? '', files: configs, client: registered };
  }

  /** A config file's place: `${container}:${path}`. */
  function configKey(spec: AppManifest['configFiles'][number], ctx: Parameters<typeof variables.resolveVariables>[1]) {
    const name = spec.container || manifest.containers.find(container => container.primary)!.name;
    return `app-demo-${name}:${variables.resolveVariables(spec.path, ctx)}`;
  }
  /** Where the install put each config file. */
  let configKeys: string[] = [];

  /** What the app holds now. */
  function state() {
    const env: Record<string, Record<string, string>> = {};
    let file = '';
    for (const { name, containerName, type } of meta.containers) {
      env[name] = type === 'lxd'
        ? Object.fromEntries((files.get(`${containerName}:/etc/${containerName}.env`) ?? '').split('\n').filter(Boolean)
          .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
        : Object.fromEntries(Object.entries(incus.instances.get(containerName)!.config)
          .filter(([key]) => key.startsWith('environment.')).map(([key, value]) => [key.slice('environment.'.length), value]));
    }
    const configs = Object.fromEntries(configKeys.map(key => [key, files.get(key) ?? '']));
    file = configs[configKeys[0]] ?? '';
    return { env, file, files: configs, client: client && structuredClone(client) };
  }

  async function install() {
    const render = await installRender();
    for (const { name, containerName, type } of meta.containers) {
      if (type === 'lxd') {
        incus.addInstance(containerName, 'Stopped');
        files.set(`${containerName}:/etc/${containerName}.env`, platform.envToString(render.env[name]));
      } else {
        incus.addInstance(containerName, 'Stopped', { config: Object.fromEntries(Object.entries(render.env[name])
          .map(([key, value]) => [`environment.${key}`, value])) });
      }
    }
    configKeys = Object.keys(render.files);
    for (const [key, content] of Object.entries(render.files)) files.set(key, content);
    client = render.client && structuredClone(render.client);
  }

  /** The box's settings move to `domain` and `siteName`, then the app follows (as reconfigureLocked runs it).
   * `manifestGone`: its installed manifest cannot be read, so the old domain is replaced in what it holds. */
  async function rename(from: string, to: string, siteName: string, { settingsMoved = true, manifestGone = false } = {}) {
    if (settingsMoved) settings.domain = to;
    settings.siteName = siteName;
    if (manifestGone) frozen.manifest = null;
    await reconfigure.updateInstalledApp!(meta, from, to, (message: string) => {
      if (!manifestGone || !message.includes('manifest unavailable')) throw new Error(message);
    }, [`https://auth.${from}`, `https://auth.${to}`], manifestGone ? undefined : manifest);
    // What reconfigureLocked ran on every app after step 11 until the gate of 0.11 found it (step 11b).
    await reconfigure.propagateLanguageToApp?.(meta, settings.language);
  }

  /**
   * The owner picks another language in Settings: the box's settings hold it, then the app follows (as the language
   * change runs it, lib/language/service.ts). true: the app was written or restarted. `saved: false`: the app is
   * reached before the box's settings hold it (the language change renders the locale it was given).
   */
  async function language(locale: string, { saved = true } = {}) {
    if (saved) settings.language = locale;
    return reconfigure.applyLanguageToApp!('demo', locale);
  }

  /** The check a change runs before it moves anything, on the box's current names; the progress lines it gave. `apps`:
   * the install records it is given (the case's app by default; none for a box whose only app has no record yet);
   * `runningBefore`: the installs that ran before the change listed the apps. */
  async function preflight(apps: Array<typeof meta> = [structuredClone(meta)], runningBefore: string[] = []) {
    const events: Array<{ step: string; status: string; message?: string }> = [];
    const error = await reconfigure.renamePreflight!(apps, settings.domain, undefined,
      (event: typeof events[number]) => events.push(event), runningBefore).then(() => undefined, (refusal: unknown) => refusal as Error & { code?: string });
    return { events, error };
  }

  return { manifest, meta, store, settings, refuse, files, incus, frozen, install, installRender, state, rename, preflight, installing, queue,
    language, restarts, modes,
    /** The last progress event a failed change sends (Settings and `youeye domain set` read its code). */
    errorEvent: (error: unknown) => reconfigure.reconfigureErrorEvent!(error),
    primary: () => meta.containers.find(container => manifest.containers.find(spec => spec.name === container.name)!.primary)!.containerName };
}

/** Every http(s) address's host in a value or file, except one inside a stored credential's own value. */
function addresses(text: string, credentials: string[]): string[] {
  const inside: Array<[number, number]> = [];
  for (const value of credentials.filter(Boolean)) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) inside.push([at, at + value.length]);
  }
  return [...text.matchAll(/https?:\/\/([^/\s"'#,:]+)/g)]
    .filter(match => !inside.some(([from, to]) => match.index! >= from && match.index! + match[0].length <= to))
    .map(match => match[1]);
}

/** The checks every state after a finished change passes, `domain` being the box's current one. */
export async function holdsCurrentNames(b: ReturnType<typeof box>, c: Case, domain: string, label: string) {
  const now = b.state();
  const expected = await b.installRender();
  assert.deepEqual(now.env, expected.env, `${label}: env as an install on ${domain} renders it`);
  assert.deepEqual(now.files, expected.files, `${label}: config files as an install on ${domain} renders them`);
  assert.deepEqual(now.client, expected.client, `${label}: OAuth client as an install on ${domain} registers it`);
  // Stored = env = file, for the password and the user name.
  for (const env of Object.values(now.env)) {
    assert.equal(env.PASS, b.store.password, `${label}: env password`);
    assert.equal(env.USER, b.store.username, `${label}: env user name`);
    assert.ok(env.CHOSEN.startsWith(`${b.store.password}:https://${c.subdomain}.${domain}:`), `${label}: composed password`);
  }
  const lines = now.file.split('\n');
  assert.equal(lines.find(line => line.startsWith('password: ')), `password: ${b.store.password}`, `${label}: file password`);
  assert.equal(lines.find(line => line.startsWith('user: ')), `user: ${b.store.username}`, `${label}: file user name`);
  assert.ok(lines.includes(`  secret = ${b.store.password}`), `${label}: file password in a block`);
  // Every address is on the box's current names.
  const credentials = [b.store.password!, b.store.username];
  // Random templates (the differential fuzz: FUZZ_ keys, fuzz_ lines) and GLUED_ keys may glue literal text to an
  // address: the equality with the install's render above covers them.
  const texts = [now.file.split('\n').filter(line => !line.startsWith('fuzz_')).join('\n'),
    ...Object.values(now.env).flatMap(env => Object.entries(env).filter(([key]) => !/^(FUZZ|GLUED)_/.test(key)).map(([, value]) => value)),
    ...(now.client ? [...now.client.redirect_uris, ...now.client.post_logout_redirect_uris, now.client.backchannel_logout_uri ?? ''] : [])];
  for (const host of texts.flatMap(text => addresses(text, credentials))) {
    if (host === '10.76.0.33') continue; // The gateway of the app's own network, never on the box's names.
    assert.ok(host === domain || host.endsWith(`.${domain}`), `${label}: ${host} is on ${domain}`);
  }
  if (now.client) {
    if (!c.extraCallbacks) assert.ok(now.client.redirect_uris.includes(`app://oauth/${c.oldDomain}`), `${label}: an app-scheme callback stays as written`);
    for (const env of Object.values(now.env)) assert.equal(env.CALLBACK, now.client.redirect_uris[0], `${label}: env callback = client`);
  }
}
