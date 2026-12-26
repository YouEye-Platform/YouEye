import { DRIVE_CONFIG_SCHEMA, PERSON_UID_MAX, PERSON_UID_MIN } from './constants';
import type { HomeVolume } from './homes';
import type { DriveFolderMembers, DriveSettings } from './settings';
import type { FolderAccess, FolderNames } from '../market/household-dictionary';
import type { RecordedFolder, RecordedSpace } from '../market/household-folders';
import { sanitizeDriveHandlers, type DriveHandler, type DriveHandlerInput } from './handlers';

/** Drive's config.json (api/internal/drive Config): fields are only ever added. */
export interface DriveConfig {
  schema: typeof DRIVE_CONFIG_SCHEMA;
  people: Array<{ id: string; username: string; name?: string; uid: number; home: boolean; time_machine_limit?: number;
    /** The language Drive's pages speak to them; the box's when none. */
    language?: string;
    /** A box admin: the pages offer the way to Settings → Drive (no access to anyone's files). */
    admin?: boolean;
    /** The storage location their Home is on, and false while that isn't connected (Drive says so, never an empty Home). */
    home_pool?: string;
    home_available?: boolean;
    /** Their Home's older versions: `<pool>/<volume>` under /drive/versions (none: no versions to show). */
    versions?: string }>;
  /** `names` and `private`: a space of the household folders (absent for a plain shared folder). */
  shared: Array<{ group: string; name?: string; members: string[]; pool?: string; available?: boolean;
    names?: FolderNames; private?: true;
    /** The space's older versions: `<pool>/<volume>` under /drive/versions. */
    versions?: string }>;
  /** The household folders (Movies, Music, …) inside those spaces, one a kind. */
  household?: DriveHouseholdFolder[];
  apps?: Array<DriveApp>;
  /** People who can't use Drive now but may come back: their device passwords are kept. */
  keep?: string[];
  /** Drive's own pages; none: the pages are off (no domain, or YouEye ID not set up yet). */
  web?: DriveWebConfig;
  /** The Control Panel's door (`http://<address>:<port>`, lib/drive/door.ts); only when an app has files in Drive, or is
   * an office app. */
  door?: string;
  /** The apps that open files (manifest `opens:`), each with the people who may open it (lib/drive/handlers.ts). */
  handlers?: DriveHandler[];
}

/**
 * An app's own files, read in the app with each person's own key (manifest `drive:`, docs/app-manifest.md "Files in
 * Drive"): Drive asks the Control Panel's door for the person's key and the app's declaration when someone opens it.
 */
export interface DriveAppFiles {
  /** The folder's name in Drive. */
  name: string;
  kind: 'webdav' | 'tree';
  view: 'files' | 'photos' | 'documents';
  /** Whether anything in it can be changed from Drive (WebDAV with write, or a folder that takes uploads or deletes). */
  write: boolean;
  /** Whether a new file can be put somewhere in it (a tree may take deletes only). */
  upload: boolean;
  /** The people who may open the app now (its admission), among those in the config. */
  people: string[];
}

/** A household folder as Drive knows it (docs/market.md "Household folders"). */
export interface DriveHouseholdFolder {
  /** Its kind (`movies`). */
  id: string;
  names: FolderNames;
  /** A Lucide icon name. */
  icon: string;
  /** The space it is in (a `shared` group), and its place there, or its parts' places. */
  space: string;
  at?: string;
  parts?: Array<{ id: string; names: FolderNames; at: string }>;
  /** People's access to it by default. */
  access: 'read' | 'edit';
  /** Files come and go (downloads). */
  working?: true;
  /** The installed apps that use it: read-only, writing, or their space whole. */
  usedBy: Array<{ app: string; name: string; access: FolderAccess }>;
  state: 'in-use' | 'unused';
  /** Who sees it, and whether they may change what is in it (an admin always may). */
  members?: string[];
  level?: 'view' | 'edit';
}

/** An installed app as the keeper reads it: also the household folders it uses, and the shared folders it mounts whole. */
export interface DriveAppUse extends DriveApp {
  household?: Array<{ kind: string; access: FolderAccess }>;
  whole?: string[];
}

