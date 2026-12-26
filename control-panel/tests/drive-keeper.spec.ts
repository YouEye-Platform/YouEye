/**
 * Drive (youeye-drive): the config the Control Panel writes for it, the Homes it reads from Incus, the admin's
 * settings, and the keeper that makes Homes, makes or replaces the container and keeps its folders and config in step.
 */
import { previewCacheDevice, previewDevices } from '../src/lib/drive/preview-cache';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildDriveConfig, driveFolderName, printableName, type DrivePerson } from '../src/lib/drive/config';
import { homeAsideFromVolume, homeFromVolume, nextHomeUid, parseIncusSize, type HomeVolume } from '../src/lib/drive/homes';
import { admittedByApp } from '../src/lib/drive/admitted';
import {
  DriveBusyError, reconcileDrive, reconcileDriveWith, versionPlacesOf, wantedFolders, withDriveIdle, withDriveLock, withDriveSettled,
  dashboardPagesFor, driveReloadDone, driveReloadOwed, setDevicesWith, writeDriveConfig, type DriveDashboardPages, type DriveGate, type DriveKeeperApp, type DriveKeeperIO,
} from '../src/lib/drive/keeper';
import { lifecycleRefusalProblem } from '../src/lib/market/update-admission';
import { driveToken } from '../src/lib/drive/client';
import type { AdmissionPolicy, AdmissionPrincipal } from '../../shared/admission';
import { mkdtemp, readFile, rm, symlink, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackupDisk } from '../src/lib/drive/time-machine';
import { emptyDriveSettings, parseDriveSettings, type DriveSettings } from '../src/lib/drive/settings';
import type { DriveConfig, DriveWebConfig } from '../src/lib/drive/config';
import {
  buildDriveWebConfig, dashboardInternalUrl, driveClientRegistration, driveClientSecret, driveHeaderKey, headerKeySha256,
  writeDriveClientSecret,
} from '../src/lib/drive/web';
import type { HouseholdRecord } from '../src/lib/market/household-folders';
import { createHash } from 'node:crypto';
import { driveAclRules, isWopiDoorDevice, wantedDriveDevices, wopiDoorDevice, wopiDoorDevices, type DriveWopiDoor, type DriveAppTarget } from '../src/lib/drive/container';
import { OfficePlaces, sanitizeDriveHandlers, type DriveHandlerInput } from '../src/lib/drive/handlers';

const ANNA = '10000000-0000-4000-8000-000000000001';
const BEN = '10000000-0000-4000-8000-000000000002';
const CARL = '10000000-0000-4000-8000-000000000003';
const GONE = '10000000-0000-4000-8000-000000000009';

function person(id: string, username: string, extra: Partial<DrivePerson> = {}): DrivePerson {
  return { id, username, name: username[0].toUpperCase() + username.slice(1), is_active: true, removed_at: null, ...extra };
}

function home(id: string, uid: number, extra: Partial<HomeVolume> = {}): HomeVolume {
  return { person: id, username: '', uid, name: `ye-home-${id}`, pool: 'default', limitBytes: null, deleteWithPerson: false, usedBy: [], ...extra };
}

test('Drive\'s config: people who may use it with their Home\'s uid; disabled, removed and Home-less people are kept', () => {
  const config = buildDriveConfig({
    people: [
      person(BEN, 'ben', { is_active: false }),
      person(ANNA, 'anna', { name: 'Anna\u0007 \n Smith' }),
      person(CARL, 'carl', { removed_at: '2026-12-01T00:00:00Z' }),
      person(GONE, 'dora'),
    ],
    homes: [home(ANNA, 20000), home(BEN, 20001), home(CARL, 20002)],
    mountedHomes: new Set([ANNA]),
    mountedShared: ['media', 'books', 'media', 'Bad Group'],
    folders: [{ group: 'media', pool: 'default' }, { group: 'books', pool: 'tank' }],
    settings: { ...emptyDriveSettings(), shared: { books: { members: [BEN] } } },
    apps: [
      { id: 'jellyfin', name: 'Jellyfin', folders: ['media', 'photos'] },
      { id: 'notes', name: 'Notes', folders: ['notes'] },
    ],
  });
  assert.deepEqual(config, {
    schema: 'youeye.drive.config.v1',
    people: [{ id: ANNA, username: 'anna', name: 'Anna Smith', uid: 20000, home: true, home_pool: 'default', home_available: true }],
    // books is Ben's only, and Ben is disabled; media is everyone's who may use Drive.
    shared: [{ group: 'books', members: [], pool: 'tank', available: true }, { group: 'media', members: [ANNA], pool: 'default', available: true }],
    // An app is shown with the shared folders Drive has mounted; one with none is left out.
    apps: [{ id: 'jellyfin', name: 'Jellyfin', folders: ['media'] }],
    keep: [BEN, CARL, GONE].sort(),
  } satisfies DriveConfig);
});

test('a uid or username two people claim is given to the first only, and a uid out of range to no one', () => {
  const config = buildDriveConfig({
    people: [person(ANNA, 'anna'), person(BEN, 'ben'), person(CARL, 'carl'), person(GONE, 'anna')],
    homes: [home(ANNA, 20005), home(BEN, 20005), home(CARL, 999), home(GONE, 20006)],
    mountedHomes: new Set([ANNA, BEN, CARL]),
    mountedShared: [], folders: [], settings: emptyDriveSettings(), apps: [],
  });
  assert.deepEqual(config.people.map(entry => entry.username), ['anna']);
  assert.deepEqual(config.keep, [BEN, CARL, GONE]);
  assert.equal('apps' in config, false);
});

test('printable names lose control characters and are cut by characters, not bytes', () => {
  assert.equal(printableName(' a\tb\u0000c ', 10), 'a b c');
  assert.equal(printableName('ёёёё', 3), 'ёёё');
  assert.equal(printableName(undefined, 5), '');
  // An app's folder: one path part, never hidden, whatever the app calls itself.
  assert.equal(driveFolderName('Photos/Videos'), 'Photos-Videos');
  assert.equal(driveFolderName('a\\b'), 'a-b');
  assert.equal(driveFolderName('.youeye-drive'), 'youeye-drive');
  assert.equal(driveFolderName('. .notes '), 'notes');
  for (const none of ['.', '..', ' ... ', '', undefined]) assert.equal(driveFolderName(none), '');
  assert.ok(Buffer.byteLength(driveFolderName('\u{1F4F7}'.repeat(80))) <= 255);
  assert.equal(printableName('a\ud800b\ufffdc', 10), 'a b c', 'a lone surrogate or U+FFFD, which Drive refuses, is dropped');
});

test('Homes are read from Incus volumes; anything else on the pool is not one', () => {
  const volume = (name: string, config: Record<string, string>) => ({ name, config, used_by: ['/1.0/instances/youeye-drive?project=default'] });
  const config = { 'user.youeye.kind': 'home', 'user.youeye.person': ANNA, 'user.youeye.drive_uid': '20000', 'user.youeye.username': 'anna', size: '10GiB' };
  assert.deepEqual(homeFromVolume('default', volume(`ye-home-${ANNA}`, { ...config, 'user.youeye.delete_with_person': 'true' })), {
    person: ANNA, uid: 20000, name: `ye-home-${ANNA}`, pool: 'default', username: 'anna',
    limitBytes: 10 * 1024 ** 3, deleteWithPerson: true, usedBy: ['youeye-drive'],
  });
  assert.equal(homeFromVolume('default', volume(`ye-home-${BEN}`, config)), null, 'the name must be the person\'s');
  assert.equal(homeFromVolume('default', volume(`ye-home-${ANNA}`, { ...config, 'user.youeye.kind': 'shared' })), null);
  assert.equal(homeFromVolume('default', volume(`ye-home-${ANNA}`, { ...config, 'user.youeye.drive_uid': '0' })), null);
  assert.equal(homeFromVolume('default', volume('ye-shared-media', {})), null);
});

test('Incus sizes are read in bytes', () => {
  assert.equal(parseIncusSize('10737418240'), 10737418240);
  assert.equal(parseIncusSize('10GiB'), 10 * 1024 ** 3);
  assert.equal(parseIncusSize('500MB'), 500e6);
  assert.equal(parseIncusSize('1.5TiB'), 1.5 * 1024 ** 4);
  assert.equal(parseIncusSize(undefined), null);
  assert.equal(parseIncusSize('lots'), null);
});

test('a new Home gets the lowest uid no Home has, also no kept Home of someone removed', () => {
  assert.equal(nextHomeUid([]), 20000);
  assert.equal(nextHomeUid([{ uid: 20000 }, { uid: 20002 }]), 20001);
});

test('the admin\'s settings keep only what they understand; a limit under 1 GiB is none', () => {
  assert.deepEqual(parseDriveSettings({
    shared: { media: { members: 'everyone' }, books: { members: [BEN, ANNA, ANNA] }, 'Bad Group': { members: 'everyone' }, tv: { members: ['Not An Id'] } },
    defaultHomeLimitBytes: 5,
    openWith: { office: false, diagrams: true, 'Bad App': false, odd: 'no' },
  }), { schema: 'youeye.drive-settings.v1', shared: { media: { members: 'everyone' }, books: { members: [ANNA, BEN] } }, folders: {}, defaultHomeLimitBytes: null,
    openWith: { office: false, diagrams: true }, time_machine: { enabled: false, limit_bytes: 500e9 } });
  // Settings written before the switch existed: every app that opens files is offered.
  assert.deepEqual(parseDriveSettings({ schema: 'youeye.drive-settings.v1', shared: {}, defaultHomeLimitBytes: null }).openWith, {});
  assert.equal(parseDriveSettings({ defaultHomeLimitBytes: 2 * 1024 ** 3 }).defaultHomeLimitBytes, 2 * 1024 ** 3);
  assert.deepEqual(parseDriveSettings('nonsense'), emptyDriveSettings());
});

type Devices = Record<string, Record<string, string>>;

