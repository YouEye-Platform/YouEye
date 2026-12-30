/**
 * An install as the Market engine runs it (engine.ts `installApp` to its rollback) over a small world: the engine,
 * the container deployers, the app's jobs and the pure readers are the real ones; Incus is a fake that can fail at
 * one step, and everything else on the box answers "nothing there". A module the world does not know answers
 * undefined, so an install that gets further than a test needs may stop on its own: tests look at what happened first.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import type { AppManifest, InstallEvent } from '../../src/lib/market/types';

const SRC = path.join(process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '../..'), 'src');
const nodeRequire = createRequire(import.meta.url);
/** Compiled once for all worlds of a run. */
const compiled = new Map<string, string>();

/** Loaded from the source, over the world's mocks. */
const REAL = new Set([
  'lib/market/engine', 'lib/market/variables', 'lib/market/app-format/command', 'lib/market/app-format/inputs',
  'lib/market/app-format/oci', 'lib/market/engine-helpers', 'lib/market/app-routes', 'lib/market/app-jobs',
  'lib/market/instance-ownership', 'lib/market/managed-ai-refusal', 'lib/market/app-image-file', 'lib/market/setup-output',
  'lib/infrastructure/oci-deployer', 'lib/infrastructure/lxd-deployer', 'lib/infrastructure/deploy-error',
  'lib/infrastructure/image-fetch-retry', 'lib/infrastructure/base-image', 'lib/apps/autostart-order',
  'lib/apps/container-order', 'lib/apps/roles', 'lib/incus/operations', 'lib/incus/platform-autorestart',
  'lib/incus/unanswered', 'lib/market/app-inputs', 'lib/market/public-access', 'lib/market/constants',
  'lib/market/job-message', 'lib/market/safe-text', 'lib/market/app-format/variables',
]);

export type IncusFailure =
  | { at: 'image' | 'create' | 'start' | 'configure' | 'read-back'; error: string }
  | { at: 'earlier-operation' }
  | { at: 'never-runs' };

export interface EngineWorldOptions {
  manifest: AppManifest;
  fail?: IncusFailure | null;
  /** What a job's command answers. */
  job?: { exitCode: number; stdout?: string; stderr?: string };
  /** YouEye ID's access records (admission/store.ts); a small stand-in unless a test brings its own. */
  admission?: Record<string, unknown>;
  mocks?: Record<string, unknown>;
}

