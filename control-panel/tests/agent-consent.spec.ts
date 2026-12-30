import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { NextResponse } from 'next/server';
import { stringify } from 'yaml';
import { loadApp } from '../src/lib/market/app-format/compile';
import { appDocument } from './fixtures/app-format';

// An admin's AI agent never answers the Market's questions itself (lib/agents/admin-actions.ts, request-runner.ts):
// an install or update of an app not from a market, or with setup files, waits for the person's tap; their Allow
// queues the manifest they were shown, and the job installs that one or nothing. A market app's install or update is
// queued at once, as the Market's own buttons do.

const realRequire = createRequire(import.meta.url);
function transpile(path: string): string {
  return ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
}
const ACTIONS = transpile('../src/lib/agents/admin-actions.ts');
const RUNNER = transpile('../src/lib/agents/request-runner.ts');

interface Source { digest: string; setups: string[]; name: string; version: string; lan?: string; containers?: unknown[] }
interface Caution { kind: string; names?: Array<{ en: string }> }
/** The household folders' lines of a request, as plain data: kind and English names. */
const folderLinesOf = (request: Record<string, unknown>) => (JSON.parse(JSON.stringify(request.cautions)) as Caution[]).filter((caution) => caution.kind.startsWith('folders_'))
  .map((caution) => `${caution.kind}: ${caution.names!.map((name) => name.en).join(', ')}`);

