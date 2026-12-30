/**
 * Removing a person, restorable for 7 days.
 *
 * A deleted YouEye ID can never come back (its principal is tombstoned), so a removal is first a state before the real
 * delete: the person is disabled, signed out everywhere, and what apps keep for them is kept (quarantined), with
 * `removed_at`, `removed_by` and `removal_due_at` on their row. Restore hands the kept data back and enables them
 * again. Once `removal_due_at` passes, the minute loop makes the removal final: the data stays kept and the account
 * is deleted as before, and their username and email stay held while the data is kept (`releaseHeldNames` frees them,
 * called only when that data is deleted). "Remove now" (`finishRemoval`) does that at once.
 */
import { deleteUser } from './provider';
import {
  assertIdentityDisposition,
  getApplianceOwnerId,
  getUserById,
  holdIdentityNames,
  identityConflict,
  identityRows,
  identityStatementRows,
  isPersonRemoved,
  listIdentityUsers,
  listRemovedIdentityUsers,
  releaseHeldNames,
  removalDate,
  revokeAllIdentitySessions,
  setIdentityRemovalError,
  updateIdentityUser,
  type IdentityUser,
} from './store';
import { queueUserLogout } from './backchannel-logout';
import { removalAppsSql, restoreRemovedDataSql } from './removal-sql';
import { retainUserPrivateData } from '@/lib/admission/management';
import { reconcileAdmissionProjections } from '@/lib/admission/projection';
import { afterIdentityChange } from '@/lib/console-access';
import { withAppLifecycles, withUserOperationLockWait } from '@/lib/market/update-admission';
import { isLifecycleBusy } from '@/lib/http/lifecycle-busy';
import { errorText, who } from '@/lib/log';
import { identityOperation } from './internal-api';
import { forgetPersonKeys } from '@/lib/vault/keys';
import { vaultPeopleNotIn, vaultStore } from '@/lib/vault/store';

/** How long a removed person can be restored. */
export const PERSON_REMOVAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/** A final step that was refused is tried again after this long. */
export const PERSON_REMOVAL_RETRY_MS = 60 * 60 * 1000;
const LOOP_MS = 60 * 1000;

export interface PersonRemoval {
  removedAt: string;
  restorableUntil: string;
  /** Apps whose data for the person was kept (quarantined) by this removal. */
  retainedDataApps: string[];
}

export interface PersonRestore {
  /** Apps whose kept data came back to the person. */
  restoredApps: string[];
  /** Apps whose kept data is gone by now (the app was removed with its data, or the data was deleted). */
  lostApps: string[];
}

function notFound(id: string): Error {
  return identityConflict('not_found', `Person not found: ${id}`);
}

function refuseRemoved(user: IdentityUser): void {
  if (isPersonRemoved(user)) {
    throw identityConflict('already_removed',
      `${user.username} is already removed and can be restored until ${removalDate(user.removal_due_at)}`,
      { restorableUntil: isoDate(user.removal_due_at) });
  }
}

