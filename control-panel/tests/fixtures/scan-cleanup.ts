/**
 * The clean-up of a removal or an install that ended half-way (reconciler.ts cleanupAppByScan) over a small world: one
 * recorded app, its container, volume, network lease, web route, DNS record and sign-in client. A step named in
 * `fail` fails as often as it says. The access record is the caller's: a stand-in here, YouEye ID's own store in
 * admission-store.test.ts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { keptManifest, noteKeptSource } from '../../src/lib/market/kept-source';
import type { AppManifest } from '../../src/lib/market/types';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '../..');
/** Compiled once: every world runs its own copy of the module. */
let reconcilerSource: string | undefined;
const compiled = () => reconcilerSource ??= ts.transpileModule(readFileSync(path.join(root, 'src/lib/market/reconciler.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

export type AccessState = 'ready' | 'pending' | 'retained' | 'deleted' | 'quarantined';
export interface AccessRecord { state: AccessState; installationId: string }

export function scanCleanupWorld(options: {
  appId: string; installationId: string;
  record?: Record<string, unknown> | null;
  retained?: { retainedRoots?: { state: string }; [field: string]: unknown } | null;
  volumes?: string[];
  instances?: string[];
  fail?: Partial<Record<'dns' | 'client' | 'access' | 'network', number>>;
  incusDown?: boolean;
  /** YouEye ID does not say which sign-in clients there are. */
  identityDown?: boolean;
  /** The app's description in the dashboard's row, until the app is taken from it; without one it cannot be read. */
  row?: AppManifest;
  /** Installs a Control Panel restart cut, not cleaned up yet. */
  cut?: Array<{ appId: string; containers: string[]; forRestore?: true }>;
  /** `closeAbandoned` and `putBack`: a new install closes an earlier record, and gives it back when it fails. */
  access: { read: () => Promise<AccessRecord | null>; close: (keepData: boolean) => Promise<void>;
    closeAbandoned?: () => Promise<void>; putBack?: () => Promise<boolean> };
}) {
  const { appId, installationId } = options;
  const host = `${appId}.box.example.test`;
  const world = {
    row: options.row,
    /** Every install record and kept record written, in order. */
    saved: [] as Array<{ file: 'install' | 'retained'; record: any }>,
    record: options.record === undefined ? { appId, installationId, lifecycleState: 'active', cleanupPending: true,
      subdomain: appId, domain: 'box.example.test', ssoClientId: `youeye-app-${appId}`, forwardAuthEnabled: true,
      containers: [{ name: 'main', containerName: `app-${appId}` }],
      storageVolumes: [{ name: `ye-${appId}-main-data`, pool: 'default', installationId }] } as Record<string, unknown> : options.record,
    instances: options.instances ?? [`app-${appId}`],
    volumes: options.volumes ?? [`ye-${appId}-main-data`],
    dns: new Set([host]), clients: new Set([`youeye-app-${appId}`]), forwardAuth: new Set([host]),
    lease: { bridgeName: 'yeapp1', state: 'cleanup_pending', stage: '' } as { bridgeName: string; state: string; stage: string } | null,
    log: [] as string[],
    /** Each time the app's secrets went, whether people's keys for it were kept; and what the dashboard was told of its places. */
    keysKept: [] as boolean[], placesKept: [] as boolean[],
  };
  const fail = { ...options.fail };
  const mayFail = (step: keyof typeof fail) => {
    if ((fail[step] ?? 0) > 0) { fail[step]!--; world.log.push(`${step} failed`); throw new Error(`${step} did not answer`); }
  };
  /** An older YouEye ID. */
  const noSuchOperation = (): never => { throw Object.assign(new Error('YouEye ID has no such operation'), { name: 'IdentityOperationMissingError' }); };
  const TAGS = { app: 'user.youeye.app_id', installation: 'user.youeye.installation_id' };
  const mocks: Record<string, unknown> = {
    './metadata': {
      readInstallMetadata: async () => world.record, readRetainedInstallMetadata: async () => options.retained ?? null,
      saveInstallMetadata: async (record: Record<string, unknown>) => {
        world.record = record; world.saved.push({ file: 'install', record: structuredClone(record) }); },
      saveRetainedInstallMetadata: async (record: object) => { world.saved.push({ file: 'retained', record: structuredClone(record) }); },
      removeInstallMetadata: async () => { world.record = null; }, removeInstallMetadataRecord: async () => { world.record = null; },
    },
    '@/lib/admission/store': { getAdmissionPolicy: options.access.read, appLeftoversMessage: (id: string) => `leftovers of ${id}` },
    '@/lib/admission/lifecycle': { verifyAdmissionCleanup: async () => {},
      retainAdmissionOnUninstall: async (_app: string, keepData: boolean) => {
        mayFail('access');
        world.log.push(`access ${keepData ? 'retained' : 'deleted'}${world.lease ? '' : ' after the network'}`);
        await options.access.close(keepData);
      },
      closeAbandonedAdmission: async () => (options.access.closeAbandoned ?? noSuchOperation)(),
      putBackAbandonedAdmission: async () => (options.access.putBack ?? noSuchOperation)() },
    './kept-source': { keptManifest, noteKeptSource: (record: any) => noteKeptSource(record, async () => {
      if (!world.row) throw new Error('The installed app manifest could not be read.');
      return world.row;
    }) },
    './installed-apps': { getInstalledApp: async () => null, removeInstalledApp: async () => {} },
    './update-admission': { withAppLifecycle: async (_id: string, work: () => unknown) => work() },
    '@/lib/incus/server': {
      incusRequest: async (_method: string, route: string) => {
        if (options.incusDown) return { type: 'error', error: 'Incus is not answering' };
        if (route === '/1.0/instances?recursion=1' || route === '/1.0/instances') {
          return { type: 'sync', metadata: route.includes('?')
            ? world.instances.map((name) => ({ name, config: { [TAGS.app]: appId, [TAGS.installation]: installationId } }))
            : world.instances.map((name) => `/1.0/instances/${name}`) };
        }
        throw new Error(`unexpected ${route}`);
      },
      execCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    },
    '@/lib/incus/container-ip': { getContainerIP: async (name: string) => (name === 'youeye-ui' ? '192.0.2.20' : null) },
    '../bridges/manager': { getBridgesForApp: async () => [], deleteBridge: async () => true },
    './instance-ownership': { APP_TAG: TAGS.app, INSTALLATION_TAG: TAGS.installation,
      deleteOwnedInstance: async (name: string) => { world.instances = world.instances.filter((instance) => instance !== name); } },
    '@/lib/caddy/client': { getRoutes: async () => [], removeRoute: async () => {} },
    './storage': {
      deleteAppStorage: async (volumes: Array<{ name: string }>) => {
        world.volumes = world.volumes.filter((name) => !volumes.some((volume) => volume.name === name));
      },
      findAppOwnedVolumes: async () => world.volumes.map((name) => ({ appId, name, installationId, pool: 'default' })),
    },
    '@/lib/infrastructure/secrets': { deleteAllAppSecrets: async (_app: string, keep: { keepVault?: boolean } = {}) => {
      world.keysKept.push(keep.keepVault === true);
    } },
    '@/lib/admission/retained-data': { cleanupAdoptedRetainedCopies: async () => false, verifyPreviouslyRetainedRoot: async () => {} },
    './manifest-secrets': { removeRestoreGeneratedSecrets: async () => {} },
    './caddy-ca': { removeCaddyTrustBundle: async () => {} },
    './app-exec': { removeAppExec: async () => false },
    '@/lib/identity/provider': {
      removeOAuthClient: async (id: string) => { mayFail('client'); world.clients.delete(id); },
      removeForwardAuth: async ({ hostname }: { hostname: string }) => { world.forwardAuth.delete(hostname); },
    },
    '@/lib/identity/store': { getClient: async (id: string) => {
      if (options.identityDown) throw new Error('YouEye ID is not answering');
      return world.clients.has(id) ? { id } : null;
    } },
    '../apps/app-dns': { removeAppDNSRecords: async (hostname: string) => { mayFail('dns'); world.dns.delete(hostname); } },
    '@/lib/incus/app-network': {
      recordRemovalMode: async () => true, noteKeepRecorded() {},
      withRemovalRequest: async (_id: string, work: () => unknown) => work(),
      keepAskedSince: async () => false, keptDuringRemoval: () => 'kept',
      deleteAppNetwork: async () => { mayFail('network'); world.lease = null; },
      getAppNetworkLease: async () => world.lease,
      removeSystemProxyDevices: async () => {}, removeCaddyFromAppNetwork: async () => {},
      markAppNetworkCleanupPending: async (_id: string, stage: string) => { if (world.lease) world.lease.stage = stage; },
      removalStage: (stage: string, keep: boolean) => `${stage}-${keep ? 'keep-data' : 'delete-data'}`,
    },
    '@/lib/health/issues': { resolveIssue: async () => {} },
    './install-tracker': { describeErrorChainForLog: (error: unknown) => String(error), finishInterruptedInstallCleanup() {},
      interruptedInstallCleanups: () => options.cut ?? [] },
    '@/lib/bridges/link-manager': { requestLinkReconcile: async () => {} },
    '@/lib/pointer/app-providers': { requestAppProviderReconcile: async () => {} },
    'fs/promises': { readFile: async () => 'fixture' },
    './ui-registrations-cache': { forgetUIRegistrations() {} },
    './app-routes': { routeHosts: () => [] },
  };
  const exports: Record<string, any> = {};
  vm.runInNewContext(compiled(), { exports, module: { exports }, console: { log() {}, warn() {}, error() {} }, URL, setTimeout, clearTimeout,
    // The dashboard answers its deregistration.
    fetch: async (_url: string, init: { headers?: Record<string, string> } = {}) => {
      world.row = undefined;
      world.placesKept.push(new Headers(init.headers).get('X-YouEye-Keep-Data') === 'true');
      return new Response('{}');
    },
    require: (name: string) => {
      if (name in mocks) {
        // What a mock does not have is an unexpected effect, not an undefined function.
        return new Proxy(mocks[name] as object, { get: (target, property) => property in target ? (target as any)[property]
          : property === '__esModule' ? true : property === 'then' ? undefined : () => { throw new Error(`Unexpected effect: ${name}.${String(property)}`); } });
      }
      return new Proxy({}, { get: (_t, property) => property === '__esModule' ? true : property === 'then' ? undefined
        : () => { throw new Error(`Unexpected effect: ${name}.${String(property)}`); } });
    } });
  return {
    world, host, reconciler: exports as Record<string, (...args: any[]) => Promise<any>>,
    cleanup: async (cleanup: { keepData?: boolean; force?: boolean; forRestore?: boolean; cutInstall?: boolean }) =>
      JSON.parse(JSON.stringify(await exports.cleanupAppByScan(appId, cleanup))) as { repaired: string[]; unresolved: string[] },
    /** Nothing of the app is reachable or registered any more. */
    bare: () => !world.lease && !world.record && !world.instances.length && !world.dns.size && !world.clients.size && !world.forwardAuth.size,
  };
}