/** An app that uses shared folders, or has its own files in Drive, shown under Apps on Drive's pages. */
export interface DriveApp {
  id: string;
  name: string;
  /** The shared folders it uses (may be none when it has files of its own). */
  folders: string[];
  files?: DriveAppFiles;
  /** Its icon on the dashboard, and its own address (both https). */
  icon?: string;
  /** Its picture for dark mode, or `tile`: the light one on a light tile. */
  icon_dark?: string;
  url?: string;
}

/** What Drive's pages need (api/internal/drive WebConfig). The client secret is a file beside the config. */
export interface DriveWebConfig {
  origin: string;
  domain: string;
  dashboard: string;
  site_name?: string;
  identity_url: string;
  identity_internal_url: string;
  client_id: string;
  language?: string;
  /** Where Drive's server reaches the dashboard on the box's network (`http://<address>:3000`), and the key it shows
   * there to read a person's header (the dashboard holds only its SHA-256). */
  dashboard_internal_url?: string;
  header_key?: string;
}

export interface DrivePerson {
  id: string;
  username: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  is_active: boolean;
  is_admin?: boolean;
  removed_at?: string | null;
}

const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,54}$/;
const USERNAME = /^[a-z][a-z0-9._-]{2,31}$/;
const GROUP = /^[a-z0-9][a-z0-9-]{0,52}$/;
/** A language Drive takes (api/internal/drive languagePattern). */
const LANGUAGE = /^[a-z]{2}(-[A-Za-z0-9]{2,8})?$/;

