import { access, chmod, mkdir, rm } from 'fs/promises';
import { dirname, join } from 'path';
import { DRIVE_CONFIG_FILE, DRIVE_CONTAINER, DRIVE_DOOR_PORT, DRIVE_RELOAD_OWED_FILE, DRIVE_STATE_DIR } from './constants';
import { buildDriveConfig, householdWhenUnread, lostFolders, mayUseDrive, type DriveAppUse, type DriveConfig, type DriveHouseholdRecord, type DrivePerson, type DriveWebConfig } from './config';
import { createHome, deleteHome, homeDevice, listHomes, listHomesAside, nextHomeUid, type HomeAside, type HomeVolume } from './homes';
import { readDriveSettings, type DriveSettings } from './settings';
import { deleteBackupDisk, ensureBackupDisk, listBackupDisks, type BackupDisk } from './time-machine';
import { keepsVersions, liveVersionsIO, mayHoldWorkingFolder, versionsRound, type VersionsAppUse, type VersionsRoundResult, type VersionsVolume } from './versions';
import { driveStatus, driveToken, readPrivateFile, reloadDrive, writePrivateFile } from './client';
import type { DriveAppTarget, DriveWopiDoor } from './container';
import { OfficePlaces, type DriveHandlerInput } from './handlers';
import { ensureDriveDoorToken, rememberDriveConfig } from './door';
import { driveAppTarget } from './app-files';
import { installedDriveApps } from './installed-apps';
import { headerKeySha256 } from './web';
import type { HouseholdRecord } from '@/lib/market/household-folders';
import { admittedNow } from './admitted';

/**
 * Keeps youeye-drive as the box wants it: every person who may use Drive has a Home, the container runs from the
 * Control Panel's image with each such Home and every shared folder mounted, and its config says who may use what.
 * Runs at Control Panel start, every few minutes, and soon after a change of people or folders.
 *
 * Every change to the container runs inside the platform lifecycle, as every other change of a system container
 * does: a System update takes it exclusively, so its checkpoint never sees Drive made, replaced, started or its devices
 * changed while it runs. While an update is open, or the lifecycle is busy or refused (an update starting), a pass
 * only narrows the config. The lifecycle is taken before Drive's lock (a shared folder's delete holds the lifecycle
 * and then waits for the lock), and the long part of a pass (making or replacing the container and starting it) runs
 * after the lock is let go, so a person's removal or a shared folder's delete never waits minutes behind it.
 */

type Devices = Record<string, Record<string, string>>;

const BACKUP_DEVICE = 'timemachine-';
const backupDevice = (person: string) => `${BACKUP_DEVICE}${person}`;

/** A shared folder's volume; `available: false` while its storage isn't connected. */
export interface DriveSharedFolder { group: string; pool: string; name: string; available?: false }

/** An installed app as Drive's keeper needs it. */
export type DriveKeeperApp = DriveAppUse & {
  /** Where Drive reaches it: for its own files, and for an office app's list of what it opens. */
  target?: DriveAppTarget;
  /** What it opens (manifest `opens:`); the admin's switch is applied by the pass. */
  opens?: DriveHandlerInput;
};

export interface DriveKeeperIO {
  people(): Promise<DrivePerson[]>;
  /** True once the box's setup finished (Spine's setup_completed); false while it can't say. A setup restore keeps it
   * false until its end, so Drive makes no Home before the restored Homes are back. */
  setUp(): Promise<boolean>;
  settings(): Promise<DriveSettings>;
  /** Every Home, also one on storage that isn't connected (`available: false`): it is not mounted, and nobody gets
   * a new one in its place. */
  homes(): Promise<HomeVolume[]>;
  /** Homes Spine holds under another name while it restores one (see HomeAside). */
  homesAside(): Promise<HomeAside[]>;
  createHome(person: { id: string; username: string }, uid: number, limitBytes: number | null): Promise<HomeVolume>;
  deleteHome(person: string): Promise<void>;
  /** Every Time Machine disk, also one on storage that isn't connected (`available: false`). */
  disks(): Promise<BackupDisk[]>;
  ensureDisk: typeof ensureBackupDisk;
  deleteDisk: typeof deleteBackupDisk;
  sharedFolders(): Promise<DriveSharedFolder[]>;
  /** The apps that use shared folders, have their own files in Drive or open files (with where Drive reaches those).
   * What could not be read of them is told to `problem`; those apps stay as Drive has them. */
  apps(problem: (text: string) => void): Promise<DriveKeeperApp[]>;
  /** Whether an install, update, restore or removal of an app runs now. */
  appsBusy?(): Promise<boolean>;
  /** The household folders' record: their names, places and spaces. */
  household?(): Promise<Pick<HouseholdRecord, 'spaces' | 'folders'>>;
  /** Drive's config as it is now; null when there is none. */
  lastConfig?(): Promise<Pick<DriveConfig, 'shared' | 'household' | 'apps' | 'handlers'> & Partial<Pick<DriveConfig, 'people'>> | null>;
  /** Bring Drive's network rules up to date: out to these apps' main containers too, and in from these office apps
   * (whose doorways are among the devices `baseDevices` answers after this). */
  acl?(targets: DriveAppTarget[], doors: DriveWopiDoor[]): Promise<void>;
  /** The Control Panel's door, as Drive reaches it (`http://<address>:<port>`); null when its address is unknown. */
  door?(): Promise<string | null>;
  /** Drive's pages (their client at YouEye ID made or brought up to date); null while the box can't carry them. */
  web(): Promise<DriveWebConfig | null>;
  /** The pages' section of the config Drive has now (null when none): kept when a pass can't build a new one. */
  lastWeb?(): Promise<DriveWebConfig | null>;
  /** Bring Caddy's `drive.<domain>` route up to date with the pages (null takes it away; `domain` is the box's). */
  webRoute?(web: DriveWebConfig | null): Promise<void>;
  /** Tell the dashboard about Drive's pages (`PUT /api/ui-bridge/drive`): their address and who may use them, or none. */
  tellDashboard?(pages: DriveDashboardPages): Promise<void>;
  /** The header key (the Control Panel's own, made once): told to the dashboard as its hash even while the pages' config
   * can't carry it (the dashboard's address not readable just now), so the dashboard always has today's people. */
  headerKey?(): Promise<string | null>;
  /** Each person's own language (YouEye ID id → language), for Drive's pages; missing ones speak the box's. */
  languages(people: DrivePerson[]): Promise<Record<string, string>>;
  /** True while a System update is open (or Spine can't say). */
  updateOpen(): Promise<boolean>;
  /** True while something holds youeye-drive (a backup, a restore, a shared folder's delete). */
  held(): Promise<boolean>;
  imageFingerprint(): Promise<string>;
  /** Whether Incus's store still holds this image; throws when the store can't be read. */
  imageStored(fingerprint: string): Promise<boolean>;
  instance(): Promise<{ status?: string; config?: Record<string, string>; devices?: Devices } | null>;
  baseDevices(current?: Devices, problem?: (text: string) => void): Promise<Devices>;
  create(fingerprint: string, folders: Devices): Promise<void>;
  replace(fingerprint: string, folders: Devices): Promise<void>;
  setDevices(base: Devices, folders: Devices): Promise<boolean>;
  start(): Promise<void>;
  /** Write config.json (and the token, made once); true when it changed. */
  writeConfig(config: DriveConfig): Promise<boolean>;
  reload(): Promise<void>;
  /** Whether a config was written that Drive has not read since: a reload that failed is asked for again at every
   * pass, also after the Control Panel restarted. */
  reloadOwed(): Promise<boolean>;
  /** Drive has read its config, or is about to start and will. */
  reloadDone(): Promise<void>;
  /** Drive has yet to read its config after all. */
  oweReload(): Promise<void>;
  /** What Drive says it serves now. */
  status(): Promise<{ smbd: boolean; time_machine?: boolean; time_machine_people?: string[] }>;
  /** Tell the home network whether the box has folders, and a Time Machine disk, for its computers (Spine announces). */
  announce(smb: boolean, backup: boolean): Promise<void>;
  /** Older versions' round (versions.ts): snapshots made and deleted, Spine's mounts brought up to date. */
  versions?(volumes: VersionsVolume[]): Promise<VersionsRoundResult>;
  /** Whether Spine mounted versions at the last round (youeye-drive then has its `versions` device); null before the
   * first round since the Control Panel started. */
  versionsMountable?(): boolean | null;
  /** The volumes ("pool/volume") that had Drive versions at the last round: Drive's pages offer versions there. Null
   * before the first round. */
  versionPlaces?(): Set<string> | null;
  rememberVersionPlaces?(places: Set<string>): void;
  /** Runs `work` inside the platform lifecycle; not admitted (an update open or starting, the lifecycle busy) when
   * it could not be taken, with a problem when that was not an update's doing (an unreadable record, a broken lock). */
  lifecycle<T>(work: () => Promise<T>): Promise<{ admitted: true; value: T } | { admitted: false; problem?: string }>;
}

