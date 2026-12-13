/**
 * The parts of the System the automatic updates install at night (`job.ts`, `SystemPartUpdate`): the system containers
 * whose pinned image differs from what runs (Pi-hole, Caddy, PostgreSQL on its files' major) and YouEye AI when its
 * channel offers a newer release this YouEye can run. Each goes through the path the owner's Update button takes
 * (lib/apps/system-container-update.ts, lib/apps/lxd-updater.ts), with its rollback.
 */

import type { AutomaticUpdateResult, SystemPartId, SystemPartUpdate } from './job';

/** A system container's app id from its image id (PostgreSQL's image is `postgresql`, its app `postgres`). */
const CONTAINER_PART: Record<string, SystemPartId> = { pihole: 'pihole', caddy: 'caddy', postgresql: 'postgres' };

/** The major of a PostgreSQL version ("18.7" → 18). */
function majorOf(version: string | undefined): number | null {
  const match = /^(\d+)/.exec(version ?? '');
  return match ? Number(match[1]) : null;
}

/**
 * What a system container's plan offers the night, or null. Only a tracked container (one with a recorded pin: an
 * untracked one is adopted by hand) whose pin differs from what runs; PostgreSQL only on the major it runs (a major
 * moves with a System update, and the plan never offers one).
 */
export function containerPartOf(plan: {
  id: string; exists: boolean; trackingStatus: string; updateAvailable: boolean; currentVersion?: string; desiredVersion: string;
}, name: string): SystemPartUpdate | null {
  const id = CONTAINER_PART[plan.id];
  if (!id || !plan.exists || plan.trackingStatus !== 'tracked' || !plan.updateAvailable || !plan.currentVersion) return null;
  if (id === 'postgres' && majorOf(plan.currentVersion) !== majorOf(plan.desiredVersion)) return null;
  return { id, name, from: plan.currentVersion, version: plan.desiredVersion };
}

/** What YouEye AI's channel check offers the night, or null (none, or a release that needs a newer YouEye). */
export function pointerPartOf(check: { hasUpdate: boolean; needsYouEye?: string; installedVersion?: string; latestVersion?: string } | null,
  name: string): SystemPartUpdate | null {
  if (!check?.hasUpdate || check.needsYouEye || !check.installedVersion || !check.latestVersion) return null;
  return { id: 'pointer', name, from: check.installedVersion, version: check.latestVersion };
}

async function definition(id: SystemPartId) {
  const { APP_DEFINITIONS } = await import('@/lib/apps/definitions');
  const def = APP_DEFINITIONS.find(candidate => candidate.id === id);
  if (!def) throw new Error(`No definition of ${id}`);
  return def;
}