const ICON_NAME = /^[a-z0-9-]{1,60}$/;
const ICON_DATA = /^data:image\/(png|svg\+xml|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
/** The longest picture Drive takes as an icon (api/internal/drive MaxIconData). */
export const DRIVE_ICON_DATA_MAX = 128 * 1024;

/** An icon Drive takes: an icon name, a picture (data: URL, not too large) or an https address. */
export function driveIcon(value: string | undefined): value is string {
  if (!value) return false;
  if (ICON_NAME.test(value)) return true;
  if (value.startsWith('data:')) return value.length <= DRIVE_ICON_DATA_MAX && ICON_DATA.test(value);
  return httpsAddress(value);
}

/**
 * An app's icon and its picture for dark mode as Drive takes them. A dark picture Drive can't take becomes `tile`, so a
 * dark logo never disappears there; a symbol's tile looks the same in both.
 */
export function driveIcons({ icon, icon_dark: dark }: { icon?: string; icon_dark?: string }): { icon?: string; icon_dark?: string } {
  if (!driveIcon(icon)) return {};
  if (!dark || ICON_NAME.test(icon)) return { icon };
  return { icon, icon_dark: driveIcon(dark) && !ICON_NAME.test(dark) ? dark : 'tile' };
}

/** An https address Drive takes for an app's page. */
export function httpsAddress(value: string | undefined): value is string {
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** A name Drive accepts: no control characters, at most `max` characters. */
export function printableName(value: string | undefined, max: number): string {
  // A lone surrogate would reach Drive as U+FFFD, which it refuses: made well-formed first, then dropped with it.
  const text = [...(value ?? '').toWellFormed().replace(/[\u0000-\u001f\u007f\ufffd]/g, ' ').replace(/\s+/g, ' ').trim()];
  return text.slice(0, max).join('').trim();
}

/** A place of older versions Drive takes (api/internal/drive versionsPattern): `<pool>/ye-home-…` or `<pool>/ye-shared-…`. */
const VERSIONS_PLACE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}\/ye-(home|shared)-[a-z0-9][a-z0-9-]{0,54}$/;
function versionsPlace(value: string | undefined): value is string {
  return !!value && VERSIONS_PLACE.test(value);
}

/**
 * An app's folder's name as Drive takes it (api/internal/drive validName): one path part, never hidden. An app's own
 * name may be anything ("Photos/Videos", ".notes"); a name Drive refused would refuse the whole config, and with it
 * every change of people and folders on the box. '' when nothing of it is left.
 */
export function driveFolderName(value: string | undefined): string {
  let name = printableName((value ?? '').replace(/[/\\]/g, '-'), 64).replace(/^[.\s]+/, '');
  // 64 characters can be more bytes than a file name may have.
  while (Buffer.byteLength(name) > 255) name = [...name].slice(0, -1).join('');
  return name.trim();
}

/**
 * A household folder's names as Drive takes them (api/internal/drive folderName). A market's dictionary was checked
 * when the folder was recorded; a name Drive still refused would refuse the whole config, so it is made one it takes.
 */
function householdNames(names: FolderNames, id: string): FolderNames {
  return Object.fromEntries(Object.entries(names).map(([language, name]) =>
    [language, driveFolderName(name.replace(/[:*?"<>|]/g, '-')).replace(/[.\s]+$/, '') || id])) as FolderNames;
}

const DRIVE_FILE_KINDS = new Set<string>(['webdav', 'tree']);
const DRIVE_FILE_VIEWS = new Set<string>(['files', 'photos', 'documents']);

/** Whether a person may use Drive now: enabled, and not removed. */
export function mayUseDrive(person: DrivePerson): boolean {
  return person.is_active && !person.removed_at;
}

const ACCESS_RANK: Record<FolderAccess, number> = { read: 0, write: 1, whole: 2 };

/** The box's household folders for Drive: every recorded one, also when no installed app uses it any more. */
export function driveHousehold(record: Pick<DriveHouseholdRecord, 'folders'>, apps: readonly DriveAppUse[]): DriveHouseholdFolder[] {
  return Object.entries(record.folders).sort(([a], [b]) => a.localeCompare(b)).map(([kind, folder]) => {
    const usedBy: DriveHouseholdFolder['usedBy'] = [];
    for (const app of [...apps].sort((a, b) => a.id.localeCompare(b.id))) {
      const uses = (app.household ?? []).filter(use => use.kind === kind).map(use => use.access);
      if (app.whole?.includes(folder.space)) uses.push('whole');
      const access = uses.sort((a, b) => ACCESS_RANK[b] - ACCESS_RANK[a])[0];
      if (access) usedBy.push({ app: app.id, name: printableName(app.name, 64) || app.id, access });
    }
    return {
      id: kind, names: householdNames(folder.names, kind), icon: ICON_NAME.test(folder.icon) ? folder.icon : 'folder', space: folder.space,
      ...(folder.parts ? { parts: folder.parts.map(({ id, names, at }) => ({ id, names: householdNames(names, id), at })) } : { at: folder.at }),
      access: folder.people ?? 'edit', ...(folder.working ? { working: true as const } : {}),
      usedBy, state: usedBy.length ? 'in-use' as const : 'unused' as const,
    };
  });
}

/**
 * Who sees a Library folder and whether they may change it, as it is in force. With no setting of its own a folder is
 * its space's people's: an admin who kept a space to some people before folders had settings keeps each folder in it to
 * them too. Its level is then its kind's.
 */
export function driveFolderRule(folder: Pick<DriveHouseholdFolder, 'id' | 'space' | 'access'>,
  settings: Pick<DriveSettings, 'shared'> & Partial<Pick<DriveSettings, 'folders'>>): { members: DriveFolderMembers; level: 'view' | 'edit' } {
  const setting = settings.folders?.[folder.id];
  return {
    members: setting?.members ?? settings.shared[folder.space]?.members ?? 'everyone',
    level: setting?.level ?? (folder.access === 'read' ? 'view' : 'edit'),
  };
}

/** The household folders' record as Drive's last config tells it, for a pass that can't read the record. */
export function householdFromConfig(config: Pick<DriveConfig, 'shared' | 'household'> | null): DriveHouseholdRecord | null {
  if (!config?.household?.length) return null;
  return {
    spaces: Object.fromEntries(config.shared.flatMap(({ group, names, private: only }) =>
      names ? [[group, { names, ...(only ? { private: only } : {}) }]] : [])),
    folders: Object.fromEntries(config.household.map(({ id, space, at, parts, names, icon, access, working }) =>
      [id, { space, ...(parts ? { parts } : { at }), names, icon, people: access, ...(working ? { working } : {}) }])),
  };
}

/**
 * What stands in for the record while it can't be read: the folders Drive's config has (`last`). A config with none says
 * there are none only when the admin set nothing for one either; else nobody can say.
 */
export function householdWhenUnread(last: Pick<DriveConfig, 'shared' | 'household'> | null, settings: Pick<DriveSettings, 'folders'>):
  DriveHouseholdRecord | 'unknown' | null {
  return householdFromConfig(last) ?? (last && !Object.keys(settings.folders).length ? null : 'unknown');
}

/** What Drive reads of the household folders' record (when a folder was first seen, and by which app, is not Drive's). */
export interface DriveHouseholdRecord {
  spaces: Record<string, Omit<RecordedSpace, 'firstSeen'>>;
  folders: Record<string, Omit<RecordedFolder, 'firstSeen' | 'firstApp'>>;
}

/**
 * The folders an admin set something for that the record doesn't have. What takes a folder out of the record (its space
 * deleted, an install undone) takes its settings too, so the record is not the whole one then: a space it tells no folder of may hold one of these, and is served to nobody until it is whole again.
 */
export function lostFolders(record: Pick<DriveHouseholdRecord, 'folders'> | null, settings: Partial<Pick<DriveSettings, 'folders'>>): string[] {
  return Object.keys(settings.folders ?? {}).filter(id => !Object.hasOwn(record?.folders ?? {}, id)).sort();
}

/**
 * Drive's config from the people, their Homes, the shared folders mounted in youeye-drive and the admin's settings.
 * A person is in it once they may use Drive and have a Home (their uid is kept there); `mountedHomes` says whose Home
 * is mounted now. Everyone else YouEye ID knows is kept (their device passwords wait for them). `folders` are the box's
 * shared folders: one whose storage isn't connected can't be mounted, and is listed as not available.
 */
export function buildDriveConfig(input: {
  people: DrivePerson[];
  homes: Array<Pick<HomeVolume, 'person' | 'uid' | 'pool' | 'available'>>;
  mountedHomes: Set<string>;
  /** The Time Machine disks Drive has mounted: person → limit in bytes. */
  backups?: Map<string, number>;
  mountedShared: string[];
  folders: Array<{ group: string; pool: string; available?: false }>;
  settings: DriveSettings;
  apps: DriveAppUse[];
  /** The household folders' record (null: none). 'unknown': it can't be read and nothing tells what was in it. The
   * shared folders are then served to nobody: one of them may hold a folder some people are kept from. */
  household?: DriveHouseholdRecord | 'unknown' | null;
  /** Drive's pages, and each person's own language (YouEye ID id → language). */
  web?: DriveWebConfig | null;
  languages?: Record<string, string>;
  /** Where the older versions are (`<pool>/<volume>`) per person and per space; none while Drive has no versions device. */
  versions?: { homes: Record<string, string>; shared: Record<string, string> };
  /** The Control Panel's door (`http://<address>:<port>`). */
  door?: string | null;
  /** The apps that open files and are not turned off. */
  handlers?: DriveHandlerInput[];
}): DriveConfig {
  const homes = new Map(input.homes.map(home => [home.person, home]));
  const people: DriveConfig['people'] = [];
  const keep: string[] = [];
  const uids = new Set<number>();
  const usernames = new Set<string>();
  for (const person of [...input.people].sort((a, b) => a.username.localeCompare(b.username))) {
    if (!PERSON_ID.test(person.id)) continue;
    const home = homes.get(person.id);
    if (mayUseDrive(person) && home && USERNAME.test(person.username) && !usernames.has(person.username)
      && !uids.has(home.uid) && home.uid >= PERSON_UID_MIN && home.uid <= PERSON_UID_MAX) {
      uids.add(home.uid);
      usernames.add(person.username);
      const name = printableName(person.name || [person.first_name, person.last_name].filter(Boolean).join(' '), 128);
      const language = input.languages?.[person.id];
      people.push({ id: person.id, username: person.username, ...(name ? { name } : {}), uid: home.uid,
        home: input.mountedHomes.has(person.id),
        ...(input.backups?.has(person.id) ? { time_machine_limit: input.backups.get(person.id) } : {}),
        ...(language && LANGUAGE.test(language) ? { language } : {}),
        ...(person.is_admin ? { admin: true } : {}),
        home_pool: home.pool, home_available: home.available !== false,
        ...(input.mountedHomes.has(person.id) && versionsPlace(input.versions?.homes[person.id]) ? { versions: input.versions!.homes[person.id] } : {}) });
    } else {
      keep.push(person.id);
    }
  }
  const ids = people.map(person => person.id);
  const recorded = input.household === 'unknown' ? null : input.household ?? null;
  const lost = lostFolders(recorded, input.settings).length > 0;
  const recordedSpaces = new Set(Object.values(recorded?.folders ?? {}).map(folder => folder.space));
  const shared: DriveConfig['shared'] = [];
  const away = input.folders.filter(folder => folder.available === false).map(folder => folder.group);
  for (const group of [...new Set([...input.mountedShared, ...away])].filter(group => GROUP.test(group)).sort()) {
    const unsure = input.household === 'unknown' || lost && !recordedSpaces.has(group);
    const chosen = unsure ? [] : input.settings.shared[group]?.members ?? 'everyone';
    const members = chosen === 'everyone' ? ids : ids.filter(id => chosen.includes(id));
    const places = input.folders.filter(folder => folder.group === group);
    const place = places.find(folder => folder.available !== false) ?? places[0];
    const space = recorded?.spaces[group];
    const versions = input.versions?.shared[group];
    shared.push({ group, members, ...(place ? { pool: place.pool, available: place.available !== false } : {}),
      ...(space ? { names: space.names, ...(space.private ? { private: true as const } : {}) } : {}),
      ...(versionsPlace(versions) ? { versions } : {}) });
  }
  const groups = new Set(shared.map(folder => folder.group));
  const apps: NonNullable<DriveConfig['apps']> = [];
  const known = new Set(ids);
  for (const app of [...input.apps].sort((a, b) => a.id.localeCompare(b.id))) {
    const folders = [...new Set(app.folders)].filter(group => groups.has(group)).sort();
    const files = app.files && DRIVE_FILE_KINDS.has(app.files.kind) && DRIVE_FILE_VIEWS.has(app.files.view) ? {
      name: driveFolderName(app.files.name) || driveFolderName(app.name) || app.id,
      kind: app.files.kind, view: app.files.view, write: app.files.write === true, upload: app.files.upload === true,
      people: [...new Set(app.files.people)].filter(id => known.has(id)).sort(),
    } : undefined;
    if (!GROUP.test(app.id) || (folders.length === 0 && !files) || apps.some(other => other.id === app.id)) continue;
    apps.push({ id: app.id, name: printableName(app.name, 64) || app.id, folders,
      ...driveIcons(app), ...(httpsAddress(app.url) ? { url: app.url } : {}),
      ...(files ? { files } : {}) });
  }
  const admins = people.filter(person => person.admin).map(person => person.id);
  const household = (recorded ? driveHousehold(recorded, input.apps) : []).filter(folder => groups.has(folder.space)).map(folder => {
    const { members: chosen, level } = driveFolderRule(folder, input.settings);
    return {
      ...folder,
      members: chosen === 'everyone' ? ids : chosen === 'admins' ? admins : ids.filter(id => chosen.includes(id)),
      level,
    };
  });
  // A space with folders as a whole is for the people who may change every one of them: a Drive still on an earlier image
  // knows only the space, and serves all of it to its members.
  for (const space of shared) {
    const inside = household.filter(folder => folder.space === space.group);
    space.members = space.members.filter(id => inside.every(folder =>
      folder.members.includes(id) && (folder.level === 'edit' || admins.includes(id))));
  }
  const handlers = sanitizeDriveHandlers(input.handlers ?? [], known);
  return {
    schema: DRIVE_CONFIG_SCHEMA, people, shared,
    ...(household.length ? { household } : {}),
    ...(apps.length ? { apps } : {}),
    ...(keep.length ? { keep: keep.sort() } : {}),
    ...(input.web ? { web: input.web } : {}),
    ...(input.door && DOOR.test(input.door) && (apps.some(app => app.files) || handlers.some(handler => handler.wopi)) ? { door: input.door } : {}),
    ...(handlers.length ? { handlers } : {}),
  };
}

const DOOR = /^http:\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/;