/** Where a pass runs: under Drive's lock, and how it tells that the container's long work is under way. */
export interface DriveGate {
  locked<T>(work: () => Promise<T>): Promise<T>;
  /** The container is being made or replaced until `work` ends (marked under the lock). */
  working(work: Promise<void>): void;
  /** True while an earlier pass makes or replaces the container (read under the lock). */
  busy(): boolean;
}

/** What the dashboard is told of Drive's pages: their address, the YouEye ID subjects of the people who may use them
 * (each has a Home), and the SHA-256 of the key Drive's server shows for the header; or none. */
export type DriveDashboardPages = { origin: string; subjects: string[]; key_sha256: string } | { origin: null };

/** The dashboard's view of Drive's pages for this config: none without the pages. The pages' config carries the header
 * key only with the dashboard's address; while that can't be read, `headerKey` (the key itself) stands in, so someone
 * removed still leaves the drawer at once. Null (tell the dashboard nothing; it keeps what it knew) only with no key at all. */
export function dashboardPagesFor(config: DriveConfig, headerKey?: string | null): DriveDashboardPages | null {
  const web = config.web;
  if (!web) return { origin: null };
  const key = web.header_key || headerKey;
  if (!key) return null;
  return { origin: web.origin, subjects: config.people.map(person => person.id).sort(), key_sha256: headerKeySha256(key) };
}

/** A kept Drive's folders as wanted, after its network rules are brought to today's (a rule added in an update reaches
 * a Drive that is kept, not only a new one). Rules that can't be written now (an address not readable) are left as they
 * are: the folders follow all the same. */
export async function setDevicesWith(container: Pick<typeof import('./container'), 'ensureDriveAcl' | 'setDriveDevices'>,
  base: Parameters<DriveKeeperIO['setDevices']>[0], folders: Parameters<DriveKeeperIO['setDevices']>[1]): Promise<boolean> {
  await container.ensureDriveAcl().catch((error: Error) => console.warn(`[drive] network rules left as they were: ${error.message}`));
  return container.setDriveDevices(base, folders);
}

const directGate: DriveGate = { locked: work => work(), working: () => undefined, busy: () => false };

export type DriveReconcileOutcome = 'not-set-up' | 'update-open' | 'held' | 'created' | 'replaced' | 'kept';

export interface DriveReconcileResult {
  outcome: DriveReconcileOutcome;
  /** What could not be done this time (a Home not made, a Home not deleted); tried again at the next pass. */
  problems: string[];
}

/** youeye-drive's device on Spine's folder of Drive's older versions (docs/spine.md "Drive's older versions"). */
export const VERSIONS_DEVICE = 'versions';
export const VERSIONS_SOURCE = '/var/lib/youeye/drive-versions';
export const VERSIONS_MOUNT = '/drive/versions';

/**
 * The folder devices youeye-drive should have: each Home of someone who may use Drive, every shared folder, and
 * Spine's folder of older versions once Spine mounts them (one device for all of them: Spine's mounts reach the
 * running Drive through it). One whose storage isn't connected has none: Incus would refuse to start Drive with it.
 */