/** Every part with an update the night may install, in no particular order (the job orders them). */
export async function readSystemParts(): Promise<SystemPartUpdate[]> {
  const { planSystemUpdates } = await import('@/lib/infrastructure/system-updater');
  const { APP_DEFINITIONS } = await import('@/lib/apps/definitions');
  const names = new Map(APP_DEFINITIONS.map(def => [def.id, def.displayName] as const));
  const parts: SystemPartUpdate[] = [];
  for (const plan of await planSystemUpdates()) {
    const id = CONTAINER_PART[plan.id];
    const part = id ? containerPartOf(plan, names.get(id) ?? id) : null;
    if (part) parts.push(part);
  }
  const { checkLxdAppUpdate } = await import('@/lib/apps/lxd-updates');
  const pointer = await definition('pointer');
  const part = pointerPartOf(await checkLxdAppUpdate(pointer).catch(() => null), pointer.displayName);
  if (part) parts.push(part);
  return parts;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Update one part to exactly `version` through its manual path; what the job records of it. */
export async function runSystemPartUpdate(id: SystemPartId, version: string): Promise<AutomaticUpdateResult> {
  const part = (await readSystemParts()).find(candidate => candidate.id === id);
  // Updated meanwhile (someone clicked), or the pin or the channel moved on: nothing of this attempt to do.
  if (!part) return { kind: 'unchanged' };
  if (part.version !== version) return { kind: 'not-started', code: 'version-changed' };
  const { isLifecycleBusy } = await import('@/lib/http/lifecycle-busy');
  return id === 'pointer' ? updatePointer(part, isLifecycleBusy) : updateContainer(part, isLifecycleBusy);
}

async function updateContainer(part: SystemPartUpdate, isBusy: (error: unknown) => boolean): Promise<AutomaticUpdateResult> {
  const { updateSystemContainerAtNight } = await import('@/lib/apps/system-container-update');
  const log = (event: { status: string; message: string }) => {
    if (event.status === 'error' || event.status === 'success') console.log(`[auto-update] ${part.id}: ${event.message}`);
  };
  let result;
  try {
    result = await updateSystemContainerAtNight(await definition(part.id), log);
  } catch (error) {
    // A backup, a restore or a click holds the container (system-container-lock.ts): asked again on the next tick.
    if (isBusy(error) || (error as { code?: unknown } | null)?.code === 'system-container-busy') return { kind: 'busy' };
    console.warn(`[auto-update] The update of ${part.id} could not start: ${messageOf(error)}`);
    return { kind: 'not-started', code: (error as { code?: string })?.code === 'critical-issue-open' ? 'critical-issue-open' : 'update-error' };
  }
  if (result.success) {
    return result.plan.updateAvailable
      ? { kind: 'installed', from: result.previousVersion ?? part.from, to: result.newVersion ?? part.version }
      : { kind: 'unchanged' };
  }
  console.warn(`[auto-update] The update of ${part.id} failed: ${result.message}`);
  if (!result.changed) return { kind: 'not-started', code: 'update-refused' };
  return result.rolledBack ? { kind: 'rolled-back', code: 'rolled-back' } : { kind: 'recovery-required', code: 'recovery-required' };
}

async function updatePointer(part: SystemPartUpdate, isBusy: (error: unknown) => boolean): Promise<AutomaticUpdateResult> {
  const { updateLXDApp } = await import('@/lib/apps/lxd-updater');
  // lib/pointer/runtime.ts replacePointerRuntime: after `stopping` it refuses (nothing changed) or stops the old
  // container and sets it aside; from `rebuilding` on (the new container) a failure puts the old one back, or says
  // it could not.
  let stopping = false;
  let creating = false;
  let completed = false;
  try {
    await updateLXDApp(await definition('pointer'), (event) => {
      if (event.stage === 'stopping') stopping = true;
      else if (stopping && event.stage === 'rebuilding') creating = true;
      if (event.stage === 'completed') completed = true;
      if (event.stage === 'completed' || event.stage === 'failed') console.log(`[auto-update] pointer: ${event.message}`);
    });
  } catch (error) {
    // The codes of runtime.ts's PointerReplacementError (read by value: an error crosses bundles), before busy: a
    // put-back that failed may name a busy lock in its message.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'pointer-not-put-back') {
      console.warn(`[auto-update] The update of YouEye AI failed: ${messageOf(error)}`);
      return { kind: 'recovery-required', code: 'recovery-required' };
    }
    if (isBusy(error)) return { kind: 'busy' };
    const message = messageOf(error);
    console.warn(`[auto-update] The update of YouEye AI failed: ${message}`);
    if (creating) return { kind: 'rolled-back', code: 'rolled-back' };
    // Refused before the old container was touched (an earlier update not settled, no container).
    if (!stopping || code === 'pointer-update-refused') return { kind: 'not-started', code: 'update-error' };
    // Stopped, but not set aside: it may not run.
    return { kind: 'recovery-required', code: 'recovery-required' };
  }
  // Without a replacement it was already up to date (or only its release name changed): nothing to record.
  if (!completed || !creating) return { kind: 'unchanged' };
  return { kind: 'installed', from: part.from, to: part.version };
}
