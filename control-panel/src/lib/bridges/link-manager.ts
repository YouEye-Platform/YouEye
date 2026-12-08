/**
 * Link connections (`connects: - link: true`): made, run and removed on their own.
 *
 * A link needs no network path, so it needs no approval: one is made for every installed consumer that declares a
 * link entry × every installed app that entry reaches (the `app:` link entry naming the app, else the first link
 * `type:` entry it provides). Its file runs inside the consumer only, with the provider's non-secret `${peer.*}`
 * (`runLinkWiring`), and the record keeps those values so the `remove:` steps can run once the provider is gone.
 *
 * - `reconcileLinks` (after an install or its rollback, an update, uninstall or restore, and once at Control Panel
 *   start) makes the links that should be there (`pending: wire`), marks those whose provider is gone (`pending:
 *   remove`, `gone`), and drops those of a consumer that is gone or no longer declares the entry (nothing runs: its
 *   files are gone too). A link the owner turned off stays off. Only apps whose install committed take part
 *   (`settledApp`).
 * - `runPendingLinks` runs what waits, for each consumer that runs now and no other operation holds, under its
 *   lifecycle hold. A stopped consumer's link waits for its start (the re-wire watch, `requestRewire`).
 * - `setLinkOn` is Turn off / Turn on in Settings: off runs `remove:`, on runs the file.
 *
 * A failure is recorded on the link (`lastWiring`, as a connection's) and not retried until the consumer's next start
 * (`retryFailedLinks`), an update of either app, or Try again / Turn on: the files are idempotent, the owner sees the
 * cause.
 */

import { incusRequest } from '../incus/server';
import { isAppHeld, outsideOperation, withAppLifecycle } from '../market/update-admission';
import { describeErrorChainForLog } from '../market/install-tracker';
import {
  connectPurpose, linkEntryKey, linkEntryOf, usesPublicUrl, wantReaches, type LinkEntry, type PeerValues,
} from '../market/connect-peer';
import type { AppManifest, InstallMetadata, ProvidesSpec, WantSpec } from '../market/types';
import type { LinkWiringResult } from '../market/wire-runner';
import { linkId, loadLinks, mutateLinks, type LinkRecord } from './links';
import type { LastWiring } from './store';

/** A locked link run is bounded: a consumer that does not answer holds its lifecycle this long at most. */
export const LINK_RUN_LIMIT_MS = 120_000;

export interface LinkDeps {
  /**
   * Installed apps; a damaged record counts as installed (its links are left as they are), and so does one still being
   * installed or removed (`lifecycleState: 'installing'`, `cleanupPending`): see `settledApp`.
   */
  installed(): Promise<{ apps: Array<Pick<InstallMetadata, 'appId' | 'wants' | 'provides' | 'containers' | 'lifecycleState' | 'cleanupPending'>>; damaged: string[] }>;
  /** Whether the consumer's primary container runs (null: Incus could not say). */
  running(appId: string): Promise<boolean | null>;
  /** Another operation (install, update, uninstall, a start) holds the app now. */
  held(appId: string): boolean;
  /** Run `work` under the consumer's lifecycle hold (no announcement). */
  withConsumer<T>(appId: string, work: () => Promise<T>): Promise<T>;
  /** Run the link's file, or its `remove:` steps with the stored values. */
  run(from: string, to: string, entry: LinkEntry, options: { remove?: boolean; values?: PeerValues; deadlineMs?: number }): Promise<LinkWiringResult>;
  load(): Promise<LinkRecord[]>;
  mutate<T>(work: (links: LinkRecord[]) => T | Promise<T>): Promise<T>;
}

async function primaryRunning(appId: string, apps?: Array<Pick<InstallMetadata, 'appId' | 'containers'>>): Promise<boolean | null> {
  const meta = apps?.find((app) => app.appId === appId)
    ?? (await (await import('../market/metadata')).readInstallMetadata(appId));
  const containers = meta?.containers ?? [];
  const primary = containers.length > 1
    ? containers.find((container) => container.primary || container.name === 'main' || container.name === 'server') ?? containers[0]
    : containers[0];
  const name = primary?.containerName ?? `app-${appId}`;
  try {
    const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
    if (state.type === 'error') return state.error_code === 404 ? false : null;
    return state.metadata?.status === 'Running';
  } catch {
    return null;
  }
}