export function wantedFolders(people: DrivePerson[], homes: HomeVolume[],
  shared: DriveSharedFolder[], versions = false): Devices {
  const devices: Devices = {};
  if (versions) {
    devices[VERSIONS_DEVICE] = { type: 'disk', source: VERSIONS_SOURCE, path: VERSIONS_MOUNT, propagation: 'rslave', recursive: 'true' };
  }
  const allowed = new Set(people.filter(mayUseDrive).map(person => person.id));
  for (const home of homes) {
    if (allowed.has(home.person) && home.available !== false) {
      devices[homeDevice(home.person)] = { type: 'disk', pool: home.pool, source: home.name, path: `/drive/home/${home.person}` };
    }
  }
  for (const folder of shared) {
    if (folder.available === false) continue;
    devices[`shared-${folder.group}`] = { type: 'disk', pool: folder.pool, source: folder.name, path: `/drive/shared/${folder.group}` };
  }
  return devices;
}

function same(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  return !!a && Object.keys(a).length === Object.keys(b).length && Object.entries(b).every(([key, value]) => a[key] === value);
}

function mounted(devices: Devices): { homes: Set<string>; shared: string[]; versions: boolean } {
  const homes = new Set<string>();
  const shared: string[] = [];
  for (const name of Object.keys(devices)) {
    if (name.startsWith('home-')) homes.add(name.slice('home-'.length));
    else if (name.startsWith('shared-')) shared.push(name.slice('shared-'.length));
  }
  return { homes, shared, versions: VERSIONS_DEVICE in devices };
}

/** Whether a folder device is this volume (a shared folder may be on several storage locations; Drive has one). */
function deviceOf(folders: Devices, device: string, volume: { pool: string; name: string }): boolean {
  return folders[device]?.pool === volume.pool && folders[device]?.source === volume.name;
}

/**
 * The Homes and shared folders the versions round looks after, with whether each makes new versions. One whose storage
 * isn't connected is left out: nothing can be asked of it.
 */
export function versionsVolumes(people: DrivePerson[], homes: HomeVolume[], shared: DriveSharedFolder[], settings: DriveSettings,
  folders: Devices, household: DriveHouseholdRecord | 'unknown' | null, apps: readonly VersionsAppUse[] | 'unknown'): VersionsVolume[] {
  const allowed = new Set(people.filter(mayUseDrive).map(person => person.id));
  return [
    ...homes.filter(home => home.available !== false).map(home => ({ kind: 'home' as const, id: home.person, pool: home.pool, volume: home.name,
      keeps: allowed.has(home.person) && keepsVersions(settings, 'home'), mounted: deviceOf(folders, homeDevice(home.person), home) })),
    ...shared.filter(folder => folder.available !== false).map(folder => ({ kind: 'shared' as const, id: folder.group, pool: folder.pool, volume: folder.name,
      keeps: keepsVersions(settings, 'shared', folder.group, mayHoldWorkingFolder(household, apps, folder.group)),
      mounted: deviceOf(folders, `shared-${folder.group}`, folder) })),
  ];
}

interface ContainerJob {
  kind: 'create' | 'replace';
  fingerprint: string;
  folders: Devices;
  done: () => void;
}

interface PassResult extends DriveReconcileResult {
  job?: ContainerJob;
}

/**
 * One keeper pass. Inside the platform lifecycle: under the gate's lock it decides and does the short changes; a
 * container to make or replace is marked as under way and made after the lock is let go (still inside the
 * lifecycle); then a short pass under the lock settles its folders and deletes marked Homes. Without the lifecycle,
 * it only narrows the config.
 */
export async function reconcileDriveWith(io: DriveKeeperIO, gate: DriveGate = directGate): Promise<DriveReconcileResult> {
  let result: DriveReconcileResult | undefined;
  try {
    result = await reconcileFolders(io, gate);
    return result;
  } finally {
    // The home network hears what Drive serves now, also after a pass that failed. When that can't be read (Incus, Spine
    // or a running Drive not answering), the announcement stays as it was.
    try {
      await gate.locked(async () => {
        if (result?.outcome === 'not-set-up') return io.announce(false, false);
        const running = (await io.instance())?.status === 'Running';
        const status = running ? await io.status() : null;
        if (running && !status?.smbd) result?.problems.push('Drive is waiting for Samba');
        await io.announce(!!status?.smbd, !!status?.smbd && !!status.time_machine);
      });
    } catch (error) {
      result?.problems.push(`the home network could not be told about Drive: ${(error as Error).message}`);
    }
  }
}

async function reconcileFolders(io: DriveKeeperIO, gate: DriveGate): Promise<DriveReconcileResult> {
  const admitted = await io.lifecycle(async () => {
    // While an earlier pass makes or replaces the container, this one only narrows the config, as while Drive is held.
    const first = await gate.locked(() => gate.busy() ? pass(io, gate, 'held', false) : pass(io, gate, null, true));
    if (!first.job) return first;
    const { job } = first;
    try {
      if (job.kind === 'replace') await io.replace(job.fingerprint, job.folders);
      else await io.create(job.fingerprint, job.folders);
      await startDrive(io);
    } finally {
      job.done();
    }
    const settled = await gate.locked(() => pass(io, gate, null, false));
    return { outcome: job.kind === 'replace' ? 'replaced' as const : 'created' as const,
      problems: [...new Set([...first.problems, ...settled.problems])] };
  });
  if (admitted.admitted) return { outcome: admitted.value.outcome, problems: admitted.value.problems };
  const narrowed = await gate.locked(() => pass(io, gate, 'update-open', false));
  const problems = admitted.problem ? [`the platform lifecycle could not be taken: ${admitted.problem}`, ...narrowed.problems] : narrowed.problems;
  return { outcome: narrowed.outcome, problems };
}

/** Start Drive's container. It reads its config then, so no reload is owed for what was written before (and one is
 * for what is written from here on). One that did not start may run already, started by itself in the meantime, and
 * have read the config before: it is still owed what it was owed. */
async function startDrive(io: DriveKeeperIO): Promise<void> {
  const owed = await io.reloadOwed();
  await io.reloadDone();
  try {
    await io.start();
  } catch (error) {
    if (owed) await io.oweReload();
    throw error;
  }
}