function isoDate(value: string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

async function setPointerActor(id: string, state: 'active' | 'disabled'): Promise<void> {
  const { setPointerManagedActorState } = await import('@/lib/pointer/managed-apps');
  await setPointerManagedActorState(id, state);
}

const AI_NOT_ANSWERING = 'YouEye AI is not answering, so nothing was changed. Try again in a minute';

/** YouEye AI's step for a person; if it is not answering, a 409 with a plain reason (never a server error). */
async function pointerStep(id: string, state: 'active' | 'disabled', username: string, message = AI_NOT_ANSWERING): Promise<void> {
  await setPointerActor(id, state).catch(error => {
    console.warn(`[people] YouEye AI did not take ${who(username)} ${state === 'active' ? 'back' : 'away'}: ${errorText(error)}`);
    throw identityConflict('operation_in_progress', message);
  });
}

/**
 * After Restore has committed (the person is enabled and their data back), YouEye AI's step may still fail if it
 * stops in between: say so plainly. Saving the person in Manage enables them in YouEye AI again.
 */
function restoredWithoutAi(username: string): string {
  return `${username} is restored, but YouEye AI did not answer, so they can't use it yet. Open Manage for them and save to try again`;
}

/** Back again: their Drive Home and Time Machine backups are no longer to be deleted with them (a later removal asks again). */
async function keepHome(id: string): Promise<void> {
  try {
    const { setHomeGoesWithPerson } = await import('@/lib/drive/service');
    await setHomeGoesWithPerson(id, false);
  } catch (error) {
    console.warn(`[people] the Home of a restored person could not be unmarked: ${errorText(error)}`);
  }
  try {
    const { setBackupsGoWithPerson } = await import('@/lib/drive/service');
    await setBackupsGoWithPerson(id, false);
  } catch (error) {
    console.warn(`[people] the Time Machine backups of a restored person could not be unmarked: ${errorText(error)}`);
  }
}

async function afterChange(id: string): Promise<void> {
  await afterIdentityChange({ userId: id });
  // A person removed or restored: the models of apps that serve them follow (in the background).
  void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile()).catch(() => undefined);
  // Drive: a removed person's connections end (their Home stays); a restored one's Home is theirs again.
  void import('@/lib/drive/keeper').then(({ requestDriveReconcile }) => requestDriveReconcile()).catch(() => undefined);
  void import('@/lib/market/notify-keeper').then(({ requestNotifyPass }) => requestNotifyPass()).catch(() => undefined);
  await reconcileAdmissionProjections().catch(() => undefined);
}

/** The apps whose data for the person a removal marked at `removedAt` kept. */
async function keptAppsHere(id: string, removedAt: string): Promise<string[]> {
  return (await identityRows<{ app_id: string }>(removalAppsSql(id, removedAt))).map(row => row.app_id);
}

/**
 * Under the user-operation lock and the lifecycles of YouEye ID and of the apps the removal kept data in: `recheck`
 * reads the person again under them, and `work` runs if what was kept is still what the locks cover.
 */
async function underKeptDataLocks<T>(
  id: string, removedAt: string, recheck: () => Promise<IdentityUser & { removed_at: string }>,
  work: (user: IdentityUser & { removed_at: string }) => Promise<T>,
): Promise<T> {
  const apps = await keptApps(id, removedAt);
  return withUserOperationLockWait(() => withAppLifecycles(['identity', ...apps], async () => {
    const user = await recheck();
    if ((await keptApps(id, user.removed_at)).some(app => !apps.includes(app))) {
      throw identityConflict('operation_in_progress', 'What apps keep for this person changed meanwhile. Try again');
    }
    return work(user);
  }));
}

/**
 * Under those locks: the person's records that the removal marked at `removedAt` kept come back to them (`retained`
 * where the app is retained). An app counts as restored when a `data_restored` row since then says so, so a Restore
 * tried again after a failure does not name it as lost.
 */
async function handBackKeptDataHere(id: string, actorId: string, removedAt: string): Promise<PersonRestore> {
  const { ctes, output } = restoreRemovedDataSql(id, actorId, removedAt);
  const rows = await identityStatementRows<{ app_id: string; restored: boolean }>(ctes, output);
  return {
    restoredApps: rows.filter(row => row.restored).map(row => row.app_id),
    lostApps: rows.filter(row => !row.restored).map(row => row.app_id),
  };
}

/**
 * Remove a person: disabled, signed out everywhere, restorable until 7 days from now. With `retainData` what apps keep
 * for them is kept first (the only way for anyone with data in an app); without it a person with such data is
 * refused. The appliance owner, and a person already removed, are refused with nothing changed.
 */
