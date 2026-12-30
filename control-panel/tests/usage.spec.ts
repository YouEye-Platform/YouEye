/** Usage: Spine's numbers joined to apps (docs/control-panel.md "Usage"). Every part adds up, and nobody's files count twice. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildInventory, type IncusInstance, type InventoryInput } from '../src/lib/containers/inventory';
import type { InstallMetadata } from '../src/lib/market/types';
import { joinUsage, thin, usageUnavailable, type LabelledVolume, type UsageOwners } from '../src/lib/usage/join';
import type { SpineUsage, SpineUsageHistory, SpineUsageStorage, UsageDisk, UsageGroup, UsageReport } from '../src/lib/usage/types';

const GB = 1024 ** 3;
const contract = (name: string) => JSON.parse(readFileSync(path.join(process.cwd(), '..', 'contracts', 'spine-cp', name), 'utf8')) as SpineUsage;

const instance = (name: string, more: Partial<IncusInstance> = {}): IncusInstance => ({ name, project: 'default', status: 'Running', config: {}, ...more });
const app = (appId: string, names: string[], more: Record<string, unknown> = {}) => ({
  appId, lifecycleState: 'active', containers: names.map((name, i) => ({ name: name || 'main', containerName: name ? `app-${appId}-${name}` : `app-${appId}`, type: 'oci', primary: i === 0 })),
  storageVolumes: [], ...more }) as unknown as InstallMetadata;
const stored = (container: string, name: string, more = {}) => ({ containerName: container, pool: 'default', name, mountPath: '/data', type: 'data', ...more });
const labelled = (name: string, config: Record<string, string> = {}, more: Partial<LabelledVolume> = {}): LabelledVolume => ({
  project: 'default', pool: 'default', name, config, usedBy: [], ...more });

function owners(input: Partial<InventoryInput> & { volumes?: LabelledVolume[]; folders?: UsageOwners['folders'] }): UsageOwners {
  const { volumes = [], folders = new Map(), ...rest } = input;
  const full: InventoryInput = { instances: [], apps: [], damaged: [], retained: [], issues: [], held: () => false, names: new Map(), ...rest };
  return { inventory: buildInventory(full), volumes, apps: full.apps, retained: full.retained, folders };
}

interface Measured { cpu?: number | null; memory?: number; swap?: number; gpu?: number; project?: string }
function spine(containers: Record<string, Measured>, storage: Partial<SpineUsageStorage> = {}, box = { cpu: 40, memory: 8 * GB, swap: GB }): SpineUsage {
  const sum = [...storage.containers ?? [], ...storage.volumes ?? []].reduce((all, entry) => all + entry.bytes + entry.snapshot_bytes, 0)
    + (storage.databases ?? []).reduce((all, entry) => all + entry.bytes, 0);
  return {
    schema: 'youeye.usage.v1', read_at: '2027-01-30T10:12:30Z', counting_since: '2027-01-29T09:02:00Z',
    live: {
      cores: 4,
      box: { cpu_percent: box.cpu, memory_total_bytes: 16 * GB, memory_used_bytes: box.memory, zfs_cache_bytes: 2 * GB, swap_total_bytes: 4 * GB, swap_used_bytes: box.swap },
      containers: Object.entries(containers).map(([name, one]) => ({ project: one.project ?? 'default', name, cpu_percent: one.cpu === undefined ? 1 : one.cpu,
        memory_bytes: one.memory ?? GB, swap_bytes: one.swap ?? 0, ...(one.gpu !== undefined ? { gpu_percent: one.gpu } : {}) })),
    },
    storage: { counted_at: '2027-01-30T10:00:30Z', containers: [], volumes: [], databases: [],
      pools: [{ name: 'default', incus_pools: ['default'], main: true, used_bytes: sum + 7 * GB, available_bytes: 50 * GB, reserved_bytes: 2 * GB, image_bytes: 2 * GB, other_bytes: 3 * GB }], ...storage },
  };
}
const root = (name: string, bytes: number, snapshot_bytes = 0, project = 'default') => ({ project, name, pool: 'default', bytes, snapshot_bytes });
const volume = (name: string, bytes: number, snapshot_bytes = 0, project = 'default') => ({ project, pool: 'default', name, bytes, snapshot_bytes });

const groupOf = (report: UsageReport, id: string): UsageGroup => {
  const found = report.groups.find((group) => group.id === id);
  assert.ok(found, `${id} has an entry`);
  return found;
};
const near = (actual: number | null | undefined, wanted: number, what: string) => assert.ok(actual != null && Math.abs(actual - wanted) < 1e-6 * Math.max(1, Math.abs(wanted)), `${what}: ${actual}, not ${wanted}`);
const total = (disk: UsageDisk) => disk.apps + disk.youeye + disk.unknown + disk.free
  + [...disk.people, ...disk.kept].reduce((sum, entry) => sum + entry.bytes, 0);

/** What must hold for every report: containers make the group, groups make the box, a disk's parts make the disk. */
function addsUp(report: UsageReport) {
  for (const group of report.groups) {
    for (const key of ['cpu', 'memory'] as const) {
      const parts = [...group.containers, ...(group.underneath ? [group.underneath] : [])].map((part) => part[key]).filter((value): value is number => value != null);
      if (parts.length) near(group[key], parts.reduce((a, b) => a + b, 0), `${group.id} ${key}`);
      else assert.equal(group[key], null, `${group.id} ${key} isn't known, so it isn't 0`);
    }
    const stored = [...group.containers, ...(group.underneath ? [group.underneath] : []), ...(group.database ? [group.database] : [])]
      .map((part) => part.storage).filter((value): value is number => value != null);
    near(group.storage ?? 0, stored.reduce((a, b) => a + b, 0), `${group.id} storage`);
  }
  for (const key of ['cpu', 'memory'] as const) near(report.box[key], report.groups.reduce((sum, group) => sum + (group[key] ?? 0), 0), `the box's ${key}`);
  for (const disk of report.disks) near(total(disk), disk.total, `disk ${disk.name}`);
}

