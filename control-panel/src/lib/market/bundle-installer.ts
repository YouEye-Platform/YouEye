/**
 * Bundle install-and-wire engine.
 *
 * Installs a bundle's member apps in order (skipping already-installed ones), then
 * auto-approves the bundle's declared app→app connections — re-wiring members that were
 * already installed. Idempotent: re-running on a partially-installed bundle installs the
 * missing members and (re)wires the connections without erroring.
 *
 * Reuses existing primitives only: the per-app install engine (`installApp`), the
 * connection approve flow (`connectApps`: an existing connection is reused),
 * and shared storage groups (realized by each member's `storageGroup` volume at install).
 */

import { connectInstalledApp, installApp } from './engine';
import { logOperationFailure, sanitiseInstallEvent, sensitivitySafeInstallError } from './install-tracker';
import { isMarketAppUnavailable } from './catalog';
import { resolveInstallVersion, type InstallVersion } from './install-source';
import { isKeptDataRefusal } from './kept-source';
import { isMarketSourceConsentError } from './source';
import { listInstalledApps } from './metadata';
import { connectApps } from '../bridges/manager';
import { forgetBridgeSuggestion } from '../bridges/suggestions';
import { settingsService } from '../settings';
import type { BundleMemberFolders } from './household-folders';
import type { InstallConfig, InstallEvent, InstallEventCallback, MarketBundle } from './types';

async function platformDomain(): Promise<string> {
  const settings = await settingsService.getRaw();
  const domain = typeof settings.domain === 'string' ? settings.domain.trim() : '';
  if (!domain) throw new Error('Platform domain is not configured');
  return domain;
}

/**
 * A bundle with a member that asks the owner for values (a required `inputs:` entry, such as an API key) installs
 * nothing: the bundle installs without asking per member, so that member is installed on its own first.
 */
export class BundleInputsError extends Error {
  readonly code = 'input-required';
  constructor(readonly apps: string[]) {
    super(`${apps.join(', ')} ${apps.length > 1 ? 'ask' : 'asks'} for values only you have (such as an API key). `
      + `Install ${apps.length > 1 ? 'them' : 'it'} on its own first, then install the bundle again.`);
    this.name = 'BundleInputsError';
  }
}