export const defaultLinkDeps: LinkDeps = {
  async installed() {
    const { scanInstalledApps } = await import('../market/metadata');
    return scanInstalledApps();
  },
  running: (appId) => primaryRunning(appId),
  held: isAppHeld,
  withConsumer: (appId, work) => withAppLifecycle(appId, work, { automatic: true }),
  async run(from, to, entry, options) {
    const { runLinkWiring } = await import('../market/wire-runner');
    return runLinkWiring(from, to, entry, options);
  },
  load: () => loadLinks(),
  mutate: (work) => mutateLinks(work),
};

/** Turn off / Turn on from Settings: the owner's operation, announced as any other on the consumer. */
export const userLinkDeps: LinkDeps = { ...defaultLinkDeps, withConsumer: (appId, work) => withAppLifecycle(appId, work) };

// ─── Which links should be there ─────────────────────────

export interface DesiredLink {
  from: string;
  to: string;
  entry: LinkEntry;
}

/** The link entry of a consumer that reaches `provider`: the `app:` entry naming it, else the first `type:` entry it provides. */
export function linkEntryFor(wants: readonly WantSpec[] | undefined, providerId: string, provides: readonly ProvidesSpec[] | undefined): WantSpec | undefined {
  const links = (wants ?? []).filter((want) => want.link);
  return links.find((want) => want.appId === providerId)
    ?? links.find((want) => !want.appId && wantReaches(want, providerId, provides));
}

/** Every link the installed apps call for: one per consumer × provider pair. */
export function desiredLinks(apps: ReadonlyArray<Pick<InstallMetadata, 'appId' | 'wants' | 'provides'>>): DesiredLink[] {
  const links: DesiredLink[] = [];
  for (const consumer of apps) {
    if (!consumer.wants?.some((want) => want.link)) continue;
    for (const provider of apps) {
      if (provider.appId === consumer.appId) continue;
      const want = linkEntryFor(consumer.wants, provider.appId, provider.provides);
      if (want) links.push({ from: consumer.appId, to: provider.appId, entry: linkEntryKey(want) });
    }
  }
  return links;
}

/**
 * An app takes part in links once its install committed, and until an uninstall starts failing to finish: one still
 * being installed (its provisional record already carries `wants`/`provides`) may yet be rolled back or cleaned up
 * after a Control Panel restart, and one whose removal is pending is on its way out. Such an app neither adds nor
 * removes links; whatever ends it asks for a reconcile again: the install's end or its rollback, the uninstall's end,
 * and the forced cleanup that removes the record (`youeye app remove --force`, the network pass, an interrupted
 * install's cleanup: `cleanupAppByScan`).
 */
export function settledApp(app: Pick<InstallMetadata, 'lifecycleState' | 'cleanupPending'>): boolean {
  return (app.lifecycleState ?? 'active') === 'active' && !app.cleanupPending;
}

/**
 * Bring the stored links in line with what is installed. `rerun`: apps updated or restored: their links that are on
 * run their file again. Returns the links that now wait for a run.
 */
