/**
 * Link connections (`connects: - link: true`): made on their own when both apps are installed (no approval, no NIC,
 * no ACL, no suggestion), the consumer's file run inside the consumer only, `remove:` with the stored values once the
 * provider is gone, Turn off / Turn on, an off link staying off, and a stopped consumer running its file at its start.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { desiredLinks, reconcileLinks, retryFailedLinks, runPendingLinks, setLinkOn, startLinkPass } from '../src/lib/bridges/link-manager';
import { loadLinks } from '../src/lib/bridges/links';
import { usesPublicUrl } from '../src/lib/market/connect-peer';
import type { SetupTransport } from '../src/lib/market/setup-runner';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';
import { runConnectionWiring, type WiringDeps } from '../src/lib/market/wire-runner';
import { appFixture } from './fixtures/app-format';
import { consumer, pageProvider, world } from './fixtures/link-world';
import { load } from './fixtures/market-world';

test('a consumer and two page providers: two links, each file run inside the consumer only, no approval asked', async () => {
  const w = world([consumer(), pageProvider('zigbee', { title: 'Zigbee devices', icon: 'mdi:zigbee', audience: 'everyone' }), pageProvider('music')]);
  assert.deepEqual((await reconcileLinks([], w.deps)).sort(), ['link-home-to-music', 'link-home-to-zigbee']);
  assert.deepEqual(await runPendingLinks(w.deps), []);
  assert.deepEqual(JSON.parse(w.files.get('/data/home/pages/zigbee.json')!), {
    title: 'Zigbee devices', icon: 'mdi:zigbee', audience: 'everyone', url: 'https://zigbee.box.example',
  });
  // Defaults: the app's name, a generic icon, admins only.
  assert.deepEqual(JSON.parse(w.files.get('/data/home/pages/music.json')!), {
    title: 'Music', icon: 'mdi:application', audience: 'admins', url: 'https://music.box.example',
  });
  // Inside the consumer only: no address lookup (no NIC), nothing sent to the provider.
  assert.deepEqual(w.transportCalls, ['write app-home /data/home/pages/zigbee.json', 'write app-home /data/home/pages/music.json']);
  const zigbee = w.stored().find((link) => link.to === 'zigbee')!;
  assert.equal(zigbee.on, true);
  assert.equal(zigbee.pending, undefined);
  assert.equal(zigbee.entry, 'type:page');
  assert.equal(zigbee.lastWiring?.state, 'ok');
  assert.deepEqual(zigbee.values, { id: 'zigbee', name: 'Zigbee', public_url: 'https://zigbee.box.example', page: { title: 'Zigbee devices', icon: 'mdi:zigbee', audience: 'everyone' } });
  // A provider is never its own consumer, and an app that provides nothing gets no link.
  assert.deepEqual(desiredLinks([{ appId: 'other', provides: [] }, { appId: 'home', wants: consumer().wants }]), []);
});

test('a link is never a suggestion, never a network connection\'s file', async () => {
  const manifests: Record<string, AppManifest> = { home: consumer(), zigbee: pageProvider('zigbee') };
  let stored = '[]';
  const notified: string[] = [];
  const suggestions = load('src/lib/bridges/suggestions.ts', {
    'fs/promises': { readFile: async () => stored, mkdir: async () => {} },
    '../market/metadata': { listReadableInstalledApps: async () => Object.keys(manifests).map((appId) => ({ appId })) },
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => manifests[appId] },
    '../health/notification-bridge': { sendNotificationToUI: async (n: { message: string }) => { notified.push(n.message); } },
    './store': { loadBridges: async () => [] },
    './atomic-json-store': { writeJsonAtomically: async (_file: string, value: unknown) => { stored = JSON.stringify(value); } },
  });
  assert.deepEqual(await suggestions.generateSuggestionsForApp(manifests.home), []);
  assert.deepEqual(await suggestions.generateSuggestionsForApp(manifests.zigbee), []);
  assert.equal(await suggestions.suggestionForPair('home', 'zigbee'), null);
  assert.deepEqual(notified, []);
});

test('a stopped consumer runs its links at its start', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  w.running.delete('home');
  await reconcileLinks([], w.deps);
  assert.deepEqual(await runPendingLinks(w.deps), ['link-home-to-zigbee']);
  assert.deepEqual(w.runs, []);
  assert.equal(w.stored()[0].pending, 'wire');
  w.running.add('home');
  assert.deepEqual(await runPendingLinks(w.deps), []);
  assert.ok(w.files.has('/data/home/pages/zigbee.json'));
});

test('uninstalling one provider runs its remove: with the stored values, and leaves the others', async () => {
  const w = world([consumer(), pageProvider('zigbee'), pageProvider('music')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  w.runs.length = 0;
  w.uninstall('zigbee');
  assert.deepEqual(await reconcileLinks([], w.deps), ['link-home-to-zigbee']);
  assert.deepEqual(await runPendingLinks(w.deps), []);
  assert.deepEqual(w.runs, ['remove home -> zigbee']);
  assert.equal(w.files.has('/data/home/pages/zigbee.json'), false);
  assert.equal(w.files.has('/data/home/pages/music.json'), true);
  assert.deepEqual(w.stored().map((link) => link.id), ['link-home-to-music']);
});

test('a provider gone while the consumer is stopped: remove: runs at the consumer\'s start', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  w.running.delete('home');
  w.uninstall('zigbee');
  await reconcileLinks([], w.deps);
  assert.deepEqual(await runPendingLinks(w.deps), ['link-home-to-zigbee']);
  assert.equal(w.stored()[0].pending, 'remove');
  w.running.add('home');
  await runPendingLinks(w.deps);
  assert.equal(w.files.has('/data/home/pages/zigbee.json'), false);
  assert.deepEqual(w.stored(), []);
});

test('the consumer\'s uninstall drops its links and runs nothing', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  w.runs.length = 0;
  w.uninstall('home');
  assert.deepEqual(await reconcileLinks([], w.deps), []);
  assert.deepEqual(w.stored(), []);
  assert.deepEqual(w.runs, []);
});

test('Turn off runs remove:, Turn on runs the file; an off link stays off across an update and a restart', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  const off = await setLinkOn('home', 'zigbee', 'type:page', false, w.deps);
  assert.equal(off.on, false);
  assert.equal(off.pending, undefined);
  assert.equal(w.files.has('/data/home/pages/zigbee.json'), false);
  // An update of either app (rerun), and a Control Panel start (a plain reconcile): still off, nothing runs.
  w.runs.length = 0;
  assert.deepEqual(await reconcileLinks(['home', 'zigbee'], w.deps), []);
  assert.deepEqual(await reconcileLinks([], w.deps), []);
  await runPendingLinks(w.deps);
  assert.deepEqual(w.runs, []);
  assert.equal(w.stored()[0].on, false);
  // Turn on: the file runs again.
  const on = await setLinkOn('home', 'zigbee', 'type:page', true, w.deps);
  assert.equal(on.on, true);
  assert.equal(on.lastWiring?.state, 'ok');
  assert.ok(w.files.has('/data/home/pages/zigbee.json'));
  // A link that is not there (or another entry) is refused.
  await assert.rejects(setLinkOn('home', 'music', 'type:page', false, w.deps), /No such link/);
  await assert.rejects(setLinkOn('home', 'zigbee', 'type:other', false, w.deps), /No such link/);
});

test('an update re-runs the links that are on; one that failed says why and is not retried by itself', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  w.fail.add('app-home');
  await reconcileLinks([], w.deps);
  assert.deepEqual(await runPendingLinks(w.deps), []);
  const failed = w.stored()[0];
  assert.equal(failed.lastWiring?.state, 'failed');
  assert.match(failed.lastWiring?.reason ?? '', /disk full/);
  assert.equal(failed.pending, undefined, 'not retried until the consumer\'s start, an update or Try again');
  w.fail.clear();
  await reconcileLinks(['zigbee'], w.deps);
  await runPendingLinks(w.deps);
  assert.equal(w.stored()[0].lastWiring?.state, 'ok');
});

test('a failed link runs again at its consumer\'s start, not at the provider\'s; a failed undo too', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  w.fail.add('app-home');
  await reconcileLinks([], w.deps);
  await startLinkPass(w.deps);
  assert.equal(w.stored()[0].lastWiring?.state, 'failed');
  w.fail.clear();
  // The provider's start runs nothing; nothing ran by itself meanwhile.
  assert.deepEqual(await retryFailedLinks('zigbee', w.deps), []);
  assert.equal(w.stored()[0].pending, undefined);
  // The consumer's start: the file runs again.
  assert.deepEqual(await retryFailedLinks('home', w.deps), ['link-home-to-zigbee']);
  await startLinkPass(w.deps);
  assert.equal(w.stored()[0].lastWiring?.state, 'ok');
  assert.ok(w.files.has('/data/home/pages/zigbee.json'));
  // Nothing failed now: the next start reads nothing and runs nothing.
  w.runs.length = 0;
  assert.deepEqual(await retryFailedLinks('home', w.deps), []);
  assert.deepEqual(w.runs, []);

  // Turned off, but the undo failed: the consumer's start runs remove: again; the link stays off.
  w.fail.add('app-home');
  assert.equal((await setLinkOn('home', 'zigbee', 'type:page', false, w.deps)).lastWiring?.state, 'failed');
  w.fail.clear();
  assert.deepEqual(await retryFailedLinks('home', w.deps), ['link-home-to-zigbee']);
  await startLinkPass(w.deps);
  assert.equal(w.stored()[0].on, false);
  assert.equal(w.stored()[0].lastWiring, undefined);
  assert.equal(w.files.has('/data/home/pages/zigbee.json'), false);
});

test('an app\'s start (requestRewire) asks for its failed links, from the link state on globalThis', async () => {
  const source = readFileSync(path.join(process.cwd(), 'src/lib/bridges/manager.ts'), 'utf8');
  const start = source.slice(source.indexOf('export function requestRewire('), source.indexOf('export function rewireWatchTick('));
  assert.match(start, /rewireState\.requested\.set\(appId, now\(\)\);\s*retryFailedLinksOf\(appId\);/);
  assert.match(start, /Symbol\.for\('youeye\.link-connections'\)\];\s*if \(!state\?\.failed\?\.has\(appId\)\) return;/);
  assert.match(start, /retryFailedLinks\(appId\)/);
});

test('Try again: Turn on after a failed run runs the file again; Turn off after a failed undo runs remove: again', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  // A link that went well: the same request again runs nothing.
  w.runs.length = 0;
  await setLinkOn('home', 'zigbee', 'type:page', true, w.deps);
  assert.deepEqual(w.runs, []);
  w.fail.add('app-home');
  await reconcileLinks(['home'], w.deps);
  await runPendingLinks(w.deps);
  assert.equal(w.stored()[0].lastWiring?.state, 'failed');
  w.fail.clear();
  const again = await setLinkOn('home', 'zigbee', 'type:page', true, w.deps);
  assert.equal(again.lastWiring?.state, 'ok');
  // Turning off fails: it stays off and says so; Turn off again undoes it.
  w.fail.add('app-home');
  const off = await setLinkOn('home', 'zigbee', 'type:page', false, w.deps);
  assert.equal(off.on, false);
  assert.equal(off.lastWiring?.state, 'failed');
  assert.ok(w.files.has('/data/home/pages/zigbee.json'));
  w.fail.clear();
  const undone = await setLinkOn('home', 'zigbee', 'type:page', false, w.deps);
  assert.equal(undone.lastWiring, undefined);
  assert.equal(w.files.has('/data/home/pages/zigbee.json'), false);
});

test('the app: link entry naming a provider wins over the type entry', async () => {
  const w = world([consumer({ byApp: true }), pageProvider('zigbee'), pageProvider('music')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  const entries = Object.fromEntries(w.stored().map((link) => [link.to, link.entry]));
  assert.deepEqual(entries, { zigbee: 'app:zigbee', music: 'type:page' });
  assert.ok(w.transportCalls.includes('exec app-home register-zigbee https://zigbee.box.example'));
  assert.equal(w.files.has('/data/home/pages/zigbee.json'), false);
});

/** A link entry and a network entry for the same app, each with its own `connect:zigbee` file, in either order. */
function linkAndNetwork(linkFirst: boolean): AppManifest {
  const link = { app: 'zigbee', name: 'Zigbee page', link: true, setup: 'setup/zigbee-page.yaml' };
  const network = { app: 'zigbee', name: 'Zigbee API', setup: 'setup/zigbee-api.yaml' };
  return appFixture({ id: 'home', name: 'Home', requires: { youeye: '>=0.6.24' }, connects: linkFirst ? [link, network] : [network, link] }, {
    'setup/zigbee-page.yaml': {
      schema: 'youeye.setup.v1', for: 'connect:zigbee',
      steps: [{ file: { path: '/data/pages/${peer.id}.json', json: { url: '${peer.public_url}' } } }],
    },
    'setup/zigbee-api.yaml': {
      schema: 'youeye.setup.v1', for: 'connect:zigbee', steps: [{ exec: { run: ['register-api', '${peer.id}'] } }],
    },
  });
}