/** A box for the keeper: people, Homes, folders and the container, with each step it takes in `steps`. */
function box(options: {
  people?: DrivePerson[];
  homes?: HomeVolume[];
  shared?: string[];
  /** Shared folders on storage that isn't connected. */
  sharedAway?: string[];
  household?: () => Promise<Pick<HouseholdRecord, 'spaces' | 'folders'>>;
  /** Drive's config before this pass, for a record that can't be read. */
  lastConfig?: Pick<DriveConfig, 'shared' | 'household'> & Partial<Pick<DriveConfig, 'people'>> | null;
  container?: { status: string; image: string; devices: Devices } | null;
  image?: string;
  /** Whether the image store holds the wanted image (default yes), or why it can't be read. */
  stored?: boolean | Error;
  updateOpen?: boolean;
  held?: boolean;
  settings?: DriveSettings;
  failHome?: string;
  aside?: Array<{ person: string; name: string; uid: number | null }>;
  setUp?: boolean;
  /** The platform lifecycle is refused (an update starting, or the lifecycle busy); with a problem when it was not
   * an update's doing. */
  lifecycleRefused?: boolean | string;
  /** Drive's pages: their section, or an error setting them up. */
  web?: DriveWebConfig | Error | null;
  /** The pages' section of the config Drive has now. */
  lastWeb?: DriveWebConfig | null;
  languages?: Record<string, string>;
  /** The apps Drive takes (default: Jellyfin with the media folder). */
  apps?: DriveKeeperApp[];
  /** Writing Drive's network rules fails. */
  aclFails?: boolean;
  /** The dashboard can't be told about Drive's pages. */
  dashboardDown?: boolean;
  /** The Control Panel's header key (null: none could be read or made). */
  headerKey?: string | null;
} = {}) {
  const steps: string[] = [];
  const told: DriveDashboardPages[] = [];
  const configs: DriveConfig[] = [];
  const routes: string[] = [];
  const acls: DriveAppTarget[][] = [];
  const doors: DriveWopiDoor[][] = [];
  const homes = [...(options.homes ?? [])];
  let container = options.container === undefined ? null : options.container;
  let written = '';
  let owed = false;
  const base = { eth0: { type: 'nic', name: 'eth0' } };
  const io: DriveKeeperIO = {
    status: async () => ({ smbd: true, time_machine: configs.at(-1)?.people.some(p => !!p.time_machine_limit) }),
    announce: async () => {},
    disks: async () => [],
    ensureDisk: async () => { throw new Error('unexpected backup disk'); },
    deleteDisk: async () => { throw new Error('unexpected delete'); },
    people: async () => options.people ?? [person(ANNA, 'anna'), person(BEN, 'ben')],
    settings: async () => options.settings ?? { ...emptyDriveSettings(), defaultHomeLimitBytes: 50 * 1024 ** 3 },
    homes: async () => [...homes],
    homesAside: async () => options.aside ?? [],
    setUp: async () => options.setUp ?? true,
    createHome: async (who, uid, limit) => {
      if (who.id === options.failHome) throw new Error('the pool is full');
      steps.push(`create home ${who.username} uid=${uid} limit=${limit}`);
      const made = home(who.id, uid, { username: who.username, limitBytes: limit });
      homes.push(made);
      return made;
    },
    deleteHome: async (id) => { steps.push(`delete home ${id}`); },
    sharedFolders: async () => [...(options.shared ?? ['media']).map(group => ({ group, pool: 'default', name: `ye-shared-${group}` })),
      ...(options.sharedAway ?? []).map(group => ({ group, pool: 'usb', name: `ye-shared-${group}`, available: false as const }))],
    ...(options.household ? { household: options.household } : {}),
    lastConfig: async () => options.lastConfig ?? null,
    apps: async () => options.apps ?? [{ id: 'jellyfin', name: 'Jellyfin', folders: ['media'] }],
    door: async () => 'http://10.0.0.16:3000',
    acl: async (targets, offices) => {
      if (options.aclFails) throw new Error('the network is busy');
      acls.push(targets);
      doors.push(offices);
    },
    web: async () => {
      if (options.web instanceof Error) throw options.web;
      return options.web ?? null;
    },
    lastWeb: async () => options.lastWeb ?? null,
    webRoute: async (web) => { routes.push(web ? web.domain : 'none'); },
    tellDashboard: async (pages) => {
      if (options.dashboardDown) throw new Error('the dashboard did not answer');
      told.push(pages);
    },
    headerKey: async () => options.headerKey ?? null,
    languages: async () => options.languages ?? {},
    updateOpen: async () => options.updateOpen ?? false,
    held: async () => options.held ?? false,
    imageFingerprint: async () => options.image ?? 'img-new',
    imageStored: async () => {
      if (options.stored instanceof Error) throw options.stored;
      return options.stored ?? true;
    },
    instance: async () => container ? { status: container.status, config: { 'volatile.base_image': container.image }, devices: container.devices } : null,
    baseDevices: async () => base,
    create: async (image, folders) => { steps.push(`create ${image} ${Object.keys(folders).sort().join(',')}`); container = { status: 'Stopped', image, devices: { ...base, ...folders } }; },
    replace: async (image, folders) => { steps.push(`replace ${image} ${Object.keys(folders).sort().join(',')}`); container = { status: 'Stopped', image, devices: { ...base, ...folders } }; },
    setDevices: async (_base, folders) => {
      const before = Object.keys(container!.devices).filter(name => name !== 'eth0').sort().join(',');
      const after = Object.keys(folders).sort().join(',');
      if (before !== after) steps.push(`devices ${after}`);
      container!.devices = { ...base, ...folders };
      return before !== after;
    },
    start: async () => { steps.push('start'); container!.status = 'Running'; },
    reloadOwed: async () => owed,
    reloadDone: async () => { owed = false; },
    oweReload: async () => { owed = true; },
    writeConfig: async (config) => {
      const text = JSON.stringify(config);
      if (text === written) return false;
      written = text;
      owed = true;
      configs.push(config);
      steps.push(`config ${config.people.map(entry => `${entry.username}${entry.home ? '' : '(no home)'}`).join(',')} shared=${config.shared.map(folder => folder.group).join(',')}`);
      return true;
    },
    reload: async () => { steps.push('reload'); },
    lifecycle: async work => {
      if (typeof options.lifecycleRefused === 'string') return { admitted: false, problem: options.lifecycleRefused };
      if (options.lifecycleRefused) return { admitted: false };
      return { admitted: true, value: await work() };
    },
  };
  return { io, steps, configs, homes, routes, acls, doors, told };
}

test('before the box is set up, while an update is open and while Drive is held, the keeper changes nothing', async () => {
  for (const [options, outcome] of [
    [{ people: [] }, 'not-set-up'], [{ setUp: false }, 'not-set-up'], [{ updateOpen: true }, 'update-open'], [{ held: true }, 'held'],
  ] as const) {
    const { io, steps } = box(options);
    assert.deepEqual(await reconcileDriveWith(io), { outcome, problems: [] });
    assert.deepEqual(steps, []);
  }
});

test('while an update is open or Drive is held, someone disabled loses Drive at once; nothing is made or mounted', async () => {
  const folders = wantedFolders([person(ANNA, 'anna'), person(BEN, 'ben')], [home(ANNA, 20000), home(BEN, 20001)],
    [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  for (const waiting of [{ updateOpen: true }, { held: true }]) {
    const { io, steps, configs } = box({
      ...waiting,
      people: [person(ANNA, 'anna'), person(BEN, 'ben', { is_active: false }), person(CARL, 'carl')],
      homes: [home(ANNA, 20000), home(BEN, 20001)],
      container: { status: 'Running', image: 'img-old', devices: { eth0: { type: 'nic', name: 'eth0' }, ...folders } },
    });
    const outcome = 'updateOpen' in waiting ? 'update-open' : 'held';
    assert.deepEqual(await reconcileDriveWith(io), { outcome, problems: [] });
    // No Home for Carl, no replace for the old image, no device change: only the config, and Drive reloads it.
    assert.deepEqual(steps, ['config anna shared=media', 'reload']);
    assert.deepEqual(configs[0].keep, [BEN, CARL].sort());
  }
});

test('a Home Spine holds aside during a restore is not made again, and its uid stays taken', async () => {
  const { io, steps } = box({
    people: [person(ANNA, 'anna'), person(BEN, 'ben'), person(CARL, 'carl')],
    homes: [home(ANNA, 20000)],
    aside: [{ person: BEN, name: 'ye-replaced-abc', uid: 20001 }],
    container: { status: 'Running', image: 'img-new', devices: { eth0: { type: 'nic', name: 'eth0' } } },
  });
  const result = await reconcileDriveWith(io);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /ben is set aside by a restore/);
  assert.ok(!steps.some(step => step.startsWith('create home ben')));
  assert.ok(steps.includes(`create home carl uid=20002 limit=${50 * 1024 ** 3}`));
});

test('the first pass makes each Home with the default limit, then the container with them, its config first', async () => {
  const { io, steps } = box({ people: [person(ANNA, 'anna'), person(BEN, 'ben'), person(CARL, 'carl', { is_active: false })] });
  assert.deepEqual(await reconcileDriveWith(io), { outcome: 'created', problems: [] });
  const limit = 50 * 1024 ** 3;
  assert.deepEqual(steps, [
    `create home anna uid=20000 limit=${limit}`, `create home ben uid=20001 limit=${limit}`,
    'config anna,ben shared=media',
    `create img-new home-${ANNA},home-${BEN},shared-media`,
    'start',
  ]);
});

test('Drive mounts one disposable preview cache with its own quota, never a Home or a backup volume', async () => {
  let volume: { config: Record<string, string> } | null = null;
  let made = 0;
  const read = async () => volume;
  const create = async ({ name, config }: { name: string; config: Record<string, string> }) => {
    made++;
    assert.equal(name, 'ye-drive-cache');
    assert.equal(config.size, '4GiB');
    assert.equal(config['user.youeye.backup'], 'false');
    assert.equal(config['initial.mode'], '0700');
    assert.equal(config['security.shifted'], 'true');
    volume = { config: { ...config, size: '4294967296' } };
  };
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await previewCacheDevice(read, create), {
      type: 'disk', pool: 'default', source: 'ye-drive-cache', path: '/var/cache/youeye-drive',
    });
  }
  assert.equal(made, 1);
  await assert.rejects(previewCacheDevice(async () => ({ config: { 'user.youeye.kind': 'home' } }), create));
  assert.equal(made, 1);
  // An admin gave it more room.
  const bigger = { config: { ...volume!.config, size: '10GiB' } };
  assert.equal((await previewCacheDevice(async () => bigger, create)).source, 'ye-drive-cache');
});

test('without its preview cache Drive still gets its folders, and the problem is said', async () => {
  const said: string[] = [];
  assert.deepEqual(await previewDevices(text => said.push(text), async () => { throw new Error('the pool is full'); }), {});
  assert.deepEqual(said, ["Drive's thumbnails are off: the pool is full"]);

  const { io, steps } = box({
    people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], shared: ['media'],
    container: { status: 'Running', image: 'img-new', devices: {} },
  });
  const plain = io.baseDevices;
  io.baseDevices = async (current, problem) => { problem?.(said[0]); return plain(current); };
  const result = await reconcileDriveWith(io);
  assert.deepEqual(result.problems, said);
  assert.ok(steps.includes(`devices home-${ANNA},shared-media`), steps.join('; '));
});

test('a Control Panel on a new image replaces Drive with the same folders', async () => {
  const folders = wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  const { io, steps } = box({
    people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)],
    container: { status: 'Running', image: 'img-old', devices: folders },
  });
  assert.equal((await reconcileDriveWith(io)).outcome, 'replaced');
  assert.deepEqual(steps, ['config anna shared=media', `replace img-new home-${ANNA},shared-media`, 'start']);
});

test('a Drive that works is not deleted for an image the store does not hold', async () => {
  const folders = wantedFolders([person(ANNA, 'anna'), person(BEN, 'ben')], [home(ANNA, 20000), home(BEN, 20001)], []);
  for (const [stored, why] of [
    [false, "the Control Panel's image is not in the image store"],
    [new Error('the image store could not be read (500)'), 'the image store could not be read (500)'],
  ] as const) {
    // Ben is gone: the rest of the pass still runs, on the Drive there is.
    const { io, steps } = box({
      people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000), home(BEN, 20001)], stored,
      container: { status: 'Running', image: 'img-old', devices: folders },
    });
    const result = await reconcileDriveWith(io);
    assert.equal(result.outcome, 'kept');
    assert.deepEqual(result.problems, [`youeye-drive keeps its earlier image: ${why}`]);
    assert.equal(steps.some(step => /^(replace|create)/.test(step)), false, 'the container stays');
    assert.ok(steps.includes(`devices home-${ANNA},shared-media`), 'its folders still follow the people');
  }
});

