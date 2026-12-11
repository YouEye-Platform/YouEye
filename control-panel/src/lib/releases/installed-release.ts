import { loadSelectedCore, loadSelectedCoreDocument } from './core-release';

/**
 * What a box shows and reports as its YouEye version: the `version` of the
 * System release document Spine accepted (`0.6.13-dev.5` on dev, the same
 * files promoted show `0.6.13-alpha.1`, `0.6.13-beta.1`, `0.6.13`). Never a
 * build name baked into a file. The details line adds the release's git tree.
 */
export type InstalledRelease = { version: string; sourceTree?: string };

/** The accepted release document's version and tree; null when there is none (development, or not an appliance). */
export function selectedRelease(): InstalledRelease | null {
  try {
    const release = loadSelectedCore();
    return { version: release.version, sourceTree: release.source_tree };
  } catch {
    return null;
  }
}

/**
 * The installed release: the accepted document, else what Spine says
 * (`/api/version` `release`, then its own version). Null when neither answers.
 * Spine's `source_tree` is its own binary's tree, not the release's, so the
 * fallback has no details tree.
 */
export async function installedRelease(): Promise<InstalledRelease | null> {
  const selected = selectedRelease();
  if (selected) return selected;
  try {
    const { spineClient } = await import('../spine/client');
    const answer = await spineClient.version();
    if (answer.release) return { version: answer.release };
    if (answer.version) return { version: answer.version };
  } catch { /* Spine cannot be asked */ }
  return null;
}

/** The short git tree shown on the details line (`0.6.13 · b39fe307`). */
export const shortTree = (tree: string) => tree.slice(0, 8);

/** `<release version> · <short tree>`, for the details line and support. */
export function releaseDetails(release: InstalledRelease): string {
  return release.sourceTree ? `${release.version} · ${shortTree(release.sourceTree)}` : release.version;
}

/** The parts that update only with the System release; each shows the installed release's version. */
const RELEASE_PARTS = new Set(['spine', 'control-panel', 'ui']);

/**
 * The parts numbered like YouEye (the System release's parts and Pointer): screens show their versions with
 * `displayRelease` ("0.7"); Caddy, Pi-Hole, PostgreSQL and Incus as they report them.
 */
export const RELEASE_NUMBERED_PARTS: ReadonlySet<string> = new Set([...RELEASE_PARTS, 'pointer']);

/**
 * The version Settings → Apps and the UI's app list show for an app: the
 * installed release's version for Spine, the Control Panel and the UI (never a
 * build name baked into them, as Spine's `/api/status` reports); undefined for
 * anything else.
 */
export function releasePartVersion(appId: string, release: InstalledRelease | null): string | undefined {
  return RELEASE_PARTS.has(appId) ? release?.version : undefined;
}

/** Where the UI reads the installed release (it has no access to State and makes no calls to the Control Panel). */
export const UI_RELEASE_PATH = '/etc/youeye/release.json';
/**
 * The same file on the host: the dashboard's own folder on Data (`youeye-ui` mounts it read-only at /etc/youeye),
 * which the Control Panel sees at the same path. Nothing is written into the container itself.
 */
export const UI_RELEASE_HOST_PATH = '/var/lib/youeye/core/ui/etc/release.json';

/** What publishing the UI's release file needs; tests replace it. */
export type UIReleaseIO = {
  /** The accepted release document's version, tree and digest; null when there is none. */
  selected(): (InstalledRelease & { manifestSHA256: string }) | null;
  /** The file's bytes; throws when it is absent or unreadable. */
  read(path: string): Promise<Buffer>;
  /** Replace the file in one step (a reader never sees half of it). */
  write(path: string, body: Buffer, options: { mode: number }): Promise<void>;
};

