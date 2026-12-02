/**
 * Renaming the server. Its name lives in two places: `site_name` in `youeye.yaml`, which YouEye ID (its name, its
 * sign-in, sign-out and error pages), the apps (`YOUEYE_SITE_NAME`) and the CLI read, and the dashboard's own copy
 * with its Title Studio design (`lib/ui/site-name.ts`). Every rename goes through `renameServer` or
 * `saveServerBranding`: the Title Studio saves (`PUT /api/ui/branding`), reconfigure and the start-time sync below.
 *
 *   1. `youeye.yaml` takes the name (a PATCH through Spine);
 *   2. the dashboard takes it through its branding bridge. When it does not (it refuses a stale revision or a design,
 *      it cannot be reached), `youeye.yaml` gets its old name back and the rename is an error, never "done";
 *      YouEye ID's own name (`identity.name`, its sign-in page title) follows in the same write while it is the one
 *      setup gave it from the old name (`<old name> ID`); a name the owner chose for it stays;
 *   3. what reads `youeye.yaml` follows: YouEye ID reads it per request (Spine's config, cached 5 s), the apps whose
 *      containers do not hold the new `YOUEYE_SITE_NAME` get it with a restart (`propagateSettingsToApps`), and
 *      `settings.changed` goes out. The caller may do this itself (`followers: 'caller'`, reconfigure, whose app
 *      steps restart the apps once for a URL and a name together).
 *
 * A name both places hold already writes nothing and restarts no app.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  brandingUpdate,
  readUIBranding,
  siteNameProblem,
  uiBrandingBridge,
  uiSiteNameFailure,
  UIBridgeError,
  type UIBranding,
  type UIBrandingBridge,
  type UISiteNameOptions,
  type UISiteNameWrite,
} from './site-name';
import { brandingBodyName } from '../../../../shared/branding-name';

/** What a rename reads and writes; tests replace it. */
export interface ServerNameIO {
  /** `site_name` in `youeye.yaml`, read afresh. */
  yamlName(): Promise<string>;
  /**
   * Set `site_name` in `youeye.yaml` to `name` (PATCH: every other field stays), and YouEye ID's name with it when it
   * is the one derived from `previous` (`followingIdentityName`).
   */
  setYamlName(name: string, previous: string): Promise<void>;
  /** Whether the dashboard is installed. */
  uiInstalled(): Promise<boolean>;
  bridge: UIBrandingBridge;
  /** Step 3 for the apps and the event listeners, after `youeye.yaml` and the dashboard took `name`. */
  followers(name: string): Promise<void>;
}

const defaultIO: ServerNameIO = {
  async yamlName() {
    const { settingsService } = await import('@/lib/settings');
    settingsService.invalidate();
    const raw = await settingsService.getRaw();
    return typeof raw.site_name === 'string' ? raw.site_name : '';
  },
  async setYamlName(name, previous) {
    const { settingsService } = await import('@/lib/settings');
    settingsService.invalidate();
    const raw = await settingsService.getRaw();
    const identity = raw.identity && typeof raw.identity === 'object' && !Array.isArray(raw.identity)
      ? raw.identity as Record<string, unknown>
      : null;
    const identityName = followingIdentityName(identity?.name, previous, name);
    // Spine keeps `identity` as one block: the whole of it goes back with the new name.
    await settingsService.setRaw(identity && identityName !== undefined
      ? { site_name: name, identity: { ...identity, name: identityName } }
      : { site_name: name });
  },
  async uiInstalled() {
    const { spineClient } = await import('@/lib/spine/client');
    return !!(await spineClient.status()).ui?.installed;
  },
  bridge: uiBrandingBridge,
  async followers(name) {
    try {
      const { emitEvent } = await import('@/lib/events/emitter');
      emitEvent('settings.changed', { setting: 'site_name', siteName: name });
    } catch { /* best-effort, as for every settings change */ }
    const { propagateSettingsToApps } = await import('@/lib/market/propagation');
    const result = await propagateSettingsToApps();
    if (result.appsFailed.length) {
      console.warn(`[server-name] These apps did not take the new server name yet (the next change or restart tries again): ${result.errors.join('; ')}`);
    }
  },
};

/**
 * YouEye ID's name after the server is renamed from `previous` to `name`: setup stores it as `<server name> ID` (or
 * the owner's own), so a stored name that is still `<previous> ID` becomes `<name> ID`. undefined: it stays (the
 * owner's own name, or none stored, when YouEye ID derives it from `site_name` itself).
 */
