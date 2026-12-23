/**
 * Queueing the setup's picks as the owner (`app-picks.ts`): each pick goes through what `/api/market/install` checks
 * (`readInstallRequest`, `prepareInstall`), then waits its turn in the app queue (`queueInstall`). The owner is the
 * claimed owner of the setup session (`setupOwnerId`); their YouEye ID account is the AI Settings user; the install
 * makes no connections for a person, as setup's own steps don't.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { activeAppJob, isAppQueueStopped } from '@/lib/market/app-queue';
import { prepareInstall, queueInstall, readInstallRequest } from '@/lib/market/install-jobs';
import type { InstallConfig } from '@/lib/market/types';
import { getInstalledApp } from '@/lib/market/installed-apps';
import { getUserById } from '@/lib/identity/store';
import { isIdentityUnavailable } from '@/lib/identity/internal-api';
import { settingsService } from '@/lib/settings';
import { confirmSetupAppPicks, skipCodeOf, type ConfirmResult, type PickQueueResult } from './app-picks';

export interface PicksOwner { id: string; username: string }

/** A refusal that says "not now" (a 5xx): tried again, then skipped. A 423 (an open critical issue) is skipped at once. */
export class PickBusyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'PickBusyError';
  }
}

function skipOrWait(refusal: { status: number; body: Record<string, unknown> }): PickQueueResult {
  const reason = String(refusal.body.error ?? 'The install was refused');
  if (refusal.status >= 500) throw new PickBusyError(refusal.status, reason);
  return { state: 'skipped', code: skipCodeOf(refusal), reason };
}

/**
 * Queue one pick as the owner. Throws a `PickBusyError` for a refusal worth waiting out, YouEye ID's own error when it
 * does not answer, and whatever else goes wrong (the queue stopped, a store failing).
 */
export async function queuePickAsOwner(appId: string, owner: PicksOwner): Promise<PickQueueResult> {
  if (await getInstalledApp(appId)) return { state: 'skipped', code: 'installed', reason: 'It is already installed' };
  const waiting = activeAppJob(appId, ['install', 'bundle']);
  if (waiting) return { state: 'skipped', code: 'queued', reason: 'An install of it already waits or runs', name: waiting.name };
  // The owner as the install route would see them: an administrator with a YouEye ID account, and no person for the
  // connections (`connectionsPersonOf` gives none for a setup session).
  const session = {
    username: owner.username, isAdmin: true, groups: ['youeye-users', 'admin'], authMethod: 'setup', identityId: owner.id,
    iat: 0, exp: 0,
  } as SessionPayload;
  const read = await readInstallRequest({ appId }, session);
  if ('refusal' in read) return skipOrWait(read.refusal);
  const account = await getUserById(owner.id);
  const aiUser = account ? { id: account.id, username: account.username, ...(account.name ? { name: account.name } : {}) } : null;
  const stored = structuredClone(read.config) as InstallConfig;
  const prepared = await prepareInstall(read.config, { aiUser });
  if ('refusal' in prepared) return skipOrWait(prepared.refusal);
  // Again right before it is queued: another request for this app may have been queued while this one was checked.
  const meanwhile = activeAppJob(appId, ['install', 'bundle']);
  if (meanwhile) return { state: 'skipped', code: 'queued', reason: 'An install of it already waits or runs', name: prepared.appName };
  const { job } = queueInstall(stored, prepared.appName, aiUser);
  return { state: 'queued', jobId: job.id, name: prepared.appName };
}

/**
 * Confirm the stored picks as this owner (`POST /api/setup/app-picks/confirm`, the hand-off). `waitMs`: how long a
 * failing pick is tried again (a minute). `atDeadline: 'fail'` (the hand-off) leaves the picks unconfirmed instead of
 * skipping a pick that kept failing.
 */
export function confirmPicksAsOwner(owner: PicksOwner, options: { waitMs?: number; atDeadline?: 'skip' | 'fail' } = {}): Promise<ConfirmResult> {
  return confirmSetupAppPicks({
    setupCompleted: async () => Boolean((await settingsService.getRaw()).setup_completed),
    queuePick: (appId) => queuePickAsOwner(appId, owner),
    failsAll: isIdentityUnavailable,
    skipNow: isAppQueueStopped,
    skipReason: (error) => (isAppQueueStopped(error) ? error.message : null),
    ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
    ...(options.atDeadline ? { atDeadline: options.atDeadline } : {}),
  });
}