const defaultUIReleaseIO: UIReleaseIO = {
  selected() {
    try {
      const document = loadSelectedCoreDocument();
      return { version: document.release.version, sourceTree: document.release.source_tree, manifestSHA256: document.manifestSHA256 };
    } catch {
      return null;
    }
  },
  async read(path) {
    return (await import('node:fs/promises')).readFile(path);
  },
  async write(path, body, options) {
    const { mkdir, writeFile, chmod, rename, rm } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    // Spine makes the folder (root's, 0700) with the UI; made here only when the publisher comes first.
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, body, { mode: options.mode });
      await chmod(temporary, options.mode);
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  },
};

/**
 * The publisher's state, shared by every copy of this module in the process (Next bundles instrumentation and the
 * routes separately): the failures in a row, and the loop.
 */
type UIReleasePublisher = { failures: number; timer: ReturnType<typeof setTimeout> | null };
const PUBLISHER = Symbol.for('youeye.ui-release-publisher');
const publisherHolder = globalThis as typeof globalThis & { [PUBLISHER]?: UIReleasePublisher };
const publisher = publisherHolder[PUBLISHER] ??= { failures: 0, timer: null };

/**
 * Tell the UI which release the box runs, so it reports the release version
 * (platform API): the file in its folder on the host, read first and written
 * only when it differs; the UI falls back to its own version.json without it.
 * Throws when the file cannot be written (the caller retries).
 */
export async function publishUIRelease(io: UIReleaseIO = defaultUIReleaseIO): Promise<void> {
  const release = io.selected();
  if (!release) return;
  const body = Buffer.from(JSON.stringify({ version: release.version, source_tree: release.sourceTree }) + '\n');
  let current: Buffer | null = null;
  try { current = await io.read(UI_RELEASE_HOST_PATH); } catch { /* absent or unreadable: written below */ }
  if (!current?.equals(body)) await io.write(UI_RELEASE_HOST_PATH, body, { mode: 0o644 });
}

/** How often the publisher looks at the accepted release document (a small local file). */
export const UI_RELEASE_POLL_MS = 60_000;
const UI_RELEASE_RETRY_MS = 30_000;
const UI_RELEASE_RETRY_MAX_MS = 30 * 60_000;

/** Wait before the next attempt after `failures` failed ones in a row: 30 s, doubling, at most 30 minutes. */
export function uiReleaseRetryDelay(failures: number): number {
  return Math.min(UI_RELEASE_RETRY_MS * 2 ** Math.max(0, failures - 1), UI_RELEASE_RETRY_MAX_MS);
}

/**
 * One pass of the publisher: read the UI's file and write it when it differs
 * from the accepted release document (a core update, a promotion that only
 * renamed the release, or the file lost, as when a restore puts Data back). Returns the delay
 * before the next pass: the poll interval, or a growing one after failures.
 */
export async function syncUIRelease(io: UIReleaseIO = defaultUIReleaseIO): Promise<number> {
  const release = io.selected();
  if (!release) {
    publisher.failures = 0;
    return UI_RELEASE_POLL_MS;
  }
  try {
    await publishUIRelease(io);
    publisher.failures = 0;
    return UI_RELEASE_POLL_MS;
  } catch (error) {
    publisher.failures += 1;
    const delay = uiReleaseRetryDelay(publisher.failures);
    console.warn(`[installed-release] The UI release version was not published; retrying in ${Math.round(delay / 1000)} s:`, error);
    return delay;
  }
}

/** Start publishing the installed release to the UI whenever it changes. Called once, by instrumentation.ts. */
export function startUIReleasePublisher(io: UIReleaseIO = defaultUIReleaseIO): void {
  if (publisher.timer) return;
  const schedule = (delayMs: number) => {
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      const next = (delay: number) => { if (publisher.timer === timer) schedule(delay); };
      void syncUIRelease(io).then(next, () => next(UI_RELEASE_POLL_MS));
    }, delayMs);
    timer.unref?.();
    publisher.timer = timer;
  };
  schedule(5_000);
}

/** Stop the publisher (tests). */
export function stopUIReleasePublisher(): void {
  if (publisher.timer) clearTimeout(publisher.timer);
  publisher.timer = null;
  publisher.failures = 0;
}