function world() {
  const sources: Record<string, Source> = {
    'official:memos': { digest: 'm1', setups: [], name: 'Memos', version: '1.0.0' },
    'file:drafty': { digest: 'd1', setups: ['init.sh'], name: 'Jellyfin (official)', version: '0.1.0', lan: 'finds devices' },
    'direct:abc': { digest: 'a1', setups: [], name: 'Added app', version: '2.0.0' },
  };
  const installed: Record<string, { source: 'catalog' | 'url' | 'file'; sourceId?: string; installedVersion?: string }> = {};
  const metadata: Record<string, { sourceId?: string; storageVolumes?: unknown[] }> = {};
  const queued: Array<{ app: string; expect?: string; consent: { accept: boolean; setup: boolean } }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const requests: Array<Record<string, unknown>> = [];
  const stages: Array<Record<string, unknown>> = [];
  let stageAnswers: number[] = [];
  /** The household folders an app of this version would use. */
  const folders: Record<string, unknown> = {};
  const key = (config: { appId: string; sourceId?: string }) => config.sourceId?.startsWith('direct:') || config.sourceId?.startsWith('file:')
    ? config.sourceId : `official:${config.appId}`;
  const manifestOf = (source: Source) => ({
    version: source.version, metadata: { id: 'x', name: source.name }, setups: source.setups.map((name) => ({ name, for: 'app' })),
    containers: source.containers ?? [{ type: 'oci', image: `example.org/${source.name.split(' ')[0].toLowerCase()}@sha256:1` }],
    ...(source.lan ? { lan: { reason: source.lan } } : {}),
  });

  const stubs: Record<string, unknown> = {
    'next/server': realRequire('next/server'),
    '@/lib/auth/agent-session': {
      agentAdminSession: (admin: { username: string }) => ({ username: admin.username, isAdmin: true, authMethod: 'agent' }),
      actAsAgentAdmin: (_admin: unknown, run: () => unknown) => run(),
    },
    './door': { BOX_MANAGE_SCOPE: 'box:manage' },
    './requests': {
      AGENT_REQUEST_MINUTES: 10,
      AgentRequestRefusal: class extends Error { constructor(public code: string, message: string) { super(message); } },
      createAgentRequest: async (input: Record<string, unknown>) => {
        const request = { ...input, id: `r${requests.length + 1}`, state: 'waiting', createdAt: 'now', expiresAt: 'later' };
        requests.push(request);
        return request;
      },
      agentRequestView: (request: Record<string, unknown>) => ({ request_id: request.id, action: request.action, state: request.state }),
      agentRequestWhat: (request: Record<string, unknown>) => `${request.action} ${request.app}`,
      noteAgentRequestNotices: async () => undefined,
      getAgentRequest: async () => null,
      endAgentRequest: async () => null,
      decideAgentRequest: async () => null,
    },
    './request-runner': { notifyAgentRequest: async () => [] },
    '@/lib/market/install-jobs': {
      readInstallRequest: async (body: Record<string, unknown>) => ({ config: { ...body } }),
      installAIUser: async () => null,
      prepareInstall: async (config: Record<string, unknown> & { appId: string; sourceId?: string }) => {
        const source = sources[key(config)!];
        if (!source) return { refusal: { status: 404, body: { error: 'No such app', code: 'not-found' } } };
        if (!key(config)!.startsWith('official:')) {
          if (config.acceptUnverifiedPublisher !== true) return { refusal: { status: 403, body: { error: 'Confirm the publisher', code: 'publisher-not-trusted' } } };
          if (source.setups.length && config.allowSetup !== true) return { refusal: { status: 403, body: { error: 'Allow setup files', code: 'setup-not-allowed' } } };
        }
        config.manifestDigest = source.digest;
        return { manifest: manifestOf(source), appName: source.name };
      },
      queueInstall: (config: { appId: string; acceptUnverifiedPublisher?: boolean; allowSetup?: boolean }, _name: string, _ai: unknown, _url?: string, expect?: string) => {
        queued.push({ app: config.appId, ...(expect ? { expect } : {}), consent: { accept: config.acceptUnverifiedPublisher === true, setup: config.allowSetup === true } });
        return { job: { id: `j${queued.length}`, kind: 'install', appId: config.appId, name: config.appId, state: 'waiting', queuedAt: 'now' } };
      },
    },
    '@/lib/market/app-queue': { activeAppJob: () => null },
    '@/lib/market/household-folders': { previewHouseholdFolders: async (manifest: { version: string }) => folders[manifest.version] ?? null },
    '@/lib/market/household-lines': realRequire('../src/lib/market/household-lines'),
    '@/lib/market/home-network': { homeNetworkRefusal: () => null },
    '@/lib/market/app-ports': { declaredPorts: () => [] },
    '@/lib/market/usb-devices': { usbSlots: () => [] },
    '@/lib/market/frozen-manifest': { readInstalledAppManifest: async (app: string) => ({ metadata: { name: app } }) },
    '@/lib/market/installed-apps': { getInstalledApp: async (app: string) => installed[app] ?? null },
    '@/lib/market/metadata': { readInstallMetadata: async (app: string) => {
      if (app === 'unreadable') throw new Error('Install metadata for unreadable is corrupt or insecure');
      return metadata[app] ?? null;
    } },
    '@/lib/market/update-routing': realRequire('../src/lib/market/update-routing'),
    '@/lib/version': realRequire('../src/lib/version'),
    '@/lib/market/direct-apps': { fetchDirectMarketAppUpdate: async (id: string) => ({ manifest: { ...manifestOf(sources[id]), frozen: { digest: sources[id].digest } } }) },
    '@/lib/market/file-apps': {
      getFileMarketApp: async (id: string) => sources[id] ? { manifestDigest: sources[id].digest, manifest: manifestOf(sources[id]), draft: true } : null,
      fileAppSourceName: () => 'Draft',
    },
    '@/lib/market/update-http': {
      handleMarketUpdate: async (request: Request) => {
        updates.push(await request.json());
        return NextResponse.json({ status: 'queued', job: { id: `u${updates.length}` } }, { status: 202 });
      },
    },
    '@/lib/spine/client': { spineClient: { checkCoreUpdate: async () => ({ manifest_sha256: 'release-1', restart_required: false }) } },
    '@/app/api/appliance/core-update/[action]/route': {
      POST: async (request: Request) => {
        stages.push(await request.json());
        const status = stageAnswers.shift() ?? 200;
        return NextResponse.json(status === 200 ? { ok: true } : { error: 'Spine needs reconciliation.' }, { status });
      },
    },
  };
  const load = (code: string) => {
    const exports: Record<string, unknown> = {};
    runInNewContext(code, {
      exports, Promise, Date, URL, Buffer, structuredClone, setTimeout, console, Request, Response, Headers,
      require(id: string) {
        if (id in stubs) return stubs[id];
        if (id === 'node:crypto') return realRequire('node:crypto');
        throw new Error(`unexpected import ${id}`);
      },
    });
    return exports;
  };
  const actions = load(ACTIONS) as {
    queueAgentInstall(input: { app: string; sourceId?: string }, context: unknown, consent: unknown): Promise<Record<string, unknown>>;
    queueAgentUpdate(app: string, context: unknown, consent: unknown): Promise<Record<string, unknown>>;
    AGENT_ACTIONS: Record<string, (args: Record<string, unknown>, context: unknown) => Promise<Record<string, unknown>>>;
  };
  stubs['./admin-actions'] = actions;
  const runner = load(RUNNER) as {
    decideDeps: { run(request: Record<string, unknown>): Promise<string | { outcome: string; job?: string }> };
    runnerTiming: { stageRetryMs: number };
  };
  const context = {
    caller: { grantId: 'g1', clientName: 'Claude Code', subject: 'u1', username: 'maple', admin: true, kind: 'agent', scopes: ['box:manage'] },
    admin: { userId: 'u1', username: 'maple' },
  };
  return { stubs, folders, sources, installed, metadata, queued, updates, requests, stages, setStageAnswers: (answers: number[]) => { stageAnswers = answers; }, actions, runner, context };
}

