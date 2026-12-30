/**
 * The real Market modules over a temporary /var/lib/youeye and fake market hosts: the source list, the store, the
 * catalog reader and (with `load`) the routes and engines that use them. Nothing here reaches a network or Spine.
 */
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as compile from '../../src/lib/market/app-format/compile';
import * as parse from '../../src/lib/market/app-format/parse';
import * as requires from '../../src/lib/market/app-format/requires';
import * as format from '../../src/lib/market/market-format';
import * as realStore from '../../src/lib/market/market-store';
import * as partialCatalog from '../../src/lib/market/partial-catalog';
import * as popularityView from '../../src/lib/market/popularity-view';
import * as publicAccess from '../../src/lib/market/public-access';
import * as usbDevices from '../../src/lib/market/usb-devices';
import * as gpu from '../../src/lib/market/gpu';
import * as updateStages from '../../src/lib/market/update-stages';
import * as householdLines from '../../src/lib/market/household-lines';
import * as sources from '../../src/lib/market/source';
import * as routing from '../../src/lib/market/update-routing';
import * as realVersion from '../../src/lib/version';
import * as publicAddress from '../../../shared/public-address';
import type { AppManifest } from '../../src/lib/market/types';
import { fakeMarketHosts } from './market';
import * as householdDictionary from '../../src/lib/market/household-dictionary';
import * as realLog from '../../src/lib/log';
import * as inputRules from '../../src/lib/market/app-format/inputs';
import * as appInputs from '../../src/lib/market/app-inputs';
import * as signInRules from '../../src/lib/market/app-format/sign-in';
import * as appSignIn from '../../src/lib/market/app-sign-in';
import * as candidateSeen from '../../src/lib/market/auto-update/seen';
import * as unanswered from '../../src/lib/incus/unanswered';
import * as imageStoreUse from '../../src/lib/incus/image-store-use';
import * as appRoutes from '../../src/lib/market/app-routes';
import * as signsOut from '../../src/lib/market/signs-out';
import * as managedAIRefusal from '../../src/lib/market/managed-ai-refusal';
import * as installConnectionPairs from '../../src/lib/market/install-connection-pairs';
import * as bridgeEnvironment from '../../src/lib/bridges/environment';
import * as keptSource from '../../src/lib/market/kept-source';

export const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..', '..');
const nodeRequire = createRequire(import.meta.url);

/**
 * Run a source file with its imports replaced. Node built-ins, the log-line helpers and the shared address checks pass
 * through; anything else unmocked throws on use.
 */
const portsOnAFreeBox = {
  installPortRefusal: async () => null,
  keptPortsOf: async () => undefined,
  declaredPorts: (manifest: { containers: Array<{ name: string; ports?: object[] }> }) =>
    manifest.containers.flatMap((container) => (container.ports ?? []).map((port) => ({ ...port, container: container.name }))),
};

const homeNetworkKnown = { homeNetworkInstallRefusal: async () => null };

/** lib/identity/internal-api as it is inside YouEye ID: an operation is its own body. */
const identityHere = {
  identityOperation: <F>(_name: string, body: F) => body,
  operationsRunHere: () => true,
  isIdentityUnavailable: (error: unknown) => error instanceof Error && error.name === 'IdentityUnavailableError',
};

/**
 * install-source.ts over the same catalog, sources and Added apps as the module that uses it: the version an install
 * takes. Nothing is kept unless the mocks say so.
 */
function installSourceOver(mocks: Record<string, unknown>): Record<string, any> {
  const same = (name: string, fallback: unknown) => mocks[`./${name}`] ?? mocks[`@/lib/market/${name}`] ?? fallback;
  const kept = (same('metadata', {}) as Record<string, unknown>).readRetainedInstallMetadata;
  return load('src/lib/market/install-source.ts', { './catalog': same('catalog', {}), './source': same('source', sources),
    './direct-apps': same('direct-apps', { getDirectMarketApp: async () => null }), './file-apps': same('file-apps', {}),
    './metadata': { readRetainedInstallMetadata: kept ?? (async () => null) },
    './platform-env': same('platform-env', { assertYouEyeRequirement: async () => {} }) });
}