export async function reconcileLinks(rerun: readonly string[] = [], deps: LinkDeps = defaultLinkDeps): Promise<string[]> {
  const { apps: listed, damaged } = await deps.installed();
  const apps = listed.filter(settledApp);
  const installed = new Set([...listed.map((app) => app.appId), ...damaged]);
  // Nothing is known (a damaged record), or not yet (an install or a removal under way): its links stay as they are.
  const unreadable = new Set([...damaged, ...listed.filter((app) => !settledApp(app)).map((app) => app.appId)]);
  const byId = new Map(apps.map((app) => [app.appId, app]));
  const desired = new Map(desiredLinks(apps).map((link) => [linkId(link.from, link.to), link]));
  return deps.mutate((links) => {
    for (const want of desired.values()) {
      const id = linkId(want.from, want.to);
      const index = links.findIndex((link) => link.id === id);
      const current = index >= 0 ? links[index] : undefined;
      if (!current) {
        links.push({ id, from: want.from, to: want.to, entry: want.entry, on: true, pending: 'wire' });
        continue;
      }
      if (current.entry !== want.entry || current.gone) {
        // Another entry reaches the provider now (or it came back before its removal ran): a new link, on or off as before.
        links[index] = { id, from: want.from, to: want.to, entry: want.entry, on: current.on, ...(current.on ? { pending: 'wire' as const } : {}) };
        continue;
      }
      if (current.on && current.pending !== 'remove' && (rerun.includes(want.from) || rerun.includes(want.to))) {
        links[index] = { ...current, pending: 'wire' };
      }
    }
    for (let index = links.length - 1; index >= 0; index--) {
      const link = links[index];
      if (desired.has(link.id)) continue;
      // An app whose record cannot be read, or that is being installed or removed: nothing changes.
      if (unreadable.has(link.from) || unreadable.has(link.to)) continue;
      // The consumer is gone, or its release no longer declares the entry: its files are gone with it.
      const consumer = byId.get(link.from);
      if (!installed.has(link.from) || !consumer || !linkEntryOf(consumer.wants ?? [], link.entry)) {
        links.splice(index, 1);
        continue;
      }
      // The provider is gone (or no longer provides the type): undo what the file did, with the kept values.
      if (link.pending === 'remove' || (link.on && link.values)) {
        if (!link.gone || link.pending !== 'remove') links[index] = { ...link, pending: 'remove', gone: true };
      } else {
        links.splice(index, 1);
      }
    }
    return links.filter((link) => link.pending).map((link) => link.id);
  });
}

// ─── Running what waits ──────────────────────────────────

function wiringOf(result: LinkWiringResult, startedAt: string, previous?: LastWiring): LastWiring | undefined {
  const at = new Date().toISOString();
  if (result.error) {
    return { state: 'failed', at, startedAt, ...(result.step ? { step: result.step } : {}), reason: (result.reason || result.error).slice(0, 4096) };
  }
  return result.ran || previous ? { state: 'ok', at, startedAt } : undefined;
}

/**
 * Run one link's pending work under its consumer's hold: the record is read again inside, and changed only while it
 * still asks for what ran. Returns the record as stored after, or null when it is gone.
 */
async function runLinkLocked(id: string, deps: LinkDeps): Promise<LinkRecord | null> {
  const link = (await deps.load()).find((candidate) => candidate.id === id);
  if (!link?.pending) return link ?? null;
  const startedAt = new Date().toISOString();
  if (link.pending === 'wire') {
    if (!link.on) {
      return deps.mutate((links) => {
        const current = links.find((candidate) => candidate.id === id);
        if (current?.pending === 'wire') delete current.pending;
        return current ?? null;
      });
    }
    const result = await deps.run(link.from, link.to, link.entry, { deadlineMs: LINK_RUN_LIMIT_MS });
    return deps.mutate((links) => {
      const current = links.find((candidate) => candidate.id === id);
      if (!current || current.pending !== 'wire' || current.entry !== link.entry || !current.on) return current ?? null;
      delete current.pending;
      if (result.values) current.values = result.values;
      const lastWiring = result.unread ? current.lastWiring : wiringOf(result, startedAt, current.lastWiring);
      if (lastWiring) current.lastWiring = lastWiring;
      return current;
    });
  }
  const result = await deps.run(link.from, link.to, link.entry, { remove: true, values: link.values, deadlineMs: LINK_RUN_LIMIT_MS });
  return deps.mutate((links) => {
    const index = links.findIndex((candidate) => candidate.id === id);
    const current = links[index];
    if (!current || current.pending !== 'remove' || current.entry !== link.entry) return current ?? null;
    if (current.gone) {
      if (result.error) console.warn(`[links] ${link.from} could not undo its link to ${link.to}, which is gone: ${result.reason ?? result.error}`);
      links.splice(index, 1);
      return null;
    }
    delete current.pending;
    const lastWiring = result.error ? wiringOf(result, startedAt) : undefined;
    if (lastWiring) current.lastWiring = lastWiring;
    else delete current.lastWiring;
    return current;
  });
}

/** A link whose last run failed and that waits for nothing: its consumer's start runs it again. */
function failedAndIdle(link: LinkRecord): boolean {
  return !link.pending && !link.gone && link.lastWiring?.state === 'failed';
}

