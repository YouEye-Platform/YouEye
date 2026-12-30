// managed-ai.ts run from its source against a stand-in YouEye AI, Incus and install record.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import * as environmentBase from '../../src/lib/bridges/environment-base';
import * as containerOrder from '../../src/lib/apps/container-order';
import * as aiSwitch from '../../src/lib/market/ai-switch';
import { setEnvFileValues } from '../../src/lib/market/app-inputs-settings';
import * as aiJobs from '../../src/lib/market/ai-jobs';
import * as refusal from '../../src/lib/market/managed-ai-refusal';
import * as updateConfiguration from '../../src/lib/market/update-configuration';
import { resolveVariables } from '../../src/lib/market/variables';
import * as modelJobs from '../../src/lib/pointer/model-jobs';

const require = createRequire(import.meta.url);
export const OWNER = { id: '10000000-0000-4000-8000-000000000001', name: 'Owner', isAdmin: true };
export const OTHER = { id: '10000000-0000-4000-8000-000000000002', name: 'Other', isAdmin: true };
export const INSTALL_ID = 'market:studio:20000000-0000-4000-8000-000000000002';

export const model = (name: string) => ({ model: name, name: name.toUpperCase(), provider: 'LocalAI' });
export const jobs = (kinds: Record<string, string[]>) => Object.entries(kinds).map(([kind, names]) => ({ kind, models: names.map(model) }));
export const group = (id: string, kinds?: Record<string, string[]>, more: object = {}) => ({ id, name: id, isDefault: id === 'home',
  enabledModelCount: kinds ? Object.values(kinds).flat().length : 2, connectedProviderCount: 1, unavailableRouteCount: 0, status: 'available',
  ...(kinds ? { jobs: jobs(kinds) } : {}), ...more });

const oci = (name: string, primary = false, environment: Record<string, string> = {}) =>
  ({ name, type: 'oci', primary, environment, volumes: [] });
export const studio = (more: object = {}) => ({ metadata: { id: 'studio', name: 'Studio' }, version: '1', capabilities: { ai_api: true },
  env_mapping: { KEY: '${ai.api_key}', IMAGES: '${ai.image_model}', SEARCH: '${ai.embedding_model}', PLAIN: 'x' },
  containers: [oci('main', true), oci('nginx')], configFiles: [], ...more });
export { oci };

export const connected = (state = 'active') => ({ externalInstallationId: INSTALL_ID, pointerInstallationId: 'pi', pointerInstanceId: 'inst',
  ownerUserId: OWNER.id, pointerOwnerId: 'po', modelGroupId: 'home', groupName: 'home', keyPreview: 'ptr_old…',
  credentialSecret: 'pointer_api_key', defaultModel: 'default', state });