test('a link and a network entry for one app each run the file they name, whichever comes first', async () => {
  for (const linkFirst of [true, false]) {
    const home = linkAndNetwork(linkFirst);
    // The link runs its own file, inside the consumer.
    const w = world([home, pageProvider('zigbee')]);
    await reconcileLinks([], w.deps);
    assert.deepEqual(await runPendingLinks(w.deps), []);
    assert.equal(w.stored().find((link) => link.to === 'zigbee')?.lastWiring?.state, 'ok', `link first: ${linkFirst}`);
    assert.deepEqual(w.transportCalls, ['write app-home /data/pages/zigbee.json'], `link first: ${linkFirst}`);

    // The approved connection runs the network entry's file.
    const calls: string[] = [];
    const transport: SetupTransport = {
      async address(container) { return container === 'app-home' ? '10.10.0.2' : '10.20.0.2'; },
      async fetch(url) { calls.push(`fetch ${url}`); return { status: 200, body: '{}' }; },
      async exec(container, argv) { calls.push(`exec ${container} ${argv.join(' ')}`); return { exitCode: 0, stdout: '', stderr: '' }; },
      async writeFile(container, file) { calls.push(`write ${container} ${file}`); },
      async restart() {},
      async sleep() {},
    };
    const manifests: Record<string, AppManifest> = { home, zigbee: pageProvider('zigbee') };
    const deps: WiringDeps = {
      readManifest: async (appId) => manifests[appId],
      readMetadata: async (appId): Promise<InstallMetadata> => ({
        appId, subdomain: appId, domain: 'box.example', enableSSO: false, installedAt: 'now', integration: 'basic',
        containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }],
      }),
      isApproved: async () => true,
      readSecret: async () => null,
      transport,
    };
    assert.deepEqual(await runConnectionWiring('home', 'zigbee', deps), { ran: true });
    assert.deepEqual(calls, ['exec app-home register-api zigbee'], `link first: ${linkFirst}`);

    // A domain change re-runs only the file that uses the address: the link's.
    const linkWant = home.wants.find((want) => want.link)!;
    const networkWant = home.wants.find((want) => !want.link)!;
    assert.equal(usesPublicUrl(home, linkWant, 'connect:zigbee'), true);
    assert.equal(usesPublicUrl(home, networkWant, 'connect:zigbee'), false);
  }
});

