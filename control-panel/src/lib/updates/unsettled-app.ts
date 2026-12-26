/**
 * A System update is refused while the last start or stop of an app goes on by its record. Spine's reason holds the
 * app's id (`AppUnsettledError`, spine/internal/systemupdate); people read its name.
 */
import type { CoreUpdateStatus } from '@/lib/spine/client';

type NameOf = (appId: string) => Promise<string>;

/** The installed app's name; its id when its manifest can't be read. */
async function installedName(appId: string): Promise<string> {
  const { readInstalledAppManifest } = await import('@/lib/market/frozen-manifest');
  return readInstalledAppManifest(appId).then(manifest => manifest.metadata.name).catch(() => appId);
}

/** The app whose start or stop a refused update waited for, by Spine's reason; null for another reason. */
export async function unsettledApp(reason: string | undefined, nameOf: NameOf = installedName): Promise<string | null> {
  const appId = /the last start or stop of ([a-z0-9][a-z0-9_.-]*) has not finished/.exec(reason ?? '')?.[1];
  return appId ? nameOf(appId) : null;
}

/** The status with that app's name beside its id. */
export async function nameUnsettledApp<T extends CoreUpdateStatus>(status: T, nameOf: NameOf = installedName): Promise<T> {
  const steps = status.transaction?.steps;
  if (!steps?.some(step => step.code === 'app_unsettled' && step.app)) return status;
  return { ...status, transaction: { ...status.transaction!, steps: await Promise.all(steps.map(async step =>
    step.code === 'app_unsettled' && step.app ? { ...step, app_name: await nameOf(step.app) } : step)) } };
}
