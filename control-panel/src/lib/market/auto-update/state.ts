/**
 * What the automatic app updates remember between nights (`/var/lib/youeye/state/app-auto-updates.json`):
 * the night of the last pass, the apps tried that night, and per app the update that is held, skipped or failed.
 *
 * An entry is about one update: the installed version it starts from and the version it goes to. It stops counting
 * once either changes (the owner updated the app, or the market offers another version), and is then dropped.
 */

import { readFile } from 'fs/promises';
import { statePath, writeJSON } from '@/lib/storage/json-store';

export const AUTO_UPDATE_STATE_SCHEMA = 'youeye.app-auto-updates.v1';

/**
 * Why an automatic update did not install:
 * - held (never tried again until the owner acts or the market offers another version): `manual-update` (the
 *   catalog says this update needs a person), `input-required`, `input-invalid`, `setup-changed`, `source-changed`,
 *   `skipped-nights` (skipped three nights in a row);
 * - skipped (tried again the next night): the update could not start or failed before it changed anything, mostly
 *   because the restore point could not be made (`insufficient-recovery-capacity`);
 * - failed (that version is not tried again automatically): the update failed after it changed the app and was rolled
 *   back (`rolled-back`), or its recovery waits for the owner (`recovery-required`).
 */
export type AutoUpdateOutcome = 'held' | 'skipped' | 'failed';

export interface AppAutoUpdateEntry {
  outcome: AutoUpdateOutcome;
  /** The app's name, for notices and lists. */
  name?: string;
  /** The installed version the update starts from. */
  from: string;
  /** The version it goes to. */
  version: string;
  code: string;
  /** What to tell the owner (the catalog's reason for a manual update, else a fixed message). */
  message: string;
  /** Nights in a row the update was skipped. */
  nights: number;
  /** The night (window start, ISO) of the last attempt. */
  night: string;
  at: string;
  /** The owner was told (held and failed only). */
  notified?: boolean;
}

export interface AutoUpdateState {
  schema: typeof AUTO_UPDATE_STATE_SCHEMA;
  /** The night (window start, ISO) of the current or last pass. */
  night?: string;
  /** The night whose update check ran. */
  checked?: string;
  /** The updates tried during `night`, as `appId@version`. */
  attempted: string[];
  apps: Record<string, AppAutoUpdateEntry>;
}

export function emptyAutoUpdateState(): AutoUpdateState {
  return { schema: AUTO_UPDATE_STATE_SCHEMA, attempted: [], apps: {} };
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ATTEMPT = /^[a-z0-9][a-z0-9-]{0,62}@[^\s@]{0,128}$/;
const OUTCOMES = new Set<AutoUpdateOutcome>(['held', 'skipped', 'failed']);

/** A stored state, with anything malformed dropped (a damaged file starts over: the worst case is one more try). */
export function readAutoUpdateStateValue(value: unknown): AutoUpdateState {
  const state = emptyAutoUpdateState();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return state;
  const record = value as Record<string, unknown>;
  if (typeof record.night === 'string') state.night = record.night;
  if (typeof record.checked === 'string') state.checked = record.checked;
  if (Array.isArray(record.attempted)) state.attempted = record.attempted.filter((key): key is string => typeof key === 'string' && ATTEMPT.test(key));
  const apps = record.apps && typeof record.apps === 'object' && !Array.isArray(record.apps) ? record.apps as Record<string, unknown> : {};
  for (const [appId, raw] of Object.entries(apps)) {
    if (!APP_ID.test(appId) || !raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (!OUTCOMES.has(entry.outcome as AutoUpdateOutcome) || typeof entry.from !== 'string' || typeof entry.version !== 'string'
      || typeof entry.code !== 'string' || typeof entry.night !== 'string') continue;
    state.apps[appId] = {
      outcome: entry.outcome as AutoUpdateOutcome,
      ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
      from: entry.from,
      version: entry.version,
      code: entry.code,
      message: typeof entry.message === 'string' ? entry.message : '',
      nights: Number.isInteger(entry.nights) && (entry.nights as number) > 0 ? entry.nights as number : 1,
      night: entry.night,
      at: typeof entry.at === 'string' ? entry.at : '',
      ...(entry.notified === true ? { notified: true } : {}),
    };
  }
  return state;
}

const STATE_FILE = () => process.env.YOUEYE_APP_AUTO_UPDATES_PATH ?? statePath('app-auto-updates.json');

/**
 * The stored state. A missing file is a first night, and a damaged one starts over; a file that can't be read (an I/O
 * or permission error) throws, so the job waits instead of forgetting what it held or which version failed.
 */
export async function loadAutoUpdateState(): Promise<AutoUpdateState> {
  let text: string;
  try {
    text = await readFile(STATE_FILE(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyAutoUpdateState();
    throw error;
  }
  try {
    return readAutoUpdateStateValue(JSON.parse(text));
  } catch {
    console.warn('[auto-update] The state file is damaged; it starts over');
    return emptyAutoUpdateState();
  }
}

export async function saveAutoUpdateState(state: AutoUpdateState): Promise<void> {
  await writeJSON(STATE_FILE(), state);
}

/** The entry when it is still about the update on offer (from the installed version to `version`), else null. */
export function currentEntry(state: AutoUpdateState, appId: string, installedVersion: string, version: string | null | undefined): AppAutoUpdateEntry | null {
  const entry = state.apps[appId];
  return entry && version && entry.from === installedVersion && entry.version === version ? entry : null;
}