test('a running Drive stops serving what goes before its folder goes, and serves what comes once it is there', async () => {
  const before = wantedFolders([person(ANNA, 'anna'), person(BEN, 'ben')], [home(ANNA, 20000), home(BEN, 20001)],
    [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  // Ben is removed, the books folder is new and media is deleted; Carl joined.
  const { io, steps } = box({
    people: [person(ANNA, 'anna'), person(BEN, 'ben', { removed_at: '2026-12-20T00:00:00Z' }), person(CARL, 'carl')],
    homes: [home(ANNA, 20000), home(BEN, 20001)],
    shared: ['books'],
    container: { status: 'Running', image: 'img-new', devices: before },
  });
  assert.deepEqual(await reconcileDriveWith(io), { outcome: 'kept', problems: [] });
  assert.deepEqual(steps, [
    'create home carl uid=20002 limit=53687091200',
    // What stays mounted: Anna's Home only; Carl's is not mounted yet, Ben is no longer served.
    'config anna,carl(no home) shared=',
    'reload',
    `devices home-${ANNA},home-${CARL},shared-books`,
    'config anna,carl shared=books',
    'reload',
  ]);
  // Nothing changed: nothing written, nothing reloaded.
  steps.length = 0;
  await reconcileDriveWith(io);
  assert.deepEqual(steps, []);
});

test('a Home or a shared folder on storage that isn\'t connected: not mounted, not made again, and Drive is told', async () => {
  const away = home(ANNA, 20000, { username: 'anna', pool: 'usb', available: false });
  const { io, steps, configs } = box({
    people: [person(ANNA, 'anna'), person(BEN, 'ben')], homes: [away], sharedAway: ['photos'],
  });
  assert.deepEqual(await reconcileDriveWith(io), { outcome: 'created', problems: [] });
  assert.ok(!steps.some(step => step.startsWith('create home anna')), steps.join('\n'));
  // Its uid stays taken, and Incus is not asked to mount a volume it can't reach (Drive would not start).
  assert.ok(steps.includes(`create home ben uid=20001 limit=${50 * 1024 ** 3}`));
  assert.ok(steps.includes(`create img-new home-${BEN},shared-media`), steps.join('\n'));
  const config = configs.at(-1)!;
  assert.deepEqual(config.people.map(({ username, home, home_pool, home_available }) => ({ username, home, home_pool, home_available })), [
    { username: 'anna', home: false, home_pool: 'usb', home_available: false },
    { username: 'ben', home: true, home_pool: 'default', home_available: true },
  ]);
  assert.deepEqual(config.shared.map(({ group, pool, available }) => ({ group, pool, available })), [
    { group: 'media', pool: 'default', available: true }, { group: 'photos', pool: 'usb', available: false },
  ]);
  // Connected again: mounted as it was.
  delete away.available;
  await reconcileDriveWith(io);
  assert.ok(steps.includes(`devices home-${ANNA},home-${BEN},shared-media`), steps.join('\n'));
  assert.equal(configs.at(-1)!.people[0].home, true);
});

test('a Home marked to go with its person waits while its storage isn\'t connected', async () => {
  const { io, steps } = box({ people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000),
    home(GONE, 20001, { username: 'dora', deleteWithPerson: true, pool: 'usb', available: false })], shared: [] });
  await reconcileDriveWith(io);
  assert.ok(!steps.some(step => step.startsWith('delete')), steps.join('\n'));
});

const MOVIES = { en: 'Movies', ru: 'Фильмы', es: 'Películas', de: 'Filme', fr: 'Films' };
const HOUSEHOLD = { spaces: { media: { names: MOVIES, firstSeen: 'x' } },
  folders: { movies: { space: 'media', at: 'media/movies', names: MOVIES, icon: 'film', firstSeen: 'x', firstApp: 'jellyfin' },
    music: { space: 'media', at: 'music', names: { ...MOVIES, en: 'Music' }, icon: 'music', people: 'read' as const, firstSeen: 'x', firstApp: 'jellyfin' },
    // Its space has no storage here (its shared folder was deleted): not in the config, which Drive would refuse.
    photos: { space: 'personal', at: 'photos', names: { ...MOVIES, en: 'Photos' }, icon: 'image', firstSeen: 'x', firstApp: 'immich' } } };
const seen = (config: DriveConfig) => Object.fromEntries((config.household ?? []).map(folder => [folder.id, [folder.members, folder.level]]));

test('the household folders reach Drive\'s config: everyone\'s, at the level their access says', async () => {
  const { io, configs } = box({ people: [person(ANNA, 'anna'), person(BEN, 'ben')], household: async () => HOUSEHOLD });
  assert.deepEqual((await reconcileDriveWith(io)).problems, []);
  assert.deepEqual(seen(configs.at(-1)!), { movies: [[ANNA, BEN], 'edit'], music: [[ANNA, BEN], 'view'] });
  assert.deepEqual(configs.at(-1)!.shared[0].names, MOVIES);
});

test('a space kept to some people keeps its folders to them; a folder\'s own setting goes before both', async () => {
  const people = [person(ANNA, 'anna', { is_admin: true }), person(BEN, 'ben')];
  const settings: DriveSettings = { ...emptyDriveSettings(), shared: { media: { members: [BEN] } } };
  const kept = box({ people, settings, household: async () => HOUSEHOLD });
  await reconcileDriveWith(kept.io);
  assert.deepEqual(seen(kept.configs.at(-1)!), { movies: [[BEN], 'edit'], music: [[BEN], 'view'] });
  const own = box({ people, household: async () => HOUSEHOLD, settings: { ...settings, folders: {
    movies: { members: 'admins', level: 'view' }, music: { members: 'everyone', level: 'edit' } } } });
  await reconcileDriveWith(own.io);
  assert.deepEqual(seen(own.configs.at(-1)!), { movies: [[ANNA], 'view'], music: [[ANNA, BEN], 'edit'] });
  // Only a level set: who sees it still follows the space. Someone who can't use Drive now is left out.
  const level = box({ people, household: async () => HOUSEHOLD, settings: { ...settings, folders: {
    movies: { level: 'view' }, music: { members: [BEN, GONE] } } } });
  await reconcileDriveWith(level.io);
  assert.deepEqual(seen(level.configs.at(-1)!), { movies: [[BEN], 'view'], music: [[BEN], 'view'] });
});

test('a record that can\'t be read never opens a folder\'s space: the folders Drive has stay, with today\'s people', async () => {
  const people = [person(ANNA, 'anna', { is_admin: true }), person(BEN, 'ben')];
  const settings: DriveSettings = { ...emptyDriveSettings(), folders: { movies: { members: 'admins' } } };
  const broken = async () => { throw new Error('cut off'); };
  const problems = ['the household folders could not be read: cut off'];
  const before = box({ people, settings, household: async () => HOUSEHOLD });
  await reconcileDriveWith(before.io);
  const last = before.configs.at(-1)!;
  const on = box({ people, settings, household: broken, lastConfig: last });
  assert.deepEqual((await reconcileDriveWith(on.io)).problems, problems);
  assert.deepEqual(on.configs.at(-1)!, last);
  // Nothing tells what was in it: the shared folders are nobody's until it can be read.
  for (const lastConfig of [null, { shared: last.shared }]) {
    const blind = box({ people, settings, household: broken, lastConfig });
    assert.deepEqual((await reconcileDriveWith(blind.io)).problems, problems);
    assert.deepEqual(blind.configs.at(-1)!.shared.map(folder => [folder.group, folder.members]), [['media', []]]);
    assert.equal(blind.configs.at(-1)!.household, undefined);
  }
  // A record, or a last config, that lacks a folder with a setting: a space it tells no folder of may be that one's.
  const missing = 'the record of the household folders lacks movies: shared folders it tells nothing of are served to nobody';
  const lost = box({ people, settings, household: async () => ({ spaces: {}, folders: {} }) });
  assert.deepEqual((await reconcileDriveWith(lost.io)).problems, [missing]);
  assert.deepEqual(lost.configs.at(-1)!.shared.map(folder => [folder.group, folder.members]), [['media', []]]);
  const other = { id: 'notes', names: MOVIES, icon: 'file', space: 'personal', at: 'notes', access: 'edit' as const, usedBy: [], state: 'unused' as const };
  const partial = box({ people, settings, household: broken, lastConfig: { shared: last.shared, household: [other] } });
  assert.deepEqual((await reconcileDriveWith(partial.io)).problems, [...problems, missing]);
  assert.deepEqual(partial.configs.at(-1)!.shared.map(folder => [folder.group, folder.members]), [['media', []]]);
  // Drive had no folders and none has a setting: as before.
  const plain = box({ people, household: broken, lastConfig: { shared: [] } });
  await reconcileDriveWith(plain.io);
  assert.deepEqual(plain.configs.at(-1)!.shared[0].members, [ANNA, BEN]);
});

test('a stopped Drive is started; a Home that can\'t be made is a problem for the next pass, not a stop', async () => {
  const { io, steps } = box({
    people: [person(ANNA, 'anna'), person(BEN, 'ben')], homes: [home(ANNA, 20000)], failHome: BEN,
    container: { status: 'Stopped', image: 'img-new', devices: wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], []) },
    shared: [],
  });
  const result = await reconcileDriveWith(io);
  assert.equal(result.outcome, 'kept');
  assert.deepEqual(result.problems, ['the Home of ben could not be made: the pool is full']);
  assert.deepEqual(steps, ['config anna shared=', 'start']);
});

test('a Home goes with its person only when their removal is final and the admin asked so', async () => {
  const { io, steps } = box({
    people: [person(ANNA, 'anna'), person(BEN, 'ben', { removed_at: '2026-12-20T00:00:00Z' })],
    homes: [
      home(ANNA, 20000), home(BEN, 20001, { deleteWithPerson: true }),
      home(GONE, 20002, { deleteWithPerson: true, username: 'dora' }), home(CARL, 20003, { username: 'carl' }),
    ],
    shared: [],
  });
  await reconcileDriveWith(io);
  // Ben may still be restored; Carl's Home is kept until an admin deletes it.
  assert.deepEqual(steps.filter(step => step.startsWith('delete')), [`delete home ${GONE}`]);
});

