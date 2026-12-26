/**
 * The dashboard's "Your apps" row (docs/home.md): the Control Panel sends the app queue's installs to the dashboard
 * over the UI bridge, as `app-status.ts` sends an app's status. One snapshot each time: install and bundle jobs that
 * wait or run, and those that ended in the last hour, with each app's Market picture. An app removed since its install
 * is left out. Sent on every change of the lane (queued, started, ended, held or let go), after an app is removed, and
 * once at the Control Panel's start. A send that fails is logged and
 * never touches a job; the next change sends the whole snapshot again.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { getContainerIP } from '@/lib/incus/container-ip';
import { bodyExcerpt } from '@/lib/log';
import { listAppJobs, onAppLaneChange, appQueueBlockedBy, type AppJobView, type AppQueueBlock } from '@/lib/market/app-queue';

const UI_CONTAINER = 'youeye-ui';
const BRIDGE_TOKEN_PATH = '/etc/youeye/ui-bridge-token';
/** As the app status push: a slow or stalled dashboard never holds the queue. */
export const INSTALL_QUEUE_PUSH_TIMEOUT_MS = 5000;
/** Ended installs stay in the row this long (the dashboard drops them past it too). */
export const INSTALL_QUEUE_ENDED_MS = 60 * 60_000;
/** A picture larger than this (as a data URL) is left out: the row shows a tile in the app's colour. */
export const INSTALL_QUEUE_ICON_MAX = 64 * 1024;
const ERROR_MAX = 300;
const PUSH_AFTER_MS = 250;

export type InstallQueueState = 'waiting' | 'running' | 'done' | 'failed';

export interface InstallQueueJob {
  id: string;
  kind: 'install' | 'bundle';
  appId: string;
  name: string;
  /** A data URL of the Market picture, under 64 KB; absent without one. */
  icon?: string;
  /** The same for dark mode, or `tile` (the picture on a light tile there); absent, the picture as it is. */
  iconDark?: string;
  /** The app's Market category: its tile's colour. */
  category?: string;
  state: InstallQueueState;
  /** A waiting job's place: 1 = next. */
  position?: number;
  queuedAt: string;
  endedAt?: string;
  /** Why a failed install failed, in the queue's plain words (shortened). */
  error?: string;
}

export interface InstallQueueSnapshot {
  schema: 'youeye.install-queue/1';
  /** This run of the Control Panel: a snapshot of another run always replaces the dashboard's (a clock set back). */
  bootId: string;
  /** Grows with every snapshot of a run (milliseconds): the dashboard keeps the newest of the same run. */
  revision: number;
  /** What holds the next install, when one waits and none runs. */
  blockedBy: AppQueueBlock | null;
  jobs: InstallQueueJob[];
}

export type InstallQueueIcon = Pick<InstallQueueJob, 'icon' | 'iconDark' | 'category'>;

export interface InstallQueueDeps {
  jobs(): AppJobView[];
  blockedBy(): AppQueueBlock | null;
  /** How the Market draws the app: its pictures as data URLs and its category; null when it doesn't list it. */
  icon(appId: string): Promise<InstallQueueIcon | null>;
  /** The ids of the installed apps, or null when they are not known (then nothing is left out). */
  installed(): Promise<ReadonlySet<string> | null>;
  now(): number;
}

let lastRevision = 0;
const BOOT_ID = randomUUID();

function shortError(job: AppJobView): string | undefined {
  const text = (job.reason || job.result?.message || '').trim();
  if (!text) return undefined;
  return text.length > ERROR_MAX ? `${text.slice(0, ERROR_MAX - 1)}…` : text;
}

/** The snapshot of the lane now: installs and bundles only (updates have their own screens); cancelled ones are gone. */
export async function installQueueSnapshot(deps: InstallQueueDeps): Promise<InstallQueueSnapshot> {
  const now = deps.now();
  const listed = deps.jobs().filter((job) => (job.kind === 'install' || job.kind === 'bundle') && job.state !== 'cancelled'
    && (job.state === 'waiting' || job.state === 'running' || Date.parse(job.endedAt ?? '') >= now - INSTALL_QUEUE_ENDED_MS));
  // Installed and removed since (a bundle: all of its apps): no longer one of "your apps".
  const installed = listed.some((job) => job.state === 'done') ? await deps.installed().catch(() => null) : null;
  const jobs = listed.filter((job) => job.state !== 'done' || !installed
    || (job.kind === 'bundle' ? job.apps : [job.appId]).some((appId) => installed.has(appId)));
  const shown: InstallQueueJob[] = [];
  for (const job of jobs) {
    const icon = job.kind === 'install' ? await deps.icon(job.appId).catch(() => null) : null;
    const error = job.state === 'failed' ? shortError(job) : undefined;
    shown.push({
      id: job.id, kind: job.kind as 'install' | 'bundle', appId: job.appId, name: job.name,
      ...icon,
      state: job.state as InstallQueueState,
      ...(job.position !== undefined ? { position: job.position } : {}),
      queuedAt: job.queuedAt,
      ...(job.endedAt ? { endedAt: job.endedAt } : {}),
      ...(error ? { error } : {}),
    });
  }
  lastRevision = Math.max(now, lastRevision + 1);
  const waiting = shown.some((job) => job.state === 'waiting') && !shown.some((job) => job.state === 'running');
  return { schema: 'youeye.install-queue/1', bootId: BOOT_ID, revision: lastRevision, blockedBy: waiting ? deps.blockedBy() : null, jobs: shown };
}

// ─── Sending ──────────────────────────────────────────────