test('an entry that names no file runs none, though another entry of the same purpose has one', async () => {
  const home = appFixture({ id: 'home', name: 'Home', requires: { youeye: '>=0.6.24' }, connects: [
    { app: 'zigbee', name: 'Zigbee page', link: true },
    { app: 'zigbee', name: 'Zigbee API', setup: 'setup/zigbee-api.yaml' },
  ] }, {
    'setup/zigbee-api.yaml': { schema: 'youeye.setup.v1', for: 'connect:zigbee', steps: [{ exec: { run: ['register-api', '${peer.id}'] } }] },
  });
  const w = world([home, pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  assert.deepEqual(w.transportCalls, []);
  assert.equal(w.stored().find((link) => link.to === 'zigbee')?.on, true);
});

test('a release that no longer declares the entry drops its links; an unreadable app\'s links stay', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  w.runs.length = 0;
  w.install(appFixture({ id: 'home', name: 'Home' }));
  await reconcileLinks(['home'], w.deps);
  assert.deepEqual(w.stored(), []);
  assert.deepEqual(w.runs, []);
  // Damaged install record: nothing is known, nothing changes.
  const v = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], v.deps);
  const before = v.stored();
  await reconcileLinks([], { ...v.deps, installed: async () => ({ apps: [], damaged: ['home'] }) });
  assert.deepEqual(v.stored(), before);
});

