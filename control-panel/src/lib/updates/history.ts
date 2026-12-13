/**
 * The box's update history: what was updated, from what to what, when, and how it went. Settings → Updates shows
 * it as "Recently updated". System entries come from Spine's nightly job record and from finished System requests
 * (lib/updates/auto-update-watch.ts); app entries from the automatic app job.
 *
 * /var/lib/youeye/state/update-history.json: { schema, entries: newest first (at most MAX_ENTRIES), notified }.
 */

import { readJSON, statePath, writeJSON } from '@/lib/storage/json-store';

export type UpdateHistoryResult = 'installed' | 'failed' | 'rolled-back';

export interface UpdateHistoryEntry {
  /** Stable per update (the System request id, or the app job's id): an entry is added once. */
  id: string;
  kind: 'system' | 'app';
  appId?: string;
  /** The app's name (app entries). */
  name?: string;
  from: string | null;
  to: string;
  at: string;
  result: UpdateHistoryResult;
  /** Installed by a nightly job (true) or by someone in Settings or the CLI (false). */
  automatic: boolean;
  /** The release's notes, when the box has them. */
  notes?: string;
  /** Why it failed or rolled back. */
  reason?: string;
  /** A failed nightly attempt that changed nothing: the same release is tried again the next night. */
  retry?: boolean;
  /** Shared folders the app uses from this update on (an app update that added them; shown as "now uses …"). */
  addedSharedFolders?: string[];
}

interface HistoryFile {
  schema: 'youeye.update-history.v1';
  entries: UpdateHistoryEntry[];
  /** Keys of notices already sent (each is sent once). */
  notified?: string[];
}

export const MAX_ENTRIES = 100;
const MAX_NOTIFIED = 200;
let historyPath = statePath('update-history.json');

/** Tests point the history at a temporary file. */
export function setUpdateHistoryPathForTests(path: string): void { historyPath = path; }

let tail: Promise<unknown> = Promise.resolve();

/** One writer at a time inside this process. */
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work, work);
  tail = run.catch(() => undefined);
  return run;
}

async function load(): Promise<HistoryFile> {
  const file = await readJSON<HistoryFile>(historyPath);
  if (!file || file.schema !== 'youeye.update-history.v1' || !Array.isArray(file.entries)) return { schema: 'youeye.update-history.v1', entries: [], notified: [] };
  return { ...file, notified: Array.isArray(file.notified) ? file.notified : [] };
}

/** Every entry, newest first. */
export async function readUpdateHistory(): Promise<UpdateHistoryEntry[]> {
  return (await load()).entries;
}

/** Adds an entry unless one with its id is there; reports whether it was added. */
export async function appendUpdateHistory(entry: UpdateHistoryEntry): Promise<boolean> {
  return serialized(async () => {
    const file = await load();
    if (file.entries.some(existing => existing.id === entry.id)) return false;
    file.entries = [entry, ...file.entries]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_ENTRIES);
    await writeJSON(historyPath, file);
    return true;
  });
}

/**
 * Runs send once per key: a notice sent before (this key is recorded) is not sent again. A send that throws is not
 * recorded, so the next look tries again.
 */
export async function notifyOnce(key: string, send: () => Promise<void>): Promise<boolean> {
  return serialized(async () => {
    const file = await load();
    if (file.notified!.includes(key)) return false;
    await send();
    file.notified = [...file.notified!, key].slice(-MAX_NOTIFIED);
    await writeJSON(historyPath, file);
    return true;
  });
}