test('without the platform lifecycle (an update starting, or the lifecycle busy) a pass only narrows the config', async () => {
  const folders = wantedFolders([person(ANNA, 'anna'), person(BEN, 'ben')], [home(ANNA, 20000), home(BEN, 20001)],
    [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  const { io, steps } = box({
    lifecycleRefused: true,
    people: [person(ANNA, 'anna'), person(BEN, 'ben', { is_active: false }), person(CARL, 'carl')],
    homes: [home(ANNA, 20000), home(BEN, 20001)],
    container: { status: 'Stopped', image: 'img-old', devices: { eth0: { type: 'nic', name: 'eth0' }, ...folders } },
  });
  assert.deepEqual(await reconcileDriveWith(io), { outcome: 'update-open', problems: [] });
  // No Home for Carl, no replace, no device change, no start: only the config (a stopped Drive is not reloaded).
  assert.deepEqual(steps, ['config anna shared=media']);
  // No container yet: nothing at all is made.
  const fresh = box({ lifecycleRefused: true });
  assert.equal((await reconcileDriveWith(fresh.io)).outcome, 'update-open');
  assert.deepEqual(fresh.steps, []);
});

test('the lifecycle is taken before Drive\'s lock, and the container is replaced and started outside the lock', async () => {
  const folders = wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  const { io, steps } = box({
    people: [person(ANNA, 'anna')],
    homes: [home(ANNA, 20000), home(GONE, 20001, { deleteWithPerson: true, username: 'dora' })],
    container: { status: 'Running', image: 'img-old', devices: folders },
  });
  const lifecycle = io.lifecycle;
  io.lifecycle = async work => { steps.push('lifecycle'); try { return await lifecycle(work); } finally { steps.push('lifecycle ends'); } };
  let working: Promise<void> | null = null;
  const gate: DriveGate = {
    locked: async work => { steps.push('lock'); try { return await work(); } finally { steps.push('unlock'); } },
    working: work => { working = work; steps.push('working'); },
    busy: () => false,
  };
  const replace = io.replace;
  io.replace = async (image, wanted) => {
    let ended = false;
    void working!.then(() => { ended = true; });
    await Promise.resolve();
    assert.equal(ended, false, 'the container work is still marked as under way while it is replaced');
    return replace(image, wanted);
  };
  assert.equal((await reconcileDriveWith(io, gate)).outcome, 'replaced');
  assert.deepEqual(steps, [
    'lifecycle', 'lock', 'config anna shared=media', 'working', 'unlock',
    `replace img-new home-${ANNA},shared-media`, 'start',
    // The settle pass: folders as they are, then the Home marked to go with its person (after the new container).
    'lock', `delete home ${GONE}`, 'unlock', 'lifecycle ends',
    'lock', 'unlock', // Announce the running service after the pass.
  ]);
});

test('while Drive\'s container is made: other Drive changes go on, a hold waits for it, a shared folder\'s delete is refused', async () => {
  const { io, steps } = box({ people: [person(ANNA, 'anna')], shared: [] });
  let finish!: () => void;
  const made = new Promise<void>(resolve => { finish = resolve; });
  let creating!: () => void;
  const begun = new Promise<void>(resolve => { creating = resolve; });
  const create = io.create;
  io.create = async (image, folders) => { creating(); await made; return create(image, folders); };
  const pass = reconcileDrive(io);
  await begun;
  // A person's change (under Drive's lock only) runs at once.
  assert.equal(await withDriveLock(async () => 'limit set'), 'limit set');
  // A shared folder's delete is refused at once, not kept waiting inside the platform's admission.
  await assert.rejects(withDriveIdle(async () => 'deleted'), (error: Error) => error instanceof DriveBusyError
    && /try again in a few minutes/.test(error.message));
  // A hold (a backup or restore) waits for the container.
  let held = false;
  const hold = withDriveSettled(async () => { held = true; steps.push('held'); });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(held, false);
  finish();
  assert.equal((await pass).outcome, 'created');
  await hold;
  assert.equal(held, true);
  assert.deepEqual(steps.slice(-3), [`create img-new home-${ANNA}`, 'start', 'held']);
  // Once made, a shared folder's delete runs.
  assert.equal(await withDriveIdle(async () => 'deleted'), 'deleted');
});

test('a pass that starts while another makes the container does not make it too: it only narrows the config', async () => {
  const { io, steps } = box({ people: [person(ANNA, 'anna')], shared: [] });
  let finish!: () => void;
  const made = new Promise<void>(resolve => { finish = resolve; });
  let creating!: () => void;
  const begun = new Promise<void>(resolve => { creating = resolve; });
  const create = io.create;
  io.create = async (image, folders) => { creating(); await made; return create(image, folders); };
  const first = reconcileDrive(io);
  await begun;
  // A second pass (a person's change asked for one) while the first one's container is being made.
  assert.equal((await reconcileDrive(io)).outcome, 'held');
  // A shared folder's delete is still refused: the first pass's work is still marked as under way.
  await assert.rejects(withDriveIdle(async () => 'deleted'), DriveBusyError);
  finish();
  assert.equal((await first).outcome, 'created');
  assert.deepEqual(steps.filter(step => step.startsWith('create img') || step === 'start'), [`create img-new home-${ANNA}`, 'start']);
});

test('a lifecycle that can\'t be taken for another reason than an update is a problem the pass says', async () => {
  const { io, steps } = box({ lifecycleRefused: 'the update journal folder is not safe' });
  assert.deepEqual(await reconcileDriveWith(io), { outcome: 'update-open',
    problems: ['the platform lifecycle could not be taken: the update journal folder is not safe'] });
  assert.deepEqual(steps, []);
});

test('which lifecycle refusals are an update\'s doing (wait quietly) and which are a problem to say', () => {
  const named = (name: string, message: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(message), { name }, extra);
  // An update owns, takes or waits for the platform, or the lifecycle is busy: wait.
  for (const error of [
    named('PlatformUpdateRefusalError', 'A System update is starting', { refusal: 'platform_update' }),
    named('Error', 'wrapped', { cause: named('PlatformUpdateRefusalError', 'x', { refusal: 'platform_update' }) }),
    named('AppLifecycleAdmissionError', 'A System update owns the platform lifecycle; complete its update or recovery first'),
    named('AppLifecycleBusyError', 'busy'),
    named('AppUpdateExecutorLockBusyError', 'App update executor lock is busy'),
  ]) assert.equal(lifecycleRefusalProblem(error), null, error.message);
  // A broken record, an independent copy or a broken lock: said.
  for (const message of [
    'System lifecycle reservation is unreadable; recovery must remain blocked',
    'System lifecycle reservation is invalid; recovery must remain blocked',
    'An independent copy owns the platform lifecycle',
    'Copy lifecycle reservation is insecure',
  ]) assert.equal(lifecycleRefusalProblem(named('AppLifecycleAdmissionError', message)), message);
  assert.equal(lifecycleRefusalProblem(new Error('OS lock unavailable')), 'OS lock unavailable');
});

test('a problem that stays the same is logged once, not at every pass', async t => {
  const warned: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { warned.push(line); });
  const { io } = box({ people: [person(ANNA, 'anna'), person(BEN, 'ben')], homes: [home(ANNA, 20000)], failHome: BEN, shared: [],
    container: { status: 'Running', image: 'img-new', devices: wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], []) } });
  await reconcileDrive(io);
  await reconcileDrive(io);
  assert.deepEqual(warned, ['[drive] the Home of ben could not be made: the pool is full']);
  // Once it is gone, the same problem coming back is logged again.
  const fixed = box({ people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], shared: [],
    container: { status: 'Running', image: 'img-new', devices: wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], []) } });
  await reconcileDrive(fixed.io);
  await reconcileDrive(io);
  assert.equal(warned.length, 2);
});

test('a link in Drive\'s state folder is never followed: not for the token, not for the config', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drive-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = join(dir, 'other-secret');
  await writeFile(secret, `${'s'.repeat(64)}\n`, { mode: 0o600 });
  await symlink(secret, join(dir, 'control-token'));
  await assert.rejects(driveToken(dir), (error: NodeJS.ErrnoException) => error.code === 'ELOOP');
  await rm(join(dir, 'control-token'));
  const token = await driveToken(dir);
  assert.match(token, /^[0-9a-f]{64}$/);
  await symlink(secret, join(dir, 'config.json'));
  const config: DriveConfig = { schema: 'youeye.drive.config.v1', people: [], shared: [] };
  const mark = join(dir, 'settings', 'reload-owed');
  assert.equal(await driveReloadOwed(mark), false);
  assert.equal(await writeDriveConfig(config, dir, mark), true);
  assert.equal(await driveReloadOwed(mark), true, 'Drive has yet to read it');
  assert.equal(await writeDriveConfig(config, dir, mark), false);
  assert.equal(await driveReloadOwed(mark), true, 'the same config written again changes nothing of that');
  await driveReloadDone(mark);
  assert.equal(await driveReloadOwed(mark), false);
  assert.equal((await lstat(join(dir, 'config.json'))).isFile(), true, 'the link is replaced by a file');
  assert.equal(await readFile(secret, 'utf8'), `${'s'.repeat(64)}\n`, 'what the link pointed at is untouched');
});

test('a Home set aside under another name is found by its person, and the Home itself is not', () => {
  const config = { 'user.youeye.kind': 'home', 'user.youeye.person': ANNA, 'user.youeye.drive_uid': '20003' };
  assert.deepEqual(homeAsideFromVolume({ name: 'ye-replaced-0a1b', config }), { person: ANNA, name: 'ye-replaced-0a1b', uid: 20003 });
  assert.equal(homeAsideFromVolume({ name: `ye-home-${ANNA}`, config }), null);
  assert.equal(homeAsideFromVolume({ name: 'ye-shared-media', config: { 'user.youeye.kind': 'shared' } }), null);
});

const WEB: DriveWebConfig = {
  origin: 'https://drive.example.com', domain: 'example.com', dashboard: 'https://example.com/',
  identity_url: 'https://id.example.com', identity_internal_url: 'http://10.9.0.18:3001', client_id: 'youeye-drive',
};

test('Drive\'s pages: their section, each person\'s language and the admin mark reach the config; a failure there stops nothing else', async () => {
  const people = [person(ANNA, 'anna', { is_admin: true }), person(BEN, 'ben')];
  const { io, configs } = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: WEB, languages: { [ANNA]: 'ru', [BEN]: 'xx-not-a-language-at-all' } });
  await reconcileDriveWith(io);
  const last = configs.at(-1)!;
  assert.deepEqual(last.web, WEB);
  assert.deepEqual(last.people.map(entry => [entry.username, entry.language, entry.admin]), [['anna', 'ru', true], ['ben', undefined, undefined]]);

  const failing = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: new Error('YouEye ID is not answering') });
  const result = await reconcileDriveWith(failing.io);
  assert.equal(result.outcome, 'created');
  assert.match(result.problems.join(';'), /Drive's pages could not be set up: YouEye ID is not answering/);
  assert.equal(failing.configs.at(-1)!.web, undefined);
  assert.equal(failing.configs.at(-1)!.people.length, 2);

  // With pages Drive already has, a pass that can't build them (YouEye ID restarting in an update) keeps them: the
  // people signed in stay signed in and an upload goes on.
  const kept = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: new Error('YouEye ID is restarting'), lastWeb: WEB });
  const again = await reconcileDriveWith(kept.io);
  assert.match(again.problems.join(';'), /YouEye ID is restarting/);
  assert.deepEqual(kept.configs.at(-1)!.web, WEB);
  // A box that can't carry the pages any more (null: an app took the address) takes them away.
  const taken = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: null, lastWeb: WEB });
  await reconcileDriveWith(taken.io);
  assert.equal(taken.configs.at(-1)!.web, undefined);

  // Caddy's drive.<domain> route follows each pass that knows the pages, and is left alone when they could not be
  // worked out (an unreadable app list must not take the route away) or while an update is open.
  const running = { status: 'Running', image: 'img-new', devices: { eth0: { type: 'nic', name: 'eth0' } } };
  const served = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: WEB, container: running });
  await reconcileDriveWith(served.io);
  assert.deepEqual(served.routes, [WEB.domain]);
  const gone = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: null, container: running });
  await reconcileDriveWith(gone.io);
  assert.deepEqual(gone.routes, ['none']);
  const unknown = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: new Error('no app list'), lastWeb: WEB, container: running });
  await reconcileDriveWith(unknown.io);
  assert.deepEqual(unknown.routes, []);
  const updating = box({ people, homes: [home(ANNA, 20000), home(BEN, 20001)], web: null, container: running, updateOpen: true });
  await reconcileDriveWith(updating.io);
  assert.deepEqual(updating.routes, []);
});

test('Drive\'s pages section follows the domain and leaves out what Drive would refuse', () => {
  const web = buildDriveWebConfig({ domain: 'Example.COM', dashboard: 'https://home.example.com/', identityUrl: 'https://id.example.com',
    identityInternalUrl: 'http://10.9.0.18:3001', siteName: 'The\u0007 Millers', language: 'de' })!;
  assert.equal(web.origin, 'https://drive.example.com');
  assert.equal(web.domain, 'example.com');
  assert.equal(web.site_name, 'The Millers');
  assert.equal(web.language, 'de');
  assert.equal(buildDriveWebConfig({ domain: 'localhost', dashboard: 'https://x/', identityUrl: 'https://id.x', identityInternalUrl: 'http://1.2.3.4:3001' }), null);
  assert.equal(buildDriveWebConfig({ ...{ domain: 'example.com', dashboard: 'https://example.com/', identityUrl: 'https://id.example.com', identityInternalUrl: 'http://1.2.3.4:3001' }, language: '../x' })!.language, undefined);
  const client = driveClientRegistration(web, 'a'.repeat(64));
  assert.deepEqual(client.redirectUris, ['https://drive.example.com/auth/callback']);
  assert.deepEqual(client.postLogoutRedirectUris, ['https://home.example.com/']);
  assert.equal(client.clientId, 'youeye-drive');
});

test('apps keep their dashboard icon and address only when Drive takes them', () => {
  const config = buildDriveConfig({
    people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], mountedHomes: new Set([ANNA]), mountedShared: ['media', 'photos'], folders: [],
    settings: emptyDriveSettings(),
    apps: [
      { id: 'jellyfin', name: 'Jellyfin', folders: ['media'], icon: 'data:image/png;base64,iVBORw0KGgo=', url: 'https://jellyfin.example.com/' },
      { id: 'immich', name: 'Immich', folders: ['photos'], icon: 'data:text/html;base64,PHNjcmlwdD4=', url: 'javascript:alert(1)' },
      { id: 'big', name: 'Big', folders: ['photos'], icon: `data:image/png;base64,${'A'.repeat(200_000)}` },
      { id: 'named', name: 'Named', folders: ['photos'], icon: 'film', icon_dark: 'tile' },
      { id: 'pair', name: 'Pair', folders: ['photos'], icon: 'data:image/png;base64,iVBORw0KGgo=', icon_dark: `data:image/png;base64,${'A'.repeat(200_000)}` },
    ],
  });
  const byId = Object.fromEntries((config.apps ?? []).map(app => [app.id, app]));
  assert.equal(byId.jellyfin.icon, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(byId.jellyfin.url, 'https://jellyfin.example.com/');
  assert.equal(byId.immich.icon, undefined);
  assert.equal(byId.immich.url, undefined);
  assert.equal(byId.big.icon, undefined);
  assert.equal(byId.named.icon, 'film');
  assert.equal(byId.named.icon_dark, undefined, 'a symbol looks the same in both');
  assert.equal(byId.jellyfin.icon_dark, undefined);
  assert.equal(byId.pair.icon_dark, 'tile', 'a dark picture too large for Drive: the light one on a light tile');
});

