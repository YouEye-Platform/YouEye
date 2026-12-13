/**
 * What an app's dashboard registration (`POST /api/v1/apps/register` on the dashboard) carries besides the app
 * itself: the Market bundle that installed it, so the dashboard keeps a bundle's apps in one folder, and whether
 * this registration is for a fresh install, so the dashboard places a new app once (a restore or a reconcile
 * registers the app again and never moves it).
 */
import type { InstallBundleRecord } from './types';

const MAX_BUNDLE_ID = 128;
const MAX_BUNDLE_NAME = 200;

/**
 * A well-formed bundle record, or undefined. Records are read from install.json files and backups, so anything else
 * (an older record without one, a damaged value) is left out rather than refused.
 */
export function bundleRecordOf(value: unknown): InstallBundleRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { id, name } = value as { id?: unknown; name?: unknown };
  if (typeof id !== 'string' || typeof name !== 'string') return undefined;
  const trimmedId = id.trim();
  const trimmedName = name.trim();
  if (!trimmedId || !trimmedName || trimmedId.length > MAX_BUNDLE_ID || trimmedName.length > MAX_BUNDLE_NAME) return undefined;
  return { id: trimmedId, name: trimmedName };
}

/** The install record's `bundle` field for an install config: present only when the bundle installer set one. */
export function installBundleField(config: { bundle?: unknown }): { bundle?: InstallBundleRecord } {
  const bundle = bundleRecordOf(config.bundle);
  return bundle ? { bundle } : {};
}

export interface UIRegistrationExtras {
  bundle?: InstallBundleRecord;
  new_install?: true;
}

/**
 * The registration's extra fields for an install record. `newInstall` is true only for the install engine's fresh
 * install (a reinstall that takes over kept data included); a restore and the reconciler leave it out.
 */
export function uiRegistrationExtras(meta: { bundle?: unknown }, options: { newInstall?: boolean } = {}): UIRegistrationExtras {
  return {
    ...installBundleField(meta),
    ...(options.newInstall === true ? { new_install: true as const } : {}),
  };
}