test('an app still being installed takes no part in links: none made with it, a rollback leaves nothing behind', async () => {
  // A Control Panel restart (or another app's reconcile) while a page provider installs: its provisional record
  // already carries provides, but no link is made to it, so nothing runs in the consumer.
  const w = world([consumer(), pageProvider('zigbee'), pageProvider('music')]);
  w.record('zigbee', { lifecycleState: 'installing' });
  assert.deepEqual(await reconcileLinks([], w.deps), ['link-home-to-music']);
  await runPendingLinks(w.deps);
  assert.deepEqual(w.runs, ['wire home -> music']);
  assert.deepEqual(w.stored().map((link) => link.id), ['link-home-to-music']);
  // Its install is rolled back (or cleaned up after the restart): the next reconcile has nothing to undo.
  w.runs.length = 0;
  w.uninstall('zigbee');
  assert.deepEqual(await reconcileLinks([], w.deps), []);
  assert.deepEqual(w.runs, []);
  assert.deepEqual(w.stored().map((link) => link.id), ['link-home-to-music']);
  // Installed for real: the install's end asks for a reconcile, and the link is made then.
  w.install(pageProvider('zigbee'));
  w.record('zigbee', { lifecycleState: 'active' });
  assert.deepEqual(await reconcileLinks(['zigbee'], w.deps), ['link-home-to-zigbee']);
  await runPendingLinks(w.deps);
  assert.ok(w.files.has('/data/home/pages/zigbee.json'));
  // A consumer still being installed gets no links either.
  const v = world([consumer(), pageProvider('zigbee')]);
  v.record('home', { lifecycleState: 'installing' });
  assert.deepEqual(await reconcileLinks([], v.deps), []);
  assert.deepEqual(v.stored(), []);
  assert.deepEqual(v.runs, []);
});