export async function removePerson(
  id: string, actorId: string,
  /** `onRemoved` is called once the removal is written: an error after it doesn't undo the removal. */
  options: { retainData?: boolean; now?: Date; onRemoved?: () => void } = {},
): Promise<PersonRemoval> {
  let current = await getUserById(id);
  if (!current) throw notFound(id);
  refuseRemoved(current);
  if (current.removed_at) {
    // Enabled again by an older release: what the earlier removal kept goes back first, so a Restore of this one
    // finds everything.
    await completeReenabled(current, actorId);
    current = await getUserById(id);
    if (!current) throw notFound(id);
    refuseRemoved(current);
  }
  const username = current.username;
  // The appliance owner is refused before anything is kept.
  await assertIdentityDisposition(id, 'disable');
  // Before the data is kept: Restore finds what this removal kept by audit rows written since `removed_at`.
  const removedAt = options.now ?? new Date();
  const mark = {
    removedAt: removedAt.toISOString(),
    removedBy: actorId,
    dueAt: new Date(removedAt.getTime() + PERSON_REMOVAL_GRACE_MS).toISOString(),
  };
  // One write: inactive and marked, so the identity trigger bumps the policies and invalidates the person's grants.
  const markRemoved = async () => {
    await updateIdentityUser(id, async user => {
      refuseRemoved(user);
      if (!options.retainData) await assertIdentityDisposition(id, 'delete');
      // YouEye AI must close their access first; if it is not answering, nothing changes (409, not a server error).
      await pointerStep(id, 'disabled', username);
      return { isActive: false, removal: mark };
    });
    options.onRemoved?.();
  };
  // The data is kept before the mark: a mark that fails (Pointer away, a refusal) hands it back under the same locks,
  // so the person keeps it, and a later removal keeps it again and its Restore finds it.
  const markOrHandBack = async () => {
    try {
      await markRemoved();
    } catch (error) {
      await handBackKeptData(id, actorId, mark.removedAt).catch(failure => console.error(
        `[people] the removal of ${who(username)} failed and the data it kept could not be handed back: ${errorText(failure)}`));
      throw error;
    }
  };
  const stillPresent = async () => {
    const user = await getUserById(id);
    if (!user) throw notFound(id);
    refuseRemoved(user);
  };
  const retainedDataApps = await withUserOperationLockWait(async () => {
    if (options.retainData) return retainUserPrivateData(id, actorId, markOrHandBack, stillPresent);
    await markRemoved();
    return [];
  }).catch(async error => {
    if (options.retainData) await reconcileAdmissionProjections().catch(() => undefined);
    throw error;
  });
  // Signed out everywhere, as "Sign out everywhere" does: apps hear of it, then the sessions end.
  await queueUserLogout(id).catch(error => console.warn(`[people] sign-out notices for ${who(username)} could not be queued: ${errorText(error)}`));
  await revokeAllIdentitySessions(id);
  await afterChange(id);
  return { removedAt: mark.removedAt, restorableUntil: mark.dueAt, retainedDataApps };
}

function requireRestorable(user: IdentityUser | null, id: string, now: Date): asserts user is IdentityUser & { removed_at: string } {
  if (!user) throw notFound(id);
  if (!user.removed_at || !isPersonRemoved(user)) throw identityConflict('not_removed', `${user.username} is not removed`);
  if (user.removal_due_at && new Date(user.removal_due_at).getTime() <= now.getTime()) {
    throw identityConflict('removal_final',
      `The removal of ${user.username} became final on ${removalDate(user.removal_due_at)}; it can't be undone`);
  }
}

/**
 * Restore a removed person before their removal is final: the data the removal kept comes back to them, then they are
 * enabled again. Runs under YouEye ID's lifecycle and those of the apps involved.
 */
export async function restorePerson(id: string, actorId: string, options: { now?: Date } = {}): Promise<PersonRestore> {
  const now = options.now ?? new Date();
  const before = await getUserById(id);
  requireRestorable(before, id, now);
  const result = await underKeptDataLocks(id, before.removed_at, async () => {
    const user = await getUserById(id);
    requireRestorable(user, id, now);
    return user;
  }, async user => {
    // YouEye AI answers before anything changes (their state there stays disabled): if not, 409 and nothing changed.
    await pointerStep(id, 'disabled', user.username);
    const handed = await handBackKeptData(id, actorId, user.removed_at);
    // Enabled in YouEye AI only after YouEye ID has enabled them.
    await updateIdentityUser(id, { isActive: true, removal: null },
      () => pointerStep(id, 'active', user.username, restoredWithoutAi(user.username)));
    return handed;
  });
  retries.delete(id);
  await keepHome(id);
  await afterChange(id);
  return result;
}

