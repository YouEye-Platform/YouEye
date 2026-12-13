/**
 * What an install lets the app reach beyond its own network, and who may use it: the choices an install records.
 *
 * - `internet`: the bridge NATs (manifest `internet:`, or the installer's choice).
 * - `lanAccess`: "Can reach devices on your home network". On at install only when the manifest asks for it
 *   (`lan_access:`, or `lan:`, which joins the home network). Off, the app's own NIC rejects the home network's
 *   address ranges (`appEgressRuleList`); Connections, its gateway and the box's own address stay reachable.
 * - A record from before these existed has neither field: the app keeps what it had (the home network reachable
 *   whenever the bridge NATs). A restore carries the backed-up record's fields, and only those it held.
 */

import type { AppManifest, InstallConfig, InstallMetadata } from './types';

/** Whether the manifest asks for the home network: `lan_access:`, or `lan:` (joining it). */
export function manifestAsksLan(manifest: Pick<AppManifest, 'lanAccess' | 'lan'>): boolean {
  return Boolean(manifest.lanAccess || manifest.lan);
}

/** Whether the manifest's containers ask for the internet (`internet: true`). */
export function manifestAsksInternet(manifest: Pick<AppManifest, 'containers'>): boolean {
  return manifest.containers.some((container) => container.network === 'internet');
}

export interface InstallReach {
  /** What the install record keeps (absent fields stay absent: see the module comment). */
  record: Pick<InstallMetadata, 'lanAccess' | 'internet'>;
  /** Whether the bridge keeps NAT after the install. */
  nat: boolean;
  /**
   * The egress choices while the install runs: the home network as recorded, the internet open (the bridge NATs so
   * setup steps and first starts can download). An app without the internet but with the home network gets its
   * internet rejects after the install (`internetClosedAfterInstall`).
   */
  installing: Pick<InstallMetadata, 'lanAccess'>;
  internetClosedAfterInstall: boolean;
}

function withInstalling(record: InstallReach['record'], nat: boolean): InstallReach {
  return {
    record,
    nat,
    installing: typeof record.lanAccess === 'boolean' ? { lanAccess: record.lanAccess } : {},
    internetClosedAfterInstall: record.lanAccess === true && record.internet === false,
  };
}

/** The reach an install gives the app, from the manifest and the installer's (or the restored record's) choices. */
export function installReach(
  manifest: Pick<AppManifest, 'lanAccess' | 'lan' | 'containers'>,
  config: Pick<InstallConfig, 'allowInternet' | 'lanAccess' | 'restoredReach'>,
): InstallReach {
  const asksInternet = manifestAsksInternet(manifest);
  if (config.restoredReach) {
    const restored = config.restoredReach;
    const record: InstallReach['record'] = {
      ...(typeof restored.lanAccess === 'boolean' ? { lanAccess: restored.lanAccess } : {}),
      ...(typeof restored.internet === 'boolean' ? { internet: restored.internet } : {}),
    };
    const internet = record.internet ?? config.allowInternet ?? asksInternet;
    return withInstalling(record, internet || record.lanAccess === true);
  }
  const internet = typeof config.allowInternet === 'boolean' ? config.allowInternet : asksInternet;
  const lanAccess = typeof config.lanAccess === 'boolean' ? config.lanAccess : manifestAsksLan(manifest);
  return withInstalling({ lanAccess, internet }, internet || lanAccess);
}

/**
 * Who may use a new install: the installer's choice, else `owner` ("Only me") for a manifest with
 * `default_access: owner` or an app that signs in with YouEye only (everyone let in is its administrator), else
 * everyone. The dialog, the CLI and Pointer installs all come here; with no acting
 * person (a CLI install as root) the admission policy's owner is the box's owner.
 */
export function installAccessMode(
  manifest: Pick<AppManifest, 'defaultAccess'>,
  config: Pick<InstallConfig, 'accessMode'> & Partial<Pick<InstallConfig, 'youeyeSignIn'>>,
): 'all_users' | 'owner' {
  if (config.accessMode === 'owner' || config.accessMode === 'all_users') return config.accessMode;
  return manifest.defaultAccess === 'owner' || config.youeyeSignIn === true ? 'owner' : 'all_users';
}

/** The backed-up record's reach fields for a restore (`InstallConfig.restoredReach`): only those it held. */
export function restoredReachOf(record: Record<string, unknown> | null | undefined): NonNullable<InstallConfig['restoredReach']> {
  return {
    ...(typeof record?.lanAccess === 'boolean' ? { lanAccess: record.lanAccess } : {}),
    ...(typeof record?.internet === 'boolean' ? { internet: record.internet } : {}),
  };
}