test('an install\'s rollback asks for a link reconcile, after its record is gone, whether it ended clean or not', () => {
  const engine = readFileSync(path.join(__dirname, '../src/lib/market/engine.ts'), 'utf8');
  const rollback = engine.slice(engine.indexOf('async function rollbackInstall('), engine.indexOf('\n}\n', engine.indexOf('async function rollbackInstall(')));
  const removed = rollback.indexOf('removeInstallMetadata(ctx.appId)');
  const request = rollback.indexOf('requestLinkReconcile()');
  assert.ok(removed > 0 && request > removed, 'the reconcile comes after the record is removed');
  assert.ok(request < rollback.indexOf('if (clean) {'), 'clean or not');
});

test('the forced cleanup asks for a link reconcile once it has removed the record (--force, the network pass)', () => {
  const reconciler = readFileSync(path.join(__dirname, '../src/lib/market/reconciler.ts'), 'utf8');
  const start = reconciler.indexOf('async function cleanupAppByScanUnderLifecycle(');
  const body = reconciler.slice(start, reconciler.indexOf('\n}\n', start));
  const removed = body.indexOf('repaired.push(`metadata:${appId}`);');
  const request = body.indexOf('requestLinkReconcile()');
  assert.ok(removed > 0 && request > removed, 'the reconcile comes once the record is removed');
  assert.ok(request < body.indexOf('} catch (error) {', removed), 'only when the removal succeeded');
});

test('an app being installed or whose removal is pending neither adds nor removes links', async () => {
  const w = world([consumer(), pageProvider('zigbee')]);
  await reconcileLinks([], w.deps);
  await runPendingLinks(w.deps);
  const before = w.stored();
  w.runs.length = 0;
  // An uninstall that did not finish (cleanupPending): the link stays, nothing runs, until the removal is done.
  w.record('zigbee', { cleanupPending: true });
  assert.deepEqual(await reconcileLinks(['home'], w.deps), []);
  assert.deepEqual(w.stored(), before);
  w.record('home', { lifecycleState: 'installing' });
  w.record('zigbee', {});
  assert.deepEqual(await reconcileLinks([], w.deps), []);
  assert.deepEqual(w.stored(), before);
  assert.deepEqual(w.runs, []);
  // A record from before the field existed (no lifecycleState) is installed.
  w.record('home', {});
  w.uninstall('zigbee');
  assert.deepEqual(await reconcileLinks([], w.deps), ['link-home-to-zigbee']);
  await runPendingLinks(w.deps);
  assert.deepEqual(w.runs, ['remove home -> zigbee']);
  assert.deepEqual(w.stored(), []);
});

test('the store: no links.json reads as none; a bad record is dropped, not the store; a non-array is refused', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'youeye-links-'));
  try {
    const file = path.join(directory, 'links.json');
    assert.deepEqual(await loadLinks(file), []);
    writeFileSync(file, JSON.stringify([
      { id: 'link-home-to-zigbee', from: 'home', to: 'zigbee', entry: 'type:page', on: true, values: { id: 'zigbee', name: 'Zigbee' } },
      { id: 'link-home-to-home', from: 'home', to: 'home', entry: 'type:page', on: true },
      { id: 'home-to-music', from: 'home', to: 'music', entry: 'type:page', on: true },
      { id: 'link-home-to-music', from: 'home', to: 'music', entry: 'bridge', on: true },
    ]));
    assert.deepEqual((await loadLinks(file)).map((link) => link.id), ['link-home-to-zigbee']);
    writeFileSync(file, '{"links": []}');
    await assert.rejects(loadLinks(file), /corrupt/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