/**
 * A person an older release enabled again while removed (after a System rollback): they are active, so the removal is
 * over. What it kept goes back to them, whatever the date, and the mark is cleared.
 */
async function completeReenabled(user: IdentityUser, actorId: string): Promise<PersonRestore> {
  if (!user.removed_at) return { restoredApps: [], lostApps: [] };
  const recheck = async () => {
    const now = await getUserById(user.id);
    if (!now) throw notFound(user.id);
    if (!now.removed_at || isPersonRemoved(now)) {
      throw identityConflict('operation_in_progress', `${user.username} changed meanwhile. Try again`);
    }
    return now as IdentityUser & { removed_at: string };
  };
  const result = await underKeptDataLocks(user.id, user.removed_at, recheck, async current => {
    // They are active already: YouEye AI takes them back first, and the mark is cleared only once it has (if it is
    // not answering, the mark stays and the loop tries again; handing the data back again changes nothing).
    await pointerStep(user.id, 'active', user.username);
    const handed = await handBackKeptData(user.id, actorId, current.removed_at);
    await updateIdentityUser(user.id, { removal: null });
    return handed;
  });
  retries.delete(user.id);
  await keepHome(user.id);
  await afterChange(user.id);
  console.log(`[people] ${who(user.username)} was enabled again while removed; what the removal kept is theirs again`);
  return result;
}

/**
 * Make one removal final now ("Remove now"): whatever an app registered for the person meanwhile is kept too, their
 * username and email are held (Market apps find accounts by either), then the account is deleted for good. The data
 * stays kept, and the names stay held until it is deleted.
 */
export async function finishRemoval(id: string, actorId: string): Promise<{ retainedDataApps: string[] }> {
  const user = await getUserById(id);
  if (!user) throw notFound(id);
  if (!isPersonRemoved(user)) throw identityConflict('not_removed', `${user.username} is not removed`);
  let current: IdentityUser = user;
  // Restored (or enabled again) meanwhile: nothing is kept or deleted.
  const stillRemoved = async () => {
    const now = await getUserById(id);
    if (!now) throw notFound(id);
    if (!isPersonRemoved(now)) throw identityConflict('not_removed', `${user.username} is not removed`);
    current = now;
  };
  // Held before the delete, so the names are never free in between; a refused delete leaves the person as they were.
  const holdAndDelete = async () => {
    await holdIdentityNames(current);
    try {
      await deleteUser(id);
    } catch (error) {
      await releaseHeldNames(id).catch(failure => console.error(`[people] could not free the names of ${who(user.username)}: ${errorText(failure)}`));
      throw error;
    }
  };
  const retainedDataApps = await withUserOperationLockWait(
    () => retainUserPrivateData(id, actorId, holdAndDelete, stillRemoved));
  retries.delete(id);
  // Their app keys go with them (each app's api-user `remove:` first, where it has one, with the values the account
  // had). Nobody can use them any more: an entry whose app was busy is tried again by the hourly prune below.
  const person = { id, username: user.username, email: user.email, name: user.name };
  await forgetPersonKeys(id, person)
    .then(left => { if (left > 0) console.warn(`[people] ${left} app keys of ${who(user.username)} wait for their apps`); })
    .catch(error => console.error(`[people] the app keys of ${who(user.username)} could not be removed yet: ${errorText(error)}`));
  // Their connections that carried their key still hold it: each runs its file again, after the answer (a connect file
  // can take minutes), and says in Settings → Apps → Connections that it needs someone's key, or to connect it again.
  void import('@/lib/bridges/connection-keys')
    .then(({ rewireAfterKey }) => rewireAfterKey(null, id))
    .catch(error => console.warn(`[people] the connections of ${who(user.username)} were not set up again: ${errorText(error)}`));
  await reconcileAdmissionProjections().catch(() => undefined);
  return { retainedDataApps };
}

let lastVaultPrune = 0;

/**
 * At most hourly: the app keys of people YouEye ID no longer has are removed, each app's `remove:` first
 * (`forgetPersonKeys`; only `${person.sub}` is known by then). Never with an empty list of people: a box always has
 * its owner, so an empty answer is a fault, not a box without people.
 */