const ALL = { acceptUnverifiedPublisher: true, allowSetup: true };

test('a market app installs at once; a draft waits for the tap, whatever the agent passes', async () => {
  const w = world();
  const memos = await w.actions.queueAgentInstall({ app: 'memos' }, w.context, null);
  assert.equal((memos.result as { job: string }).job, 'j1');
  assert.deepEqual(w.queued, [{ app: 'memos', consent: { accept: false, setup: false } }]);

  // The tool takes no consent: arguments that say so are ignored.
  const draft = await w.actions.AGENT_ACTIONS.install_app({ app: 'drafty', source: 'file:drafty', accept_unverified_publisher: true, allow_setup: true }, w.context);
  assert.ok('waiting' in draft, 'it waits for the person');
  assert.equal(w.queued.length, 1, 'nothing was queued');
  const asked = w.requests[0];
  assert.equal(asked.action, 'install_app');
  assert.equal(asked.unverified, true);
  assert.deepEqual(asked.setups, ['init.sh']);
  assert.equal(asked.manifestDigest, 'd1', 'the manifest the person is shown is pinned');
  // (made in the module's own context: compared as plain data)
  assert.deepEqual(JSON.parse(JSON.stringify(asked.cautions)), [{ kind: 'image', value: 'example.org/jellyfin@sha256:1' }, { kind: 'home_network', value: 'finds devices' }]);
});

test('Allow installs the manifest the person was shown, or nothing', async () => {
  const w = world();
  await w.actions.queueAgentInstall({ app: 'drafty', sourceId: 'file:drafty' }, w.context, null);
  const request = { ...w.requests[0], userId: 'u1', username: 'maple', grantId: 'g1', clientName: 'Claude Code' };
  const done = await w.runner.decideDeps.run(request) as { outcome: string; job?: string };
  assert.equal(done.job, 'j1');
  assert.match(done.outcome, /queued \(job j1\)/);
  assert.deepEqual(w.queued, [{ app: 'drafty', expect: 'd1', consent: { accept: true, setup: true } }], 'the job checks the pinned manifest at its turn');

  // The draft changed after the person was asked: nothing is queued.
  w.sources['file:drafty'].digest = 'd2';
  await assert.rejects(w.runner.decideDeps.run(request), /changed since it was allowed/);
  await assert.rejects(w.actions.queueAgentInstall({ app: 'drafty', sourceId: 'file:drafty' }, w.context, { ...ALL, manifestDigest: 'd1' }), { code: 'app_changed' });
  assert.equal(w.queued.length, 1);
});