/** A bundle with a member whose household folders this box can't give installs nothing (docs/market.md "Bundles"). */
export class BundleFoldersRefusedError extends Error {
  constructor(readonly apps: BundleMemberFolders[]) {
    super(`${apps.map((app) => `${app.name} can't be installed on this box: ${app.problems.join('. ')}`).join('. ')}. Nothing was installed.`);
    this.name = 'BundleFoldersRefusedError';
  }
}

type ResolvedMembers = Map<string, InstallVersion>;

/**
 * The members a bundle would install, by id, in its order, and why each other one can't be read (it is not installed).
 * A member in `adopt` comes back in the version its kept data has (install-source.ts), the others as the bundle's own
 * source (the official Market when it names none) offers them.
 */
async function membersToInstall(bundle: MarketBundle, installed: Set<string>, adopt: string[]): Promise<{ members: ResolvedMembers; unread: Map<string, unknown> }> {
  const members: ResolvedMembers = new Map();
  const unread = new Map<string, unknown>();
  for (const appId of bundle.members) {
    if (installed.has(appId)) continue;
    try {
      members.set(appId, await resolveInstallVersion({ appId, sourceId: bundle.sourceId, adoptRetainedData: adopt.includes(appId) }));
    } catch (error) {
      unread.set(appId, error);
    }
  }
  return { members, unread };
}

async function foldersOf(members: ResolvedMembers): Promise<BundleMemberFolders[]> {
  const { previewBundleFolders } = await import('./household-folders');
  return previewBundleFolders([...members.values()].map(({ manifest, source }) => ({ manifest, sourceId: source.sourceId ?? null })));
}

/**
 * What the members a bundle would install get of the household folders, for the question before it. Writes nothing.
 * Throws when a member can't be read now: its folders would go unsaid. One its market doesn't offer this box is left
 * out, since the bundle can't install it. A member with kept data is looked at in the version that comes back: the
 * bundle installs only once the owner takes that data back; one whose data can't come back is left to that question.
 */
export async function bundleFolders(bundle: MarketBundle): Promise<BundleMemberFolders[]> {
  const installed = new Set((await listInstalledApps()).map((meta) => meta.appId));
  const { members, unread } = await membersToInstall(bundle, installed, bundle.members);
  // An Added app's kept data needs a word for its publisher, which a bundle doesn't ask for.
  const leftToTheQuestion = (error: unknown) => isKeptDataRefusal(error)
    || (isMarketSourceConsentError(error) && ['publisher-not-trusted', 'setup-not-allowed'].includes(error.code));
  for (const error of unread.values()) if (!isMarketAppUnavailable(error) && !leftToTheQuestion(error)) throw error;
  return foldersOf(members);
}

export interface BundleInstallResult {
  bundleId: string;
  members: { appId: string; status: 'installed' | 'already-installed' | 'failed'; error?: string }[];
  /**
   * `setup-failed`: connected, but the consumer's connect file failed; `error` is its redacted reason and the
   * household tries again from the app's Connections once the app is fixed.
   */
  connections: { from: string; to: string; status: 'wired' | 'pending' | 'setup-failed' | 'failed'; error?: string }[];
}

/** Who installs the bundle, as the single install route resolves it. */
export interface BundleInstallOptions {
  /** The administrator's identity: a member removed before reopens its admission policy only for its owner. */
  admissionActorId?: string;
  /** Members whose retained data the owner chose to reinstall with (the install dialog's adoption question). */
  adoptRetainedData?: string[];
  /** The YouEye ID person installing it: its connections are theirs (`Bridge.person`). */
  person?: string;
}

/**
 * Install + wire a bundle. Emits InstallEvents through `onEvent` so the caller can stream
 * progress (SSE), and returns a structured per-member / per-connection result.
 */
export async function installBundle(
  bundle: MarketBundle,
  onEvent: InstallEventCallback,
  signal?: AbortSignal,
  options: BundleInstallOptions = {},
): Promise<BundleInstallResult> {
  const result: BundleInstallResult = { bundleId: bundle.id, members: [], connections: [] };
  const installedMetas = await listInstalledApps();
  const installed = new Set(installedMetas.map((m) => m.appId));
  const domain = await platformDomain();
  const totalSteps = bundle.members.length + bundle.connections.length;
  let step = 0;

  // Before anything is installed: a member to install that needs values from the owner, or household folders this box
  // can't give, stops the bundle.
  const { members: resolvedMembers, unread } = await membersToInstall(bundle, installed, options.adoptRetainedData ?? []);
  const needsValues = [...resolvedMembers].filter(([, { manifest }]) => manifest.inputs?.some((input) => input.required))
    .map(([memberId, { manifest }]) => manifest.metadata.name || memberId);
  if (needsValues.length) throw new BundleInputsError(needsValues);
  const refused = (await foldersOf(resolvedMembers)).filter((member) => member.problems.length);
  if (refused.length) throw new BundleFoldersRefusedError(refused);

  // 1. Install missing members in order (providers before consumers). Shared storage
  //    groups are realized by each member's `storageGroup` volume during its install.
  // Every member is recorded with the source it comes from. A custom source the owner has not accepted is refused.
  for (const memberId of bundle.members) {
    step++;
    if (installed.has(memberId)) {
      result.members.push({ appId: memberId, status: 'already-installed' });
      onEvent({ step, totalSteps, status: 'skipped', message: `${memberId} already installed`, phase: 'install' });
      continue;
    }
    try {
      // Only a member the checks above read is installed.
      const resolved = resolvedMembers.get(memberId);
      if (!resolved) throw unread.get(memberId);
      const { manifest, source } = resolved;
      const config: InstallConfig = {
        appId: memberId,
        subdomain: (manifest.metadata.defaultSubdomain || memberId).toLowerCase(),
        domain,
        ...source,
        // Bundle members stay household-only (the owner is not asked per member).
        publicAccess: false,
        // The bundle installs these members and wires its connections after them (below): the member's line counts
        // neither as left "to approve" or waited for.
        bundleWiring: { members: bundle.members, connections: bundle.connections.map(({ from, to }) => ({ from, to })) },
        // Recorded with the app and sent to the dashboard, which keeps the bundle's apps in one folder. A member
        // installed before keeps its own place.
        bundle: { id: bundle.id, name: bundle.name },
        // A member removed before installs again like a single app: the owner reopens its policy, and its
        // retained data is adopted only when the owner said so.
        ...(options.admissionActorId ? { admissionActorId: options.admissionActorId } : {}),
        ...(options.adoptRetainedData?.includes(memberId) ? { adoptRetainedData: true } : {}),
      };
      onEvent({ step, totalSteps, status: 'running', message: `Installing ${manifest.metadata.name}…`, phase: 'install' });
      const memberEvent = (e: InstallEvent) => onEvent(sanitiseInstallEvent({ ...e, step, totalSteps }));
      await installApp(manifest, config, memberEvent, signal);
      // A member has no ticked connections (the bundle wires its own below): only the line about what waits.
      await connectInstalledApp(manifest, config, memberEvent, { step, totalSteps });
      installed.add(memberId);
      result.members.push({ appId: memberId, status: 'installed' });
      onEvent({ step, totalSteps, status: 'success', message: `Installed ${manifest.metadata.name}`, phase: 'install' });
    } catch (err) {
      logOperationFailure(`Bundle ${bundle.id} member ${memberId}`, err);
      const msg = sensitivitySafeInstallError(err);
      result.members.push({ appId: memberId, status: 'failed', error: msg });
      onEvent({ step, totalSteps, status: 'error', message: `Failed to install ${memberId}: ${msg}`, phase: 'install' });
    }
  }

  // 2. Auto-approve the declared connections — re-wires already-installed members too.
  for (const conn of bundle.connections) {
    step++;
    if (!installed.has(conn.from) || !installed.has(conn.to)) {
      result.connections.push({ from: conn.from, to: conn.to, status: 'pending' });
      onEvent({ step, totalSteps, status: 'skipped', message: `Connection ${conn.from} → ${conn.to} pending (member not installed)`, phase: 'verify' });
      continue;
    }
    try {
      onEvent({ step, totalSteps, status: 'running', message: `Connecting ${conn.from} → ${conn.to}…`, phase: 'verify' });
      const { activated, waitingFor, setupFailed } = await connectApps(conn.from, conn.to, 'bundle', options.person ? { person: options.person } : {});
      // Each member's install suggested the pair; the bundle approved it, so it is not listed as waiting.
      await forgetBridgeSuggestion(conn.from, conn.to).catch((error) =>
        logOperationFailure(`Bundle ${bundle.id} suggestion ${conn.from} → ${conn.to}`, error));
      if (activated && setupFailed) {
        // Connected, but its setup failed: never reported as wired.
        result.connections.push({ from: conn.from, to: conn.to, status: 'setup-failed', error: setupFailed.reason });
        onEvent({ step, totalSteps, status: 'error', phase: 'verify',
          message: `Connected ${conn.from} → ${conn.to}, but setup failed: ${setupFailed.reason}` });
        continue;
      }
      result.connections.push({ from: conn.from, to: conn.to, status: activated ? 'wired' : 'pending' });
      const message = activated ? `Connected ${conn.from} → ${conn.to}`
        : waitingFor ? `Connection ${conn.from} → ${conn.to} approved; it is set up when ${waitingFor} starts`
        : `Bridged (target pending) ${conn.from} → ${conn.to}`;
      onEvent({ step, totalSteps, status: activated ? 'success' : 'warning', message, phase: 'verify' });
    } catch (err) {
      logOperationFailure(`Bundle ${bundle.id} connection ${conn.from} → ${conn.to}`, err);
      result.connections.push({ from: conn.from, to: conn.to, status: 'failed', error: 'The connection could not be set up' });
      onEvent({ step, totalSteps, status: 'error', message: `Failed to connect ${conn.from} → ${conn.to}`, phase: 'verify' });
    }
  }

  const failed = [...result.members.filter((m) => m.status === 'failed').map((m) => m.appId),
    ...result.connections.filter((c) => c.status === 'failed' || c.status === 'setup-failed').map((c) => `${c.from} → ${c.to}`)];
  onEvent(failed.length
    ? { step: totalSteps, totalSteps, status: 'error', message: `Bundle "${bundle.name}" finished with failures: ${failed.join(', ')}`, phase: 'verify' }
    : { step: totalSteps, totalSteps, status: 'success', message: `Bundle "${bundle.name}" install-and-wire complete`, phase: 'verify' });
  return result;
}