test('the contract\'s answers, live and with a history', () => {
  const box = owners({
    instances: [instance('app-film'), instance('app-notes'), instance('app-photos'), instance('try-one', { project: 'lab' })],
    apps: [app('film', [''], { storageVolumes: [stored('app-film', 'app-film-data')], sharedFolders: ['media'] }), app('notes', [''], { databaseMode: 'shared', databaseName: 'notes' }), app('photos', [''])],
    volumes: [labelled('ye-shared-media', { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media' })] });
  const live = contract('usage.json');
  const now = joinUsage(live, box);
  assert.equal(now.available, true);
  assert.deepEqual([now.readAt, now.countingSince, now.countedAt, now.cores], ['2027-01-30T10:12:30Z', '2027-01-30T10:00:00Z', '2027-01-30T10:00:30Z', 4]);
  const film = groupOf(now, 'film');
  assert.deepEqual([film.cpu, film.memory, film.gpu, film.storage], [25, 293601280 + 8388608, 40, 268435456 + 1073741824]);
  assert.equal(groupOf(now, 'photos').cpu, null, 'measured once: not known yet');
  assert.equal(groupOf(now, 'notes').gpu, undefined, 'no GPU: no number, not 0');
  assert.equal(groupOf(now, 'notes').database?.storage, 33554432);
  assert.deepEqual(now.disks[0].people, [{ kind: 'folder', folder: 'media', names: {}, bytes: 4294967296, apps: ['film'] }]);
  near(total(now.disks[0]), now.disks[0].total, 'the disk');

  const day = joinUsage({ ...contract('usage-history.json'), live: live.live }, box);
  assert.deepEqual(day.range, { range: 'day', from: '2027-01-30T10:00:00Z', to: '2027-01-30T10:12:30Z', stepSeconds: 300, storageStepSeconds: 3600 });
  assert.equal(groupOf(day, 'film').cpu, 25);
  assert.deepEqual(groupOf(day, 'film').lines?.gpu, [40, 40, 40]);
  assert.deepEqual(groupOf(day, 'film').lines?.storage, [null, null, 268435456 + 1073741824]);
  assert.equal(groupOf(day, 'photos').cpu, null);
  assert.equal(day.box.memoryTotal, 8192000);
});

test('an app of several containers with its part of the shared database: they add up to it', () => {
  const photos = app('photos', ['server', 'machine-learning', 'db'], { databaseMode: 'shared', databaseName: 'photos_db',
    storageVolumes: [stored('app-photos-server', 'photos-library'), stored('app-photos-db', 'photos-pg'), stored('app-photos-old', 'photos-old')] });
  const report = joinUsage(spine({
    'app-photos-server': { cpu: 10, memory: 2 * GB, swap: GB }, 'app-photos-machine-learning': { cpu: 5, memory: 3 * GB, gpu: 30 }, 'app-photos-db': { cpu: 1, memory: GB },
    'youeye-postgres': { cpu: 2, memory: GB },
  }, {
    containers: [root('app-photos-server', GB, 2 * GB), root('app-photos-machine-learning', 2 * GB), root('app-photos-db', GB), root('youeye-postgres', GB)],
    volumes: [volume('photos-library', 80 * GB), volume('photos-pg', 4 * GB), volume('photos-old', GB)],
    databases: [{ name: 'photos_db', bytes: 3 * GB, size_bytes: 9 * GB }, { name: 'youeye_id', bytes: GB, size_bytes: 2 * GB }],
  }), owners({ instances: [...photos.containers.map((container) => instance(container.containerName)), instance('youeye-postgres')], apps: [photos] }));
  addsUp(report);
  const group = groupOf(report, 'photos');
  assert.deepEqual([group.cpu, group.memory, group.gpu], [16, 7 * GB, 30]);
  assert.equal(group.storage, (1 + 2 + 1 + 80 + 4 + 1 + 3) * GB, 'what an update keeps of it is not the app\'s');
  assert.equal(group.database?.storage, 3 * GB);
  const server = group.containers.find((container) => container.name === 'app-photos-server');
  assert.equal(server?.storage, 82 * GB, 'with the volume of a container the app no longer has');
  // The shared database's room is told in the apps, so its own row says nothing.
  assert.equal(groupOf(report, '_youeye').containers.find((container) => container.name === 'youeye-postgres')?.storage, null);
  assert.deepEqual(report.disks[0].kept, [{ kind: 'update-copies', apps: ['photos'], bytes: 2 * GB }]);
});

test('household folders, Homes and Time Machine are people\'s, whatever apps use them', () => {
  const film = app('film', [''], { sharedFolders: ['media'], storageVolumes: [stored('app-film', 'film-data'), stored('app-film', 'ye-shared-media', { sharedGroup: 'media' })] });
  const music = app('music', [''], { householdFolders: [{ kind: 'music', container: 'main', access: 'read', space: 'media' }] });
  const report = joinUsage(spine({ 'app-film': {}, 'app-music': {}, 'youeye-drive': {} }, {
    volumes: [volume('film-data', GB), volume('ye-shared-media', 400 * GB, 10 * GB), volume('ye-home-1', 5 * GB, GB), volume('ye-home-2', 6 * GB), volume('ye-timemachine-1', 90 * GB), volume('ye-drive-cache', 2 * GB)],
  }), owners({
    instances: [instance('app-film'), instance('app-music'), instance('youeye-drive')], apps: [film, music],
    folders: new Map([['media', { en: 'Media', de: 'Medien' }]]),
    volumes: [labelled('ye-shared-media', { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media' }), labelled('ye-home-1', { 'user.youeye.kind': 'home' }),
      labelled('ye-home-2', { 'user.youeye.kind': 'home' }), labelled('ye-timemachine-1', { 'user.youeye.kind': 'timemachine' }), labelled('ye-drive-cache', { 'user.youeye.kind': 'drive-cache' })] }));
  addsUp(report);
  assert.equal(groupOf(report, 'film').storage, GB);
  assert.equal(groupOf(report, 'music').storage, null, 'nothing of it was counted');
  assert.deepEqual(report.disks[0].people, [
    { kind: 'folder', folder: 'media', names: { en: 'Media', de: 'Medien' }, bytes: 400 * GB, apps: ['film', 'music'] },
    { kind: 'time-machine', bytes: 90 * GB }, { kind: 'homes', bytes: 11 * GB }]);
  assert.deepEqual(report.disks[0].kept, [{ kind: 'versions', bytes: 11 * GB }]);
  assert.equal(groupOf(report, '_youeye').containers.find((container) => container.name === 'youeye-drive')?.storage, 2 * GB);
});

test('a removed app\'s kept data and the copy an update keeps are kept, not an app\'s', () => {
  const gone = app('film', [''], { storageVolumes: [stored('app-film', 'film-data')], databaseName: 'film_db',
    retainedRoots: { roots: [{ sourceName: 'app-film', retainedName: 'app-film-kept' }] } });
  const notes = app('notes', ['']);
  const report = joinUsage(spine({ 'app-notes': {} }, {
    containers: [root('app-film-kept', GB), root('app-notes', GB), root('app-notes-old', 2 * GB)],
    volumes: [volume('film-data', 50 * GB, GB), volume('notes-staging', 3 * GB)],
    databases: [{ name: 'film_db', bytes: GB, size_bytes: GB }],
  }), owners({
    instances: [instance('app-notes'), instance('app-film-kept', { status: 'Stopped' }),
      instance('app-notes-old', { status: 'Stopped', config: { 'user.youeye.app_id': 'notes', 'user.youeye.update_operation': 'op-1' } })],
    apps: [notes], retained: [gone],
    volumes: [labelled('film-data', { 'user.youeye.kind': 'app', 'user.youeye.app_id': 'film' }), labelled('notes-staging', { 'user.youeye.app_id': 'notes', 'user.youeye.update_operation': 'op-1' })] }));
  addsUp(report);
  assert.equal(groupOf(report, 'notes').storage, GB);
  assert.deepEqual(report.disks[0].kept, [
    { kind: 'removed-app', app: 'film', bytes: 53 * GB }, { kind: 'update-copies', apps: ['notes'], bytes: 5 * GB }]);
  assert.equal(report.disks[0].apps, GB);
  const copy = groupOf(report, '_other/default/app-notes-old');
  assert.deepEqual([copy.kind, copy.cpu, copy.storage], ['kept', null, 2 * GB], 'a stopped copy takes storage only');
  assert.ok(!report.groups.some((group) => group.id === 'film'), 'a removed app has no numbers of its own');
});

test('an unknown container is itself, with the volume only it uses', () => {
  const report = joinUsage(spine({ 'try-one': { cpu: 3, memory: GB }, tool: { cpu: 1, project: 'lab' } }, {
    containers: [root('try-one', GB, GB), root('tool', GB, 0, 'lab')],
    volumes: [volume('try-data', 2 * GB), volume('forgotten', 4 * GB), volume('two-users', GB)],
  }), owners({ instances: [instance('try-one'), instance('tool', { project: 'lab' })],
    volumes: [labelled('try-data', {}, { usedBy: ['default/try-one'] }), labelled('forgotten'), labelled('two-users', {}, { usedBy: ['default/try-one', 'lab/tool'] })] }));
  addsUp(report);
  assert.deepEqual([groupOf(report, '_other/default/try-one').kind, groupOf(report, '_other/default/try-one').storage], ['unknown', 4 * GB]);
  assert.equal(groupOf(report, '_other/lab/tool').cpu, 1);
  assert.equal(report.disks[0].unknown, 10 * GB);
});

test('what runs outside every container is YouEye\'s, and never below 0', () => {
  const box = owners({ instances: [instance('youeye-ui'), instance('app-notes')], apps: [app('notes', [''])] });
  const report = joinUsage(spine({ 'youeye-ui': { cpu: 2, memory: GB }, 'app-notes': { cpu: 8, memory: 2 * GB } }), box);
  addsUp(report);
  const youeye = groupOf(report, '_youeye');
  assert.deepEqual([youeye.cpu, youeye.memory, youeye.storage], [32, 7 * GB, 7 * GB]);
  assert.deepEqual([youeye.underneath?.cpu, youeye.underneath?.memory, youeye.underneath?.storage, youeye.underneath?.reserved], [30, 6 * GB, 7 * GB, 2 * GB]);
  // Read a moment apart, the containers can be more than the box.
  assert.equal(groupOf(joinUsage(spine({ 'app-notes': { cpu: 41 } }, {}, { cpu: 40, memory: GB, swap: 0 }), box), '_youeye').underneath?.cpu, 0);
});

test('a second disk has its own parts', () => {
  const film = app('film', [''], { storageVolumes: [{ ...stored('app-film', 'film-data'), pool: 'usb' }] });
  const report = joinUsage(spine({ 'app-film': {} }, {
    containers: [root('app-film', GB)], volumes: [{ ...volume('film-data', 70 * GB), pool: 'usb' }],
    pools: [{ name: 'default', incus_pools: ['default'], main: true, used_bytes: 8 * GB, available_bytes: 50 * GB, reserved_bytes: 2 * GB, image_bytes: 2 * GB, other_bytes: 3 * GB },
      { name: 'films', incus_pools: ['usb'], main: false, used_bytes: 71 * GB, available_bytes: 900 * GB, reserved_bytes: 0, image_bytes: 0, other_bytes: GB }],
  }), owners({ instances: [instance('app-film')], apps: [film] }));
  addsUp(report);
  assert.equal(groupOf(report, 'film').storage, 71 * GB);
  assert.deepEqual(report.disks.map((disk) => [disk.name, disk.main, disk.apps]), [['default', true, GB], ['films', false, 70 * GB]]);
  assert.equal(report.box.storage, 8 * GB, 'the box\'s own disk');
});

test('a second disk is called what its storage location is called', () => {
  const measured = spine({}, { pools: [{ name: 'default', incus_pools: ['default'], main: true, used_bytes: 0, available_bytes: 50 * GB, reserved_bytes: 0, image_bytes: 0, other_bytes: 0 },
    { name: 'ye-usb-3f2a', incus_pools: ['usb-3f2a'], main: false, used_bytes: 0, available_bytes: 900 * GB, reserved_bytes: 0, image_bytes: 0, other_bytes: 0 }] });
  assert.deepEqual(joinUsage(measured, { ...owners({}), locations: new Map([['usb-3f2a', 'Films drive']]) }).disks.map((disk) => disk.name), ['default', 'Films drive']);
});

const flat = (value: number | null, steps: number) => Array.from({ length: steps }, () => value);
const lines = (cpu: Array<number | null>, memory: Array<number | null>) => {
  const average = (series: Array<number | null>) => { const known = series.filter((value): value is number => value != null); return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null; };
  return { cpu_percent: cpu, memory_bytes: memory, cpu_percent_average: average(cpu), memory_bytes_average: average(memory) };
};

test('a history shorter than the range: steps before it are not known, and the averages still add up', () => {
  const photos = app('photos', ['server', 'ml'], { storageVolumes: [stored('app-photos-server', 'photos-library')] });
  const before = flat(null, 240);
  const history: SpineUsageHistory = {
    range: 'month', from: '2026-12-31T00:00:00Z', to: '2027-01-30T00:00:00Z', step_seconds: 10800, storage_step_seconds: 10800,
    box: lines([...before, ...flat(30, 8)], [...before, ...flat(6 * GB, 8)]),
    containers: [
      { project: 'default', name: 'app-photos-server', ...lines([...before, ...flat(10, 8)], [...before, ...flat(2 * GB, 8)]) },
      { project: 'default', name: 'app-photos-ml', ...lines([...before, ...flat(4, 8)], [...before, ...flat(GB, 8)]) },
      { project: 'default', name: 'app-gone', ...lines([...before, ...flat(6, 8)], [...before, ...flat(GB, 8)]) }],
    storage: {
      pools: [{ name: 'default', used_bytes: [...before, null, ...flat(20 * GB, 8)], reserved_bytes: [...before, null, ...flat(GB, 8)], other_bytes: [...before, null, ...flat(GB, 8)], image_bytes: [...before, null, ...flat(GB, 8)] }],
      containers: [], databases: [],
      volumes: [{ project: 'default', pool: 'default', name: 'photos-library', bytes: [...before, null, GB, GB, 2 * GB, 2 * GB, 3 * GB, 3 * GB, 4 * GB, 6 * GB], snapshot_bytes: [...before, null, ...flat(0, 8)] }] },
  };
  const box = owners({ instances: photos.containers.map((container) => instance(container.containerName)), apps: [photos] });
  const answer = { ...spine({}, { volumes: [volume('photos-library', 6 * GB)] }), history };
  const whole = joinUsage(answer, box, { whole: 'photos' });
  const group = groupOf(whole, 'photos');
  assert.deepEqual([group.cpu, group.memory], [14, 3 * GB]);
  assert.equal(group.grew, 5 * GB);
  assert.equal(group.lines?.cpu.length, 248, 'its own page has every step');
  assert.equal(group.lines?.cpu[0], null, 'before the counting began: not known, not 0');
  assert.equal(group.lines?.cpu[247], 14);
  near(whole.box.cpu, whole.groups.reduce((sum, one) => sum + (one.cpu ?? 0), 0), 'the box, with a container that is gone since');
  assert.ok((groupOf(whole, '_youeye').lines?.cpu.length ?? 99) <= 48, 'the others have a small line');
  assert.ok((groupOf(joinUsage(answer, box), 'photos').lines?.cpu.length ?? 99) <= 48);
});

test('a disk that fills up names what grew most: an app, or a folder people keep', () => {
  const films = app('films', [''], { storageVolumes: [stored('app-films', 'films-data')] });
  const step = (at: (hour: number) => number | null) => Array.from({ length: 25 }, (_, hour) => { const value = at(hour); return value == null ? null : value * GB; });
  const history = (folder: (hour: number) => number | null): SpineUsageHistory => ({
    range: 'day', from: '2027-01-29T10:00:00Z', to: '2027-01-30T10:00:00Z', step_seconds: 300, storage_step_seconds: 3600,
    box: lines([1], [GB]), containers: [],
    storage: { containers: [], databases: [],
      pools: [{ name: 'default', used_bytes: step((hour) => 20 + hour), reserved_bytes: step(() => 1), other_bytes: step(() => 1), image_bytes: step(() => 1) }],
      volumes: [
        { project: 'default', pool: 'default', name: 'films-data', bytes: step((hour) => hour * 0.4), snapshot_bytes: step(() => 0) },
        { project: 'default', pool: 'default', name: 'ye-shared-media', bytes: step(folder), snapshot_bytes: step(() => 0) }] },
  });
  const box = owners({ instances: [instance('app-films')], apps: [films], folders: new Map([['media', { en: 'Media' }]]),
    volumes: [labelled('films-data', { 'user.youeye.kind': 'app' }), labelled('ye-shared-media', { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media' })] });
  const now = spine({}, { volumes: [volume('films-data', 9 * GB), volume('ye-shared-media', 14 * GB)] });
  const by = (folder: (hour: number) => number | null) => joinUsage({ ...now, history: history(folder) }, box);
  const report = by((hour) => hour * 0.6);
  assert.equal(report.filling?.length, 1);
  assert.deepEqual([report.filling![0].main, Math.round(report.filling![0].days * 10) / 10, report.filling![0].most?.kind], [true, 2.1, 'folder']);
  assert.equal(by(() => 14).filling![0].most?.kind, 'app');
  // A folder that is new since this morning grew by all it has.
  const fresh = by((hour) => (hour < 20 ? null : 14));
  assert.equal(fresh.filling![0].most?.kind, 'folder');
  assert.equal(fresh.disks[0].people[0].grew, 14 * GB);
  assert.equal(joinUsage(now, box).filling, undefined, 'only the last day says it');
});

test('a small line keeps the newest step and no invented ones', () => {
  assert.deepEqual(thin([null, null, 1, 3, 5, 7], 3), [null, 2, 6]);
  assert.deepEqual(thin([1, 2, 3, 4, 5], 3, true), [1, 3, 5]);
  assert.deepEqual(thin([1, 2], 48), [1, 2]);
});

test('storage that was not counted yet, or a database that doesn\'t answer, is said and never 0', () => {
  const notes = owners({ instances: [instance('app-notes')], apps: [app('notes', [''], { databaseName: 'notes' })], damaged: ['film'] });
  const early = spine({ 'app-notes': {} });
  delete early.storage;
  const report = joinUsage(early, notes);
  assert.deepEqual([groupOf(report, 'notes').storage, report.box.storage, report.countedAt, report.disks.length], [null, null, null, 0]);
  assert.deepEqual(report.problems, ['record:film']);
  const silent = joinUsage(spine({ 'app-notes': {} }, { databases: null, problems: ['databases'] }), notes, { problems: ['volumes'] });
  assert.equal(groupOf(silent, 'notes').database, undefined);
  assert.deepEqual(silent.problems, ['volumes', 'databases', 'record:film']);
});

test('a box whose Spine doesn\'t measure yet is not an error', () => {
  assert.deepEqual([usageUnavailable().available, usageUnavailable().groups], [false, []]);
});

test('what is gone by now did not fill the disk, and a copy an update keeps is called that', () => {
  const step = (at: (hour: number) => number | null) => Array.from({ length: 25 }, (_, hour) => { const value = at(hour); return value == null ? null : value * GB; });
  const history = (containers: SpineUsageHistory['storage']['containers']): SpineUsageHistory => ({
    range: 'day', from: '2027-01-29T10:00:00Z', to: '2027-01-30T10:00:00Z', step_seconds: 300, storage_step_seconds: 3600, box: lines([1], [GB]), containers: [],
    storage: { containers, databases: [], volumes: [],
      pools: [{ name: 'default', used_bytes: step((hour) => 20 + hour), reserved_bytes: step(() => 1), other_bytes: step(() => 1), image_bytes: step(() => 1) }] } });
  const line = (name: string, at: (hour: number) => number | null) => ({ project: 'default', name, bytes: step(at), snapshot_bytes: step((hour) => (at(hour) == null ? null : 0)) });
  const box = owners({ apps: [app('notes', [''])], instances: [instance('app-notes'),
    instance('app-notes-old', { status: 'Stopped', config: { 'user.youeye.app_id': 'notes', 'user.youeye.update_operation': 'op-1' } })] });
  const now = spine({}, { containers: [root('app-notes', 3 * GB), root('app-notes-old', 20 * GB)] });
  const report = (more: SpineUsageHistory['storage']['containers']) => joinUsage({ ...now, history: history([line('app-notes', (hour) => 1 + hour / 12), ...more]) }, box);
  assert.deepEqual(report([line('try', (hour) => (hour >= 6 && hour <= 8 ? 60 : null))]).filling![0].most, { kind: 'app', app: 'notes', grew: 2 * GB });
  const kept = report([line('app-notes-old', (hour) => (hour < 20 ? null : 20))]);
  assert.deepEqual(kept.filling![0].most, { kind: 'update-copies', grew: 20 * GB });
  assert.equal(kept.disks[0].kept.find((entry) => entry.kind === 'update-copies')?.grew, 20 * GB);
  addsUp(kept);
});

test('a container on another disk counts there, also over a day', () => {
  const step = (at: (hour: number) => number) => Array.from({ length: 25 }, (_, hour) => at(hour) * GB);
  const pool = (name: string, main: boolean) => ({ name, incus_pools: [name], main, used_bytes: 50 * GB, available_bytes: 50 * GB, reserved_bytes: 0, image_bytes: 0, other_bytes: main ? 50 * GB : 10 * GB });
  const past = (name: string, used: (hour: number) => number) => ({ name, used_bytes: step(used), reserved_bytes: step(() => 0), other_bytes: step(() => 10), image_bytes: step(() => 0) });
  const report = joinUsage({ ...spine({}, { containers: [{ ...root('try', 40 * GB), pool: 'films' }], pools: [pool('default', true), pool('films', false)] }),
    history: { range: 'day', from: '2027-01-29T10:00:00Z', to: '2027-01-30T10:00:00Z', step_seconds: 300, storage_step_seconds: 3600, box: lines([1], [GB]), containers: [],
      storage: { databases: [], volumes: [], containers: [{ project: 'default', name: 'try', bytes: step((hour) => 16 + hour), snapshot_bytes: step(() => 0) }], pools: [past('default', () => 50), past('films', (hour) => 26 + hour)] } } },
  owners({ instances: [instance('try')] }));
  assert.deepEqual(report.filling!.map((disk) => [disk.pool, disk.main, disk.most]), [['films', false, { kind: 'container', name: 'try', grew: 24 * GB }]]);
});

/** A day in which only older copies grew: `at` gives what each takes by the hour, as Spine's history does, copies apart. */
function dayOfCopies(box: UsageOwners, kind: 'containers' | 'volumes', name: string, bytes: number, copies: (hour: number) => number, free: number) {
  const step = (at: (hour: number) => number) => Array.from({ length: 25 }, (_, hour) => at(hour) * GB);
  const now = spine({}, { [kind]: [kind === 'volumes' ? volume(name, bytes * GB, copies(24) * GB) : root(name, bytes * GB, copies(24) * GB)] });
  now.storage!.pools[0].available_bytes = free * GB;
  const history: SpineUsageHistory = {
    range: 'day', from: '2027-01-29T10:00:00Z', to: '2027-01-30T10:00:00Z', step_seconds: 300, storage_step_seconds: 3600, box: lines([1], [GB]), containers: [],
    storage: { containers: [], databases: [], volumes: [],
      pools: [{ name: 'default', used_bytes: step((hour) => bytes + copies(hour) + 7), reserved_bytes: step(() => 2), other_bytes: step(() => 3), image_bytes: step(() => 2) }],
      [kind]: [{ project: 'default', ...(kind === 'volumes' ? { pool: 'default' } : {}), name, bytes: step(() => bytes), snapshot_bytes: step(copies) }] } };
  const report = joinUsage({ ...now, history }, box);
  addsUp(report);
  return report;
}

test('older copies that grew are counted once: the app has not grown, its copies have', () => {
  const photos = app('photos', [''], { storageVolumes: [stored('app-photos', 'photos-data')] });
  const report = dayOfCopies(owners({ instances: [instance('app-photos')], apps: [photos] }), 'volumes', 'photos-data', 40, (hour) => (hour < 20 ? 0 : 6), 500);
  const line = groupOf(report, 'photos').lines!.storage;
  assert.deepEqual([line.at(-1), line.at(-1)! - line[0]!, groupOf(report, 'photos').storage], [40 * GB, 0, 40 * GB]);
  assert.deepEqual(report.disks[0].kept, [{ kind: 'update-copies', apps: ['photos'], bytes: 6 * GB, grew: 6 * GB }]);
});

test('older versions that fill the disk are what the warning names, not the folder they are of', () => {
  const box = owners({ folders: new Map([['media', { en: 'Media' }]]), volumes: [labelled('ye-shared-media', { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media' })] });
  const report = dayOfCopies(box, 'volumes', 'ye-shared-media', 100, (hour) => hour * 20 / 24, 50);
  assert.deepEqual([report.filling?.[0].days, report.filling?.[0].most], [2.5, { kind: 'versions', grew: 20 * GB }]);
  assert.equal(report.disks[0].people[0].grew, 0);
});

test('an unknown container takes its own copies along, once', () => {
  const report = dayOfCopies(owners({ instances: [instance('try')] }), 'containers', 'try', 10, (hour) => (hour < 20 ? 0 : 4), 500);
  const try_ = report.groups.find((group) => group.kind === 'unknown')!;
  const line = try_.lines!.storage;
  assert.deepEqual([line.at(-1), line.at(-1)! - line[0]!, try_.storage], [14 * GB, 4 * GB, 14 * GB]);
});