export function world(options: {
  meta?: object; manifest?: any; groups?: any[]; containers?: Record<string, Record<string, string>>; state?: string; failRestarts?: number; noKinds?: boolean; pointerDown?: boolean; secrets?: Record<string, string>;
  /** Runs while YouEye AI is asked for the app's connection. */
  whileAsked?: (meta: any) => void;
} = {}) {
  const manifest = options.manifest ?? studio();
  const groups = options.groups ?? [group('home', { chat: ['gpt'] })];
  const calls: string[] = [];
  // Whether the app's lock was held each time YouEye AI was asked for the connection.
  const asked: boolean[] = [];
  let held = 0;
  const secrets: Record<string, string> = { pointer_api_key: 'ptr_key', ...options.secrets };
  const files: Record<string, string> = {};
  const env: Record<string, Record<string, string>> = options.containers ?? {};
  let failing = options.failRestarts ?? 0;
  let meta: any = { appId: 'studio', subdomain: 'studio', domain: 'box.test', databaseMode: 'none', desiredState: 'running', enabled: true,
    containers: manifest.containers.map((spec: any) => ({ name: spec.name, containerName: spec.primary ? 'app-studio' : `app-studio-${spec.name}`, type: spec.type })),
    ...options.meta };
  for (const container of meta.containers) env[container.containerName] ??= {};
  const pointer: Record<string, any> = {};
  const installation = (id: string, groupId: string, state: string) => ({ externalInstallationId: id, app: { id: 'studio' },
    pointer: { installationId: 'pi', instanceId: 'inst' }, routingOwner: { id: 'po', state: 'active', externalSubject: OWNER.id, displayName: 'Owner' },
    state, groupId, credential: { preview: 'ptr_old…', revoked: false, deliveryState: 'acknowledged' }, drift: { codes: [] } });
  if (meta.aiConnection) pointer[INSTALL_ID] = installation(INSTALL_ID, meta.aiConnection.modelGroupId, options.state ?? meta.aiConnection.state);
  const read = (id: string) => {
    if (!pointer[id]) throw new Error('Not found (installation_not_found)');
    const chosen = groups.find((candidate) => candidate.id === pointer[id].groupId);
    return { ...pointer[id], selectedGroup: chosen ? { id: chosen.id, name: chosen.name, modelCount: chosen.enabledModelCount, jobs: chosen.jobs } : null };
  };
  const mocks: Record<string, unknown> = {
    './metadata': { readInstallMetadata: async () => structuredClone(meta), saveInstallMetadata: async (next: any) => { meta = structuredClone(next); calls.push('save'); } },
    './frozen-manifest': { readInstalledAppManifest: async () => manifest },
    './platform-env': {
      buildCanonicalContext: async (_manifest: any, config: any, sso?: any, dbPassword?: string, appToken?: string) => ({
        ai: { api_key: config.aiSettings.runtimeCredential ?? '', default_model: config.aiSettings.enabled ? 'default' : '',
          utility_model: config.aiSettings.enabled ? 'utility' : '', ...aiJobs.aiModelValues(config.aiModels) },
        database: { password: dbPassword ?? '' }, sso: { client_secret: sso?.clientSecret ?? '' }, youeye: { app_token: appToken ?? '' }, secret: {} }),
      generateAppToken: async () => 'token',
      resolveEnvMapping: (mapping: Record<string, string>, ctx: any) => Object.fromEntries(Object.entries(mapping)
        .map(([name, template]) => [name, resolveVariables(template, ctx)])),
    },
    './update-configuration': updateConfiguration,
    './config-writer': {
      writeConfigFileToStorage: async (name: string, file: any, ctx: any) => { files[`${name}:${file.path}`] = resolveVariables(file.template, ctx); },
      enforceConfigFilePermissions: async () => undefined,
    },
    '@/lib/incus/app-network': { appReachOf: () => ({}), getAppBridgeGatewayIP: async () => '10.0.0.1', addSystemProxyDevices: async () => undefined,
      getSystemServices: async () => [], applyAppEgressAcl: async () => undefined, removeSystemProxyServiceDevices: async () => undefined },
    '@/lib/incus/server': { incusRequest: async (method: string, url: string, body?: any) => {
      const name = url.split('/').at(-1)!;
      if (method === 'GET') return { type: 'sync', metadata: { config: { ...env[name] } } };
      calls.push(`write:${name}`);
      for (const [key, value] of Object.entries(body.config as Record<string, string>)) if (value === '') delete env[name][key]; else env[name][key] = value;
      return { type: 'sync' };
    },
    incusInspectInstanceFile: async (name: string, file: string) => `${name}:${file}` in files ? 'file' : null,
    incusDownloadFile: async (name: string, file: string) => Buffer.from(files[`${name}:${file}`]),
    incusUploadFile: async (name: string, file: string, data: Buffer, how: any) => {
      if (how?.mode !== '0600') throw new Error('a file with a key is the owner\'s alone');
      calls.push(`file:${name}`); files[`${name}:${file}`] = data.toString('utf8');
    } },
    '@/lib/infrastructure/oci-deployer': { restartContainerAndWait: async (name: string) => {
      calls.push(`restart:${name}`);
      if (failing > 0) { failing -= 1; throw new Error('it does not start'); }
    } },
    '@/lib/apps/container-order': containerOrder,
    './app-inputs-settings': { setEnvFileValues },
    './ai-switch': aiSwitch,
    './app-inputs': { readAppInputs: async () => ({}) },
    '@/lib/infrastructure/secrets': {
      readAppSecret: async (_app: string, name: string) => secrets[name] ?? null,
      writeAppSecret: async (_app: string, name: string, value: string) => { secrets[name] = value; },
      deleteAppSecret: async (_app: string, name: string) => { delete secrets[name]; },
    },
    '@/lib/identity/store': { getClient: async (id: string) => id === 'studio-client' ? { client_secret: 'client-secret' } : null, getUserById: async (id: string) => id === OWNER.id ? { id, username: 'owner', name: 'Owner', is_admin: true, is_active: true } : null },
    './update-admission': { withAppLifecycle: async (_app: string, work: () => unknown) => {
      held += 1;
      try { return await work(); } finally { held -= 1; }
    } },
    '@/lib/pointer/managed-apps': {
      readPointerManagedApp: async (id: string) => { asked.push(held > 0); options.whileAsked?.(meta); return read(id); },
      readPointerModelKinds: async () => { if (options.noKinds) throw new Error('not now'); return groups.some((item) => item.jobs) ? [...modelJobs.AI_JOB_KINDS] : null; },
      // Each administrator's own groups: another one's hold what is theirs.
      listPointerActorGroups: async (actor: any) => { if (options.pointerDown) throw new Error('fetch failed'); return actor.id === OWNER.id ? groups : [group('theirs', { chat: ['x'], image: ['their-image'] })]; },
      changePointerManagedAppGroup: async (input: any) => { calls.push(`group:${input.groupId}`); pointer[input.externalInstallationId].groupId = input.groupId; return read(input.externalInstallationId); },
      archivePointerManagedApp: async (id: string) => { calls.push('archive'); delete pointer[id]; },
      archivePointerManagedAppIfPresent: async (id: string) => { if (options.pointerDown) throw new Error('fetch failed'); calls.push(`archive:${id}`); delete pointer[id]; },
      ensurePointerManagedApp: async (input: any) => {
        pointer[input.externalInstallationId] = { ...installation(input.externalInstallationId, input.groupId, 'active'), credential: { preview: 'ptr_new…', revoked: false } };
        return { installation: read(input.externalInstallationId), credentialDelivery: { id: 'd', credential: 'ptr_fresh' } };
      },
      acknowledgePointerCredential: async () => undefined,
      setPointerManagedAppEnabled: async (id: string, on: boolean) => { calls.push(`key:${on ? 'on' : 'off'}`); pointer[id].state = on ? 'active' : 'disabled'; return read(id); },
    },
    '../bridges/environment-base': environmentBase,
    './ai-jobs': aiJobs,
    './managed-ai-refusal': refusal,
    '../pointer/model-jobs': modelJobs,
  };
  const api: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(import.meta.dirname, '../../src/lib/market/managed-ai.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports: api, console, Error, Buffer, require(name: string) {
    if (name in mocks) return mocks[name];
    if (name === 'crypto') return require(name);
    throw new Error(`Unexpected module ${name}`);
  } });
  return { api, calls, asked, env, files, secrets, pointer, groups, meta: () => meta, restarts: () => calls.filter((call) => call.startsWith('restart:')) };
}
