/**
 * The app's Docker API stand-in (manifest `exec:`).
 *
 * Spine serves it on the app's gateway (`${exec.docker_host}` = `tcp://<gateway>:2375`), answers the app's main
 * container only, and runs `docker exec` calls as `incus exec` in the sidecars the manifest names, never in another
 * app's containers (docs/architecture.md, "App doorways"). Spine keeps no app records of its own: the Control Panel
 * registers the stand-in from the app's record (install.json `execSidecars`) at install, update, rollback and restore,
 * and on every network reconcile pass; uninstall and a failed install remove it.
 */

import type { SpineAppExecRegistration, SpineAppExecStatus } from '@/lib/spine/client';
import type { InstallMetadata } from './types';

type ExecRecord = Pick<InstallMetadata, 'appId' | 'installationId' | 'containers' | 'execSidecars'>;

async function spine() {
  return (await import('@/lib/spine/client')).spineClient;
}

/** The registration for an app's record on its bridge, or null when its manifest has no `exec:`. */
export function appExecRegistration(metadata: ExecRecord, bridgeName: string): SpineAppExecRegistration | null {
  const names = metadata.execSidecars ?? [];
  if (names.length === 0) return null;
  const containers = metadata.containers ?? [];
  const main = containers.find((container) => container.primary)
    ?? containers.find((container) => container.name === 'main')
    ?? containers[0];
  if (!main?.containerName) throw new Error(`${metadata.appId} has no main container to run commands from`);
  const sidecars: Record<string, string> = {};
  for (const name of names) {
    const container = containers.find((candidate) => candidate.name === name);
    if (!container || container === main || !container.containerName) {
      throw new Error(`exec: "${name}" is not one of ${metadata.appId}'s sidecars`);
    }
    sidecars[name] = container.containerName;
  }
  return {
    appId: metadata.appId,
    ...(metadata.installationId ? { installationId: metadata.installationId } : {}),
    network: bridgeName,
    main: main.containerName,
    sidecars,
  };
}

function sameRegistration(current: SpineAppExecStatus, wanted: SpineAppExecRegistration): boolean {
  const sidecars = (value: Record<string, string> | undefined) =>
    JSON.stringify(Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right)));
  return current.listening
    && current.network === wanted.network
    && current.main === wanted.main
    && (current.installationId ?? '') === (wanted.installationId ?? '')
    && sidecars(current.sidecars) === sidecars(wanted.sidecars);
}

/** Register the app's stand-in with Spine (install, update, rollback, restore). Throws when Spine cannot serve it. */
export async function ensureAppExec(metadata: ExecRecord, bridgeName: string): Promise<void> {
  const wanted = appExecRegistration(metadata, bridgeName);
  if (!wanted) return;
  const status = await (await spine()).putAppExec(wanted);
  if (!status.listening) {
    throw new Error(`Spine could not serve ${metadata.appId}'s Docker API on ${status.address}: ${status.error ?? 'not listening'}`);
  }
}

/**
 * Remove the app's stand-in (uninstall, a failed install, a cleanup from the record, an update whose manifest dropped
 * `exec:`). True when Spine had one; an app without one is not an error.
 */
export async function removeAppExec(appId: string): Promise<boolean> {
  const { removed } = await (await spine()).deleteAppExec(appId);
  return removed === true;
}

/**
 * Keep Spine's registration equal to the app's record: register what is missing or different. Called by every network
 * reconcile pass. The stand-in is a doorway, not the app's isolation: nothing here may stop the app. So Spine being
 * unreachable or slow (a restart, a core update's trial restart, its restore at start) is logged and the next pass
 * tries again, and so is a registration Spine refuses. Only a definite difference, seen in the read-only audit,
 * throws: that sends the app to the locked repair pass, which registers it.
 */
export async function reconcileAppExec(
  metadata: ExecRecord,
  bridgeName: string,
  options: { audit: boolean },
): Promise<void> {
  let wanted: SpineAppExecRegistration | null;
  try {
    wanted = appExecRegistration(metadata, bridgeName);
  } catch (error) {
    console.warn(`[app-exec] ${metadata.appId}: its record names no usable exec: sidecars:`, error);
    return;
  }
  if (!wanted) return;
  let apps: SpineAppExecStatus[];
  try {
    ({ apps } = await (await spine()).listAppExec());
  } catch (error) {
    console.warn(`[app-exec] ${metadata.appId}: Spine did not answer for its Docker API stand-in; the next pass tries again:`, error);
    return;
  }
  const current = apps.find((app) => app.appId === metadata.appId);
  if (current && sameRegistration(current, wanted)) return;
  if (options.audit) throw new Error('Network audit requires a fresh admitted repair');
  try {
    await ensureAppExec(metadata, bridgeName);
  } catch (error) {
    console.warn(`[app-exec] ${metadata.appId}: its Docker API stand-in could not be registered; the next pass tries again:`, error);
  }
}

/**
 * After an update or its rollback (the reopen): register the stand-in from the app's current record, or remove it when
 * the record has no `exec:` (an update that dropped it, or the rollback of one that added it). An app that never had
 * `exec:` is not held up by Spine: a failed check is logged.
 */
export async function syncAppExecFromRecord(appId: string): Promise<void> {
  const { readInstallMetadata } = await import('./metadata');
  const metadata = await readInstallMetadata(appId);
  if (metadata?.execSidecars?.length) {
    const { getAppNetworkLease } = await import('@/lib/incus/app-network');
    const lease = await getAppNetworkLease(appId);
    if (!lease) throw new Error(`${appId} has exec: but no app network`);
    await ensureAppExec(metadata, lease.bridgeName);
    return;
  }
  try {
    const client = await spine();
    const { apps } = await client.listAppExec();
    if (apps.some((app) => app.appId === appId)) await client.deleteAppExec(appId);
  } catch (error) {
    console.warn(`[app-exec] Could not check ${appId} for a Docker API stand-in to remove:`, error);
  }
}