test('an update of an app not from a market waits, for the version and setup files its source gives now', async () => {
  const w = world();
  w.installed.added = { source: 'url', sourceId: 'direct:abc' };
  w.installed.drafty = { source: 'file', sourceId: 'file:drafty' };
  w.installed.memos = { source: 'catalog', sourceId: 'official' };
  const memos = await w.actions.queueAgentUpdate('memos', w.context, null);
  assert.equal((memos.result as { job: string }).job, 'u1');
  assert.deepEqual(w.updates, [{ appId: 'memos' }], 'a market update asks nothing and narrows nothing');

  const added = await w.actions.AGENT_ACTIONS.update_app({ app: 'added' }, w.context);
  assert.ok('waiting' in added);
  assert.deepEqual([w.requests[0].version, w.requests[0].manifestDigest, w.requests[0].sourceName, w.requests[0].unverified], ['2.0.0', 'a1', 'Added', true]);
  await w.actions.queueAgentUpdate('drafty', w.context, null);
  assert.deepEqual(w.requests[1].setups, ['init.sh']);
  assert.equal(w.updates.length, 1, 'nothing was queued while they wait');

  // Allowed: queued for that manifest; setup files are allowed only when the person saw some.
  await w.actions.queueAgentUpdate('added', w.context, { ...ALL, manifestDigest: 'a1' });
  await w.actions.queueAgentUpdate('drafty', w.context, { ...ALL, manifestDigest: 'd1' });
  assert.deepEqual(w.updates.slice(1), [
    { appId: 'added', expectManifestDigest: 'a1', allowSetup: true, allowFolders: true },
    { appId: 'drafty', expectManifestDigest: 'd1', allowSetup: true, allowFolders: true },
  ]);
  // The address now serves another manifest (new setup files): refused, nothing queued.
  w.sources['direct:abc'] = { ...w.sources['direct:abc'], digest: 'a2', setups: ['init.sh'] };
  await assert.rejects(w.actions.queueAgentUpdate('added', w.context, { ...ALL, manifestDigest: 'a1' }), { code: 'app_changed' });
  await assert.rejects(w.actions.queueAgentUpdate('added', w.context, ALL), { code: 'app_changed' }, 'consent without a pinned manifest is no consent');
  assert.equal(w.updates.length, 3);
});

test('the person sees the household folders an update would use, and their Allow lets it have them', async () => {
  const w = world();
  w.installed.added = { source: 'url', sourceId: 'direct:abc' };
  const photos = { en: 'Photos', ru: 'Фото' };
  w.folders['2.0.0'] = { problems: [], refusals: [], view: { whole: [], folders: [{ kind: 'photos', access: 'write', space: 'personal', names: photos, private: true }] } };
  await w.actions.queueAgentUpdate('added', w.context, null);
  const cautions = JSON.parse(JSON.stringify(w.requests[0].cautions));
  assert.deepEqual(cautions.filter((caution: { kind: string }) => caution.kind.startsWith('folders_')), [{ kind: 'folders_changes', names: [photos] }]);
  await w.runner.decideDeps.run({ ...w.requests[0], userId: 'u1', username: 'maple', grantId: 'g1', clientName: 'Claude Code' });
  assert.equal(w.updates[0].allowFolders, true, 'the manifest they saw does not ask them a second time');
});