test('Drive\'s client secret is made once in the Control Panel\'s folder and copied to Drive\'s', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drive-secret-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const own = join(dir, 'cp', 'identity-client-secret');
  const secret = await driveClientSecret(own);
  assert.match(secret, /^[a-f0-9]{64}$/);
  assert.equal(await driveClientSecret(own), secret);
  await writeDriveClientSecret(secret, join(dir, 'drive'));
  assert.equal((await readFile(join(dir, 'drive', 'identity-client-secret'), 'utf8')).trim(), secret);
  // A secret Drive's folder holds otherwise is put right.
  await writeFile(join(dir, 'drive', 'identity-client-secret'), 'changed\n');
  await writeDriveClientSecret(secret, join(dir, 'drive'));
  assert.equal((await readFile(join(dir, 'drive', 'identity-client-secret'), 'utf8')).trim(), secret);
  // An independent copy gives the client a new secret in YouEye ID: that one wins over the file copied with the box.
  const renewed = 'b'.repeat(64);
  assert.equal(await driveClientSecret(own, renewed), renewed);
  assert.equal((await readFile(own, 'utf8')).trim(), renewed);
  assert.equal(await driveClientSecret(own, ''), renewed);
});

test('Time Machine follows mounted Homes, keeps disks while off, and only drops those a removal marked', async () => {
  const { diskConfig } = await import('../src/lib/drive/time-machine');
  const { deleteTimeMachineBackups } = await import('../src/lib/drive/service');
  const settings = emptyDriveSettings();
  const { io, configs, steps } = box({ settings });
  const disks: Awaited<ReturnType<typeof io.disks>> = [];
  const messages: boolean[][] = [];
  io.announce = async (smb, backup) => { messages.push([smb, backup]); };
  io.disks = async () => [...disks];
  io.ensureDisk = async (owner, limit, previous) => {
    if (previous) return previous;
    const cfg = diskConfig(owner, limit, true);
    assert.equal(cfg['zfs.use_refquota'], 'true');
    assert.equal(cfg.size, '500000000000');
    assert.equal(cfg['user.youeye.backup'], 'false');
    assert.equal(cfg['initial.mode'], '0700');
    const disk = { person: owner.person, name: 'ye-timemachine-' + owner.person, pool: owner.pool, uid: owner.uid, username: owner.username, limit, mounted: false, deleteWithPerson: false };
    disks.push(disk);
    return disk;
  };
  io.deleteDisk = async disk => { disks.splice(disks.indexOf(disk), 1); };
  await reconcileDriveWith(io);
  assert.deepEqual(messages.pop(), [true, false]);
  assert.equal(disks.length, 0);
  settings.time_machine.enabled = true;
  await reconcileDriveWith(io);
  assert.deepEqual(messages.pop(), [true, true]);
  assert.equal(disks.length, 2);
  assert.equal(configs.at(-1)?.people[0].time_machine_limit, 500e9);
  assert.ok(steps.some(s => s.includes('timemachine-' + ANNA)));
  const admin = { people: io.people, settings: io.settings, disks: io.disks, remove: io.deleteDisk };
  await assert.rejects(deleteTimeMachineBackups(ANNA, admin));
  settings.time_machine.enabled = false;
  await reconcileDriveWith(io);
  assert.deepEqual(messages.pop(), [true, false]);
  assert.equal(configs.at(-1)?.people[0].time_machine_limit, undefined);
  assert.equal(disks.length, 2);
  await deleteTimeMachineBackups(ANNA, admin);
  assert.deepEqual(disks.map(d => d.person), [BEN]);
  io.people = async () => [person(ANNA, 'anna'), person(BEN, 'ben', { removed_at: '2026-01-01' })];
  await reconcileDriveWith(io);
  assert.equal(disks.length, 1);
  // Missing without a removal (older settings restored): their backups wait for an admin.
  io.people = async () => [person(ANNA, 'anna')];
  await reconcileDriveWith(io);
  assert.equal(disks.length, 1);
  disks[0] = { ...disks[0], deleteWithPerson: true, available: false };
  await reconcileDriveWith(io);
  assert.equal(disks.length, 1, 'nothing is deleted on storage that is not connected');
  disks[0] = { ...disks[0], available: undefined };
  await reconcileDriveWith(io);
  assert.equal(disks.length, 0);
  io.status = async () => ({ smbd: false });
  await reconcileDriveWith(io);
  assert.deepEqual(messages.pop(), [false, false]);
  io.setUp = async () => false;
  await reconcileDriveWith(io);
  assert.deepEqual(messages.pop(), [false, false]);
});

test('disabling keeps the limit and re-enabling checks the actual disk before shrinking it', async () => {
  const { setTimeMachine } = await import('../src/lib/drive/service');
  let settings = emptyDriveSettings();
  settings.time_machine.enabled = true;
  const io = {
    people: async () => [person(ANNA, 'anna'), person(BEN, 'ben'), person(CARL, 'carl', { is_active: false })],
    settings: async () => settings,
    save: async (next: DriveSettings) => { settings = next; },
    disks: async () => [backupDisk(ANNA), { ...backupDisk(BEN), limit: null, available: false as const },
      backupDisk(CARL)],
    usage: async (disk: BackupDisk) => disk.available === false ? null : disk.person === CARL ? 400e9 : 50e9,
  };
  await setTimeMachine({ enabled: false, limit_bytes: 10e9 }, io);
  assert.deepEqual(settings.time_machine, { enabled: false, limit_bytes: 500e9 });
  settings.time_machine.limit_bytes = 10e9;
  await assert.rejects(setTimeMachine({ enabled: true, limit_bytes: 10e9 }, io), /how much each backup uses/);
  assert.equal(settings.time_machine.enabled, false);
  await setTimeMachine({ enabled: true, limit_bytes: 100e9 }, io);
  assert.equal(settings.time_machine.enabled, true);
});

const backupDisk = (id: string, extra: Partial<BackupDisk> = {}): BackupDisk => ({ person: id, username: '',
  name: `ye-timemachine-${id}`, pool: 'default', uid: id === BEN ? 20001 : 20000, limit: 500e9, mounted: false, deleteWithPerson: false, ...extra });
const backupMount = (id: string, pool = 'default') => ({ type: 'disk', pool, source: `ye-timemachine-${id}`, path: `/drive/timemachine/${id}` });
const backupsOn = (limit = 500e9): DriveSettings => ({ ...emptyDriveSettings(), time_machine: { enabled: true, limit_bytes: limit } });

test('a backup disk stays mounted until Drive has reloaded the config without its share, and the rest goes on', async () => {
  const { io, steps } = box({ container: { status: 'Running', image: 'img-new', devices: { [`timemachine-${ANNA}`]: backupMount(ANNA) } } });
  io.reload = async () => { throw new Error('not ready'); };
  const failed = await reconcileDriveWith(io);
  assert.match(failed.problems.join(), /taken away at the next pass: not ready/);
  assert.ok((await io.instance())?.devices?.[`timemachine-${ANNA}`]);
  assert.ok((await io.instance())?.devices?.[`home-${ANNA}`], 'a new Home is mounted all the same');
  assert.ok(steps.some(step => step.startsWith('create home anna')));
  let retried = false;
  io.reload = async () => { retried = true; };
  await reconcileDriveWith(io);
  assert.ok(retried);
  assert.equal((await io.instance())?.devices?.[`timemachine-${ANNA}`], undefined);
});

test('someone taken off a folder: a reload Drive did not take is a problem of the pass, and asked for again at the next', async () => {
  const people = [person(ANNA, 'anna'), person(BEN, 'ben')];
  const homes = [home(ANNA, 20000), home(BEN, 20001)];
  const limited: DriveSettings = { ...emptyDriveSettings(), folders: { movies: { members: [ANNA] } } };
  const household = async () => HOUSEHOLD;
  const served = (config: DriveConfig) => config.household?.find(folder => folder.id === 'movies')?.members;
  const failing = (made: ReturnType<typeof box>, times: number) => {
    let left = times;
    made.io.reload = async () => {
      if (left-- > 0) throw new Error('not listening yet');
      made.steps.push('reload');
    };
  };
  const settle = async (options: Parameters<typeof box>[0] = {}) => {
    const made = box({ people, homes, household, container: { status: 'Running', image: 'img-new', devices: {} }, ...options });
    assert.deepEqual((await reconcileDriveWith(made.io)).problems, []);
    made.steps.length = 0;
    return made;
  };

  const off = await settle();
  off.io.settings = async () => limited;
  failing(off, 99);
  assert.match((await reconcileDriveWith(off.io)).problems.join(), /asked again at the next pass: not listening yet/);
  assert.deepEqual(served(off.configs.at(-1)!), [ANNA]);
  failing(off, 0);
  off.steps.length = 0;
  assert.deepEqual((await reconcileDriveWith(off.io)).problems, []);
  assert.deepEqual(off.steps, ['reload'], 'the config is as it was, and Drive reads it now');
  await reconcileDriveWith(off.io);
  assert.deepEqual(off.steps, ['reload'], 'once it has, nothing is owed');

  // The first of a pass's two tries failed, and the second worked: Drive has the config, and there is no problem.
  const once = await settle();
  once.io.settings = async () => limited;
  failing(once, 1);
  assert.deepEqual((await reconcileDriveWith(once.io)).problems, []);
  assert.deepEqual(once.steps.filter(step => step === 'reload'), ['reload']);

  // While an update is open too: someone disabled.
  const open = await settle();
  open.io.updateOpen = async () => true;
  open.io.people = async () => [people[0], person(BEN, 'ben', { is_active: false })];
  failing(open, 1);
  assert.match((await reconcileDriveWith(open.io)).problems.join(), /not listening yet/);
  open.steps.length = 0;
  assert.deepEqual(await reconcileDriveWith(open.io), { outcome: 'update-open', problems: [] });
  assert.deepEqual(open.steps, ['reload']);

  // What the pass's end adds (a Home just made) is owed the same way.
  const added = await settle();
  added.io.people = async () => [...people, person(CARL, 'carl')];
  failing(added, 99);
  assert.match((await reconcileDriveWith(added.io)).problems.join(), /not listening yet/);
  failing(added, 0);
  added.steps.length = 0;
  assert.deepEqual((await reconcileDriveWith(added.io)).problems, []);
  assert.deepEqual(added.steps, ['reload']);

  // A Drive that is started reads its config then: nothing is owed for what was written before.
  const stopped = await settle({ container: { status: 'Stopped', image: 'img-new', devices: {} } });
  assert.equal(await stopped.io.reloadOwed(), false);
});

test('a Drive that started by itself while a pass was busy is told at the next pass what it had not read', async () => {
  const people = [person(ANNA, 'anna'), person(BEN, 'ben')];
  const homes = [home(ANNA, 20000), home(BEN, 20001)];
  // As Incus answers to starting what runs already; Drive read its config when it started, before the pass's own.
  const startsItself = (made: ReturnType<typeof box>, when: 'writeConfig' | 'versions') => {
    const instance = made.io.instance.bind(made.io);
    let runs = false;
    made.io.instance = async () => { const now = await instance(); return now && runs ? { ...now, status: 'Running' } : now; };
    const start = made.io.start.bind(made.io);
    made.io.start = async () => { if (runs) throw new Error('The instance is already running'); await start(); };
    if (when === 'writeConfig') {
      const write = made.io.writeConfig.bind(made.io);
      made.io.writeConfig = async (config) => { runs = true; return write(config); };
    } else {
      made.io.versions = async () => { runs = true; return { mountable: null, problems: [] } as never; };
    }
    made.io.reload = async () => { made.steps.push('reload'); };
  };
  for (const when of ['writeConfig', 'versions'] as const) {
    const made = box({ people, homes, container: { status: 'Stopped', image: 'img-new', devices: {} } });
    startsItself(made, when);
    await assert.rejects(reconcileDriveWith(made.io), /already running/, when);
    assert.equal(await made.io.reloadOwed(), true, `${when}: Drive has yet to read the config`);
    made.steps.length = 0;
    assert.deepEqual((await reconcileDriveWith(made.io)).problems, [], when);
    assert.ok(made.steps.includes('reload'), `${when}: Drive reads it at the next pass`);
    assert.equal(await made.io.reloadOwed(), false, when);
  }
});

