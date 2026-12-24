/**
 * The apps the owner picks while the box sets itself up (`starter-apps.ts`), kept until setup is done and then queued
 * as the owner, one install after another (`/api/setup/app-picks`, docs/control-panel.md "Apps picked during setup").
 *
 * Kept in `/var/lib/youeye/state/setup/app-picks.json` (0600 in a 0700 folder of its own, written atomically), so a
 * reload or the Control Panel's restart after setup keeps them. A box set up before this existed has no file: nothing
 * happens for it. A file that can't be read as picks is written over by the next save.
 *
 * Confirming queues each pick in list order through the install route's own checks (`readInstallRequest`,
 * `prepareInstall`, `queueInstall`). A pick the box refuses is skipped with its reason. One that fails (a 5xx answer,
 * the database or the store restarting) is tried again for up to a minute, then skipped, so the owner is never stuck
 * on Continue; YouEye ID not answering for that long fails the call and the picks stay unconfirmed. What each pick
 * came to is written as it happens, so a confirm that stopped half-way goes on where it stopped and never queues a
 * pick twice.
 *
 * A backup restored instead drops them (`dropSetupAppPicks`): the box then has the backup's apps and no others.
 */
import { readFile, rm, stat } from 'node:fs/promises';
import { writeJsonAtomically } from '@/lib/bridges/atomic-json-store';
import { isStarterApp, STARTER_APP_IDS } from './starter-apps';

export const SETUP_APP_PICKS_SCHEMA = 'youeye.setup-app-picks.v1';
const DEFAULT_PATH = '/var/lib/youeye/state/setup/app-picks.json';
let picksPath = DEFAULT_PATH;

/** Tests point the store at a temporary file. */
export function setSetupAppPicksPathForTests(path: string | null): void { picksPath = path ?? DEFAULT_PATH; }

/** Why a pick was not queued, for the owner's words (`starterApps.reasons.*`). */
export type PickSkipCode = 'installed' | 'queued' | 'gone' | 'tooNew' | 'other';

export type PickOutcome =
  | { appId: string; name: string; state: 'queued'; jobId: string }
  | { appId: string; name: string; state: 'skipped'; code: PickSkipCode; reason: string };

export interface SetupAppPicks {
  schema: typeof SETUP_APP_PICKS_SCHEMA;
  /** Starter app ids, in list order. */
  apps: string[];
  updatedAt: string;
  /** What each pick came to, written as the confirm goes. */
  outcomes?: PickOutcome[];
  /** Set once every pick has an outcome: the picks can't change any more. */
  confirmedAt?: string;
}

export class SetupAppPicksError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'SetupAppPicksError';
  }
}