/**
 * The consumer started or restarted: its links whose last run failed run again (the file for one that is on, `remove:`
 * for one turned off whose undo failed), as soon as it runs and is free. Only a consumer the link state knows to have
 * one reads the store, so an app start reads nothing while no link failed. Returns the links marked.
 */
export async function retryFailedLinks(appId: string, deps: LinkDeps = defaultLinkDeps): Promise<string[]> {
  if (!linkState.failed.has(appId)) return [];
  const marked = await deps.mutate((links) => {
    const ids: string[] = [];
    for (const link of links) {
      if (link.from !== appId || !failedAndIdle(link)) continue;
      if (link.on) link.pending = 'wire';
      else if (link.values) link.pending = 'remove';
      else continue;
      ids.push(link.id);
    }
    return ids;
  });
  linkState.failed.delete(appId);
  if (marked.length > 0) {
    console.log(`[links] ${appId} started: its failed links run again (${marked.join(', ')})`);
    void startLinkPass(deps);
  }
  return marked;
}

/** Note which consumers have a failed link that waits for nothing (`retryFailedLinks`). */
function noteFailed(links: readonly LinkRecord[]): void {
  linkState.failed = new Set(links.filter(failedAndIdle).map((link) => link.from));
}

/** Run every pending link whose consumer runs now and is free; the others wait. Returns the links still waiting. */
export async function runPendingLinks(deps: LinkDeps = defaultLinkDeps, unread?: () => void): Promise<string[]> {
  let links: LinkRecord[];
  try {
    links = (await deps.load()).filter((link) => link.pending);
  } catch (error) {
    console.error(`[links] The links could not be read: ${describeErrorChainForLog(error)}`);
    unread?.();
    return [];
  }
  const waiting: string[] = [];
  for (const link of links) {
    if (deps.held(link.from) || (await deps.running(link.from)) !== true) { waiting.push(link.id); continue; }
    try {
      const after = await deps.withConsumer(link.from, () => runLinkLocked(link.id, deps));
      if (after?.pending) waiting.push(link.id);
    } catch (error) {
      waiting.push(link.id);
      if (!/busy|AppLifecycle|AppNetworkLockBusyError/.test(`${(error as Error)?.name} ${(error as Error)?.message}`)) {
        console.error(`[links] Link ${link.id} could not run: ${describeErrorChainForLog(error)}`);
      }
    }
  }
  return waiting;
}

// ─── After an address change ─────────────────────────────

/**
 * The box's address changed: every link that is on and whose file uses `${peer.public_url}` runs it again, with the
 * new address (now, or at its consumer's start). Files without the address are not run again. Returns the links
 * marked.
 */
export async function markLinksForAddressChange(
  readManifest: (appId: string) => Promise<Pick<AppManifest, 'wants' | 'setups'>> = defaultReadManifest,
  deps: LinkDeps = defaultLinkDeps,
): Promise<string[]> {
  const candidates = (await deps.load()).filter((link) => link.on && !link.pending);
  const uses = new Set<string>();
  for (const link of candidates) {
    try {
      const manifest = await readManifest(link.from);
      const want = linkEntryOf(manifest.wants, link.entry);
      if (want && usesPublicUrl(manifest, want, connectPurpose(want, link.to))) uses.add(link.id);
    } catch (error) {
      console.warn(`[links] Link ${link.id} could not be checked after the address change: ${describeErrorChainForLog(error)}`);
    }
  }
  if (uses.size === 0) return [];
  const marked = await deps.mutate((links) => {
    const ids: string[] = [];
    for (const link of links) {
      if (uses.has(link.id) && link.on && !link.pending) { link.pending = 'wire'; ids.push(link.id); }
    }
    return ids;
  });
  if (marked.length > 0) void startLinkPass(deps);
  return marked;
}

async function defaultReadManifest(appId: string): Promise<AppManifest> {
  const { readFrozenUpdateManifest } = await import('../market/frozen-manifest');
  return readFrozenUpdateManifest(appId);
}

// ─── Turn off / Turn on ──────────────────────────────────

export class LinkNotFoundError extends Error {
  constructor() {
    super('No such link between these apps');
    this.name = 'LinkNotFoundError';
  }
}

