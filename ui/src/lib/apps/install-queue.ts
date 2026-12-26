/**
 * The home's "Your apps" row (docs/home.md): what the Control Panel's app queue installs, sent here over the UI bridge
 * (`POST /api/v1/apps/install-queue`) and read by an admin's home (`GET`). This file has no server imports: the row
 * itself reads `installRowView`.
 */

export type InstallQueueState = "waiting" | "running" | "done" | "failed";
export type InstallQueueBlock = "backup" | "system" | "starting" | "address";

export interface InstallQueueJob {
  id: string;
  kind: "install" | "bundle";
  appId: string;
  name: string;
  /** The Market picture as a data URL; absent without one. */
  icon?: string;
  /** Its picture for the dark theme (a data URL), or `tile` for a light tile behind the usual one. */
  iconDark?: string;
  category?: string;
  state: InstallQueueState;
  position?: number;
  queuedAt: string;
  endedAt?: string;
  error?: string;
}

export interface InstallQueueSnapshot {
  schema: "youeye.install-queue/1";
  /** The Control Panel's run that sent it. */
  bootId: string;
  /** Grows within a run. */
  revision: number;
  blockedBy: InstallQueueBlock | null;
  jobs: InstallQueueJob[];
}

/** Ended installs stay in the row this long, as the Control Panel sends them. */
export const INSTALL_ROW_ENDED_MS = 60 * 60_000;
const MAX_JOBS = 100;
const ICON_MAX = 64 * 1024;
const ICON = /^data:image\/(png|jpeg|webp|gif|svg\+xml|avif);base64,[A-Za-z0-9+/]+=*$/;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const CATEGORY = /^[a-z0-9][a-z0-9-]{0,40}$/;
const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BOOT_ID = /^[A-Za-z0-9-]{8,64}$/;
const STATES = new Set<InstallQueueState>(["waiting", "running", "done", "failed"]);
const BLOCKS = new Set<InstallQueueBlock>(["backup", "system", "starting", "address"]);

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
const time = (value: unknown): string | null =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;

function parseJob(value: unknown): InstallQueueJob | null {
  if (!value || typeof value !== "object") return null;
  const job = value as Record<string, unknown>;
  const id = typeof job.id === "string" && ID.test(job.id) ? job.id : null;
  const appId = typeof job.appId === "string" && APP_ID.test(job.appId) ? job.appId : null;
  const kind = job.kind === "install" || job.kind === "bundle" ? job.kind : null;
  const name = text(job.name, 120);
  const state = typeof job.state === "string" && STATES.has(job.state as InstallQueueState) ? job.state as InstallQueueState : null;
  const queuedAt = time(job.queuedAt);
  if (!id || !appId || !kind || !name || !state || !queuedAt) return null;
  const icon = typeof job.icon === "string" && job.icon.length <= ICON_MAX && ICON.test(job.icon) ? job.icon : undefined;
  const iconDark = icon && typeof job.iconDark === "string" && job.iconDark.length <= ICON_MAX
    && (job.iconDark === "tile" || ICON.test(job.iconDark)) ? job.iconDark : undefined;
  const category = typeof job.category === "string" && CATEGORY.test(job.category) ? job.category : undefined;
  const position = Number.isInteger(job.position) && (job.position as number) > 0 ? job.position as number : undefined;
  const endedAt = time(job.endedAt) ?? undefined;
  const error = state === "failed" ? text(job.error, 300) ?? undefined : undefined;
  return {
    id, kind, appId, name, state, queuedAt,
    ...(icon ? { icon } : {}), ...(iconDark ? { iconDark } : {}), ...(category ? { category } : {}), ...(position ? { position } : {}), ...(endedAt ? { endedAt } : {}), ...(error ? { error } : {}),
  };
}

/** The Control Panel's snapshot, or null when it is not one (a job that is not well formed is left out). */
export function parseInstallQueueSnapshot(value: unknown): InstallQueueSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  if (body.schema !== "youeye.install-queue/1") return null;
  const bootId = typeof body.bootId === "string" && BOOT_ID.test(body.bootId) ? body.bootId : null;
  if (!bootId) return null;
  if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision <= 0) return null;
  if (!Array.isArray(body.jobs) || body.jobs.length > MAX_JOBS) return null;
  const blockedBy = typeof body.blockedBy === "string" && BLOCKS.has(body.blockedBy as InstallQueueBlock)
    ? body.blockedBy as InstallQueueBlock : null;
  const jobs = body.jobs.map(parseJob).filter((job): job is InstallQueueJob => job !== null);
  return { schema: "youeye.install-queue/1", bootId, revision: body.revision, blockedBy, jobs };
}

/** Whether `next` replaces `kept`: always from another run of the Control Panel, else only a higher revision. */
export function isNewerInstallQueue(next: InstallQueueSnapshot, kept: InstallQueueSnapshot | null): boolean {
  return !kept || next.bootId !== kept.bootId || next.revision > kept.revision;
}

/**
 * The home's snapshot after an answer of `GET /api/v1/apps/install-queue?boot=&revision=`: `{unchanged}` keeps it
 * (the ended jobs past the hour dropped), an empty answer (revision 0: the dashboard has none, it restarted) clears it,
 * an older answer than the one kept (two reads crossing) is ignored. The same object back when nothing changed.
 */