export function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'exports', 'module', output)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === './environment' && file === 'src/lib/bridges/manager.ts') return bridgeEnvironment;
    if (/(^|\/)kept-source$/.test(name)) return keptSource;
    if (/(^|\/)install-source$/.test(name)) return installSourceOver(mocks);
    if (name === './source' && file === 'src/lib/market/bundle-installer.ts') return sources;
    if (name === '@/lib/log') return realLog; // log-line helpers (who, safeUrl): pure
    if (/^(node:)?(fs|fs\/promises|path|crypto)$/.test(name)) return nodeRequire(name);
    // The shared address checks are pure (node:net only): the real ones, as in production.
    if (/(^|\/)shared\/public-address$/.test(name)) return publicAddress;
    // The rules for the values the owner types are pure; the store is read only for kept data (absent here).
    if (/(^|\/)app-format\/inputs$/.test(name)) return inputRules;
    if (/(^|\/)market\/app-inputs$/.test(name)) return appInputs;
    // So are the rules for the sign-in the owner chooses; its store is read only for a chosen user name.
    if (/(^|\/)app-format\/sign-in$/.test(name)) return signInRules;
    if (/(^|\/)market\/app-sign-in$/.test(name)) return appSignIn;
    // An app update's stages and their words: pure.
    if (/(^|\/)market\/update-stages$/.test(name) || name === './update-stages') return updateStages;
    // What an app sees of the household folders, in words: pure.
    if (/(^|\/)household-lines$/.test(name)) return householdLines;
    // When the box first saw an update is pure bookkeeping on the record.
    if (/(^|\/)auto-update\/seen$/.test(name)) return candidateSeen;
    // Who holds the image store is in-process bookkeeping (the image pruning reads it).
    if (/(^|\/)incus\/image-store-use$/.test(name)) return imageStoreUse;
    // Whether an error is Incus not answering: a pure reader of its text.
    if (/(^|\/)incus\/unanswered$/.test(name)) return unanswered;
    // Ports on the box have their own spec (app-ports): the routes here see a box where every port is free.
    if (name === '@/lib/market/app-ports') return portsOnAFreeBox;
    // Away-from-home apps have their own spec (remote-access): the routes here see a box that knows its network.
    if (name === '@/lib/market/remote-access') return homeNetworkKnown;
    // The app's web addresses (its own and its other ones) are the real module's.
    if (/(^|\/)market\/app-routes$/.test(name) || name === './app-routes') return appRoutes;
    // The install request's connections are checked by a pure reader.
    if (/(^|\/)market\/install-connection-pairs$/.test(name)) return installConnectionPairs;
    // Why YouEye AI cannot serve an install: fixed words and codes, pure.
    if (/(^|\/)market\/managed-ai-refusal$/.test(name) || name === './managed-ai-refusal') return managedAIRefusal;
    // Whether signing out reaches the app is read from its manifest: pure.
    if (/(^|\/)market\/signs-out$/.test(name) || name === './signs-out') return signsOut;
    // YouEye ID's internal API: here each operation runs where it is called, as in YouEye ID.
    if (/(^|\/)identity\/internal-api$/.test(name) || (name === './internal-api' && file.includes('/identity/'))) return identityHere;
    return new Proxy({}, { get: (_target, property) => {
      if (property === '__esModule') return true;
      return () => { throw new Error(`Unexpected use of ${name}.${String(property)} in ${file}`); };
    } });
  }, mod.exports, mod);
  return mod.exports;
}

/**
 * `POST /api/suggestions` over `mocks`: its approval (lib/bridges/approve.ts, shared with the install's connections) is
 * the real one, over the same mocked manager and suggestions.
 */
export function loadSuggestionsRoute(mocks: Record<string, unknown>): Record<string, any> {
  const approve = load('src/lib/bridges/approve.ts', {
    './manager': mocks['@/lib/bridges/manager'], './suggestions': mocks['@/lib/bridges/suggestions'],
  });
  return load('src/app/api/suggestions/route.ts', {
    '@/lib/vault/http': { sessionPerson: async () => null }, ...mocks, '@/lib/bridges/approve': approve,
  });
}