test('a disk whose limit could not be changed, or was changed during an update, is still served with the limit it has', async () => {
  const homes = [home(ANNA, 20000)];
  const people = [person(ANNA, 'anna')];
  const { io, configs } = box({ people, homes, settings: backupsOn(100e9) });
  io.disks = async () => [backupDisk(ANNA)];
  io.ensureDisk = async () => { throw new Error('the disk\'s size could not be set'); };
  const result = await reconcileDriveWith(io);
  assert.match(result.problems.join(), /size could not be set/);
  assert.equal(configs.at(-1)?.people[0].time_machine_limit, 500e9);
  const open = box({ people, homes, settings: backupsOn(100e9), updateOpen: true, container: { status: 'Running', image: 'img-new',
    devices: { [`timemachine-${ANNA}`]: backupMount(ANNA), [`home-${ANNA}`]: { type: 'disk', pool: 'default', source: `ye-home-${ANNA}`, path: `/drive/home/${ANNA}` } } } });
  open.io.disks = io.disks;
  await reconcileDriveWith(open.io);
  assert.equal(open.configs.at(-1)?.people[0].time_machine_limit, 500e9);
});

test('a backup disk on storage that is not connected is left alone, and a new Home takes its kept disk\'s uid', async () => {
  const away = box({ people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], settings: backupsOn() });
  away.io.disks = async () => [backupDisk(ANNA, { pool: 'usb', limit: null, available: false })];
  const result = await reconcileDriveWith(away.io);
  assert.deepEqual(result.problems, []);
  assert.equal(away.configs.at(-1)?.people[0].time_machine_limit, undefined);
  const kept = box({ people: [person(ANNA, 'anna'), person(BEN, 'ben')] });
  kept.io.disks = async () => [backupDisk(BEN, { uid: 20000 }), backupDisk(GONE, { uid: 20001 })];
  await reconcileDriveWith(kept.io);
  assert.deepEqual(kept.steps.filter(step => step.startsWith('create home')).map(step => step.split(' ').slice(2, 4).join(' ')),
    ['anna uid=20002', 'ben uid=20000']);
});

test('a pass that fails, or an Incus that does not answer, takes no announcement away', async () => {
  const { io } = box({ container: { status: 'Running', image: 'img-new', devices: {} } });
  const told: boolean[][] = [];
  io.announce = async (smb, backup) => { told.push([smb, backup]); };
  io.homes = async () => { throw new Error('Incus is busy'); };
  await assert.rejects(reconcileDriveWith(io), /Incus is busy/);
  assert.deepEqual(told, [[true, false]]);
  io.homes = async () => [];
  const answers = io.status;
  io.status = async () => { throw new Error('Drive is starting'); };
  assert.match((await reconcileDriveWith(io)).problems.join(), /Drive is starting/);
  assert.equal(told.length, 1, 'a running Drive that does not answer');
  io.status = answers;
  io.homes = async () => { throw new Error('Incus is busy'); };
  io.instance = async () => { throw new Error('Incus is busy'); };
  await assert.rejects(reconcileDriveWith(io), /Incus is busy/);
  assert.equal(told.length, 1);
});

test('Drive is asked again for a Time Machine disk it could not prepare', async () => {
  const { io } = box({ people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], settings: backupsOn() });
  io.disks = async () => [backupDisk(ANNA)];
  io.ensureDisk = async (_owner, _limit, disk) => disk!;
  await reconcileDriveWith(io);
  let reloads = 0;
  io.reload = async () => { reloads++; };
  await reconcileDriveWith(io);
  assert.equal(reloads, 0);
  io.status = async () => ({ smbd: true });
  await reconcileDriveWith(io);
  assert.equal(reloads, 1);
  // One of two is served: still asked again for the other.
  io.status = async () => ({ smbd: true, time_machine: true, time_machine_people: [BEN] });
  await reconcileDriveWith(io);
  assert.equal(reloads, 2);
  io.status = async () => ({ smbd: true, time_machine: true, time_machine_people: [ANNA] });
  await reconcileDriveWith(io);
  assert.equal(reloads, 2);
});

test('the keeper sends the announcement to Spine and tolerates a missing route on an older box', async t => {
  const { SpineClient } = await import('../src/lib/spine/client');
  const { createServer } = await import('node:http');
  const dir = await mkdtemp(join(tmpdir(), 'drive-announce-'));
  const path = join(dir, 'spine.sock');
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push([req.method, req.url, JSON.parse(data)]);
    res.writeHead(404).end('not found');
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const client = new SpineClient(path);
  const { io } = box();
  io.announce = (smb, backup) => client.announceDrive(smb, backup);
  assert.deepEqual((await reconcileDriveWith(io)).problems, []);
  assert.deepEqual(requests, [['PUT', '/api/appliance/lan-announce', { smb: true, time_machine: null }]]);
});

