/**
 * "Can reach devices on your home network": an installed app's switch (Settings → Apps → the app, `youeye app
 * network`). The change rewrites the app's egress policy and its bridge's NAT at once, without a restart; the record
 * keeps it, so the reconciler, an update and a restore keep it too (app-reach.ts).
 *
 * Connections to other apps, the app's own web page (through Caddy) and its sign-in never depend on it: they use the
 * app's own network, its gateway and the box's own address, which the policy always leaves open.
 */

import { manifestAsksLan } from './app-reach';
import { recordJoinsHomeNetwork } from './home-network';
import type { AppManifest, InstallMetadata } from './types';

export interface AppLanAccessStatus {
  appId: string;
  /** Whether the app may reach devices on the home network now. */
  lanAccess: boolean;
  /**
   * False: the app was installed before the switch existed and was never changed; it reaches the home network
   * whenever it reaches the internet, as before.
   */
  recorded: boolean;
  /** Whether its manifest asks for the home network (`lan_access:` or `lan:`), and why (null: no reason given). */
  asks: boolean;
  reason: string | null;
  /** The app joined the home network itself (`lan:`, its own address there): no switch then. */
  joined: boolean;
  /** Whether it may reach the internet (null: the app has no network bridge). */
  internet: boolean | null;
  /**
   * An away-from-home app (`remote_access:`): its "Your whole home network" switch (remote-access.ts) sets this, so
   * the settings page shows that switch instead of this one.
   */
  awayFromHome: boolean;
}

export interface LanAccessDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  saveMetadata(meta: InstallMetadata): Promise<void>;
  readManifest(appId: string): Promise<AppManifest>;
  /** Whether the app's bridge NATs now (null: no bridge). */
  readNat(appId: string): Promise<boolean | null>;
  /** Rewrite the app's egress policy and its bridge's NAT from the record, and read them back. */
  applyReach(meta: InstallMetadata): Promise<void>;
}

/**
 * Write the app's egress policy and its bridge's NAT from its record, in the order that never opens more than either
 * choice allows on the way: NAT off before the policy, NAT on after it.
 */
export async function applyRecordedReach(meta: InstallMetadata): Promise<void> {
  const network = await import('@/lib/incus/app-network');
  const containers = (meta.containers ?? []).map((container) => container.containerName).filter(Boolean);
  const nat = network.appNatWanted(meta);
  if (nat === false) await network.setAppNetworkNAT(meta.appId, false);
  await network.applyAppEgressAcl(meta.appId, containers, network.appEgressOptionsOf(meta));
  if (nat === true) await network.setAppNetworkNAT(meta.appId, true);
}

async function serverDeps(): Promise<LanAccessDeps> {
  const { readInstallMetadata, saveInstallMetadata } = await import('./metadata');
  const { readInstalledAppManifest } = await import('./frozen-manifest');
  const network = await import('@/lib/incus/app-network');
  return {
    readMetadata: readInstallMetadata,
    saveMetadata: saveInstallMetadata,
    readManifest: readInstalledAppManifest,
    readNat: network.readAppNetworkNAT,
    applyReach: applyRecordedReach,
  };
}

export class LanAccessError extends Error {
  constructor(readonly status: number, message: string, readonly code?: 'joined' | 'installing' | 'not-found' | 'away-from-home') {
    super(message);
    this.name = 'LanAccessError';
  }
}

function statusOf(meta: InstallMetadata, manifest: AppManifest | null, nat: boolean | null): AppLanAccessStatus {
  const recorded = typeof meta.lanAccess === 'boolean';
  const joined = recordJoinsHomeNetwork(meta);
  const internet = typeof meta.internet === 'boolean' ? meta.internet : nat;
  return {
    appId: meta.appId,
    lanAccess: joined || (recorded ? meta.lanAccess === true : nat === true),
    recorded,
    asks: manifest ? manifestAsksLan(manifest) : false,
    reason: manifest?.lanAccess?.reason ?? manifest?.lan?.reason ?? null,
    joined,
    internet: nat === null ? null : internet,
    awayFromHome: Boolean(manifest?.capabilities?.remote_access),
  };
}

async function readManifestOrNull(call: LanAccessDeps, appId: string): Promise<AppManifest | null> {
  try {
    return await call.readManifest(appId);
  } catch {
    return null;
  }
}

/** The app's switch, for its settings page and the CLI. */
export async function appLanAccessStatus(appId: string, deps?: LanAccessDeps): Promise<AppLanAccessStatus> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new LanAccessError(404, 'Installed app not found', 'not-found');
  return statusOf(meta, await readManifestOrNull(call, appId), await call.readNat(appId));
}

/**
 * Turn the switch on or off. The caller holds the app (`withAppLifecycle`). A record from before the switch gets
 * its internet choice too (what its bridge does now), so turning the home network on never opens the internet.
 */
export async function changeAppLanAccess(appId: string, change: { lanAccess?: unknown }, deps?: LanAccessDeps): Promise<AppLanAccessStatus> {
  const call = deps ?? await serverDeps();
  if (typeof change.lanAccess !== 'boolean') throw new LanAccessError(400, 'Give lanAccess: true or false');
  const meta = await call.readMetadata(appId);
  if (!meta) throw new LanAccessError(404, 'Installed app not found', 'not-found');
  if (meta.lifecycleState === 'installing') throw new LanAccessError(409, 'The app is still being installed', 'installing');
  if (recordJoinsHomeNetwork(meta)) {
    throw new LanAccessError(409, 'The app is on your home network with its own address: turn "Join your home network" off first', 'joined');
  }
  const manifest = await readManifestOrNull(call, appId);
  if (manifest?.capabilities?.remote_access) {
    throw new LanAccessError(409, 'Change it with "Your whole home network" under Away from home in the app\'s settings', 'away-from-home');
  }
  const nat = await call.readNat(appId);
  if (nat === null) throw new LanAccessError(409, 'The app has no network of its own');
  if (typeof meta.internet !== 'boolean') meta.internet = nat;
  meta.lanAccess = change.lanAccess;
  // The record first: if the policy can't be written now, the reconciler writes it from the record.
  await call.saveMetadata(meta);
  await call.applyReach(meta);
  return statusOf(meta, manifest, await call.readNat(appId));
}