export function engineWorld(options: EngineWorldOptions) {
  const appId = options.manifest.metadata.id;
  const state = {
    fail: options.fail ?? null as IncusFailure | null,
    instances: new Map<string, { status: string; config: Record<string, string> }>(),
    metadata: null as Record<string, unknown> | null,
    lease: null as Record<string, unknown> | null,
    listed: null as Record<string, unknown> | null,
    secrets: new Map<string, string>(),
    policy: null as { state: string; ownerId: string; installationId: string } | null,
    installations: 0,
    commands: [] as Array<{ name: string; command: string[] }>,
    log: [] as string[],
  };
  const sync = (metadata: unknown = {}) => ({ type: 'sync', status: 'Success', status_code: 200, metadata });
  const refused = (error: string, code = 400) => ({ type: 'error', error, error_code: code, status_code: 0 });
  const failed = (error: string) => ({ type: 'async', operation: '/1.0/operations/failed', metadata: { id: 'failed', error } });
  let operationError = '';
  const failing = (at: string) => (state.fail && 'error' in state.fail && state.fail.at === at ? state.fail.error : null);
  const incusRequest = async (method: string, route: string, body?: any) => {
    const instance = /^\/1\.0\/instances\/([^/?]+)(\/state)?$/.exec(route);
    if (route.startsWith('/1.0/operations?')) {
      return sync(state.fail?.at === 'earlier-operation' ? { running: [{ id: 'old', status_code: 103, may_cancel: false,
        resources: { instances: options.manifest.containers.map((_c, index) => `/1.0/instances/app-${appId}${index ? `-${index}` : ''}`)
          .concat(options.manifest.containers.map((container) => `/1.0/instances/app-${appId}-${container.name}`)) } }] } : {});
    }
    if (route.startsWith('/1.0/operations/failed')) {
      return sync({ id: 'failed', status: 'Failure', status_code: 400, err: operationError });
    }
    if (route.startsWith('/1.0/operations/old')) return sync({ id: 'old', status: 'Running', status_code: 103 });
    if (method === 'POST' && route === '/1.0/instances') {
      const error = failing('image') ?? failing('create');
      if (error) { operationError = error; return failed(error); }
      state.instances.set(body.name, { status: 'Stopped', config: body.config });
      return sync();
    }
    if (instance) {
      const found = state.instances.get(instance[1]);
      if (!found) return refused('Instance not found', 404);
      if (instance[2] && method === 'PUT') {
        const error = failing('start');
        if (error) return refused(error);
        if (state.fail?.at !== 'never-runs') found.status = 'Running';
        return sync();
      }
      if (instance[2]) {
        const error = failing('read-back');
        return error ? refused(error) : sync({ status: found.status });
      }
      if (method === 'PATCH') Object.assign(found.config, body.config);
      if (method === 'DELETE') state.instances.delete(instance[1]);
      return sync({ name: instance[1], status: found.status, config: found.config, devices: {}, expanded_devices: {} });
    }
    return sync([]);
  };
  const nothing = async () => undefined;
  const mocks: Record<string, any> = {
    'lib/incus/server': {
      incusRequest,
      execCommand: async (_name: string, command: string[]) => ({ exitCode: 0, stdout: command.includes('psql') ? '' : '', stderr: '' }),
      execShell: async () => ({ exitCode: 0, stdout: 'ready', stderr: '' }),
      execInImagePath: async (name: string, command: string[]) => {
        state.commands.push({ name, command });
        return { exitCode: 0, stdout: '', stderr: '', ...options.job };
      },
      incusUploadFile: nothing, incusUploadLocalFile: nothing, incusDownloadFile: nothing,
    },
    'lib/incus/container-ip': { getContainerIP: async (name: string) => (name === 'youeye-ui' ? '192.0.2.20' : null) },
    'lib/incus/snapshot': { waitForContainerExec: async () => ({ shell: true }), restartContainer: nothing, stopTimeoutSec: () => 60 },
    'lib/incus/oci-image-volumes': { diskMountPaths: () => [], imageVolumeDevicesFor: async () => ({}), localImageVolumes: nothing,
      imageConfigFor: async () => ({ user: '' }) },
    'lib/incus/nic-ipv6': { devicesWithNicIpv6: (nic: unknown) => nic, nicIpv6Gate: async () => false },
    'lib/incus/app-network': {
      withAppNetworkOperationLock: (_id: string, _what: string, work: () => unknown) => work(),
      createAppNetwork: async () => (state.lease = { bridgeName: 'yeapp1', subnetCIDR: '192.0.2.0/27', state: 'active' }),
      getAppNetworkLease: async () => state.lease, deleteAppNetwork: async () => { state.lease = null; },
      markAppNetworkCleanupPending: async (_id: string, _stage: string, why: string) => { state.log.push(`cleanup pending: ${why}`); if (state.lease) state.lease.state = 'cleanup_pending'; },
      buildAppNIC: async () => ({ eth0: { type: 'nic', network: 'yeapp1' } }),
      AppNetworkOperationConflictError: class extends Error { name = 'AppNetworkOperationConflictError'; },
      removalModeOf: () => null, getSystemServices: () => ({}),
    },
    'lib/market/update-admission': {
      withAppInventory: (work: () => unknown) => work(), withAppLifecycle: (_id: string, work: () => unknown) => work(),
      withUserOperationLockWait: (work: () => unknown) => work(),
    },
    'lib/market/app-ports': { withPortReservation: (_id: string, work: () => unknown) => work(), planAppPorts: async () => ({ ports: [], held: [], warnings: [] }),
      withConnect: (value: unknown) => value, keptPortsOf: nothing, applyAppPorts: nothing },
    'lib/market/source': { sourceTakesPublicAccess: () => true, OFFICIAL_MARKET_SOURCE_ID: 'official' },
    'lib/market/household-folders': { keptFoldersOf: () => undefined, prepareHouseholdFolders: async () => ({ installed: [], record: async () => undefined }) },
    'lib/market/metadata': {
      readInstallMetadata: async () => structuredClone(state.metadata), saveInstallMetadata: async (value: Record<string, unknown>) => { state.metadata = JSON.parse(JSON.stringify(value)); },
      readRetainedInstallMetadata: async () => null, listInstalledApps: async () => (state.metadata ? [state.metadata] : []), listRetainedApps: async () => [],
      removeInstallMetadata: async () => { state.metadata = null; }, removeInstallMetadataRecord: async () => { state.metadata = null; },
    },
    'lib/market/installed-apps': { getInstalledApp: async () => state.listed, removeInstalledApp: async () => { state.listed = null; },
      upsertInstalledApp: async (app: Record<string, unknown>) => { state.listed = app; } },
    'lib/market/remote-access': { homeNetworkNeeds: () => ({ any: false }) },
    'lib/market/app-sign-in': { planInstallSignIn: () => ({ passwords: {}, usernames: {} }), appSignInStore: { read: nothing, write: nothing, remove: nothing } },
    'lib/market/app-reach': { installAccessMode: () => 'owner_only', installReach: () => ({ record: {}, installing: {} }) },
    'lib/market/app-devices': { planAppDevices: async () => ({ slots: [], usb: [], gpu: null, warnings: [] }) },
    'lib/market/usb-devices': { usbDevicesFor: () => ({}) },
    'lib/market/gpu': { containerImage: (spec: { image: string }) => spec.image, gpuDevicesFor: () => ({}), recordedGpuPlacement: () => ({ held: [] }),
      gpuPlacementRecord: () => ({}), gpuVariables: () => ({}) },
    'lib/market/storage': { ensureAppStorage: async () => [], findAppOwnedVolumes: async () => [], deleteAppStorage: nothing, volumesForContainer: () => [] },
    'lib/market/native-artifact': { stageMarketNativeArtifacts: async () => ({ byContainerName: new Map(), cleanup: async () => undefined }), recoveredNativeArtifacts: () => [] },
    'lib/market/platform-env': { platformVariables: async () => ({ TZ: 'Etc/UTC' }), getPlatformContext: async () => ({ siteName: 'Home', timezone: 'Etc/UTC', locale: 'en' }),
      buildCanonicalContext: async () => ({ app: { id: appId } }), resolveEnvMapping: () => ({}), generateAppToken: async () => 'made-up-app-token-0123456789',
      withPlatformVariables: (environment: Record<string, string>, platform: Record<string, string>) => ({ ...platform, ...environment }) },
    'lib/market/manifest-secrets': { secretGenerator: () => () => 'made-up-generated-password', credentialRecords: () => [] },
    'lib/market/install-tracker': { recordInstallContainers: () => undefined, describeErrorChainForLog: String, logOperationFailure: () => '' },
    'lib/market/config-writer': { writeAllConfigFiles: async () => { const error = failing('configure'); if (error) throw new Error(error); },
      enforceAllConfigFilePermissions: nothing, deepestConfigStorageMount: (mounts: unknown[]) => mounts[0] ? { mount: mounts[0], relativePath: 'demo.conf' } : null },
    'lib/market/reconciler': {
      closeAbandonedAccessRecord: nothing, isAppRegisteredWithUI: async () => state.listed !== null,
      // As the real one (its own tests: removal-finished-later.spec.ts): the failed install's open record is closed.
      closeFailedInstallRecord: async () => { if (state.policy) state.policy.state = 'deleted'; state.log.push('access record closed'); },
    },
    'lib/market/youeye-requirement': { assertYouEyeRequirement: nothing },
    'lib/market/setup-runner': { installSetupPlan: () => [], setupFor: () => undefined, SetupStepError: class extends Error {} },
    'lib/market/managed-notify': { boxManagedNotify: async () => ({ beforeInstall: nothing, installedSetup: nothing }) },
    'lib/market/health': { waitForHealthCheck: async () => true },
    'lib/market/ui-registrations-cache': { forgetUIRegistrations: () => undefined },
    'lib/admission/retained-data': { prepareRetainedAdoption: nothing },
    'lib/admission/store': options.admission ?? {
      ensureAppAdmission: async ({ actorId }: { actorId: string }) => {
        if (!state.policy || state.policy.state === 'deleted') {
          state.policy = { state: 'pending', ownerId: actorId, installationId: `10000000-0000-4000-8000-00000000000${++state.installations}` };
        }
        return state.policy;
      },
      getAdmissionResourceOwners: async () => ({}),
    },
    'lib/infrastructure/secrets': {
      getOrCreateAppSecret: async (_id: string, name: string, make: () => string) => { if (!state.secrets.has(name)) state.secrets.set(name, make()); return state.secrets.get(name); },
      deleteAllAppSecrets: async () => state.secrets.clear(), readAppSecret: async (_id: string, name: string) => state.secrets.get(name) ?? null,
      generatePassword: () => 'made-up-generated-password',
    },
    'lib/apps/service-credential-runtime': { assertPrivateCredentialMapping: () => undefined, assertPrivateCredentialConfig: () => undefined },
    'lib/apps/service-credential-bridge': { AppServiceIntegrationPending: class extends Error {}, revokeAppCredential: nothing, activateProvisionedCredential: nothing },
    'lib/apps/pihole-api': { getCNAMERecords: async () => [], getDNSRecords: async () => [] },
    'lib/bridges/store': { getPendingBridgesForTarget: async () => [] },
    'lib/bridges/manager': { getBridgesForApp: async () => [], deleteBridge: async () => true },
    'lib/caddy/client': { getRoutes: async () => [], removeRoute: nothing },
    'lib/identity/provider': { getIdentityProviderConfig: async () => ({ name: 'YouEye ID' }) },
    'lib/identity/store': { getClient: async () => null, getUserById: nothing },
    fs: { ...nodeRequire('node:fs'), existsSync: () => false, readFileSync: () => 'fixture' },
    'fs/promises': { ...nodeRequire('node:fs/promises'), readFile: async () => 'fixture' },
    ...options.mocks,
  };
  const loaded = new Map<string, unknown>();
  const quiet = { log() {}, info() {}, warn: (...text: unknown[]) => { state.log.push(text.map(String).join(' ')); }, error: (...text: unknown[]) => { state.log.push(text.map(String).join(' ')); } };
  // Waits pass at once.
  const soon = (run: () => void, _ms?: number) => setImmediate(run) as unknown;
  const permissive = (name: string) => new Proxy({}, { get: (_target, property) => {
    if (property === '__esModule') return true;
    if (property === 'then') return undefined;
    return async function unknown() { void name; return undefined; };
  } });
  const load = (name: string): unknown => {
    if (loaded.has(name)) return loaded.get(name);
    if (name in mocks) {
      const mock = mocks[name];
      const mocked = new Proxy(mock, { get: (target, property) => property in target ? target[property]
        : property === 'then' ? undefined : property === '__esModule' ? true : function unknown() { return Promise.resolve(undefined); } });
      loaded.set(name, mocked);
      return mocked;
    }
    if (!REAL.has(name)) return permissive(name);
    let code = compiled.get(name);
    if (!code) {
      const file = ['.ts', '/index.ts'].map((end) => path.join(SRC, `${name}${end}`)).find((candidate) => existsSync(candidate));
      if (!file) throw new Error(`No source for ${name}`);
      code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
      compiled.set(name, code);
    }
    const exports = {};
    loaded.set(name, exports);
    const require = (wanted: string): unknown => {
      if (wanted === 'fs' || wanted === 'fs/promises') return mocks[wanted];
      if (wanted.startsWith('@/')) return load(wanted.slice(2));
      if (wanted.startsWith('.')) return load(path.posix.join(path.posix.dirname(name), wanted));
      return nodeRequire(wanted);
    };
    new Function('require', 'exports', 'console', 'setTimeout', 'fetch', code)(require, exports, quiet, soon, async () => new Response('{}'));
    return exports;
  };
  const engine = load('lib/market/engine') as { installApp: (...args: unknown[]) => Promise<void> };
  const events: InstallEvent[] = [];
  return {
    state, events,
    /** The engine's own `installApp`, for what calls it (a bundle, an install by address). */
    installApp: engine.installApp,
    /** Install as `actorId`; resolves to the error it ended with, or null. */
    install: async (actorId = 'user-admin', signal?: AbortSignal): Promise<Error | null> => {
      events.length = 0;
      try {
        await engine.installApp(options.manifest, { subdomain: appId, domain: 'box.example.test', admissionActorId: actorId, sourceId: 'official' },
          (event: InstallEvent) => { events.push(event); }, signal);
        return null;
      } catch (error) { return error as Error; }
    },
  };
}
