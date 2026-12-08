/**
 * A box with link connections in memory (`link-manager.ts` deps): installed apps and their records, which run, the
 * consumer's files written by its link file, and the link store. The consumer is a home dashboard that shows every
 * page provider's page (`/data/pages/<id>.json`).
 */
import assert from 'node:assert/strict';
import type { LinkDeps } from '../../src/lib/bridges/link-manager';
import { validLink, type LinkRecord } from '../../src/lib/bridges/links';
import { runLinkWiring } from '../../src/lib/market/wire-runner';
import type { SetupTransport } from '../../src/lib/market/setup-runner';
import type { AppManifest, InstallMetadata } from '../../src/lib/market/types';
import { appFixture } from './app-format';

/** A home dashboard that shows every page provider's page in its sidebar: one file written per page. */
export function consumer(options: { byApp?: boolean; id?: string; address?: boolean } = {}): AppManifest {
  const connects: Record<string, unknown>[] = [{ type: 'page', name: 'Pages', link: true, setup: 'setup/connect-page.yaml' }];
  if (options.byApp) connects.unshift({ app: 'zigbee', name: 'Zigbee', link: true, setup: 'setup/connect-zigbee.yaml' });
  const setups: Record<string, unknown> = {
    'setup/connect-page.yaml': {
      schema: 'youeye.setup.v1', for: 'connect-type:page',
      steps: [{ file: { path: `/data/${options.id ?? 'home'}/pages/${'${peer.id}'}.json`, json: { title: '${peer.page.title}', icon: '${peer.page.icon}', audience: '${peer.page.audience}', ...(options.address === false ? {} : { url: '${peer.public_url}' }) } } }],
      remove: [{ exec: { run: ['rm', '-f', `/data/${options.id ?? 'home'}/pages/${'${peer.id}'}.json`] } }],
    },
  };
  if (options.byApp) {
    setups['setup/connect-zigbee.yaml'] = {
      schema: 'youeye.setup.v1', for: 'connect:zigbee',
      steps: [{ exec: { run: ['register-zigbee', '${peer.public_url}'] } }],
    };
  }
  return appFixture({ id: options.id ?? 'home', name: 'Home', requires: { youeye: '>=0.6.24' }, connects }, setups);
}

export const pageProvider = (id: string, page: Record<string, unknown> = {}) => appFixture({
  id, name: id[0].toUpperCase() + id.slice(1), port: 8080, requires: { youeye: '>=0.6.24' }, provides: [{ type: 'page', page }],
});

export interface World {
  deps: LinkDeps;
  files: Map<string, string>;
  runs: string[];
  stored: () => LinkRecord[];
  install(manifest: AppManifest): void;
  uninstall(appId: string): void;
  /** The app's record says it is still being installed, or its removal is pending (`settledApp`). */
  record(appId: string, state: Partial<Pick<InstallMetadata, 'lifecycleState' | 'cleanupPending'>>): void;
  running: Set<string>;
  fail: Set<string>;
  transportCalls: string[];
  /** The box's address changes: every app's record holds the new domain. */
  setDomain(domain: string): void;
  readManifest(appId: string): Promise<AppManifest>;
}

export function world(apps: AppManifest[]): World {
  const manifests = new Map(apps.map((manifest) => [manifest.metadata.id, manifest]));
  const files = new Map<string, string>();
  const runs: string[] = [];
  const transportCalls: string[] = [];
  const running = new Set(apps.map((manifest) => manifest.metadata.id));
  const fail = new Set<string>();
  let links: LinkRecord[] = [];
  let domain = 'box.example';
  const states = new Map<string, Partial<InstallMetadata>>();
  const meta = (appId: string): InstallMetadata => ({
    appId, subdomain: appId, domain, enableSSO: false, installedAt: 'now', integration: 'basic',
    containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }],
    wants: manifests.get(appId)?.wants, provides: manifests.get(appId)?.provides,
    ...states.get(appId),
  });
  const transport: SetupTransport = {
    async address(container) { transportCalls.push(`address ${container}`); throw new Error('a link looks up no address'); },
    async fetch(url) { transportCalls.push(`fetch ${url}`); return { status: 200, body: '{}' }; },
    async exec(container, argv) {
      transportCalls.push(`exec ${container} ${argv.join(' ')}`);
      if (fail.has(container)) return { exitCode: 1, stdout: '', stderr: 'read-only file system' };
      if (argv[0] === 'rm') files.delete(argv[2]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async writeFile(container, file, data) {
      if (fail.has(container)) throw new Error('disk full');
      transportCalls.push(`write ${container} ${file}`);
      files.set(file, data.toString('utf8'));
    },
    async restart() {},
    async sleep() {},
  };
  const wiringDeps = {
    readManifest: async (appId: string) => { const m = manifests.get(appId); if (!m) throw new Error('not installed'); return m; },
    readMetadata: async (appId: string) => (manifests.has(appId) ? meta(appId) : null),
    readSecret: async () => null,
    transport,
  };
  const deps: LinkDeps = {
    installed: async () => ({ apps: [...manifests.keys()].map(meta), damaged: [] }),
    running: async (appId) => running.has(appId),
    held: () => false,
    withConsumer: (_appId, work) => work(),
    run: async (from, to, entry, options) => {
      runs.push(`${options.remove ? 'remove' : 'wire'} ${from} -> ${to}`);
      return runLinkWiring(from, to, entry, options, wiringDeps);
    },
    load: async () => structuredClone(links),
    mutate: async (work) => {
      const copy = structuredClone(links);
      const result = await work(copy);
      links = copy.map((link) => { const valid = validLink(link); assert.ok(valid, `stored link ${link.id} is valid`); return valid; });
      return result;
    },
  };
  return {
    deps, files, runs, running, fail, transportCalls,
    stored: () => structuredClone(links),
    install(manifest) { manifests.set(manifest.metadata.id, manifest); running.add(manifest.metadata.id); },
    uninstall(appId) { manifests.delete(appId); running.delete(appId); states.delete(appId); },
    record(appId, state) { states.set(appId, state); },
    setDomain(next) { domain = next; },
    readManifest: wiringDeps.readManifest,
  };
}