const icons = new Map<string, InstallQueueIcon | null>();

async function marketIcon(appId: string): Promise<InstallQueueIcon | null> {
  if (icons.has(appId)) return icons.get(appId) ?? null;
  const [{ officialMarketIcon }, { fileHashOf }, { readInstallIconPicture }, { OFFICIAL_MARKET_SOURCE_ID }] = await Promise.all([
    import('@/lib/market/catalog'), import('@/lib/market/market-format'), import('@/lib/market/market-store'), import('@/lib/market/source'),
  ]);
  const picture = async (file: string | undefined): Promise<string | undefined> => {
    const named = file ? fileHashOf(file) : null;
    const bytes = file && named ? await readInstallIconPicture(OFFICIAL_MARKET_SOURCE_ID, file) : null;
    const url = bytes && named ? `data:${named.contentType};base64,${bytes.toString('base64')}` : undefined;
    return url && url.length <= INSTALL_QUEUE_ICON_MAX ? url : undefined;
  };
  const listed = await officialMarketIcon(appId);
  const icon = await picture(listed?.icon);
  // A dark picture that can't be sent: the light one on a light tile.
  const iconDark = !icon || !listed?.dark ? undefined
    : listed.dark === 'tile' ? 'tile' : await picture(listed.dark).catch(() => undefined) ?? 'tile';
  const kept = listed && {
    ...(icon ? { icon } : {}), ...(iconDark ? { iconDark } : {}), ...(listed.category ? { category: listed.category } : {}),
  };
  icons.set(appId, kept);
  return kept;
}

/** Every app with an install record; one whose record cannot be read is still installed. */
async function installedAppIds(): Promise<ReadonlySet<string>> {
  const { scanInstalledApps } = await import('@/lib/market/metadata');
  const { apps, damaged } = await scanInstalledApps();
  return new Set([...apps.map((app) => app.appId), ...damaged]);
}

function readBridgeToken(): string | null {
  try {
    return readFileSync(BRIDGE_TOKEN_PATH, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

export interface InstallQueueSender {
  snapshot(): Promise<InstallQueueSnapshot>;
  send(snapshot: InstallQueueSnapshot): Promise<void>;
  log(message: string): void;
  delayMs?: number;
  /** After a failed send, the snapshot is sent again this much later (the dashboard was restarting), a few times. */
  retryMs?: number;
}

const RETRY_AFTER_MS = 30_000;
const RETRIES = 10;

/** Sends the snapshot to the dashboard; throws on any failure (the caller logs it). */
async function postToUI(snapshot: InstallQueueSnapshot): Promise<void> {
  const [uiIP, token] = [await getContainerIP(UI_CONTAINER), readBridgeToken()];
  if (!uiIP || !token) throw new Error('the dashboard or its bridge token is not there');
  const response = await fetch(`http://${uiIP}:3000/api/v1/apps/install-queue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-UI-Bridge-Token': token },
    body: JSON.stringify(snapshot),
    signal: AbortSignal.timeout(INSTALL_QUEUE_PUSH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} ${bodyExcerpt(await response.text().catch(() => ''))}`);
}

/**
 * A pusher: `changed()` sends a fresh snapshot shortly after (changes close together send one), one send at a time;
 * a change during a send sends again after it. A failure is logged and sent again 30 seconds later (up to ten times
 * in a row); the jobs never hear of it.
 */
export function installQueuePusher(sender: InstallQueueSender): { changed(): void; idle(): Promise<void> } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sending: Promise<void> | null = null;
  let again = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  const run = async () => {
    do {
      again = false;
      if (retry) { clearTimeout(retry); retry = null; }
      try {
        await sender.send(await sender.snapshot());
        failures = 0;
      } catch (error) {
        failures += 1;
        sender.log(`The install row could not be sent to the dashboard: ${error instanceof Error ? error.message : String(error)}`);
      }
    } while (again);
    if (failures > 0 && failures <= RETRIES && !retry) {
      retry = setTimeout(() => { retry = null; changed(); }, sender.retryMs ?? RETRY_AFTER_MS);
      retry.unref?.();
    }
  };
  const start = () => {
    timer = null;
    if (sending) { again = true; return; }
    sending = run().finally(() => {
      sending = null;
      // A change between the last send and here: sent too.
      if (again) { again = false; changed(); }
    });
  };
  function changed() {
    if (sending) { again = true; return; }
    if (!timer) timer = setTimeout(start, sender.delayMs ?? PUSH_AFTER_MS);
  }
  return {
    changed,
    async idle() {
      while (timer || sending) {
        if (sending) await sending;
        else await new Promise((resolve) => setTimeout(resolve, (sender.delayMs ?? PUSH_AFTER_MS) + 5));
      }
    },
  };
}

const STARTED = Symbol.for('youeye.install-queue-bridge');

/** Follows the lane and sends the row (`instrumentation.ts`, after the queue starts): once now, then on every change. */
export function startInstallQueueBridge(): void {
  const holder = globalThis as typeof globalThis & { [STARTED]?: boolean };
  if (holder[STARTED]) return;
  holder[STARTED] = true;
  const pusher = installQueuePusher({
    snapshot: () => installQueueSnapshot({
      jobs: () => listAppJobs({ endedSinceMs: INSTALL_QUEUE_ENDED_MS }), blockedBy: appQueueBlockedBy, icon: marketIcon,
      installed: installedAppIds, now: Date.now,
    }),
    send: postToUI,
    log: (message) => console.warn(`[ui-install-queue] ${message}`),
  });
  onAppLaneChange(() => pusher.changed());
  pusher.changed();
}