async function pass(io: DriveKeeperIO, gate: DriveGate, forced: DriveReconcileOutcome | null, mayMake: boolean): Promise<PassResult> {
  const problems: string[] = [];
  // Someone taken off a folder keeps it until Drive has read the config that says so: a reload that failed is a problem
  // of this pass, and stays owed until one works.
  let unread: Error | null = null;
  const reload = async (): Promise<Error | null> => {
    unread = await io.reload().then(() => null, (error: Error) => error);
    if (!unread) await io.reloadDone();
    return unread;
  };
  const reportUnread = () => {
    if (unread) problems.push(`Drive has not read its changed settings yet, and is asked again at the next pass: ${unread.message}`);
  };
  const people = await io.people();
  // Before the box is set up (no one yet, or setup or a setup restore still running): nothing to make yet.
  if (people.length === 0 || !(await io.setUp())) return { outcome: 'not-set-up', problems };
  // While an update is open or something holds Drive, nothing is made, replaced or mounted; but someone removed or
  // disabled loses Drive at once all the same (only the config changes, and a running Drive reloads it).
  const waiting: DriveReconcileOutcome | null = forced ?? (await io.updateOpen() ? 'update-open' : await io.held() ? 'held' : null);
  const settings = await io.settings();
  const homes = await io.homes();
  const disks = await io.disks();
  const shared = await io.sharedFolders();
  // While an app is installed, updated, restored or removed its record may be away for a moment (a restore takes the old
  // install off first), so what the apps say of a shared folder is not the whole of it.
  const busy = await io.appsBusy?.() ?? false;
  const apps = await io.apps(text => { problems.push(text); });
  const appsSettled = !busy && !(await io.appsBusy?.());
  // When the household folders' record can't be read, Drive keeps the folders its config has. Without them it would
  // serve their spaces whole, also to people kept from a folder in one.
  const household = await io.household?.().catch(async (error: Error) => {
    problems.push(`the household folders could not be read: ${error.message}`);
    const last = await io.lastConfig?.().catch(() => null) ?? null;
    return householdWhenUnread(last, settings);
  }) ?? null;
  const lost = household === 'unknown' ? [] : lostFolders(household, settings);
  if (lost.length) problems.push(`the record of the household folders lacks ${lost.join(', ')}: shared folders it tells nothing of are served to nobody`);
  // Drive's pages are an addition: when they can't be brought up to date now (YouEye ID restarting in an update, a
  // slow answer), the rest goes on with the pages as Drive has them, so people signed in stay signed in and an upload
  // goes on; the next pass tries again. Only a box that can't carry them (null: no domain, an app holds the address)
  // takes them away.
  let webKnown = true;
  const web = await io.web().catch(async (error: Error) => {
    problems.push(`Drive's pages could not be set up: ${error.message}`);
    webKnown = false;
    return (await io.lastWeb?.().catch(() => null)) ?? null;
  });
  // Caddy's route follows the pages at every pass (an app that held drive.<domain> removed, one that takes it
  // installed), not only at start-up; left as it is when the pages could not be worked out, and while an update is open.
  const route = async () => {
    if (!webKnown || !io.webRoute) return;
    await io.webRoute(web).catch((error: Error) => { problems.push(`Drive's pages' address could not be routed: ${error.message}`); });
  };
  const languages = web ? await io.languages(people.filter(mayUseDrive)).catch(() => ({})) : {};
  // The apps that open files, but those the admin turned off.
  const opening = apps.filter(app => app.opens && settings.openWith[app.id] !== false);
  const handlers = opening.map(app => app.opens as DriveHandlerInput);
  const door = apps.some(app => app.files) && io.door ? await io.door().catch(() => null) : null;
  // The dashboard follows each config written: Drive's address in the widget and the app drawer, and who may read the
  // header through Drive. Left as it is when the pages could not be worked out (the dashboard keeps what it knows).
  const tell = async (config: DriveConfig) => {
    const key = config.web && !config.web.header_key ? await io.headerKey?.().catch(() => null) : null;
    const pages = dashboardPagesFor(config, key);
    if (!io.tellDashboard || !pages) return;
    await io.tellDashboard(pages)
      .catch((error: Error) => { problems.push(`the dashboard could not be told about Drive's pages: ${error.message}`); });
  };
  // Each person's Time Machine disk, by the limit it really has: a limit changed while an update is open, or a smaller
  // one the storage refused, takes nobody's backups away.
  const backupLimits = new Map<string, number>();
  // The volumes with older versions to show (the last round's; a pass without a round goes by the one before).
  // Right after the Control Panel started that is what Drive's config says, so an update never takes them from people.
  let places = io.versionPlaces?.()
    ?? (io.versions ? versionPlacesIn(await io.lastConfig?.().catch(() => null) ?? null) : new Set<string>());
  const configFor = (attached: Devices) => {
    const now = mounted(attached);
    const backups = new Map([...backupLimits].filter(([person]) => attached[backupDevice(person)]));
    // Where each Home's and space's older versions are under /drive/versions: only with the device there, and only
    // for a volume that has some (none on a pool that is not ZFS; a place turned off keeps its own until they expire).
    const has = (volume: { pool: string; name: string }) => places.has(`${volume.pool}/${volume.name}`);
    const versions = now.versions ? {
      homes: Object.fromEntries(homes.filter(has).map(home => [home.person, `${home.pool}/${home.name}`])),
      shared: Object.fromEntries(shared.filter(folder => has(folder) && deviceOf(attached, `shared-${folder.group}`, folder)).map(folder => [folder.group, `${folder.pool}/${folder.name}`])),
    } : undefined;
    return buildDriveConfig({ people, homes, backups, mountedHomes: now.homes, mountedShared: now.shared, folders: shared, settings, apps, household, web, languages, door,
      versions, handlers });
  };
  const foldersFor = async (mayChange: boolean, versions: boolean): Promise<Devices> => {
    const folders = wantedFolders(people, homes, shared, versions);
    if (!settings.time_machine.enabled) return folders;
    for (const home of homes) {
      if (!folders[homeDevice(home.person)]) continue;
      let disk = disks.find(entry => entry.person === home.person);
      if (disk?.available === false) continue;
      if (mayChange) {
        disk = await io.ensureDisk(home, settings.time_machine.limit_bytes, disk).catch((error: Error) => {
          problems.push(`the Time Machine disk of ${home.username}: ${error.message}`);
          return disk;
        });
      }
      if (!disk) continue;
      backupLimits.set(home.person, disk.limit ?? settings.time_machine.limit_bytes);
      folders[backupDevice(home.person)] = { type: 'disk', pool: disk.pool, source: disk.name, path: `/drive/timemachine/${home.person}` };
    }
    return folders;
  };
  if (waiting) {
    const instance = await io.instance();
    if (instance) {
      const current = instance.devices ?? {};
      const wanted = await foldersFor(false, VERSIONS_DEVICE in current);
      const kept: Devices = {};
      for (const [name, device] of Object.entries(wanted)) {
        if (same(current[name], device)) kept[name] = device;
      }
      const narrowed = configFor(kept);
      // The config follows the people as they are now, over the folders Drive has mounted already.
      if ((await io.writeConfig(narrowed) || await io.reloadOwed()) && instance.status === 'Running') await reload();
      reportUnread();
      // The dashboard too: someone removed loses Drive's header and its place in the app drawer at once.
      if (webKnown) await tell(narrowed);
    }
    return { outcome: waiting, problems };
  }
  // Out to the apps whose own files Drive shows and in from the office apps (and no longer for one removed or turned
  // off), before Drive is made or reloaded.
  if (io.acl) {
    const offices = opening.filter(app => app.opens?.wopi);
    const targets = apps.flatMap(app => app.target && (app.files?.people.length || offices.includes(app)) ? [app.target] : []);
    const doors = offices.map(({ id, opens }) => ({ app: id, gateway: opens!.wopi!.gateway, clients: opens!.wopi!.clients }));
    await io.acl(targets, doors).catch((error: Error) => { problems.push(`Drive's network rules could not be written: ${error.message}`); });
  }
  const aside = await io.homesAside();
  const takenUids = () => [...homes, ...disks, ...aside.filter(home => home.uid !== null).map(home => ({ uid: home.uid as number }))];
  // A person whose Home was deleted but whose Time Machine disk was kept has their uid again: what is on it is theirs.
  const uidFor = (person: string) => {
    const kept = disks.find(disk => disk.person === person)?.uid;
    return kept !== undefined && !homes.some(home => home.uid === kept) && !aside.some(home => home.uid === kept) ? kept : nextHomeUid(takenUids());
  };
  for (const person of people.filter(mayUseDrive)) {
    if (homes.some(home => home.person === person.id)) continue;
    if (aside.some(home => home.person === person.id)) {
      // Spine holds this person's Home under another name (a restore not finished): it puts it back, so none is made.
      problems.push(`the Home of ${person.username} is set aside by a restore; it is put back before Drive mounts it`);
      continue;
    }
    try {
      homes.push(await io.createHome(person, uidFor(person.id), settings.defaultHomeLimitBytes));
    } catch (error) {
      problems.push(`the Home of ${person.username} could not be made: ${(error as Error).message}`);
    }
  }
  const instance = await io.instance();
  const mountable = io.versionsMountable?.() ?? VERSIONS_DEVICE in (instance?.devices ?? {});
  let folders = await foldersFor(true, mountable);

  const fingerprint = await io.imageFingerprint();
  let make = !instance || instance.config?.['volatile.base_image'] !== fingerprint;
  if (make && instance) {
    // The replacement deletes the container first, and Incus says only later that an image has left its store. So a
    // Drive that works goes on with the image it has until the new one is there.
    const missing = await io.imageStored(fingerprint).then(
      stored => stored ? null : "the Control Panel's image is not in the image store",
      (error: Error) => error.message);
    if (missing) {
      make = false;
      problems.push(`youeye-drive keeps its earlier image: ${missing}`);
    }
  }
  if (!instance || make) {
    if (!mayMake) {
      problems.push('youeye-drive is made again at the next pass');
      return { outcome: 'kept', problems };
    }
    await io.writeConfig(configFor(folders));
    let done!: () => void;
    const work = new Promise<void>(resolve => { done = resolve; });
    gate.working(work);
    // The marked Homes go in the pass after the container's work (deleteMarkedHomes), not before it.
    return { outcome: 'kept', problems, job: { kind: instance ? 'replace' : 'create', fingerprint, folders, done } };
  }
  const running = instance.status === 'Running';
  // First Drive stops serving what goes (people's connections end), then the folders change, then it serves what came.
  const current = instance.devices ?? {};
  const narrow = async () => {
    const kept: Devices = {};
    for (const [name, device] of Object.entries(folders)) {
      if (same(current[name], device)) kept[name] = device;
    }
    // A Time Machine disk is taken away only once Drive no longer serves it: a Mac may be writing to it.
    const leaving = Object.keys(current).filter(name => name.startsWith(BACKUP_DEVICE) && !kept[name]);
    if ((await io.writeConfig(configFor(kept)) || leaving.length || await io.reloadOwed()) && running) {
      const error = await reload();
      if (!error || !leaving.length) return;
      for (const name of leaving) folders[name] = current[name];
      problems.push(`Time Machine disks are taken away at the next pass: ${error.message}`);
    }
  };
  await narrow();
  // Older versions: made, deleted early by the guard, and mounted by Spine for the folders Drive mounts. Drive gets
  // Spine's folder as a device once Spine mounts them (a Spine before it has no such route). After the narrowing, so
  // access taken away never waits for a snapshot.
  if (io.versions) {
    const round = await io.versions(versionsVolumes(people, homes, shared, settings, folders, household, appsSettled ? apps : 'unknown'))
      .catch((error: Error) => ({ mountable: null, versions: null, unread: [], problems: [`older versions: ${error.message}`] }));
    problems.push(...round.problems);
    if (round.versions) {
      places = versionPlacesOf(round.versions, round.unread, places);
      io.rememberVersionPlaces?.(places);
    }
    if (round.mountable !== null && round.mountable !== mountable) {
      // (The Time Machine disks as they are by now, one that has to wait for the next pass among them.)
      const backups = Object.entries(folders).filter(([name]) => name.startsWith(BACKUP_DEVICE));
      folders = { ...wantedFolders(people, homes, shared, round.mountable), ...Object.fromEntries(backups) };
      await narrow();
    }
  }
  await io.setDevices(await io.baseDevices(current, text => { problems.push(text); }), folders);
  const settled = configFor(folders);
  const changed = await io.writeConfig(settled);
  if (running) {
    // Drive leaves out a Time Machine disk it could not prepare: it is asked again.
    const backed = settled.people.filter(person => person.time_machine_limit).map(person => person.id);
    const unserved = backed.length > 0 && await io.status().then(status => status.time_machine_people
      ? backed.some(id => !status.time_machine_people!.includes(id)) : !status.time_machine, () => false);
    if (changed || unserved || await io.reloadOwed()) await reload();
    reportUnread();
  }
  if (!running) await startDrive(io);
  await route();
  if (webKnown) await tell(settled);
  await deleteMarkedHomes(io, people, homes, problems);
  await deleteMarkedDisks(io, people, disks, problems);
  return { outcome: 'kept', problems };
}