test("older versions: the round runs in a full pass only, Drive gets Spine's folder once Spine mounts them, and the config says where", async () => {
  const folders = wantedFolders([person(ANNA, 'anna'), person(BEN, 'ben')], [home(ANNA, 20000), home(BEN, 20001)],
    [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  const running = () => ({ status: 'Running', image: 'img-new', devices: { eth0: { type: 'nic', name: 'eth0' }, ...folders } });
  let mountable = false;
  let places = new Set<string>();
  const rounds: string[][] = [];
  const version = { name: 'drive-20261221-1000', takenAt: new Date('2026-12-21T10:00:00Z'), expiresAt: null };
  const withVersions = (made: ReturnType<typeof box>) => {
    made.io.versions = async volumes => {
      rounds.push(volumes.map(volume => `${volume.volume}${volume.keeps ? '' : '(off)'}${volume.mounted ? '' : '(not mounted)'}`));
      mountable = true;
      // Ben's Home has none yet: his pages offer none.
      const versions = { [`default/ye-home-${ANNA}`]: [version], [`default/ye-home-${BEN}`]: [], 'default/ye-shared-media': [version] };
      places = versionPlacesOf(versions);
      return { mountable, versions, unread: [], problems: [] };
    };
    made.io.versionsMountable = () => mountable;
    made.io.versionPlaces = () => places;
    return made;
  };
  // While an update is open: no round.
  const waiting = withVersions(box({ updateOpen: true, homes: [home(ANNA, 20000), home(BEN, 20001)], container: running() }));
  await reconcileDriveWith(waiting.io);
  assert.equal(rounds.length, 0);

  const full = withVersions(box({ homes: [home(ANNA, 20000), home(BEN, 20001)], container: running(),
    settings: { ...emptyDriveSettings(), versions: { spaces: { media: false } } } }));
  assert.deepEqual((await reconcileDriveWith(full.io)).problems, []);
  assert.deepEqual(rounds, [[`ye-home-${ANNA}`, `ye-home-${BEN}`, 'ye-shared-media(off)']]);
  assert.ok(full.steps.includes(`devices home-${ANNA},home-${BEN},shared-media,versions`), full.steps.join('\n'));
  const last = full.configs.at(-1)!;
  assert.equal(last.people.find(entry => entry.id === ANNA)?.versions, `default/ye-home-${ANNA}`);
  assert.equal(last.people.find(entry => entry.id === BEN)?.versions, undefined);
  assert.equal(last.shared[0].versions, 'default/ye-shared-media');

  // A round that fails keeps the device as it was and says why.
  full.io.versions = async () => { throw new Error('Spine is restarting'); };
  const before = full.steps.length;
  const failed = await reconcileDriveWith(full.io);
  assert.deepEqual(failed.problems, ['older versions: Spine is restarting']);
  assert.deepEqual(full.steps.slice(before), [], 'the device and the config stay');
});

test('older versions: a shared folder is off by default for an app that has it whole and names no folder, also while its record is away in a restore', async () => {
  const folders = wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  const container = { status: 'Running', image: 'img-new', devices: { eth0: { type: 'nic', name: 'eth0' }, ...folders } };
  const round = async (apps: Awaited<ReturnType<DriveKeeperIO['apps']>>, busy: boolean[], settings = emptyDriveSettings()) => {
    const made = box({ people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], container, settings });
    let keeps: boolean[] = [];
    made.io.apps = async () => apps;
    made.io.appsBusy = async () => busy.shift() ?? false;
    made.io.versions = async volumes => {
      keeps = volumes.map(volume => volume.keeps);
      return { mountable: true, versions: {}, unread: [], problems: [] };
    };
    await reconcileDriveWith(made.io);
    return keeps;
  };
  const old = { id: 'qbittorrent', name: 'qBittorrent', folders: ['media'], household: [], whole: ['media'] };
  assert.deepEqual(await round([old], []), [true, false]);
  // Its install record is gone while a restore puts it back: held before the apps are read, or by the end of it.
  assert.deepEqual(await round([], [true]), [true, false]);
  assert.deepEqual(await round([], [false, true]), [true, false]);
  // No such app, nothing running: on. The admin's own choice stands whatever runs.
  assert.deepEqual(await round([], []), [true, true]);
  assert.deepEqual(await round([old], [true], { ...emptyDriveSettings(), versions: { spaces: { media: true } } }), [true, true]);
});

test('older versions: access taken away goes before the round starts, and a Control Panel just started goes by the config', async () => {
  const media = [{ group: 'media', pool: 'default', name: 'ye-shared-media' }];
  const folders = wantedFolders([person(ANNA, 'anna'), person(BEN, 'ben')], [home(ANNA, 20000), home(BEN, 20001)], media, true);
  const running = () => ({ status: 'Running', image: 'img-new', devices: { eth0: { type: 'nic', name: 'eth0' }, ...folders } });
  const homes = [home(ANNA, 20000), home(BEN, 20001)];
  const made = box({ homes, container: running(), people: [person(ANNA, 'anna'), person(BEN, 'ben', { is_active: false })] });
  let served: string[] | undefined;
  made.io.versionsMountable = () => true;
  made.io.versions = async () => {
    served = made.configs.at(-1)?.people.map(entry => entry.username);
    return { mountable: true, versions: {}, unread: [], problems: [] };
  };
  await reconcileDriveWith(made.io);
  assert.deepEqual(served, ['anna'], 'Ben is out of the config while the round still runs');

  // Nothing known yet since the start: the device and the places stay as Drive has them, also while an update is open.
  const wrote = buildDriveConfig({ people: [person(ANNA, 'anna'), person(BEN, 'ben')], homes, mountedHomes: new Set([ANNA, BEN]), mountedShared: ['media'],
    folders: media, settings: emptyDriveSettings(), apps: [], versions: { homes: { [ANNA]: `default/ye-home-${ANNA}` }, shared: { media: 'default/ye-shared-media' } } });
  for (const updateOpen of [true, false]) {
    const started = box({ homes, container: running(), updateOpen, lastConfig: wrote });
    started.io.versionsMountable = () => null;
    started.io.versionPlaces = () => null;
    started.io.versions = async () => { throw new Error('Spine is restarting'); };
    await reconcileDriveWith(started.io);
    const config = started.configs.at(-1)!;
    assert.equal(config.people.find(entry => entry.id === ANNA)?.versions, `default/ye-home-${ANNA}`);
    assert.equal(config.people.find(entry => entry.id === BEN)?.versions, undefined);
    assert.equal(config.shared[0].versions, 'default/ye-shared-media');
    assert.ok(!started.steps.some(step => step.startsWith('devices')), started.steps.join('\n'));
  }
});

test('an app\'s own files reach the config with their people, and Drive may reach only the apps someone sees', async () => {
  const photos = { app: 'immich', address: '10.76.0.5', port: 2283 };
  const notes = { app: 'paperless', address: '10.76.0.9', port: 8000 };
  const apps = [
    { id: 'immich', name: 'Immich', folders: [], target: photos,
      files: { name: 'Immich', kind: 'tree' as const, view: 'photos' as const, write: false, upload: false, people: [BEN, ANNA, 'gone-person'] } },
    // No one admitted: in the config with no people, and Drive's rules leave it out.
    { id: 'paperless', name: 'Paperless-ngx', folders: [], target: notes,
      files: { name: 'Paperless-ngx', kind: 'tree' as const, view: 'documents' as const, write: true, upload: true, people: [] } },
    { id: 'jellyfin', name: 'Jellyfin', folders: ['media'] },
  ];
  const { io, configs, acls } = box({ apps });
  await reconcileDriveWith(io);
  assert.ok(acls.length > 0);
  for (const targets of acls) assert.deepEqual(targets, [photos]);
  const config = configs.at(-1)!;
  const immich = config.apps!.find(app => app.id === 'immich');
  assert.deepEqual(immich?.files, { name: 'Immich', kind: 'tree', view: 'photos', write: false, upload: false, people: [ANNA, BEN].sort() });
  assert.deepEqual(immich?.folders, []);
  assert.deepEqual(config.apps!.find(app => app.id === 'paperless')?.files?.people, []);
  assert.equal(config.door, 'http://10.0.0.16:3000');
  // No app with files: no door in the config.
  const plain = box();
  await reconcileDriveWith(plain.io);
  assert.equal(plain.configs.at(-1)!.door, undefined);

  // Rules that can't be written are a problem, not a stop.
  const failing = box({ apps, aclFails: true });
  const result = await reconcileDriveWith(failing.io);
  assert.match(result.problems.join('\n'), /network rules could not be written: the network is busy/);
  assert.equal(result.outcome, 'created');

  // While an update is open the rules stay as they are.
  const waiting = box({ apps, updateOpen: true, container: { status: 'Running', image: 'img-new', devices: {} } });
  await reconcileDriveWith(waiting.io);
  assert.deepEqual(waiting.acls, []);
});

const KEY = 'c'.repeat(64);
const KEYED: DriveWebConfig = { ...WEB, dashboard_internal_url: 'http://10.9.0.15:3000', header_key: KEY };

test('the dashboard is told after each pass: Drive\'s address, whose it is and the header key\'s hash, or none', async () => {
  const people = [person(ANNA, 'anna'), person(BEN, 'ben')];
  const homes = () => [home(ANNA, 20000), home(BEN, 20001)];
  const running = () => ({ status: 'Running', image: 'img-new', devices: { eth0: { type: 'nic', name: 'eth0' } } });
  const served = box({ people, homes: homes(), web: KEYED, container: running() });
  await reconcileDriveWith(served.io);
  const sha = createHash('sha256').update(KEY).digest('hex');
  assert.deepEqual(served.told, [{ origin: 'https://drive.example.com', subjects: [ANNA, BEN].sort(), key_sha256: sha }]);
  // Only the hash leaves the Control Panel.
  assert.ok(!JSON.stringify(served.told).includes(KEY));

  // An app holds drive.<domain> (the pages are null): the dashboard is told there is no Drive.
  const held = box({ people, homes: homes(), web: null, lastWeb: KEYED, container: running() });
  await reconcileDriveWith(held.io);
  assert.deepEqual(held.told, [{ origin: null }]);

  // Someone removed is off the list at once, also while an update is open.
  const removed = [person(ANNA, 'anna'), person(BEN, 'ben', { removed_at: '2026-12-01T00:00:00Z' })];
  for (const waiting of [{}, { updateOpen: true }]) {
    const narrowed = box({ ...waiting, people: removed, homes: homes(), web: KEYED, container: running() });
    await reconcileDriveWith(narrowed.io);
    assert.deepEqual(narrowed.told.map(pages => pages.origin && pages.subjects), [[ANNA]]);
  }

  // A pass that can't reach the dashboard says so and keeps Drive's key: the next pass tells it the same hash.
  const down = box({ people, homes: homes(), web: KEYED, container: running(), dashboardDown: true });
  const result = await reconcileDriveWith(down.io);
  assert.match(result.problems.join(';'), /the dashboard could not be told about Drive's pages: the dashboard did not answer/);
  assert.equal(down.configs.at(-1)!.web?.header_key, KEY);
  // Pages that could not be worked out (the last ones kept) leave the dashboard as it is.
  const unknown = box({ people, homes: homes(), web: new Error('YouEye ID is restarting'), lastWeb: KEYED, container: running() });
  await reconcileDriveWith(unknown.io);
  assert.deepEqual(unknown.told, []);
  // Pages without the key in their config (the dashboard's address not readable just now) still tell the dashboard
  // today's people with the key's hash: someone removed leaves the drawer at once, Drive stays for the others.
  for (const waiting of [{}, { updateOpen: true }]) {
    const noAddress = box({ ...waiting, people: removed, homes: homes(), web: WEB, headerKey: KEY, container: running() });
    await reconcileDriveWith(noAddress.io);
    assert.deepEqual(noAddress.told, [{ origin: 'https://drive.example.com', subjects: [ANNA], key_sha256: sha }]);
    assert.equal(noAddress.configs.at(-1)!.web?.header_key, undefined);
  }
  // With no key at all the dashboard is told nothing: it keeps what it knew rather than dropping Drive for everyone.
  const noKey = box({ people, homes: homes(), web: WEB, container: running() });
  await reconcileDriveWith(noKey.io);
  assert.deepEqual(noKey.told, []);
  assert.equal(dashboardPagesFor(buildDriveConfig({ people, homes: homes(), mountedHomes: new Set(), mountedShared: [], folders: [],
    settings: emptyDriveSettings(), apps: [], web: WEB })), null);
  assert.deepEqual(dashboardPagesFor(buildDriveConfig({ people, homes: homes(), mountedHomes: new Set(), mountedShared: [], folders: [],
    settings: emptyDriveSettings(), apps: [], web: null })), { origin: null });
});

test('Drive\'s header key is made once in the Control Panel\'s folder; the pages carry it with the dashboard\'s address', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'drive-header-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'cp', 'header-key');
  const key = await driveHeaderKey(file);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(await driveHeaderKey(file), key);
  assert.equal(headerKeySha256(key), createHash('sha256').update(key).digest('hex'));
  assert.equal(dashboardInternalUrl('10.9.0.15'), 'http://10.9.0.15:3000');
  assert.equal(dashboardInternalUrl(null), null);
  assert.equal(dashboardInternalUrl('youeye-ui.example'), null);
  const inputs = { domain: 'example.com', dashboard: 'https://example.com/', identityUrl: 'https://id.example.com', identityInternalUrl: 'http://10.9.0.18:3001' };
  const web = buildDriveWebConfig({ ...inputs, dashboardInternalUrl: 'http://10.9.0.15:3000', headerKey: key })!;
  assert.equal(web.dashboard_internal_url, 'http://10.9.0.15:3000');
  assert.equal(web.header_key, key);
  // Both or neither.
  const half = buildDriveWebConfig({ ...inputs, dashboardInternalUrl: null, headerKey: key })!;
  assert.equal(half.header_key, undefined);
  assert.equal(half.dashboard_internal_url, undefined);
  assert.equal(buildDriveWebConfig({ ...inputs, dashboardInternalUrl: 'http://10.9.0.15:3000', headerKey: 'short' })!.header_key, undefined);
});

test('Drive\'s network rules let it out to YouEye ID, the dashboard and the Control Panel\'s door, nowhere else', () => {
  const rules = driveAclRules('10.9.0.10', '10.9.0.11', '10.9.0.18', '10.9.0.15');
  assert.deepEqual(rules.egress.map(rule => `${rule.destination}:${rule.destination_port}`), ['10.9.0.18/32:3001', '10.9.0.15/32:3000', '10.9.0.11/32:3000']);
});

test('network rules that can\'t be written at a pass never hold back the folders', async t => {
  t.mock.method(console, 'warn', () => {});
  const calls: string[] = [];
  const folders = { 'home-anna': { type: 'disk' } } as unknown as Parameters<typeof setDevicesWith>[2];
  const container = {
    ensureDriveAcl: async () => { calls.push('acl'); throw new Error('the address of youeye-ui could not be read'); },
    setDriveDevices: async (_base: unknown, wanted: unknown) => { calls.push(`devices ${Object.keys(wanted as object).join(',')}`); return true; },
  } as unknown as Parameters<typeof setDevicesWith>[0];
  assert.equal(await setDevicesWith(container, {}, folders), true);
  assert.deepEqual(calls, ['acl', 'devices home-anna']);
  // A folder change that fails is still a failure.
  const failing = { ...container, setDriveDevices: async () => { throw new Error('incus refused'); } } as typeof container;
  await assert.rejects(setDevicesWith(failing, {}, folders), /incus refused/);
});

const OFFICE: DriveHandlerInput = {
  app: 'office', name: 'Office', icon: 'file-text', origin: 'https://office.example.com', people: [BEN, ANNA, 'gone-person'],
  wopi: { discovery: 'http://10.76.0.5:9980/hosting/discovery', gateway: '10.76.0.1', clients: '10.76.0.0/27' },
};
const DIAGRAMS: DriveHandlerInput = {
  app: 'diagrams', name: 'Diagrams', origin: 'https://diagrams.example.com', people: [ANNA],
  files: [{ types: ['drawio', 'dio'], name: 'Diagram', url: '/?embed=1', write: true, by: 'message',
    message: { ready: { event: 'init' }, load: { action: 'load', xml: '${open.text}' }, encoding: 'json-text' } }],
};
const OPENING: DriveKeeperApp[] = [
  { id: 'office', name: 'Office', folders: [], target: { app: 'office', address: '10.76.0.5', port: 9980 }, opens: OFFICE },
  { id: 'diagrams', name: 'Diagrams', folders: [], opens: DIAGRAMS },
  { id: 'jellyfin', name: 'Jellyfin', folders: ['media'] },
];

test('apps that open files reach the config with the people they admit; only an office app gets a way to Drive', async () => {
  const { io, configs, acls, doors } = box({ apps: OPENING });
  await reconcileDriveWith(io);
  const config = configs.at(-1)!;
  assert.deepEqual(config.handlers, [
    { app: 'diagrams', name: 'Diagrams', origin: 'https://diagrams.example.com', people: [ANNA],
      files: [{ types: ['drawio', 'dio'], name: 'Diagram', url: '/?embed=1', write: true, by: 'message', message: DIAGRAMS.files![0].message }] },
    { app: 'office', name: 'Office', icon: 'file-text', origin: 'https://office.example.com', people: [ANNA, BEN], wopi: OFFICE.wopi },
  ]);
  // They are no folders in Drive: not among its apps.
  assert.deepEqual(config.apps!.map(app => app.id), ['jellyfin']);
  assert.deepEqual(acls.at(-1), [{ app: 'office', address: '10.76.0.5', port: 9980 }]);
  assert.deepEqual(doors.at(-1), [{ app: 'office', gateway: '10.76.0.1', clients: '10.76.0.0/27' }]);
  // No app has files in Drive: the Control Panel's door is there for the office app, whose last start Drive asks for.
  assert.equal(config.door, 'http://10.0.0.16:3000');

  // Turned off: gone from the config, and its doorway and rules with it. The others stay.
  const off = box({ apps: OPENING, settings: { ...emptyDriveSettings(), openWith: { office: false } } });
  await reconcileDriveWith(off.io);
  assert.deepEqual(off.configs.at(-1)!.handlers!.map(handler => handler.app), ['diagrams']);
  assert.deepEqual([off.acls.at(-1), off.doors.at(-1), off.configs.at(-1)!.door], [[], [], undefined]);

  // Removed: no handler at all.
  const removed = box({ apps: OPENING.slice(2) });
  await reconcileDriveWith(removed.io);
  assert.equal('handlers' in removed.configs.at(-1)!, false);
  assert.deepEqual(removed.doors.at(-1), []);

  // While an update is open someone no longer admitted still loses the app; the rules stay as they are.
  const waiting = box({ apps: [{ ...OPENING[0], opens: { ...OFFICE, people: [ANNA] } }], updateOpen: true,
    homes: [home(ANNA, 20000), home(BEN, 20001)], container: { status: 'Running', image: 'img-new', devices: {} } });
  await reconcileDriveWith(waiting.io);
  assert.deepEqual(waiting.configs.at(-1)!.handlers![0].people, [ANNA]);
  assert.deepEqual(waiting.doors, []);
});

test('Open with, older versions and Time Machine in one pass: a round that adds its device keeps the disks, and a disk still in use stays', async () => {
  const folders = wantedFolders([person(ANNA, 'anna')], [home(ANNA, 20000)], [{ group: 'media', pool: 'default', name: 'ye-shared-media' }]);
  const made = box({ apps: OPENING, people: [person(ANNA, 'anna')], homes: [home(ANNA, 20000)], settings: backupsOn(),
    container: { status: 'Running', image: 'img-new', devices: { ...folders, [`timemachine-${ANNA}`]: backupMount(ANNA), [`timemachine-${BEN}`]: backupMount(BEN) } } });
  made.io.disks = async () => [backupDisk(ANNA), backupDisk(BEN)];
  made.io.ensureDisk = async (_home, _limit, disk) => disk!;
  made.io.deleteDisk = async () => {};
  let mountable = false;
  made.io.versionsMountable = () => mountable;
  made.io.versions = async () => {
    mountable = true;
    return { mountable, unread: [], problems: [], versions: { [`default/ye-home-${ANNA}`]: [
      { name: 'drive-20261221-1000', takenAt: new Date('2026-12-21T10:00:00Z'), expiresAt: null }] } };
  };
  // Drive can't be asked to let go of the disk of someone who left: it stays for the next pass.
  made.io.reload = async () => { throw new Error('not ready'); };
  const first = await reconcileDriveWith(made.io);
  assert.match(first.problems.join(), /taken away at the next pass/);
  const devices = async () => Object.keys((await made.io.instance())!.devices!).sort();
  assert.deepEqual(await devices(), ['eth0', `home-${ANNA}`, 'shared-media', `timemachine-${ANNA}`, `timemachine-${BEN}`, 'versions'].sort());
  const anna = made.configs.at(-1)!.people.find(entry => entry.id === ANNA)!;
  assert.deepEqual([anna.time_machine_limit, anna.versions], [500e9, `default/ye-home-${ANNA}`]);
  assert.deepEqual(made.configs.at(-1)!.handlers!.map(handler => handler.app), ['diagrams', 'office']);
  made.io.reload = async () => {};
  await reconcileDriveWith(made.io);
  assert.ok(!(await devices()).includes(`timemachine-${BEN}`));
  assert.ok((await devices()).includes(`timemachine-${ANNA}`));
});

test('people keep an app while the dashboard has not acknowledged its policy, and someone taken out goes at once', async () => {
  const NOON = '2026-01-01T12:00:00Z';
  const policy = (over: Partial<AdmissionPolicy> = {}): AdmissionPolicy => ({ schemaVersion: 1, appId: 'office',
    installationId: '30000000-0000-4000-8000-000000000001', ownerId: ANNA, mode: 'all_users', userIds: [], groupIds: [],
    revision: 2, state: 'ready', publicAccess: false, createdAt: NOON, updatedAt: NOON, ...over });
  const person = (id: string, over: Partial<AdmissionPrincipal> = {}): AdmissionPrincipal =>
    ({ id, active: true, deleted: false, groupIds: [], uiUserId: null, ...over });
  // As YouEye ID answers it: `reconciled` says whether the dashboard has acknowledged this revision.
  const people = (reconciled: boolean, over: Partial<AdmissionPolicy>, principals: AdmissionPrincipal[]) =>
    admittedByApp([{ policy: policy(over), reconciled, principals } as { policy: AdmissionPolicy; principals: AdmissionPrincipal[] }]).get('office');
  for (const reconciled of [false, true]) {
    assert.deepEqual(people(reconciled, {}, [person(ANNA), person(BEN)]), [ANNA, BEN]);
    // Ben is deactivated, or removed, or no longer on the list: Anna is not touched.
    assert.deepEqual(people(reconciled, {}, [person(ANNA), person(BEN, { active: false })]), [ANNA]);
    assert.deepEqual(people(reconciled, {}, [person(ANNA), person(BEN, { deleted: true })]), [ANNA]);
    assert.deepEqual(people(reconciled, { mode: 'users', userIds: [BEN] }, [person(ANNA), person(BEN)]), [ANNA, BEN]);
    assert.deepEqual(people(reconciled, { mode: 'users' }, [person(ANNA), person(BEN)]), [ANNA]);
    // A stopped app, and one whose access is on hold, admit nobody.
    for (const state of ['pending', 'quarantined', 'retained', 'deleted'] as const) {
      assert.deepEqual(people(reconciled, { state }, [person(ANNA), person(BEN)]), [], state);
    }
  }
});

test('what Drive would refuse is left out of the handlers, so one app never costs the box its Drive config', () => {
  const people = new Set([ANNA, BEN]);
  const clean = (handler: Partial<DriveHandlerInput>) => sanitizeDriveHandlers([{ ...OFFICE, ...handler }], people);
  assert.equal(clean({}).length, 1);
  assert.deepEqual(clean({ app: 'Bad App' }), []);
  assert.deepEqual(clean({ origin: 'http://office.example.com' }), []);
  assert.deepEqual(clean({ origin: 'https://office.example.com; script-src *' }), []);
  assert.deepEqual(clean({ wopi: undefined }), [], 'it opens nothing');
  assert.equal(clean({ name: '\u0007' })[0].name, 'office');
  assert.equal(clean({ icon: 'javascript:x' })[0].icon, undefined);
  for (const wopi of [
    { ...OFFICE.wopi!, clients: '10.0.0.0/8' }, { ...OFFICE.wopi!, clients: '10.76.0.0' }, { ...OFFICE.wopi!, gateway: 'gateway' },
    { ...OFFICE.wopi!, discovery: 'http://office:9980/hosting/discovery' }, { ...OFFICE.wopi!, discovery: 'http://10.76.0.5:9980/a?b' },
    { ...OFFICE.wopi!, discovery: 'http://10.76.0.5:99999/a' },
  ]) assert.deepEqual(clean({ wopi }), [], JSON.stringify(wopi));
  const files = (over: Partial<NonNullable<DriveHandlerInput['files']>[number]>) =>
    clean({ wopi: undefined, files: [{ types: ['txt'], url: '/?u=${open.read}', write: false, by: 'link', ...over }] });
  assert.deepEqual(files({})[0].files, [{ types: ['txt'], url: '/?u=${open.read}' }]);
  assert.deepEqual(files({ types: ['txt', 'a'.repeat(33), 'TXT', 'txt'] })[0].files![0].types, ['txt']);
  for (const over of [{ types: ['TXT'] }, { url: '//evil.example' }, { url: 'x' }, { url: '/#a' }, { url: '/${person.sub}' },
    { url: `/${'a'.repeat(2048)}` }, { by: 'message' as const }]) assert.deepEqual(files(over), [], JSON.stringify(over).slice(0, 60));
  // The same app twice is one handler, and the order is steady.
  assert.deepEqual(sanitizeDriveHandlers([OFFICE, DIAGRAMS, OFFICE], people).map(handler => handler.app), ['diagrams', 'office']);
});

// The same file is read by Drive's own test (api/internal/drive/handlers_test.go): one side alone can't change a limit.
test('the handlers are held to the limits Drive has', () => {
  const { people, takes, refuses } = JSON.parse(readFileSync(new URL('../../api/internal/drive/testdata/handlers.json', import.meta.url), 'utf8')) as
    { people: string[]; takes: DriveHandlerInput[]; refuses: Record<string, DriveHandlerInput> };
  for (const handler of takes) assert.deepEqual(sanitizeDriveHandlers([handler], new Set(people)), [handler]);
  for (const [name, handler] of Object.entries(refuses)) assert.deepEqual(sanitizeDriveHandlers([handler], new Set(people)), [], name);
  const messages = (bytes: number) => {
    const message = { ready: { event: 'init' }, load: { text: '' } };
    message.load.text = 'a'.repeat(bytes - JSON.stringify(message).length);
    return sanitizeDriveHandlers([{ ...DIAGRAMS, files: [{ ...DIAGRAMS.files![0], message }] }], new Set(people)).length;
  };
  assert.deepEqual([messages(32 * 1024), messages(32 * 1024 + 1)], [1, 0]);
});

test('an office app\'s last place is used only while its network is the same, and only while the app is there', () => {
  const places = new OfficePlaces();
  const network = { gateway: '10.76.0.1', cidr: '10.76.0.0/27' };
  const place = { discovery: 'http://10.76.0.5:9980/d', gateway: '10.76.0.1', clients: '10.76.0.0/27' };
  assert.equal(places.place('office', '/d', network, undefined), undefined);
  assert.deepEqual(places.place('office', '/d', network, { address: '10.76.0.5', port: 9980 }), place);
  assert.deepEqual(places.place('office', '/d', network, undefined), place, 'its address can\'t be read now');
  assert.deepEqual(places.place('office', '/d', undefined, { address: '10.76.0.5', port: 9980 }), place, 'its network can\'t be read now');
  assert.equal(places.place('office', '/d', { gateway: '10.77.0.1', cidr: '10.77.0.0/27' }, undefined), undefined, 'another network');
  assert.equal(places.place('office', '/d', network, undefined), undefined);
  places.place('office', '/d', network, { address: '10.76.0.5', port: 9980 });
  assert.equal(places.place('office', '/d', null, undefined), undefined, 'no network');
  places.place('office', '/d', network, { address: '10.76.0.5', port: 9980 });
  places.keep(new Set(['jellyfin']));
  assert.equal(places.place('office', '/d', network, undefined), undefined, 'removed');
});

test('a doorway and a folder no longer wanted leave youeye-drive, and other devices stay', () => {
  const device = (type: string) => ({ type });
  const now = { eth0: device('nic'), usb: device('usb'), 'home-anna': device('disk'), 'shared-old': device('disk'),
    'ye-drive-wopi-office': device('proxy'), 'ye-drive-wopi-gone': device('proxy') };
  assert.deepEqual(Object.keys(wantedDriveDevices(now, { eth0: device('nic'), 'ye-drive-wopi-office': device('proxy') }, { 'home-anna': device('disk') })).sort(),
    ['eth0', 'home-anna', 'usb', 'ye-drive-wopi-office']);
});

test('an office app\'s doorway is on its own gateway, and only its network comes in through Drive\'s rules', () => {
  const doors: DriveWopiDoor[] = [{ app: 'office', gateway: '10.76.0.1', clients: '10.76.0.0/27' }];
  assert.deepEqual(wopiDoorDevices(doors, '10.9.0.20'), {
    'ye-drive-wopi-office': { type: 'proxy', bind: 'host', nat: 'true', listen: 'tcp:10.76.0.1:3004', connect: 'tcp:10.9.0.20:8093' },
  });
  assert.deepEqual(wopiDoorDevices([{ app: 'wide', gateway: '10.76.0.1', clients: '10.0.0.0/8' }], '10.9.0.20'), {});
  // Incus takes device names of up to 64 characters: long ids stay apart.
  const long = 'a'.repeat(52);
  assert.ok(wopiDoorDevice(`${long}b`).length <= 64 && isWopiDoorDevice(wopiDoorDevice(`${long}b`)));
  assert.notEqual(wopiDoorDevice(`${long}b`), wopiDoorDevice(`${long}c`));
  const plain = driveAclRules('10.9.0.10', '10.9.0.11', '10.9.0.18', '10.9.0.15');
  const rules = driveAclRules('10.9.0.10', '10.9.0.11', '10.9.0.18', '10.9.0.15', [{ app: 'office', address: '10.76.0.5', port: 9980 }],
    [...doors, { app: 'wide', gateway: '10.76.0.1', clients: '10.0.0.0/8' }]);
  assert.deepEqual(rules.ingress.slice(plain.ingress.length).map(rule => `${rule.action} ${rule.source}:${rule.destination_port}`),
    ['allow 10.76.0.0/27:8093']);
  assert.deepEqual(rules.egress.slice(plain.egress.length).map(rule => `${rule.destination}:${rule.destination_port}`), ['10.76.0.5/32:9980']);
  assert.ok(!plain.ingress.some(rule => rule.destination_port === '8093'), 'no office app: nobody reaches the WOPI port');
});