/** The real household folders, with a dictionary that grants no app the whole of Media, and a record of their own. */
async function realFolders(w: ReturnType<typeof world>) {
  const names = (en: string) => ({ en, ru: en, es: en, de: en, fr: en });
  const dictionary = { spaces: { media: { names: names('Media') }, personal: { names: names('Personal'), private: true } } as Record<string, unknown>,
    folders: { photos: { names: names('Photos'), icon: 'image', space: 'personal', at: 'photos' },
      movies: { names: names('Movies'), icon: 'film', space: 'media', at: 'media/movies' } } as Record<string, unknown> };
  const mocks: Record<string, unknown> = {
    './household-dictionary': await import('../src/lib/market/household-dictionary'),
    './household-lines': realRequire('../src/lib/market/household-lines'),
    './catalog': { householdDictionaryFor: async () => dictionary },
    './metadata': { readRetainedInstallMetadata: async () => null },
    'node:fs/promises': { readFile: async () => { throw Object.assign(new Error('no record yet'), { code: 'ENOENT' }); } },
  };
  const exports: Record<string, unknown> = {};
  new Function('require', 'exports', transpile('../src/lib/market/household-folders.ts'))((id: string) => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('node:')) return realRequire(id);
    if (/(^|\/)storage-places$/.test(id)) return realRequire('../src/lib/storage-places');
    throw new Error(`unexpected import ${id}`);
  }, exports);
  w.stubs['@/lib/market/household-folders'] = exports;
  return dictionary;
}
/** An app from a file that had the whole of Media before Media was a household space; its 2.0.0 also wants Photos. */
const MEDIABOX = (folders: Record<string, unknown> = { photos: { path: '/photos', write: true } }) =>
  loadApp({ manifest: stringify(appDocument({ id: 'mediabox', shared: { media: '/data' }, folders })) }).containers;