/** The volumes a round found Drive versions on; one it could not read is as it was before (`before`). */
export function versionPlacesOf(versions: Record<string, unknown[]>, unread: readonly string[] = [], before: ReadonlySet<string> = new Set()): Set<string> {
  return new Set([...Object.entries(versions).filter(([, found]) => found.length > 0).map(([key]) => key), ...unread.filter(key => before.has(key))]);
}

/** The volumes Drive's config says have versions. */
function versionPlacesIn(config: Partial<Pick<DriveConfig, 'people' | 'shared'>> | null): Set<string> {
  return new Set([...(config?.people ?? []), ...(config?.shared ?? [])].flatMap(entry => entry.versions ? [entry.versions] : []));
}

/** A Home whose person is gone for good, marked in the removal dialog, goes now (it is not mounted any more). */
async function deleteMarkedHomes(io: DriveKeeperIO, people: DrivePerson[], homes: HomeVolume[], problems: string[]): Promise<void> {
  const known = new Set(people.map(person => person.id));
  for (const home of homes) {
    if (known.has(home.person) || !home.deleteWithPerson || home.available === false) continue;
    try {
      await io.deleteHome(home.person);
      console.log(`[drive] the Home of ${home.username || 'a removed person'} was deleted with them`);
    } catch (error) {
      problems.push(`the Home of ${home.username || home.person} could not be deleted: ${(error as Error).message}`);
    }
  }
}