/**
 * The owner turns a link off (its `remove:` steps run) or on (its file runs). Runs now while the consumer runs, under
 * its hold; a stopped consumer runs it at its start. Returns the link as stored after.
 */
export async function setLinkOn(
  from: string, to: string, entry: string, on: boolean, deps: LinkDeps = defaultLinkDeps,
): Promise<LinkRecord> {
  const id = linkId(from, to);
  return deps.withConsumer(from, async () => {
    const changed = await deps.mutate((links) => {
      const current = links.find((link) => link.id === id);
      if (!current || current.entry !== entry || current.gone) return null;
      // The same again runs again only after a failure (Try again): a link that went well is left as it is.
      if (current.on === on && !current.pending && current.lastWiring?.state !== 'failed') return current;
      current.on = on;
      // Off: undo only what ran (a link whose file never ran has nothing to undo).
      if (on) current.pending = 'wire';
      else if (current.values) current.pending = 'remove';
      else { delete current.pending; delete current.lastWiring; }
      return { ...current };
    });
    if (!changed) throw new LinkNotFoundError();
    if (!changed.pending || (await deps.running(from)) !== true) return changed;
    const after = await runLinkLocked(id, deps);
    if (after && failedAndIdle(after)) linkState.failed.add(from);
    return after ?? changed;
  });
}

// ─── When it runs ────────────────────────────────────────

/**
 * One per process (Next bundles this module more than once): a request from a route bundle reaches the pass another
 * bundle runs. Kept on globalThis like the re-wiring's state.
 */
interface LinkState {
  reconcile: boolean;
  /** Links wait for a consumer's start (or a free moment): the re-wire pass starts a link pass too (`manager.ts`). */
  armed: boolean;
  rerun: Set<string>;
  again: boolean;
  pass: Promise<void> | null;
  /** Consumers with a link whose last run failed and that waits for nothing: their start runs it again. */
  failed: Set<string>;
}
const linkStateKey = Symbol.for('youeye.link-connections');
const linkGlobal = globalThis as typeof globalThis & { [linkStateKey]?: LinkState };
const linkState: LinkState = linkGlobal[linkStateKey] ??= {
  reconcile: false, armed: false, rerun: new Set(), again: false, pass: null, failed: new Set(),
};
linkState.failed ??= new Set();

async function linkPass(deps: LinkDeps): Promise<void> {
  if (linkState.reconcile) {
    const rerun = [...linkState.rerun];
    linkState.reconcile = false;
    linkState.rerun.clear();
    try {
      await reconcileLinks(rerun, deps);
    } catch (error) {
      // Asked again by the next pass (the reconcile round's, every 30 s).
      linkState.reconcile = true;
      for (const appId of rerun) linkState.rerun.add(appId);
      console.error(`[links] The links could not be brought up to date: ${describeErrorChainForLog(error)}`);
    }
  }
  let unread = false;
  const waiting = await runPendingLinks(deps, () => { unread = true; });
  linkState.armed = unread || waiting.length > 0 || linkState.reconcile;
  if (!unread) noteFailed(await deps.load().catch(() => []));
}

/**
 * Start a link pass unless one runs (then it runs once more after). Never rejects; callers do not wait for it (an
 * install, update or uninstall never waits for another app's link file).
 */
export function startLinkPass(deps: LinkDeps = defaultLinkDeps): Promise<void> {
  linkState.again = true;
  if (!linkState.pass) {
    // Nobody's operation: a request made inside an install's or a start's hold must not lend that hold to the pass.
    linkState.pass = outsideOperation(() => (async () => {
      while (linkState.again) {
        linkState.again = false;
        await linkPass(deps);
      }
    })()).catch((error) => { console.error(`[links] Link pass failed: ${describeErrorChainForLog(error)}`); })
      .finally(() => { linkState.pass = null; });
  }
  return linkState.pass;
}

/**
 * The installed apps changed (an install, update, uninstall or restore; `rerun`: the app whose links run again):
 * bring the links up to date and run what waits, in the background.
 */
export function requestLinkReconcile(rerun?: string, deps: LinkDeps = defaultLinkDeps): Promise<void> {
  linkState.reconcile = true;
  if (rerun) linkState.rerun.add(rerun);
  return startLinkPass(deps);
}