const MEDIA_VOLUME = { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-mediabox', containerPath: '/data' };
const asAllowed = (request: Record<string, unknown>) => ({ ...request, userId: 'u1', username: 'maple', grantId: 'g1', clientName: 'Claude Code' });

test('an update shows the folders with what the installed app has: Photos added beside the whole of Media', async () => {
  const w = world();
  await realFolders(w);
  w.installed.mediabox = { source: 'file', sourceId: 'file:mediabox', installedVersion: '1.0.0' };
  w.metadata.mediabox = { sourceId: 'file:mediabox', storageVolumes: [MEDIA_VOLUME] };
  w.sources['file:mediabox'] = { digest: 'b2', setups: [], name: 'Mediabox', version: '2.0.0', containers: MEDIABOX() };
  await w.actions.queueAgentUpdate('mediabox', w.context, null);
  assert.deepEqual(folderLinesOf(w.requests[0]).filter((line) => !line.startsWith('folders_internet')), ['folders_changes: Photos', 'folders_whole: Media']);
  await w.runner.decideDeps.run(asAllowed(w.requests[0]));
  assert.deepEqual(w.updates, [{ appId: 'mediabox', expectManifestDigest: 'b2', allowSetup: true, allowFolders: true }]);
});

test('an update or install the folders refuse asks nobody and grants nothing; the agent reads why', async () => {
  const w = world();
  await realFolders(w);
  // Installed without Media, and nothing grants it: the update would be refused, whatever the person says.
  w.installed.mediabox = { source: 'file', sourceId: 'file:mediabox', installedVersion: '1.0.0' };
  w.metadata.mediabox = { sourceId: 'file:mediabox' };
  w.sources['file:mediabox'] = { digest: 'b2', setups: [], name: 'Mediabox', version: '2.0.0', containers: MEDIABOX() };
  const refused = { status: 409, code: 'folders-refused', message: /Only apps the Market lets change all of Media/ };
  await assert.rejects(w.actions.queueAgentUpdate('mediabox', w.context, null), refused);
  delete w.installed.mediabox;
  await assert.rejects(w.actions.queueAgentInstall({ app: 'mediabox', sourceId: 'file:mediabox' }, w.context, null), refused);
  assert.deepEqual([w.requests, w.updates, w.queued], [[], [], []]);
});

test('Allow never gives folders the person was not shown', async () => {
  const w = world();
  const dictionary = await realFolders(w);
  w.installed.mediabox = { source: 'file', sourceId: 'file:mediabox', installedVersion: '1.0.0' };
  w.metadata.mediabox = { sourceId: 'file:mediabox', storageVolumes: [MEDIA_VOLUME] };
  w.sources['file:mediabox'] = { digest: 'b2', setups: [], name: 'Mediabox', version: '2.0.0', containers: MEDIABOX() };
  // A request without the lines (made before they could be read): nothing is updated. (The update itself would stop only
  // at a private folder, at one it may now change and at a whole space, not at another new folder.)
  await w.actions.queueAgentUpdate('mediabox', w.context, null);
  const withoutLines = (request: Record<string, unknown>) => asAllowed({ ...request,
    cautions: (request.cautions as Caution[]).filter((caution) => !caution.kind.startsWith('folders_')) });
  const changed = /household folders .* changed since its update was allowed; nothing was updated/;
  await assert.rejects(w.runner.decideDeps.run(withoutLines(w.requests[0])), changed);
  // The folders refuse it by the time of the Allow: the same.
  const { photos } = dictionary.folders;
  delete dictionary.folders.photos;
  await assert.rejects(w.runner.decideDeps.run(asAllowed(w.requests[0])), changed);
  assert.deepEqual(w.updates, []);
  dictionary.folders.photos = photos;

  // An install has no question of its own about folders: one with lines the person was not shown installs nothing.
  delete w.installed.mediabox;
  w.sources['file:mediabox'].containers = loadApp({ manifest: stringify(appDocument({ id: 'mediabox', folders: { photos: '/photos' } })) }).containers;
  await w.actions.queueAgentInstall({ app: 'mediabox', sourceId: 'file:mediabox' }, w.context, null);
  assert.ok(folderLinesOf(w.requests[1]).includes('folders_sees: Photos'));
  await assert.rejects(w.runner.decideDeps.run(withoutLines(w.requests[1])), /household folders .* changed since it was allowed; nothing was installed/);
  assert.equal(w.queued.length, 0);
  await w.runner.decideDeps.run(asAllowed(w.requests[1]));
  assert.equal(w.queued.length, 1);
});

test('a shared folder of no kind is on the request too, and Allow gives it only when it was', async () => {
  const w = world();
  await realFolders(w);
  const papers = (readOnly = false) => {
    const containers = loadApp({ manifest: stringify(appDocument({ id: 'mediabox', shared: { papers: '/data' } })) }).containers;
    for (const volume of containers[0].volumes) if (volume.storageGroup) volume.read_only = readOnly;
    return containers;
  };
  w.sources['file:mediabox'] = { digest: 'b2', setups: [], name: 'Mediabox', version: '2.0.0', containers: papers() };
  const unshown = (request: Record<string, unknown>) => asAllowed({ ...request, cautions: (request.cautions as Caution[]).filter((caution) => caution.kind === 'image') });
  // An install.
  await w.actions.queueAgentInstall({ app: 'mediabox', sourceId: 'file:mediabox' }, w.context, null);
  assert.deepEqual(folderLinesOf(w.requests[0]), ['folders_whole: papers']);
  await assert.rejects(w.runner.decideDeps.run(unshown(w.requests[0])), /nothing was installed/);
  await w.runner.decideDeps.run(asAllowed(w.requests[0]));
  assert.equal(w.queued.length, 1);
  // An update.
  w.installed.mediabox = { source: 'file', sourceId: 'file:mediabox', installedVersion: '1.0.0' };
  w.metadata.mediabox = { sourceId: 'file:mediabox' };
  await w.actions.queueAgentUpdate('mediabox', w.context, null);
  assert.deepEqual(folderLinesOf(w.requests[1]), ['folders_whole: papers']);
  await assert.rejects(w.runner.decideDeps.run(unshown(w.requests[1])), /nothing was updated/);
  await w.runner.decideDeps.run(asAllowed(w.requests[1]));
  assert.equal(w.updates.length, 1);
  // Mounted to look at only, it is said so; that line does not cover changing it.
  w.sources['file:mediabox'] = { ...w.sources['file:mediabox'], containers: papers(true) };
  await w.actions.queueAgentUpdate('mediabox', w.context, null);
  assert.deepEqual(folderLinesOf(w.requests[2]), ['folders_sees: papers']);
  w.sources['file:mediabox'] = { ...w.sources['file:mediabox'], containers: papers() };
  await assert.rejects(w.runner.decideDeps.run(asAllowed(w.requests[2])), /nothing was updated/);
});

test('an update to the version installed asks nobody: a draft is saved with a newer version first', async () => {
  const w = world();
  w.installed.drafty = { source: 'file', sourceId: 'file:drafty', installedVersion: '0.1.0' };
  await assert.rejects(w.actions.queueAgentUpdate('drafty', w.context, null), { code: 'not_newer', message: /save the draft with a newer version first/ });
  w.installed.drafty.installedVersion = '0.2.0';
  await assert.rejects(w.actions.queueAgentUpdate('drafty', w.context, null), { code: 'not_newer' }, 'nor an older draft');
  assert.equal(w.requests.length, 0);
  w.installed.drafty.installedVersion = '0.0.9';
  assert.ok('waiting' in await w.actions.queueAgentUpdate('drafty', w.context, null));
  assert.equal(w.requests.length, 1);
});

test('the source the update reads decides, not what the app\'s record says it is', async () => {
  const w = world();
  // A record rebuilt from the app's containers says "catalog"; the install metadata names the draft it came from.
  w.installed.drafty = { source: 'catalog' };
  w.metadata.drafty = { sourceId: 'file:drafty' };
  const answer = await w.actions.queueAgentUpdate('drafty', w.context, null);
  assert.ok('waiting' in answer, 'it still waits for the person');
  assert.equal(w.requests[0].sourceId, 'file:drafty');
  assert.equal(w.updates.length, 0);
  await assert.rejects(w.actions.queueAgentUpdate('nothing', w.context, null), { code: 'not_installed' });
  // An install record that cannot be read refuses; the app's own record never decides in its place.
  w.installed.unreadable = { source: 'catalog' };
  await assert.rejects(w.actions.queueAgentUpdate('unreadable', w.context, null), { code: 'unavailable', status: 503 });
  assert.equal(w.updates.length, 0);
});

test('the allowed YouEye update sends a stage Spine answered 5xx again with the same ids, at most three times', async () => {
  const w = world();
  w.runner.runnerTiming.stageRetryMs = 0;
  const request = { action: 'start_youeye_update', manifestSha256: 'release-1', version: '0.11.0', userId: 'u1', username: 'maple', grantId: 'g1', clientName: 'Claude Code' };
  w.setStageAnswers([503, 200]);
  assert.match(String(await w.runner.decideDeps.run(request)), /update to 0\.11\.0 started/);
  assert.equal(w.stages.length, 2);
  assert.deepEqual(w.stages[0], w.stages[1], 'the same update and delivery ids');

  w.stages.length = 0;
  w.setStageAnswers([503, 503, 503, 503]);
  await assert.rejects(w.runner.decideDeps.run(request), /Settings → System → Updates shows where it stands/);
  assert.equal(w.stages.length, 3);

  w.stages.length = 0;
  w.setStageAnswers([409]);
  await assert.rejects(w.runner.decideDeps.run(request), (error: Error) => !/Settings → System/.test(error.message));
  assert.equal(w.stages.length, 1, 'a refusal is not sent again');
});

test('the door answers a stopped app queue or a busy platform inside an action as a refusal youeye-api shows', async () => {
  const { AppQueueStoppedError } = realRequire('../src/lib/market/app-queue') as typeof import('../src/lib/market/app-queue');
  let thrown: unknown = new AppQueueStoppedError();
  class AgentActionRefusal extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
  const exports: { POST?: (request: Request, context: unknown) => Promise<Response> } = {};
  runInNewContext(transpile('../src/app/api/internal/agent-admin/[action]/route.ts'), {
    exports, Promise, Buffer, Number, console,
    require(id: string) {
      if (id === 'next/server') return realRequire('next/server');
      if (id === '@/lib/agents/door') return { openAgentDoor: async () => ({ caller: { subject: 'u1', username: 'maple' }, client: '192.168.1.6' }) };
      if (id === '@/lib/agents/admin-actions') return { AgentActionRefusal, AGENT_ACTIONS: { install_app: async () => { throw thrown; } } };
      if (id === '@/lib/agents/box-manage-tools') return { isBoxManageTool: (name: string) => name === 'install_app' };
      if (id === '@/lib/agents/requests') return { AgentRequestRefusal: class extends Error {} };
      if (id === '@/lib/auth/agent-session') return { actAsAgentAdmin: (_admin: unknown, run: () => unknown) => run() };
      if (id === '@/lib/identity/unavailable') return realRequire('../src/lib/identity/unavailable');
      if (id === '@/lib/http/lifecycle-busy') return realRequire('../src/lib/http/lifecycle-busy');
      throw new Error(`unexpected import ${id}`);
    },
  });
  const { NextRequest } = realRequire('next/server') as typeof import('next/server');
  const call = () => exports.POST!(new NextRequest('http://youeye-control.internal/api/internal/agent-admin/install_app', {
    method: 'POST', body: '{"app":"memos"}', headers: { 'Content-Type': 'application/json' },
  }), { params: Promise.resolve({ action: 'install_app' }) });
  const stopped = await call();
  assert.equal(stopped.status, 503);
  assert.equal((await stopped.json()).code, 'queue_stopped', 'youeye-api shows it as "try again later", not a failure');
  thrown = Object.assign(new Error('The box is still starting'), { code: 'box_starting' });
  const starting = await call();
  assert.deepEqual([starting.status, (await starting.json()).code], [409, 'box_starting']);
  thrown = new Error('something else');
  const failed = await call();
  assert.deepEqual([failed.status, (await failed.json()).code], [500, 'internal']);
});

test('the queued job itself installs or updates only the pinned manifest', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  // The install job, at its turn: after the source is read again, before anything runs.
  const install = read('../src/lib/market/install-jobs.ts');
  const job = install.slice(install.indexOf('export async function runInstallJob'));
  const check = job.indexOf("typeof stored.expectManifestDigest === 'string' && config.manifestDigest !== stored.expectManifestDigest");
  assert.ok(check > job.indexOf('prepared = await prepareInstall(') && check < job.indexOf('startTracking('), 'checked between prepareInstall and the install');
  assert.match(install, /queueInstall\([^)]*expectManifestDigest\?: string\)[\s\S]{0,200}expectManifestDigest \? \{ expectManifestDigest \}/);
  // The update: from the route into the job, and in the updater before setup files are compared or anything changes.
  const http = read('../src/lib/market/update-http.ts');
  assert.match(http, /typeof body\.expectManifestDigest === 'string' \? \{ expectManifestDigest: body\.expectManifestDigest \}/);
  assert.match(http, /typeof request\.expectManifestDigest === 'string' \? \{ expectManifestDigest: request\.expectManifestDigest \}/);
  const updater = read('../src/lib/market/updater.ts');
  const pin = updater.indexOf('if (config.expectManifestDigest) {');
  assert.ok(pin > 0 && pin < updater.indexOf('if (directUpdate && !config.allowSetup) {'), 'before the setup check and the update');
  assert.match(updater.slice(pin, pin + 500), /errorCode: 'app_changed'/);
});