/** The Time Machine disk of a person whose removal is final goes with them: marked at the removal, so people missing
 * after a restore of older settings keep theirs (an admin deletes it in Settings). */
async function deleteMarkedDisks(io: DriveKeeperIO, people: DrivePerson[], disks: BackupDisk[], problems: string[]): Promise<void> {
  const known = new Set(people.map(person => person.id));
  for (const disk of disks) {
    if (known.has(disk.person) || !disk.deleteWithPerson || disk.available === false) continue;
    try {
      await io.deleteDisk(disk);
      console.log(`[drive] the Time Machine backups of ${disk.username || 'a removed person'} were deleted with them`);
    } catch (error) {
      problems.push(`the Time Machine backups of ${disk.username || disk.person} could not be deleted: ${(error as Error).message}`);
    }
  }
}

/** Whether Drive has yet to read the config written last. */
export async function driveReloadOwed(mark = DRIVE_RELOAD_OWED_FILE): Promise<boolean> {
  return access(mark).then(() => true, () => false);
}

export async function driveReloadDone(mark = DRIVE_RELOAD_OWED_FILE): Promise<void> {
  await rm(mark, { force: true });
}

export async function oweDriveReload(mark = DRIVE_RELOAD_OWED_FILE): Promise<void> {
  await mkdir(dirname(mark), { recursive: true, mode: 0o700 });
  await writePrivateFile(mark, '');
}

/** Write Drive's config.json when it changed (and make the token on first use). A reload is owed from before the write
 * until `driveReloadDone`, so nothing that stops the Control Panel in between leaves Drive with the config before. */
export async function writeDriveConfig(config: DriveConfig, dir = DRIVE_STATE_DIR, mark = DRIVE_RELOAD_OWED_FILE): Promise<boolean> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await driveToken(dir);
  const file = join(dir, DRIVE_CONFIG_FILE);
  const text = `${JSON.stringify(config, null, 2)}\n`;
  const before = await readPrivateFile(file).catch(() => null);
  if (before === text) {
    rememberDriveConfig(config);
    return false;
  }
  await oweDriveReload(mark);
  await writePrivateFile(file, text);
  rememberDriveConfig(config);
  return true;
}