export function nextInstallQueue(kept: InstallQueueSnapshot | null, answer: unknown, now: number): InstallQueueSnapshot | null {
  const body = answer && typeof answer === "object" ? answer as Record<string, unknown> : {};
  if (body.unchanged === true) {
    if (!kept || body.bootId !== kept.bootId || body.revision !== kept.revision) return kept;
    const current = currentInstallQueue(kept, now);
    return current && current.jobs.length === kept.jobs.length ? kept : current;
  }
  if (body.schema === "youeye.install-queue/1" && body.revision === 0) return null;
  const snapshot = parseInstallQueueSnapshot(answer);
  if (!snapshot) return kept;
  return isNewerInstallQueue(snapshot, kept) ? snapshot : kept;
}

/** What the home shows from a snapshot (only the ended jobs still in the last hour). */
export function currentInstallQueue(snapshot: InstallQueueSnapshot | null, now: number): InstallQueueSnapshot | null {
  if (!snapshot) return null;
  const jobs = snapshot.jobs.filter((job) => job.state === "waiting" || job.state === "running"
    || Date.parse(job.endedAt ?? "") >= now - INSTALL_ROW_ENDED_MS);
  return { ...snapshot, jobs };
}

// ─── The row ─────────────────────────────────────────────

export interface InstallRowTile {
  id: string;
  appId: string;
  kind: "install" | "bundle";
  name: string;
  icon: string | null;
  iconDark?: string;
  category?: string;
  state: InstallQueueState;
}

export type InstallRowLine =
  /** "Installing Immich. Then Jellyfin and Vaultwarden. 1 of 3 ready." */
  | { kind: "installing"; name: string; next: string[]; ready: number; total: number }
  /** Nothing runs and the queue says why: "Waiting for the backup to finish. 1 of 3 ready." */
  | { kind: "blocked"; by: InstallQueueBlock; ready: number; total: number }
  /** Between two installs: "Next: Jellyfin and Vaultwarden. 1 of 3 ready." */
  | { kind: "next"; next: string[]; ready: number; total: number }
  /** All done (shown while a failure is left): "2 of 2 ready." */
  | { kind: "ready"; ready: number; total: number };

export interface InstallRowView {
  /** The row is on the home: something waits or runs, or a failure is not dismissed. */
  show: boolean;
  tiles: InstallRowTile[];
  line: InstallRowLine | null;
  failures: { id: string; appId: string; kind: "install" | "bundle"; name: string; error: string | null }[];
}

/**
 * An install that ended and was started again (a failure tried again from the Market): only the newest one counts. One
 * that waits or runs is newer than any that ended, and the Control Panel sends the ended ones in the order they were
 * queued (their times may go back with the server's clock).
 */
function newestJobs(jobs: InstallQueueJob[]): InstallQueueJob[] {
  const ended = (job: InstallQueueJob) => job.state === "done" || job.state === "failed";
  return jobs.filter((job, index) => !ended(job) || !jobs.some((other, place) => other.kind === job.kind
    && other.appId === job.appId && (!ended(other) || place > index)));
}

/**
 * The row from the last snapshot. A failure goes once the app is installed again (whatever that came to), and when it
 * is dismissed (its job id); the counts leave failures out, so "n of n ready" is reached.
 */
export function installRowView(snapshot: InstallQueueSnapshot | null, dismissed: ReadonlySet<string> = new Set()): InstallRowView {
  const jobs = newestJobs(snapshot?.jobs ?? []).filter((job) => !(job.state === "failed" && dismissed.has(job.id)));
  const running = jobs.find((job) => job.state === "running");
  const waiting = jobs.filter((job) => job.state === "waiting").sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9));
  const failures = jobs.filter((job) => job.state === "failed")
    .map((job) => ({ id: job.id, appId: job.appId, kind: job.kind, name: job.name, error: job.error ?? null }));
  const show = Boolean(running) || waiting.length > 0 || failures.length > 0;
  if (!show) return { show: false, tiles: [], line: null, failures: [] };
  const ready = jobs.filter((job) => job.state === "done").length;
  const total = ready + waiting.length + (running ? 1 : 0);
  const next = waiting.map((job) => job.name);
  const line: InstallRowLine | null = running
    ? { kind: "installing", name: running.name, next, ready, total }
    : waiting.length && snapshot?.blockedBy
      ? { kind: "blocked", by: snapshot.blockedBy, ready, total }
      : waiting.length
        ? { kind: "next", next, ready, total }
        : total > 0 ? { kind: "ready", ready, total } : null;
  // Tiles: the ready ones first (they are on the home now), then what runs, then the waiting ones in their order.
  const order: InstallQueueState[] = ["done", "running", "waiting", "failed"];
  const tiles = [...jobs].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)
    || (a.state === "waiting" ? (a.position ?? 1e9) - (b.position ?? 1e9) : 0))
    .map((job) => ({ id: job.id, appId: job.appId, kind: job.kind, name: job.name, icon: job.icon ?? null,
      ...(job.iconDark ? { iconDark: job.iconDark } : {}), ...(job.category ? { category: job.category } : {}), state: job.state }));
  return { show, tiles, line, failures };
}
