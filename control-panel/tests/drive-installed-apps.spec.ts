import assert from 'node:assert/strict';
import test from 'node:test';
import { installedDriveApps, type InstalledAppsIO } from '../src/lib/drive/installed-apps';
import { buildDriveConfig, type DriveConfig } from '../src/lib/drive/config';
import { appTargetsIn, driveAclRules } from '../src/lib/drive/container';
import { OfficePlaces } from '../src/lib/drive/handlers';
import { emptyDriveSettings } from '../src/lib/drive/settings';
import type { DriveKeeperApp } from '../src/lib/drive/keeper';

const ANNA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';

const cloud = { metadata: { name: 'Nextcloud' }, drive: { webdav: { path: '/dav/', write: true } } };
const office = { metadata: { name: 'Collabora' }, opens: { wopi: { discovery: '/hosting/discovery' } } };
const media = { metadata: { name: 'Jellyfin' } };
const MANIFESTS: Record<string, unknown> = { cloud, office, media };
const NAMES: Record<string, string> = { cloud: 'Family cloud', office: 'Papers', media: 'Films' };
const TARGETS: Record<string, { app: string; address: string; port: number }> = {
  cloud: { app: 'cloud', address: '10.76.0.5', port: 80 }, office: { app: 'office', address: '10.76.1.5', port: 9980 },
};
const silent = async () => { throw new Error('the dashboard database did not answer (2)'); };

function box(over: Partial<InstalledAppsIO> = {}, last: DriveConfig | null = null) {
  const io: InstalledAppsIO = {
    installed: async () => [
      { appId: 'cloud', subdomain: 'cloud', domain: 'example.com' },
      { appId: 'office', subdomain: 'office', domain: 'example.com' },
      { appId: 'media', subdomain: 'media', domain: 'example.com', storageVolumes: [{ sharedGroup: 'media' }] },
    ] as never,
    manifest: async id => MANIFESTS[id] as never,
    registration: async id => ({ name: NAMES[id], icon: 'cloud' }),
    icon: async icon => icon,
    whole: () => [],
    admitted: async () => new Map([['cloud', [ANNA, BEN]], ['office', [ANNA]], ['media', [ANNA, BEN]]]),
    target: async app => TARGETS[app.appId],
    lastTarget: async id => TARGETS[id],
    wopi: async (_, discovery, target, known) => !target ? known : { discovery: `http://${target.address}:${target.port}${discovery}`, gateway: '10.76.1.1', clients: '10.76.1.0/27' },
    last: async () => last,
    ...over,
  };
  return io;
}

async function pass(over: Partial<InstalledAppsIO> = {}, last: DriveConfig | null = null, before = new Map<string, string[]>()) {
  const problems: string[] = [];
  const apps = await installedDriveApps(box(over, last), before, text => { problems.push(text); });
  return { apps, problems, config: configOf(apps) };
}

function configOf(apps: DriveKeeperApp[]): DriveConfig {
  return buildDriveConfig({
    people: [ANNA, BEN].map((id, index) => ({ id, username: ['anna', 'ben'][index], is_active: true })),
    homes: [ANNA, BEN].map((person, index) => ({ person, username: '', uid: 20000 + index, name: `ye-home-${person}`, pool: 'default', limitBytes: null, deleteWithPerson: false, usedBy: [] })),
    mountedHomes: new Set([ANNA, BEN]), mountedShared: ['media'], folders: [{ group: 'media', pool: 'default', name: 'ye-shared-media' }],
    settings: emptyDriveSettings(), apps, household: null, web: null, languages: {}, door: 'http://10.0.0.2:3090',
    handlers: apps.flatMap(app => app.opens ? [app.opens] : []),
  });
}

test('everything answers: the apps by the names the owner gave them, and no problem', async () => {
  const { config, problems, apps } = await pass();
  assert.deepEqual(problems, []);
  assert.deepEqual(config.apps!.map(app => [app.id, app.name, app.files?.name]), [['cloud', 'Family cloud', 'Family cloud'], ['media', 'Films', undefined]]);
  assert.deepEqual(config.apps![0].files!.people, [ANNA, BEN]);
  assert.deepEqual(config.handlers!.map(handler => [handler.app, handler.name, handler.people]), [['office', 'Papers', [ANNA]]]);
  assert.deepEqual(apps.map(app => app.target), [TARGETS.cloud, TARGETS.office, undefined]);
});