async function pruneVault(now: Date): Promise<void> {
  if (now.getTime() - lastVaultPrune < PERSON_REMOVAL_RETRY_MS) return;
  lastVaultPrune = now.getTime();
  const people = await listIdentityUsers();
  if (people.length === 0) return;
  const gone = await vaultPeopleNotIn(vaultStore(), new Set(people.map(person => person.id)));
  let left = 0;
  for (const id of gone) left += await forgetPersonKeys(id);
  if (gone.length > 0) console.log(`[people] removed the app keys of ${gone.length} people who no longer exist${left ? ` (${left} wait for their apps)` : ''}`);
}

/** Who makes a due removal final: the administrator who removed them while still one, else the appliance owner. */
async function finalActor(user: IdentityUser): Promise<string | null> {
  if (user.removed_by) {
    const remover = await getUserById(user.removed_by);
    if (remover?.is_active && remover.is_admin && !isPersonRemoved(remover)) return remover.id;
  }
  return getApplianceOwnerId();
}

/** When each refused final step was last tried (in memory: a Control Panel start tries again at once). */
const retries = new Map<string, number>();

/**
 * Make every removal whose 7 days have passed final. A refusal is kept in `removal_error` (logged when it changes),
 * shown on People, and tried again an hour later; a busy app is tried again at the next pass. A person an older release
 * enabled again is never made final: their removal is completed as a Restore instead.
 */
export async function finishDueRemovals(now: Date = new Date()): Promise<{ finished: string[]; waiting: string[] }> {
  const finished: string[] = [], waiting: string[] = [];
  for (const user of await listRemovedIdentityUsers()) {
    if (!isPersonRemoved(user)) {
      const tried = retries.get(user.id);
      if (tried !== undefined && now.getTime() - tried < PERSON_REMOVAL_RETRY_MS) continue;
      try {
        const actor = await finalActor(user);
        if (!actor) throw new Error('No active administrator can hand back what the removal kept');
        await completeReenabled(user, actor);
      } catch (error) {
        if (!isLifecycleBusy(error)) {
          retries.set(user.id, now.getTime());
          console.warn(`[people] what the removal of ${who(user.username)} kept could not be handed back yet: ${errorText(error)}`);
        }
      }
      continue;
    }
    if (!user.removal_due_at || new Date(user.removal_due_at).getTime() > now.getTime()) continue;
    const tried = retries.get(user.id);
    if (tried !== undefined && now.getTime() - tried < PERSON_REMOVAL_RETRY_MS) {
      waiting.push(user.username);
      continue;
    }
    try {
      const actor = await finalActor(user);
      if (!actor) throw new Error('No active administrator can make this removal final');
      await finishRemoval(user.id, actor);
      finished.push(user.username);
      console.log(`[people] the removal of ${who(user.username)} is final; what apps keep for them stays kept`);
    } catch (error) {
      waiting.push(user.username);
      if (isLifecycleBusy(error)) continue;
      retries.set(user.id, now.getTime());
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== user.removal_error) {
        console.warn(`[people] the removal of ${who(user.username)} waits: ${errorText(error)}`);
        await setIdentityRemovalError(user.id, reason)
          .catch(failure => console.error(`[people] could not record why the removal of ${who(user.username)} waits: ${errorText(failure)}`));
      }
    }
  }
  await pruneVault(now).catch(error => console.warn(`[people] app keys of people who no longer exist could not be checked: ${errorText(error)}`));
  return { finished, waiting };
}

let loop: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Every minute, removals whose 7 days have passed become final. */
export function startPersonRemovalLoop(): void {
  if (loop) return;
  const pass = () => {
    if (running) return;
    running = true;
    void finishDueRemovals()
      .catch(error => console.error(`[people] due removals could not be checked: ${errorText(error)}`))
      .finally(() => { running = false; });
  };
  loop = setInterval(pass, LOOP_MS);
  loop.unref?.();
  pass();
}

// ─── YouEye ID's rows (lib/identity/internal-api.ts); the locks and the apps' work above stay the Control Panel's.
const keptApps = identityOperation('identity.keptApps', keptAppsHere);
const handBackKeptData = identityOperation('identity.handBackKeptData', handBackKeptDataHere);