/** A temporary state directory (`YOUEYE_MARKET_STATE_DIR`) and a clean store memory for one test. */
export function withMarketState(work: (directory: string) => Promise<void>) {
  return async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'youeye-market-'));
    const previous = process.env.YOUEYE_MARKET_STATE_DIR;
    process.env.YOUEYE_MARKET_STATE_DIR = directory;
    realStore.resetMarketStoreMemory();
    try { await work(directory); }
    finally {
      if (previous === undefined) delete process.env.YOUEYE_MARKET_STATE_DIR; else process.env.YOUEYE_MARKET_STATE_DIR = previous;
      realStore.resetMarketStoreMemory();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

export interface WorldOptions {
  /** The YouEye version of the box (`requires.youeye` is checked against it). */
  boxVersion?: string;
  /** The official Market's lane (`lane` on the official entry of market-sources.json); main when not given. */
  lane?: 'main' | 'dev';
  now?: () => number;
  /** The source module to use (a copy loaded with other installed apps); the real one by default. */
  sources?: Record<string, any>;
  /** How the fake hosts behave (`fakeMarketHosts`): a request held open, a status, other bytes. */
  hosts?: Parameters<typeof fakeMarketHosts>[1];
  /** Other store options for every call (shorter waits and deadlines). */
  store?: realStore.MarketStoreOptions;
}

/**
 * The store and the catalog reader over `sites` (market address → files). `store` is the real store with the fake
 * transport and channel filled in; `catalog` is the real catalog module over it.
 */
export function marketWorld(sites: Record<string, Map<string, Buffer>>, options: WorldOptions = {}) {
  const hosts = fakeMarketHosts(sites, options.hosts);
  if (options.lane) {
    // Written before anything reads the list (a test that writes its own list sets the lane there).
    const file = path.join(sources.marketStateDir(), 'market-sources.json');
    let list: { active_sources?: Array<Record<string, unknown>> } = {};
    try { list = JSON.parse(readFileSync(file, 'utf8')); } catch { /* no list yet */ }
    const entries = list.active_sources ?? [];
    const official = entries.find((entry) => entry.id === 'official');
    if (official) official.lane = options.lane; else entries.unshift({ id: 'official', enabled: true, lane: options.lane });
    writeFileSync(file, JSON.stringify({ ...list, active_sources: entries }));
  }
  const sourceModule = options.sources ?? sources;
  const defaults = (): realStore.MarketStoreOptions => ({
    deps: hosts.deps,
    ...(options.now ? { now: options.now } : {}),
    ...options.store,
  });
  const store = {
    ...realStore,
    // A route that keeps its own reader wait (adding a market) reads it here: the world's shorter one when it has one.
    MARKET_READER_WAIT_MS: options.store?.readerWaitMs ?? realStore.MARKET_READER_WAIT_MS,
    currentMarket: (source: sources.MarketSource, extra: realStore.MarketStoreOptions = {}) => realStore.currentMarket(source, { ...defaults(), ...extra }),
    refreshMarket: (source: sources.MarketSource, extra: realStore.MarketStoreOptions = {}) => realStore.refreshMarket(source, { ...defaults(), ...extra }),
    refreshMarketForReader: (source: sources.MarketSource, extra: realStore.MarketStoreOptions = {}) => realStore.refreshMarketForReader(source, { ...defaults(), ...extra }),
    readMarketPicture: (source: sources.MarketSource, file: string, extra: realStore.MarketStoreOptions = {}) => realStore.readMarketPicture(source, file, { ...defaults(), ...extra }),
    readInstallIconPicture: (sourceId: string, file: string) => realStore.readInstallIconPicture(sourceId, file, defaults()),
    // The route's own options (its address scope) on top of the world's.
    previewMarket: (address: string, _deps?: unknown, extra: Parameters<typeof realStore.previewMarket>[2] = {}) =>
      realStore.previewMarket(address, hosts.deps, { ...defaults(), ...extra }),
  };
  const catalog = load('src/lib/market/catalog.ts', {
    './app-format/compile': compile,
    './app-format/parse': parse,
    './app-format/requires': requires,
    '../releases/channel-index': { describeReleaseError: (error: unknown) => (error instanceof Error ? error.message : String(error)) },
    './market-format': format,
    './market-store': store,
    './native-artifact': {
      // The real one, without the module's release and staging imports.
      nativePackageOf: (manifest: AppManifest) => {
        const lxd = manifest.containers.filter((container) => container.type === 'lxd');
        return lxd.length === 1 ? lxd[0].source?.package ?? null : null;
      },
    },
    '../version': realVersion,
    './partial-catalog': partialCatalog,
    './popularity-view': popularityView,
    './public-access': publicAccess,
    './usb-devices': usbDevices,
    // What an app uses the GPU for (the install dialog's row): pure manifest reads.
    './gpu': gpu,
    './source': sourceModule,
    './platform-env': { getPlatformContext: async () => ({ version: options.boxVersion ?? '0.6.11' }) },
    './household-dictionary': householdDictionary,
  });
  return { hosts, sites, store, catalog, sources: sourceModule, routing };
}