export function followingIdentityName(current: unknown, previous: string, name: string): string | undefined {
  if (typeof current !== 'string') return undefined;
  return current.trim() === `${previous.trim() || 'YouEye'} ID` ? `${name.trim()} ID` : undefined;
}

/** A rename refused before anything was written (`status` is the HTTP status for the caller's answer). */
export class ServerNameError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ServerNameError';
  }
}

export interface RenameOptions extends UISiteNameOptions {
  io?: ServerNameIO;
  /** 'background' (the default): step 3 runs after the answer. 'caller': the caller propagates and emits itself. */
  followers?: 'background' | 'caller';
  /** How long a dashboard that gave no answer is watched for the new name before the rename is undone (ms). */
  lateSaveWaitMs?: number;
}

export interface RenameResult {
  /** Whether `youeye.yaml` took a new name (and step 3 is owed). */
  renamed: boolean;
  /** The dashboard's branding after the rename; null when the dashboard is not installed. */
  branding: UIBranding | null;
  /** Step 3, running in the background; null when none was started. It never rejects. */
  followers: Promise<void> | null;
}

// One rename at a time in this process, across its bundles (the API routes and the start-time code are bundled
// apart, so the chain lives on globalThis): a second one must not read the first's name as "old" while it may still
// be set back, and the start-time sync reads both names and renames under the same chain.
const CHAIN = Symbol.for('youeye.server-name-chain');
const chainHolder = globalThis as typeof globalThis & { [CHAIN]?: Promise<unknown> };
function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = (chainHolder[CHAIN] ?? Promise.resolve()).then(run, run);
  chainHolder[CHAIN] = next.catch(() => undefined);
  return next;
}

/** How long a dashboard that did not answer is watched for the new name before `youeye.yaml` is set back (ms). */
const LATE_SAVE_WAIT_MS = 45_000;

/**
 * Whether the dashboard holds `name` after a write that got no answer: its save renders the title files and may
 * commit after the bridge call gave up. Watched for `waitMs`; a dashboard that cannot be read counts as not holding it.
 */
async function dashboardTookLate(name: string, io: ServerNameIO, options: RenameOptions): Promise<UIBranding | null> {
  const deadline = Date.now() + (options.lateSaveWaitMs ?? LATE_SAVE_WAIT_MS);
  for (;;) {
    try {
      const current = await io.bridge.get();
      if (current.site_name === name) return current;
    } catch { /* not reachable yet */ }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 2_000));
  }
}

/** Writes the dashboard through `put` (so a write that got no answer is known to have been sent). */
type DashboardWriter = (put: (body: Record<string, unknown>) => Promise<UIBranding>) => Promise<UIBranding | null>;

async function renameWith(
  name: string,
  writeDashboard: DashboardWriter,
  options: RenameOptions,
): Promise<RenameResult> {
  const problem = siteNameProblem(name);
  if (problem) throw new ServerNameError(problem, 400);
  return oneAtATime(() => renameLocked(name, writeDashboard, options));
}

/** The rename itself; the caller holds the chain. */
async function renameLocked(
  name: string,
  writeDashboard: DashboardWriter,
  options: RenameOptions,
): Promise<RenameResult> {
  const io = options.io ?? defaultIO;
  const before = await io.yamlName();
  const renamed = before !== name;
  if (renamed) await io.setYamlName(name, before);
  let branding: UIBranding | null;
  let sent = false;
  try {
    branding = await writeDashboard((body) => { sent = true; return io.bridge.put(body); });
    if (branding && branding.site_name !== name) throw new Error('the dashboard kept another name');
  } catch (error) {
    // No answer is not a refusal: the dashboard may still commit the save. Keep the new name if it does.
    const late = sent && error instanceof UIBridgeError && (error.status === 0 || error.status >= 500)
      ? await dashboardTookLate(name, io, options)
      : null;
    if (!late) {
      if (renamed) {
        await io.setYamlName(before, name).catch((restoreError) => {
          console.error(`[server-name] The server's settings keep "${name}" though the dashboard did not take it: ${uiSiteNameFailure(restoreError)}`);
        });
      }
      throw error;
    }
    branding = late;
  }
  let followers: Promise<void> | null = null;
  if (renamed && (options.followers ?? 'background') === 'background') {
    followers = io.followers(name).catch((error) => {
      console.warn(`[server-name] The apps could not be given the new server name: ${uiSiteNameFailure(error)}`);
    });
  }
  return { renamed, branding, followers };
}