const defaultIO: DriveKeeperIO = {
  status: driveStatus,
  async announce(smb, backup) {
    const { spineClient } = await import('@/lib/spine/client');
    await spineClient.announceDrive(smb, backup);
  },
  disks: listBackupDisks,
  ensureDisk: ensureBackupDisk,
  deleteDisk: deleteBackupDisk,
  async people() {
    const { listIdentityUsers } = await import('@/lib/identity/store');
    return listIdentityUsers();
  },
  async setUp() {
    try {
      const { spineClient } = await import('@/lib/spine/client');
      return (await spineClient.getConfig()).setup_completed === true;
    } catch {
      return false;
    }
  },
  settings: () => readDriveSettings(),
  homes: () => listHomes(),
  homesAside: () => listHomesAside(),
  createHome,
  deleteHome,
  async sharedFolders() {
    const { listSharedFolderVolumes } = await import('@/lib/market/storage');
    return (await listSharedFolderVolumes({ sizes: false })).map(({ group, pool, name, available }) => ({ group, pool, name, ...(available === false ? { available } : {}) }));
  },
  async apps(problem) {
    const [{ listInstalledApps }, { readInstalledAppManifest }, { readDashboardAppRegistration }, { wholeSpacesOf }] = await Promise.all([
      import('@/lib/market/metadata'), import('@/lib/market/frozen-manifest'), import('@/lib/market/app-icon'),
      import('@/lib/market/household-folders')]);
    return installedDriveApps({
      async installed() {
        const installed = await listInstalledApps();
        officePlaces.keep(new Set(installed.map(app => app.appId)));
        return installed;
      },
      manifest: readInstalledAppManifest,
      registration: readDashboardAppRegistration,
      icon: driveAppIcon,
      whole: app => wholeSpacesOf(app.storageVolumes),
      admitted: admittedNow,
      target: driveAppTarget,
      lastTarget: async appId => (await (await import('./container')).allowedAppTargets()).find(target => target.app === appId),
      wopi: wopiPlace,
      last: async () => await defaultIO.lastConfig!(),
    }, keeperState().admitted, problem);
  },
  async appsBusy() {
    return (await import('@/lib/market/update-admission')).anyAppHeld();
  },
  async household() {
    return (await import('@/lib/market/household-folders')).readHouseholdRecord();
  },
  async acl(targets, doors) {
    await (await import('./container')).ensureDriveAcl(targets, doors);
  },
  async door() {
    const { getSystemStaticIP } = await import('@/lib/incus/static-ips');
    const address = await getSystemStaticIP('youeye-control');
    return address ? `http://${address}:${DRIVE_DOOR_PORT}` : null;
  },
  async web() {
    return (await import('./web')).ensureDriveWeb();
  },
  async lastConfig() {
    const config = JSON.parse(await readPrivateFile(join(DRIVE_STATE_DIR, DRIVE_CONFIG_FILE))) as Partial<DriveConfig> | null;
    return config && Array.isArray(config.shared) ? { shared: config.shared, household: config.household, ...(Array.isArray(config.people) ? { people: config.people } : {}),
      ...(Array.isArray(config.apps) ? { apps: config.apps } : {}), ...(Array.isArray(config.handlers) ? { handlers: config.handlers } : {}) } : null;
  },
  async lastWeb() {
    const text = await readPrivateFile(join(DRIVE_STATE_DIR, DRIVE_CONFIG_FILE)).catch(() => null);
    if (!text) return null;
    const web = (JSON.parse(text) as { web?: DriveWebConfig | null }).web;
    return web && typeof web === 'object' ? web : null;
  },
  async webRoute(web) {
    const caddy = await import('@/lib/caddy/client');
    if (web) {
      const dial = await caddy.driveWebAddressDial();
      if (dial) await caddy.syncDriveWebRoute(web.domain, dial);
      return;
    }
    // Taking the route away needs no domain (it goes by its id).
    await caddy.syncDriveWebRoute('', null);
  },
  async headerKey() {
    return (await import('./web')).driveHeaderKey();
  },
  async tellDashboard(pages) {
    const { pushDrivePagesToUI } = await import('./dashboard');
    await pushDrivePagesToUI(pages);
  },
  async languages(people) {
    const { getUserLanguage } = await import('@/i18n/user-language');
    const entries = await Promise.all(people.map(async person => [person.id, await getUserLanguage(person.id)] as const));
    return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => typeof entry[1] === 'string'));
  },
  async updateOpen() {
    try {
      const { spineClient } = await import('@/lib/spine/client');
      const transaction = (await spineClient.getCoreUpdateStatus()).transaction;
      return Boolean(transaction && !transaction.complete);
    } catch {
      return true;
    }
  },
  async held() {
    const { isContainerMaintenanceActive } = await import('@/lib/maintenance/container-maintenance');
    return isContainerMaintenanceActive(DRIVE_CONTAINER);
  },
  async imageFingerprint() {
    return (await import('./container')).controlImageFingerprint();
  },
  async imageStored(fingerprint) {
    return (await import('@/lib/incus/snapshot')).imageInStore(fingerprint);
  },
  async instance() {
    return (await import('./container')).readDriveInstance();
  },
  async baseDevices(current, problem) {
    return (await import('./container')).driveBaseDevices(current, problem);
  },
  async create(fingerprint, folders) {
    await (await import('./container')).createDrive(fingerprint, folders);
  },
  async replace(fingerprint, folders) {
    const container = await import('./container');
    const hwaddr = (await container.readDriveInstance())?.config?.['volatile.eth0.hwaddr'];
    await container.deleteDrive();
    await container.createDrive(fingerprint, folders, hwaddr);
  },
  async setDevices(base, folders) {
    return setDevicesWith(await import('./container'), base, folders);
  },
  async start() {
    await (await import('./container')).startDrive();
  },
  async versions(volumes) {
    const result = await versionsRound(liveVersionsIO, volumes);
    const state = keeperState();
    if (result.mountable !== null) state.versionsMountable = result.mountable;
    return result;
  },
  versionsMountable: () => keeperState().versionsMountable ?? null,
  versionPlaces: () => keeperState().versionPlaces ?? null,
  rememberVersionPlaces: places => { keeperState().versionPlaces = places; },
  async writeConfig(config) {
    await ensureDriveDoorToken();
    return writeDriveConfig(config);
  },
  async reload() { await reloadDrive(); },
  reloadOwed: () => driveReloadOwed(),
  reloadDone: () => driveReloadDone(),
  oweReload: () => oweDriveReload(),
  async lifecycle(work) {
    const { withPlatformLifecycle } = await import('@/lib/market/update-admission');
    let entered = false;
    try {
      const value = await withPlatformLifecycle(() => { entered = true; return work(); });
      return { admitted: true as const, value };
    } catch (error) {
      if (entered) throw error;
      const problem = lifecycleRefusalProblem(error);
      return problem ? { admitted: false as const, problem } : { admitted: false as const };
    }
  },
};

/** Kept between passes. */
const officePlaces = new OfficePlaces();

/** How Drive and an office app reach each other on the app's own network. */
async function wopiPlace(appId: string, discovery: string, target: DriveAppTarget | undefined,
  known: DriveHandlerInput['wopi']): Promise<DriveHandlerInput['wopi']> {
  const network = await import('@/lib/incus/app-network').then(({ recordedAppNetwork }) => recordedAppNetwork(appId)).then(lease => lease ?? null, (error: Error) => {
    console.warn(`[drive] ${appId}: its network could not be read: ${error.message}`);
    return undefined;
  });
  return officePlaces.place(appId, discovery, network, target, known);
}

/**
 * Why the platform lifecycle was refused before a pass, when it was not an update's doing: null while an update owns,
 * is taking or waits for the platform, or the lifecycle is busy (wait for it); otherwise the error's message (an
 * unreadable, insecure or invalid reservation, an independent copy owning the platform, a broken lock), so a box
 * where Drive is never made says why.
 */