test('a backup an agent starts leaves out an app that was removed, and says which apps it holds', async () => {
  const w = world();
  const made: Array<{ selectedAppIds: string[] }> = [];
  let apps: string[] | null = ['memos'];
  Object.assign(w.stubs, {
    '@/lib/spine/client': { spineClient: {
      getBackupConfig: async () => ({ mediaId: 'drive-1', recoveryKeyStored: true, selectedApps: ['memos', 'photos'] }),
      getBackupStatus: async () => ({ status: 'idle' }),
    } },
    '@/lib/market/metadata': { listInstalledApps: async () => {
      if (!apps) throw new Error('The installed apps could not be read.');
      return apps.map((appId) => ({ appId }));
    } },
    '@/lib/backup/platform-backup': { createPlatformBackup: async (options: { selectedAppIds: string[] }) => { made.push(options); } },
  });
  const answer = await w.actions.AGENT_ACTIONS.run_backup({}, w.context) as { result: { apps: string[] } };
  assert.deepEqual([...answer.result.apps], ['memos']);
  assert.deepEqual(made.map((options) => [...options.selectedAppIds]), [['memos']]);
  await new Promise((resolve) => setImmediate(resolve));
  apps = null;
  await assert.rejects(w.actions.AGENT_ACTIONS.run_backup({}, w.context), /could not be read/);
  assert.equal(made.length, 1);
});