test('an app whose manifest or name can not be read stays in Drive as it was, and the pass says so', async () => {
  const { config: last, apps: known } = await pass();
  for (const [what, over] of [
    ['no manifest', { manifest: silent }],
    ['no name', { registration: silent }],
    ['neither, right after a start', { manifest: silent, registration: silent }],
  ] as const) {
    const { config, problems, apps } = await pass(over, last);
    assert.deepEqual(config, last, what);
    assert.deepEqual(apps.map(app => app.target), known.map(app => app.target), `${what}: the network rules`);
    assert.ok(problems.length && problems.every(text => /did not answer/.test(text)), `${what}: ${problems.join('; ')}`);
  }
  // Only one of them: the others follow as they are now.
  const one = await pass({ manifest: async id => id === 'cloud' ? silent() : MANIFESTS[id] as never,
    registration: async id => ({ name: id === 'office' ? 'Desk' : NAMES[id], icon: 'cloud' }) }, last);
  assert.deepEqual(one.config.apps, last.apps);
  assert.deepEqual(one.config.handlers!.map(handler => handler.name), ['Desk']);
  assert.equal(one.problems.length, 1);
});

test('an app kept so still follows who may open it, its state and its removal', async () => {
  const { config: last } = await pass();
  const less = await pass({ manifest: silent, admitted: async () => new Map([['cloud', [BEN]], ['office', []]]) }, last);
  assert.deepEqual(less.config.apps![0].files!.people, [BEN]);
  assert.deepEqual(less.config.handlers![0].people, []);
  const installed = await box().installed();
  const going = await pass({ manifest: silent, installed: async () => installed.map(app => ({ ...app, cleanupPending: true })) as never }, last);
  assert.deepEqual([going.config.apps!.map(app => app.id), going.config.handlers], [['media'], undefined]);
  const gone = await pass({ manifest: silent, installed: async () => installed.slice(1) }, last);
  assert.deepEqual(gone.config.apps!.map(app => app.id), ['media']);
});

test('while YouEye ID can not say who may open an app, it keeps its people, also right after a start', async () => {
  const { config: last } = await pass();
  const admitted = async () => { throw new Error('no answer'); };
  const started = await pass({ admitted }, last);
  assert.deepEqual(started.config, last);
  assert.deepEqual(started.problems, ['who may open each app could not be read: no answer']);
  // What this Control Panel last heard goes before the config.
  const later = await pass({ admitted }, last, new Map([['cloud', [BEN]]]));
  assert.deepEqual(later.config.apps![0].files!.people, [BEN]);
  // Never a guess: with neither, nobody.
  assert.deepEqual((await pass({ admitted })).config.apps![0].files!.people, []);
});

test('an installed copy that can not be used is no reason to ask again every minute, unless Drive has the app', async () => {
  const { config: last } = await pass();
  for (const code of ['frozen-digest-mismatch', 'frozen-manifest-unavailable']) {
    const broken = async () => { throw Object.assign(new Error('not the recorded copy'), { code }); };
    const never = await pass({ manifest: broken });
    assert.deepEqual([never.problems, never.config.apps!.map(app => app.id)], [[], ['media']], code);
    assert.equal((await pass({ manifest: broken }, last)).problems.length, 2, code);
  }
  // The database gave no answer: asked again soon.
  const unread = async () => { throw Object.assign(new Error('could not be read'), { code: 'frozen-manifest-unread' }); };
  assert.equal((await pass({ manifest: unread })).problems.length, 3);
});

test('an app that moved to another address while its manifest can not be read opens documents at the new one', async () => {
  const { config: last } = await pass();
  const moved = (await box().installed()).map(app => ({ ...app, domain: 'example.org' })) as never;
  const { config } = await pass({ manifest: silent, installed: async () => moved }, last);
  assert.equal(config.handlers![0].origin, 'https://office.example.org');
});

test('an office app keeps its place after a start only while it has the same network', () => {
  const known = { discovery: 'http://10.76.1.5:9980/hosting/discovery', gateway: '10.76.1.1', clients: '10.76.1.0/27' };
  const network = { gateway: '10.76.1.1', cidr: '10.76.1.0/27' };
  assert.deepEqual(new OfficePlaces().place('office', '/hosting/discovery', network, undefined, known), known);
  assert.deepEqual(new OfficePlaces().place('office', '/hosting/discovery', undefined, undefined, known), known);
  assert.equal(new OfficePlaces().place('office', '/hosting/discovery', { gateway: '10.76.2.1', cidr: '10.76.2.0/27' }, undefined, known), undefined);
  assert.equal(new OfficePlaces().place('office', '/hosting/discovery', null, undefined, known), undefined);
});

test('an address that can not be read leaves the app its network rule', async () => {
  const { config: last } = await pass();
  const { apps, config } = await pass({ target: async () => { throw new Error('being recreated'); } }, last);
  assert.deepEqual(config, last);
  assert.deepEqual(apps.map(app => app.target), [TARGETS.cloud, TARGETS.office, undefined]);
  const rules = driveAclRules('10.0.0.3', '10.0.0.2', '10.0.0.4', '10.0.0.5', [TARGETS.cloud, TARGETS.office]);
  assert.deepEqual(appTargetsIn(rules.egress), [TARGETS.cloud, TARGETS.office]);
  assert.deepEqual(appTargetsIn(undefined), []);
});