/** The kept picks, or null when there is no file (a box set up before this, or nothing picked yet). */
export async function readSetupAppPicks(): Promise<SetupAppPicks | null> {
  let text: string;
  try {
    text = await readFile(picksPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = JSON.parse(text) as Partial<SetupAppPicks>;
  if (record?.schema !== SETUP_APP_PICKS_SCHEMA || !Array.isArray(record.apps)) throw new Error(`${picksPath} is not a picks file`);
  return {
    schema: SETUP_APP_PICKS_SCHEMA,
    apps: record.apps.filter(isStarterApp),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    ...(Array.isArray(record.outcomes) ? { outcomes: record.outcomes } : {}),
    ...(typeof record.confirmedAt === 'string' ? { confirmedAt: record.confirmedAt } : {}),
  };
}

// One change at a time in this process: a save never lands in the middle of a confirm. Kept on globalThis, as Next
// may load this module more than once (each route bundle has its own copy).
const TAIL = Symbol.for('youeye.setup.app-picks.tail');
type TailHolder = typeof globalThis & { [TAIL]?: Promise<unknown> };
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const holder = globalThis as TailHolder;
  const next = (holder[TAIL] ?? Promise.resolve()).then(work, work);
  holder[TAIL] = next.catch(() => undefined);
  return next;
}

/** The kept picks for a save: a file that can't be read as picks counts as none, so the save writes it over. */
async function readForSave(): Promise<SetupAppPicks | null> {
  try {
    return await readSetupAppPicks();
  } catch (error) {
    console.warn('[setup/app-picks] The kept picks could not be read; they are written over:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** The ids of a `PUT {apps}` body: starter apps only, each once. Throws a 400 for anything else. */
export function readPicksBody(body: unknown): string[] {
  const apps = (body as { apps?: unknown } | null)?.apps;
  if (!Array.isArray(apps) || apps.length > STARTER_APP_IDS.length) throw new SetupAppPicksError('apps must be a list of starter app ids', 400, 'invalid-picks');
  for (const id of apps) {
    if (!isStarterApp(id)) throw new SetupAppPicksError(`"${String(id).slice(0, 64)}" is not an app of the list`, 400, 'unknown-app');
  }
  if (new Set(apps).size !== apps.length) throw new SetupAppPicksError('an app is picked twice', 400, 'duplicate-app');
  return apps as string[];
}

/** Store the whole list of picks. Refused (409) once they are confirmed. */
export function saveSetupAppPicks(apps: string[], now = new Date()): Promise<SetupAppPicks> {
  return serialized(async () => {
    const current = await readForSave();
    if (current?.confirmedAt || current?.outcomes?.length) {
      throw new SetupAppPicksError('Your picks were already passed on; add more apps from the Market.', 409, 'picks-confirmed');
    }
    // Kept in list order whatever order they were ticked in.
    const ordered = STARTER_APP_IDS.filter((id) => apps.includes(id));
    const record: SetupAppPicks = { schema: SETUP_APP_PICKS_SCHEMA, apps: ordered, updatedAt: now.toISOString() };
    await writeJsonAtomically(picksPath, record);
    return record;
  });
}

/**
 * Forget the picks: the owner restores a backup instead (`/api/setup/restore`). No file is fine. Throws only when the
 * file is still there afterwards, so a restored box never queues them.
 */
export function dropSetupAppPicks(): Promise<void> {
  return serialized(async () => {
    try {
      await rm(picksPath, { force: true });
    } catch (error) {
      const gone = await stat(picksPath).then(() => false, (cause: NodeJS.ErrnoException) => cause.code === 'ENOENT');
      if (!gone) throw error;
    }
  });
}

/** What queueing one pick came to (an error thrown is tried again, `ConfirmDeps`). */
export type PickQueueResult =
  | { state: 'queued'; jobId: string; name: string }
  | { state: 'skipped'; code: PickSkipCode; reason: string; name?: string };

export interface ConfirmDeps {
  setupCompleted(): Promise<boolean>;
  /**
   * Queue one pick as the owner. Anything thrown is tried again until `waitMs` has passed (YouEye ID, the database or
   * the store restarting right after setup, a "busy" answer), then the pick is skipped ('other'), unless `failsAll`.
   */
  queuePick(appId: string): Promise<PickQueueResult>;
  /** An error every pick would meet (YouEye ID not answering): past the wait the confirm fails, picks unconfirmed. */
  failsAll(error: unknown): boolean;
  /** An error no wait mends (the app queue stopped): the pick is skipped at once. */
  skipNow?(error: unknown): boolean;
  /** The owner's words for an error that skips a pick; a fixed sentence without it. */
  skipReason?(error: unknown): string | null;
  /**
   * Past the wait: skip the pick ('skip', Continue), or keep it without an outcome for the next try, go on with the
   * others and fail at the end with the picks unconfirmed ('fail', the hand-off).
   */
  atDeadline?: 'skip' | 'fail';
  /** How long a failing pick is tried again, in all. */
  waitMs?: number;
  /** Between two tries. */
  pauseMs?: number;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/** The reason kept for a pick that failed in an unexpected way (its cause is in the Control Panel log). */
export const PICK_FAILED = 'It could not be queued; add it from the Market';

export type ConfirmResult =
  | { state: 'none' }
  | { state: 'confirmed'; picks: SetupAppPicks; queuedNow: number };

/**
 * Queue the stored picks as the owner, once. No file: nothing. Already confirmed: what they came to, nothing queued
 * again. Before setup is done: 409. YouEye ID not answering for `waitMs` (or any failure, with `atDeadline: 'fail'`):
 * throws a 503, picks unconfirmed.
 */
export function confirmSetupAppPicks(deps: ConfirmDeps): Promise<ConfirmResult> {
  return serialized(async () => {
    const record = await readSetupAppPicks();
    if (!record) return { state: 'none' };
    if (record.confirmedAt) return { state: 'confirmed', picks: record, queuedNow: 0 };
    if (!await deps.setupCompleted()) {
      throw new SetupAppPicksError('The server is not ready yet; your picks are kept.', 409, 'setup-not-complete');
    }
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = deps.now ?? Date.now;
    const deadline = now() + (deps.waitMs ?? 60_000);
    const outcomes = [...(record.outcomes ?? [])];
    let queuedNow = 0;
    // Picks the hand-off ('fail') could not queue in time: left without an outcome for the next try, the rest go on.
    let leftOver = 0;
    for (const appId of record.apps) {
      if (outcomes.some((outcome) => outcome.appId === appId)) continue;
      let result: PickQueueResult | null = null;
      for (;;) {
        try {
          result = await deps.queuePick(appId);
          break;
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          // The app queue stopped (it stays so until the Control Panel restarts): no wait helps.
          const giveUpNow = deps.skipNow?.(error) ?? false;
          if (!giveUpNow && now() < deadline) {
            await sleep(deps.pauseMs ?? 2_000);
            continue;
          }
          if (deps.failsAll(error)) {
            console.error(`[setup/app-picks] ${appId} could not be queued in time; the picks stay unconfirmed:`, why);
            throw new SetupAppPicksError('The server is not answering yet; your picks are kept. Try again in a minute.', 503, 'not-answering');
          }
          if (!giveUpNow && deps.atDeadline === 'fail') {
            console.error(`[setup/app-picks] ${appId} could not be queued in time; it is kept for the next try:`, why);
            leftOver += 1;
            break;
          }
          console.error(`[setup/app-picks] ${appId} could not be queued; it is skipped:`, why);
          result = { state: 'skipped', code: 'other', reason: deps.skipReason?.(error) ?? PICK_FAILED };
          break;
        }
      }
      if (!result) continue;
      const name = result.name ?? appId;
      outcomes.push(result.state === 'queued'
        ? { appId, name, state: 'queued', jobId: result.jobId }
        : { appId, name, state: 'skipped', code: result.code, reason: result.reason });
      if (result.state === 'queued') queuedNow += 1;
      // Written at once: a pick queued is never queued again, whatever happens to the rest of this call.
      await writeJsonAtomically(picksPath, { ...record, outcomes });
    }
    if (leftOver > 0) {
      throw new SetupAppPicksError('Some picks could not be passed on yet; they are kept. Try again in a minute.', 503, 'not-answering');
    }
    const confirmed: SetupAppPicks = { ...record, outcomes, confirmedAt: new Date(now()).toISOString() };
    await writeJsonAtomically(picksPath, confirmed);
    return { state: 'confirmed', picks: confirmed, queuedNow };
  });
}

/** The skip code of an install refusal (`readInstallRequest`, `prepareInstall`): its code and words. */
export function skipCodeOf(refusal: { body: Record<string, unknown>; status: number }): PickSkipCode {
  const code = typeof refusal.body.code === 'string' ? refusal.body.code : '';
  const message = typeof refusal.body.error === 'string' ? refusal.body.error : '';
  if (code === 'requires-newer-youeye') return 'tooNew';
  if (code === 'install-queued') return 'queued';
  if (/\bis not present\b|\bnot listed\b|no longer/i.test(message)) return 'gone';
  return 'other';
}