/**
 * Rename the server to `name` everywhere, writing a title style and icon settings to the dashboard with it when given
 * (reconfigure, the start-time sync). Throws `ServerNameError` for a name the dashboard cannot take, a
 * `UIBridgeError` (`lib/ui/site-name.ts`) when the dashboard refuses or cannot be reached; `youeye.yaml` then keeps
 * its name.
 */
export async function renameServer(
  name: string,
  write: Omit<UISiteNameWrite, 'siteName'> = {},
  options: RenameOptions = {},
): Promise<RenameResult> {
  return renameWith(name, serverWriter(name, write, options), options);
}

function serverWriter(name: string, write: Omit<UISiteNameWrite, 'siteName'>, options: RenameOptions): DashboardWriter {
  const io = options.io ?? defaultIO;
  return async (put) => {
    if (!await io.uiInstalled()) return null;
    const current = await readUIBranding({ ...options, bridge: io.bridge });
    if (current.site_name === name && write.style === undefined && write.iconConfig === undefined) return current;
    return put(brandingUpdate(current, { ...write, siteName: name }));
  };
}

/**
 * Save a Title Studio body (the dashboard bridge's `PUT` body: name, title style, accent colour, icon, revision).
 * A body whose name differs from `youeye.yaml`'s renames the server (`renameServer`'s rules); any other is the
 * dashboard's alone and is forwarded as it is. Returns the dashboard's answer.
 */
export async function saveServerBranding(
  body: Record<string, unknown>,
  options: RenameOptions = {},
): Promise<RenameResult & { branding: UIBranding }> {
  const io = options.io ?? defaultIO;
  const name = brandingBodyName(body);
  if (name === undefined) return { renamed: false, branding: await io.bridge.put(body), followers: null };
  const result = await renameWith(name, (put) => put(body), options);
  return { ...result, branding: result.branding as UIBranding };
}

// ─── The start-time sync ─────────────────────────────────────────────────────