export function lifecycleRefusalProblem(error: unknown): string | null {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if ((current as { refusal?: unknown }).refusal === 'platform_update') return null;
    current = (current as { cause?: unknown }).cause;
  }
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'AppLifecycleBusyError' || name === 'AppUpdateExecutorLockBusyError' || message === 'App update executor lock is busy') return null;
  if (message.startsWith('A System update owns the platform lifecycle')) return null;
  return message;
}

const KEEPER = Symbol.for('youeye.drive-keeper');
interface KeeperState {
  tail: Promise<unknown>;
  timer: ReturnType<typeof setTimeout> | null;
  requested: ReturnType<typeof setTimeout> | null;
  started: boolean;
  lastProblems: string;
  /** Set while a pass makes or replaces youeye-drive and starts it (after Drive's lock was let go). */
  containerWork: Promise<void> | null;
  /** Spine mounted Drive's older versions at the last round. */
  versionsMountable?: boolean;
  /** The volumes that had Drive versions at the last round. */
  versionPlaces?: Set<string>;
  /** Whom each app admitted when YouEye ID last said. */
  admitted: Map<string, string[]>;
}

function keeperState(): KeeperState {
  const holder = globalThis as unknown as Record<symbol, KeeperState | undefined>;
  holder[KEEPER] ??= { tail: Promise.resolve(), timer: null, requested: null, started: false, lastProblems: '', containerWork: null, admitted: new Map() };
  holder[KEEPER]!.containerWork ??= null;
  holder[KEEPER]!.admitted ??= new Map();
  return holder[KEEPER]!;
}

/** Runs `work` while no Drive pass or other Drive change runs (one at a time, in order). */
export function withDriveLock<T>(work: () => Promise<T>): Promise<T> {
  const state = keeperState();
  const run = state.tail.then(work, work);
  state.tail = run.catch(() => undefined);
  return run;
}

/** youeye-drive is being made or replaced by the keeper: a change that needs the container must wait for it. */
export class DriveBusyError extends Error {
  constructor() { super('Drive is being updated; try again in a few minutes'); this.name = 'DriveBusyError'; }
}

/**
 * Runs `work` under Drive's lock once no container work of the keeper is under way (it waits for one, outside the
 * lock): for changes that stop, start or change youeye-drive. Whatever holds Drive (a maintenance lease) before it
 * calls this keeps later passes from starting new work.
 */
export async function withDriveSettled<T>(work: () => Promise<T>): Promise<T> {
  const state = keeperState();
  for (;;) {
    if (state.containerWork) {
      await state.containerWork;
      continue;
    }
    const answer = await withDriveLock(async () => state.containerWork ? null : { value: await work() });
    if (answer) return answer.value;
  }
}

/** Runs `work` under Drive's lock; throws DriveBusyError at once while the keeper makes or replaces the container. */
export function withDriveIdle<T>(work: () => Promise<T>): Promise<T> {
  const state = keeperState();
  return withDriveLock(async () => {
    if (state.containerWork) throw new DriveBusyError();
    return work();
  });
}

/**
 * Hold youeye-drive from its keeper (a backup or restore of folders it mounts) until the returned release. Taken under
 * Drive's lock once no pass is running and no container work is under way, so none starts after; the lock itself is
 * not kept, so people's changes don't wait for a long copy (the keeper only narrows the config while Drive is held).
 */
export async function holdDrive(): Promise<() => void> {
  const { holdContainersForOperation } = await import('@/lib/maintenance/container-maintenance');
  return withDriveSettled(async () => holdContainersForOperation([DRIVE_CONTAINER]));
}

const driveGate: DriveGate = {
  locked: work => withDriveLock(work),
  busy: () => keeperState().containerWork !== null,
  working(work) {
    const state = keeperState();
    state.containerWork = work;
    void work.finally(() => { if (state.containerWork === work) state.containerWork = null; });
  },
};

/** One pass now (its locked parts after whatever Drive change runs). */
export async function reconcileDrive(io: DriveKeeperIO = defaultIO): Promise<DriveReconcileResult> {
  const result = await reconcileDriveWith(io, driveGate);
  reportProblems(result.problems.join('; '));
  return result;
}

/** Logs what went wrong in a pass once, not at every pass while it stays the same. */
function reportProblems(problems: string): void {
  const state = keeperState();
  if (problems && problems !== state.lastProblems) console.warn(`[drive] ${problems}`);
  state.lastProblems = problems;
}

const PASS_EVERY_MS = 5 * 60_000;
const SOON_MS = 60_000;

function schedule(delayMs: number): void {
  const state = keeperState();
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    void reconcileDrive().then(result => {
      // While an update is open, or after a failure, look again sooner.
      schedule(result.outcome === 'update-open' || result.outcome === 'held' || result.problems.length ? SOON_MS : PASS_EVERY_MS);
    }, error => {
      reportProblems((error as Error).message);
      schedule(SOON_MS);
    });
  }, delayMs);
  state.timer.unref?.();
}

/** Start the keeper (at Control Panel start): a first pass soon, then every few minutes. */
export function startDriveKeeper(firstMs = 20_000): void {
  const state = keeperState();
  if (state.started) return;
  state.started = true;
  schedule(firstMs);
}

/** A change of people, Homes or shared folders: a pass in a moment (several changes together make one pass). */
export function requestDriveReconcile(): void {
  const state = keeperState();
  if (!state.started) return;
  if (state.requested) clearTimeout(state.requested);
  state.requested = setTimeout(() => {
    state.requested = null;
    schedule(0);
  }, 2_000);
  state.requested.unref?.();
}

/**
 * An app's icon as Drive's pages show it: an image (a Lucide name becomes its SVG, as the dashboard draws it), so the
 * pages carry no icon set of their own. A name Lucide doesn't have is passed on as it is (the pages draw a folder).
 */
export async function driveAppIcon(icon: string): Promise<string> {
  if (icon.startsWith('data:') || icon.startsWith('https:')) return icon;
  const { installedAppIconImage } = await import('@/lib/market/installed-app-icon');
  const image = installedAppIconImage(icon);
  if (!image) return icon;
  return `data:${image.contentType};base64,${Buffer.from(image.bytes).toString('base64')}`;
}
