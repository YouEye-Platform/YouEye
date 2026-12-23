import { readFile } from 'fs/promises';
import { writeJsonAtomically } from '@/lib/bridges/atomic-json-store';
import { DRIVE_SETTINGS_FILE } from './constants';

/**
 * The Control Panel's Drive settings (an admin's choices): who may use each shared folder in Drive, and the limit a new
 * Home gets, and the apps that open files turned off for Drive. A shared folder with no entry is everyone's. Kept apart from Drive's own folder, which Drive can write.
 */
export interface DriveSettings {
  schema: 'youeye.drive-settings.v1';
  /** Per shared folder (its group): 'everyone', or the people (YouEye ID ids) who may use it. */
  shared: Record<string, { members: 'everyone' | string[] }>;
  /** Per folder of the Library (its kind, `movies`): who sees it, and whether they may change what is in it (admins
   * always may). What has no setting follows the folder's space and its own default (lib/drive/config.ts). */
  folders: Record<string, DriveFolderSetting>;
  /** The limit a new Home gets, in bytes; null: none. */
  defaultHomeLimitBytes: number | null;
  /** Macs back up to Drive: off until an admin turns it on; the limit is each person's. */
  time_machine: { enabled: boolean; limit_bytes: number };
  /**
   * Older versions (versions.ts): the admin's choice for the Homes and per space (its group). Absent: the defaults
   * (Homes on; a space on unless it may hold a working folder).
   */
  versions?: { homes?: boolean; spaces?: Record<string, boolean> };
  /** Per app that opens files (manifest `opens:`): whether Drive offers it under Open with. No entry: it does
   * (installing the app was the approval). */
  openWith: Record<string, boolean>;
}

export interface DriveFolderSetting {
  members?: DriveFolderMembers;
  level?: 'view' | 'edit';
}

/** Who sees a Library folder: everyone, the box's admins, or these people (YouEye ID ids). */
export type DriveFolderMembers = 'everyone' | 'admins' | string[];

const GROUP = /^[a-z0-9][a-z0-9-]{0,52}$/;
const PERSON = /^[a-z0-9][a-z0-9-]{0,54}$/;

export function emptyDriveSettings(): DriveSettings {
  return { schema: 'youeye.drive-settings.v1', shared: {}, folders: {}, defaultHomeLimitBytes: null, openWith: {},
    time_machine: { enabled: false, limit_bytes: 500e9 } };
}

function peopleList(value: unknown): string[] | null {
  return Array.isArray(value) && value.length <= 1000 && value.every(id => typeof id === 'string' && PERSON.test(id))
    ? [...new Set(value as string[])].sort() : null;
}

/** Who sees a Library folder, as a setting or a request says it; null when it is neither. */
export function driveFolderMembers(value: unknown): DriveFolderMembers | null {
  return value === 'everyone' || value === 'admins' ? value : peopleList(value);
}

/** Settings read from JSON; what is not understood is left out (a shared folder then stays everyone's). */
export function parseDriveSettings(raw: unknown): DriveSettings {
  const settings = emptyDriveSettings();
  if (!raw || typeof raw !== 'object') return settings;
  const value = raw as Record<string, unknown>;
  if (value.shared && typeof value.shared === 'object') {
    for (const [group, entry] of Object.entries(value.shared as Record<string, unknown>)) {
      if (!GROUP.test(group) || !entry || typeof entry !== 'object') continue;
      const members = (entry as { members?: unknown }).members;
      if (members === 'everyone') settings.shared[group] = { members };
      else if (Array.isArray(members) && members.every(id => typeof id === 'string' && PERSON.test(id))) {
        settings.shared[group] = { members: [...new Set(members as string[])].sort() };
      }
    }
  }
  const disk = value.time_machine as Partial<DriveSettings['time_machine']> | undefined;
  if (typeof disk?.limit_bytes === 'number' && Number.isSafeInteger(disk.limit_bytes) && disk.limit_bytes >= 1024 ** 3) {
    settings.time_machine = { enabled: disk.enabled === true, limit_bytes: disk.limit_bytes };
  }
  if (value.versions && typeof value.versions === 'object') {
    const chosen = value.versions as { homes?: unknown; spaces?: unknown };
    const versions: NonNullable<DriveSettings['versions']> = {};
    if (typeof chosen.homes === 'boolean') versions.homes = chosen.homes;
    if (chosen.spaces && typeof chosen.spaces === 'object') {
      const spaces = Object.entries(chosen.spaces as Record<string, unknown>)
        .filter((entry): entry is [string, boolean] => GROUP.test(entry[0]) && typeof entry[1] === 'boolean')
        .sort(([a], [b]) => a.localeCompare(b));
      if (spaces.length) versions.spaces = Object.fromEntries(spaces);
    }
    if (Object.keys(versions).length) settings.versions = versions;
  }
  if (value.folders && typeof value.folders === 'object') {
    for (const [id, entry] of Object.entries(value.folders as Record<string, unknown>)) {
      if (!GROUP.test(id) || !entry || typeof entry !== 'object') continue;
      const { members: raw, level } = entry as { members?: unknown; level?: unknown };
      const members = driveFolderMembers(raw);
      const setting: DriveFolderSetting = { ...(members ? { members } : {}), ...(level === 'view' || level === 'edit' ? { level } : {}) };
      if (Object.keys(setting).length) settings.folders[id] = setting;
    }
  }
  if (value.openWith && typeof value.openWith === 'object') {
    for (const [app, on] of Object.entries(value.openWith as Record<string, unknown>)) {
      if (GROUP.test(app) && typeof on === 'boolean') settings.openWith[app] = on;
    }
  }
  const limit = value.defaultHomeLimitBytes;
  if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1024 ** 3) settings.defaultHomeLimitBytes = limit;
  return settings;
}

export async function readDriveSettings(file = DRIVE_SETTINGS_FILE): Promise<DriveSettings> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyDriveSettings();
    throw error;
  }
  return parseDriveSettings(JSON.parse(text));
}

export async function writeDriveSettings(settings: DriveSettings, file = DRIVE_SETTINGS_FILE): Promise<void> {
  await writeJsonAtomically(file, parseDriveSettings(settings));
}