/** Characters an older release's psql write broke on (`'` ended the SQL string) or changed (`\` began an escape). */
const BROKEN_BY_OLD_WRITE = /['\\]/;

export const SERVER_NAME_SYNC_MARKER = process.env.YOUEYE_SERVER_NAME_SYNC_MARKER
  || '/var/lib/youeye/control/server-name-synced';

/** What the start-time sync needs besides a rename's; tests replace it. */
export interface ServerNameSyncIO extends ServerNameIO {
  setupCompleted(): Promise<boolean>;
  /** YouEye ID's stored name (`identity.name` in `youeye.yaml`), read afresh; undefined when none is stored. */
  identityName(): Promise<string | undefined>;
  synced(): Promise<boolean>;
  markSynced(): Promise<void>;
}

const defaultSyncIO: ServerNameSyncIO = {
  ...defaultIO,
  async setupCompleted() {
    const { settingsService } = await import('@/lib/settings');
    return (await settingsService.getRaw()).setup_completed === true;
  },
  async identityName() {
    const { settingsService } = await import('@/lib/settings');
    settingsService.invalidate();
    const identity = (await settingsService.getRaw()).identity as { name?: unknown } | undefined;
    return identity && typeof identity === 'object' && typeof identity.name === 'string' ? identity.name : undefined;
  },
  async synced() {
    return readFile(SERVER_NAME_SYNC_MARKER, 'utf8').then(() => true, () => false);
  },
  async markSynced() {
    await mkdir(dirname(SERVER_NAME_SYNC_MARKER), { recursive: true });
    await writeFile(`${SERVER_NAME_SYNC_MARKER}.tmp`, `${new Date().toISOString()}\n`, { mode: 0o644 });
    await rename(`${SERVER_NAME_SYNC_MARKER}.tmp`, SERVER_NAME_SYNC_MARKER);
  },
};

/**
 * 'in-step': both places held one name. 'to-dashboard': the dashboard took `youeye.yaml`'s. 'to-settings':
 * `youeye.yaml` (and the apps) took the dashboard's. 'done-before': an earlier start did it. 'waiting': before setup,
 * or the dashboard is not installed yet (the caller tries again).
 */
export type ServerNameSyncResult = 'in-step' | 'to-dashboard' | 'to-settings' | 'done-before' | 'waiting';

/**
 * Give a box whose two names differ one name, once. Releases before this one renamed the server in Title Studio in
 * the dashboard alone, and an older reconfigure lost a name with a `'` or a `\` on its way to the dashboard. The
 * dashboard's saved Title Studio name wins (the owner's last save), with two exceptions where `youeye.yaml`'s wins:
 * the dashboard has no saved design with its name, or the difference is that lost write. The lost write is told by
 * both of its marks: the `youeye.yaml` name has one of those characters, and YouEye ID's name is still the
 * `<dashboard name> ID` setup gave it (that reconfigure never changed it, and a Title Studio rename leaves it at the
 * setup name, `<youeye.yaml name> ID`). Either goes through the rename path. After that every rename keeps both in
 * step, so the sync never runs again on this box (the marker). Throws when the dashboard or Spine cannot be read or
 * written (the caller tries again).
 */
export async function syncServerNameOnce(
  io: ServerNameSyncIO = defaultSyncIO,
  options: RenameOptions = {},
): Promise<ServerNameSyncResult> {
  if (await io.synced()) return 'done-before';
  if (!await io.setupCompleted()) return 'waiting';
  if (!await io.uiInstalled()) return 'waiting';
  // Both names are read, and the winner written, under the rename chain: a Title Studio save meanwhile is never
  // undone by a choice made from the names before it.
  const winner = await oneAtATime(async (): Promise<{ result: ServerNameSyncResult; name?: string }> => {
    const settingsName = await io.yamlName();
    const current = await readUIBranding({ ...options, bridge: io.bridge });
    const dashboardName = typeof current.site_name === 'string' ? current.site_name : '';
    if (dashboardName === settingsName) return { result: 'in-step' };
    // Only a saved Title Studio design is a rename there: a dashboard without one (its database new, restored or
    // never saved) shows the default name, and the server's settings win.
    const style = current.site_name_style as { mytitle?: { name?: unknown } } | null | undefined;
    const titleStudioName = typeof style?.mytitle?.name === 'string' && style.mytitle.name === dashboardName;
    const lostWrite = BROKEN_BY_OLD_WRITE.test(settingsName) && !siteNameProblem(settingsName)
      && (await io.identityName())?.trim() === `${dashboardName.trim()} ID`;
    const settingsWins = !titleStudioName || lostWrite;
    const name = settingsWins || siteNameProblem(dashboardName) ? settingsName : dashboardName;
    if (siteNameProblem(name)) return { result: 'in-step' };
    const renamed = await renameLocked(name, serverWriter(name, {}, { ...options, io }), { ...options, io, followers: 'caller' });
    return { result: name === settingsName ? 'to-dashboard' : 'to-settings', name: renamed.renamed ? name : undefined };
  });
  // The sync waits for the apps before it writes its marker. An app that failed takes the name at the next
  // propagation (a rename, a reconfigure).
  if (winner.name !== undefined) {
    await io.followers(winner.name).catch((error) => {
      console.warn(`[server-name] The apps could not be given the server name: ${uiSiteNameFailure(error)}`);
    });
  }
  await io.markSynced();
  return winner.result;
}

const SYNC_RETRY_MS = 30_000;
const SYNC_RETRY_MAX_MS = 30 * 60_000;
const SYNC = Symbol.for('youeye.server-name-sync');
const syncHolder = globalThis as typeof globalThis & { [SYNC]?: { started: boolean } };

/** Run the sync at this start, in the background, until it is done (30 s between tries, doubling to 30 minutes). */
export function startServerNameSync(io: ServerNameSyncIO = defaultSyncIO): void {
  const state = syncHolder[SYNC] ??= { started: false };
  if (state.started) return;
  state.started = true;
  let failures = 0;
  const attempt = (delayMs: number) => {
    const timer = setTimeout(() => {
      void syncServerNameOnce(io).then((result) => {
        if (result === 'to-dashboard') console.log("[server-name] The dashboard took the server's name from its settings");
        if (result === 'to-settings') console.log("[server-name] The server's settings and apps took the name from the dashboard's Title Studio");
        if (result === 'waiting') attempt(SYNC_RETRY_MS);
      }, (error) => {
        failures += 1;
        const delay = Math.min(SYNC_RETRY_MS * 2 ** (failures - 1), SYNC_RETRY_MAX_MS);
        console.warn(`[server-name] The server's two names could not be compared (${uiSiteNameFailure(error)}); trying again in ${Math.round(delay / 1000)} s`);
        attempt(delay);
      });
    }, delayMs);
    timer.unref?.();
  };
  attempt(10_000);
}
