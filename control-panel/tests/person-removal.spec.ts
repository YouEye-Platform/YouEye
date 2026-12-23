/**
 * Removing a person (`lib/identity/removal.ts`): disabled, signed out everywhere and their data kept, restorable for
 * 7 days; Restore hands the kept data back; after 7 days (or "Remove now") the removal is final. The People routes
 * answer every refusal with 409 and its reason, never 500.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as passwordPolicy from '../src/lib/identity/password-policy';
import * as usernamePolicy from '../src/lib/identity/username-policy';
import * as removalSql from '../src/lib/identity/removal-sql';
import { load } from './fixtures/market-world';

const OWNER = '10000000-0000-4000-8000-000000000001';
const ADMIN = '20000000-0000-4000-8000-000000000002';
const TESTER = '30000000-0000-4000-8000-000000000003';
const T = new Date('2026-12-01T10:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(T.getTime() + ms);

type User = {
  id: string; username: string; name: string; first_name: string; last_name: string; email: string; groups: string[];
  is_admin: boolean; is_active: boolean;
  removed_at?: string | null; removed_by?: string | null; removal_due_at?: string | null; removal_error?: string | null;
};
/** One per-user record an app keeps for a person; `keptAt` is when a removal's retention quarantined it. */
type Record = { app: string; user: string; state: 'active' | 'quarantined' | 'retained' | 'deleted'; keptAt?: number; policyRetained?: boolean };

const dispositionError = (message: string) => Object.assign(new Error(message), { name: 'IdentityDispositionError' });
const identityConflict = (code: string, message: string, details: { [key: string]: unknown } = {}) =>
  Object.assign(new Error(message), { name: 'IdentityConflictError', code, details });
const isConflict = (code: string) => (error: Error & { code?: string }) => error.name === 'IdentityConflictError' && error.code === code;
const removalDate = (value: string | null | undefined) => value ? `${new Date(value).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'its date';

const isPersonRemoved = (user: Partial<User> | null | undefined) => Boolean(user?.removed_at) && !user?.is_active;

function person(id: string, username: string, extra: Partial<User> = {}): User {
  return { id, username, name: username, first_name: username, last_name: '', email: `${username}@example.test`, groups: [],
    is_admin: false, is_active: true, ...extra };
}

/** A box with the owner, an administrator and tester, and the modules removal.ts uses, over that state. */
function world(options: { records?: Record[]; busy?: boolean } = {}) {
  const users = new Map<string, User>([
    [OWNER, person(OWNER, 'owner', { is_admin: true })],
    [ADMIN, person(ADMIN, 'admin', { is_admin: true })],
    [TESTER, person(TESTER, 'tester')],
  ]);
  const records: Record[] = options.records ?? [{ app: 'notes', user: TESTER, state: 'active' }];
  const events: string[] = [];
  const pointer = new Map<string, string>();
  const removalErrors: Array<string | null> = [];
  const actors: string[] = [];
  /** Held usernames and emails of final removals, by removed person. */
  const heldNames = new Map<string, { username: string; email: string }>();
  let clock = T.getTime();
  let held = false;
  let deleteRefusal: string | null = null;
  let pointerDown: boolean | 'active' = false;
  let busy = options.busy ?? false;
  const holds = (user: string) => records.some(r => r.user === user && (r.state === 'active' || r.state === 'retained'));
  const store = {
    getUserById: async (id: string) => users.has(id) ? { ...users.get(id)! } : null,
    assertIdentityDisposition: async (id: string, action: 'disable' | 'delete') => {
      if (id === OWNER) throw dispositionError('Appliance owner and management recovery access must remain active');
      if (action === 'delete' && holds(id)) {
        throw dispositionError('Transfer application administration and explicitly retain/quarantine or dispose of private data before deleting this user');
      }
    },
    getApplianceOwnerId: async () => OWNER,
    holdIdentityNames: async (user: User) => {
      assert.equal(held, true, 'held under the retention locks');
      heldNames.set(user.id, { username: user.username, email: user.email });
      events.push(`hold ${user.username} ${user.email}`);
    },
    releaseHeldNames: async (id: string) => { heldNames.delete(id); events.push(`release ${id}`); },
    identityConflict,
    isPersonRemoved,
    removalDate,
    // removalAppsSql: the apps a removal kept data in, from the audit rows written since `removed_at`.
    identityRows: async (query: string) => {
      const since = new Date(/created_at >= '([^']+)'/.exec(query)![1]).getTime();
      const user = /'([0-9a-f-]{36})'::uuid/.exec(query)![1];
      return [...new Set(records.filter(r => r.user === user && r.keptAt !== undefined && r.keptAt >= since).map(r => r.app))]
        .sort().map(app_id => ({ app_id }));
    },
    // restoreRemovedDataSql: this removal's quarantined records back to active (retained where the app is retained).
    identityStatementRows: async (ctes: string) => {
      assert.equal(held, true, 'restored only under the locks');
      const since = new Date(/created_at >= '([^']+)'/.exec(ctes)![1]).getTime();
      const user = /'([0-9a-f-]{36})'::uuid/.exec(ctes)![1];
      const kept = records.filter(r => r.user === user && r.keptAt !== undefined && r.keptAt >= since);
      events.push('restore data');
      return [...new Set(kept.map(r => r.app))].sort().map(app => {
        const back = kept.filter(r => r.app === app && r.state === 'quarantined');
        for (const r of back) r.state = r.policyRetained ? 'retained' : 'active';
        return { app_id: app, restored: back.length > 0 };
      });
    },
    listRemovedIdentityUsers: async () => [...users.values()].filter(u => u.removed_at).map(u => ({ ...u })),
    revokeAllIdentitySessions: async (id: string) => { events.push(`revoke ${id}`); return 1; },
    setIdentityRemovalError: async (id: string, message: string | null) => {
      removalErrors.push(message);
      const user = users.get(id);
      if (user?.removed_at) user.removal_error = message;
    },
    updateIdentityUser: async (id: string, patch: unknown, afterCommit?: (u: User) => Promise<void>) => {
      const current = users.get(id);
      if (!current) throw new Error(`Identity user not found: ${id}`);
      const resolved = (typeof patch === 'function' ? await patch({ ...current }) : patch) as {
        isActive?: boolean; removal?: { removedAt: string; removedBy: string; dueAt: string } | null;
      };
      if (typeof resolved.isActive === 'boolean') current.is_active = resolved.isActive;
      if (resolved.removal === null) {
        Object.assign(current, { removed_at: null, removed_by: null, removal_due_at: null, removal_error: null });
      } else if (resolved.removal) {
        Object.assign(current, { removed_at: resolved.removal.removedAt, removed_by: resolved.removal.removedBy,
          removal_due_at: resolved.removal.dueAt, removal_error: null });
      }
      events.push(`write ${id} active=${current.is_active} removed=${Boolean(current.removed_at)} held=${held}`);
      await afterCommit?.({ ...current });
      return { ...current };
    },
  };
  const management = {
    retainUserPrivateData: async (id: string, actor: string, thenDelete?: () => Promise<void>, underLocks?: () => Promise<void>) => {
      if (busy) throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' });
      actors.push(actor);
      held = true;
      try {
        await underLocks?.();
        const kept = records.filter(r => r.user === id && (r.state === 'active' || r.state === 'retained'));
        for (const r of kept) { r.state = 'quarantined'; r.keptAt = clock; }
        events.push(`retain ${kept.map(r => r.app).join(',')}`);
        await thenDelete?.();
        return [...new Set(kept.map(r => r.app))].sort();
      } finally { held = false; }
    },
  };
  const provider = {
    deleteUser: async (id: string) => {
      assert.equal(held, true, 'deleted under the retention locks');
      if (deleteRefusal) throw dispositionError(deleteRefusal);
      await store.assertIdentityDisposition(id, 'delete');
      users.delete(id);
      events.push(`delete ${id}`);
    },
  };
  /** People whose app keys went with them, and the vault prunes (people YouEye ID still has, each time). */
  const forgotten: string[] = [];
  /** People whose connections ran again after their keys went (`rewireAfterKey` for every app). */
  const rewired: unknown[][] = [];
  const prunes: string[][] = [];
  /** People the vault has entries for. */
  const vaultPeople: string[] = [];
  /** Drive: what the removal and restore said about the person's Home. */
  const homes: string[] = [];
  const backups: string[] = [];
  const mod = load('src/lib/identity/removal.ts', {
    './provider': provider,
    './store': { ...store, listIdentityUsers: async () => [...users.values()].map(user => ({ ...user })) },
    '@/lib/vault/keys': { forgetPersonKeys: async (id: string, given?: { username: string }) => { forgotten.push(given ? `${id}:${given.username}` : id); return 0; } },
    '@/lib/bridges/connection-keys': { rewireAfterKey: async (...args: unknown[]) => { rewired.push(args); return []; } },
    '@/lib/vault/store': {
      vaultStore: () => ({}),
      vaultPeopleNotIn: async (_vault: unknown, known: Set<string>) => { prunes.push([...known].sort()); return vaultPeople.filter(id => !known.has(id)); },
    },
    './backchannel-logout': { queueUserLogout: async (id: string) => { events.push(`logout ${id}`); return 1; } },
    './removal-sql': removalSql,
    '@/lib/admission/management': management,
    '@/lib/admission/projection': { reconcileAdmissionProjections: async () => { events.push('projections'); } },
    '@/lib/console-access': { afterIdentityChange: async ({ userId }: { userId: string }) => { events.push(`console ${userId}`); } },
    '@/lib/market/update-admission': {
      withUserOperationLockWait: (work: () => unknown) => Promise.resolve().then(work),
      withAppLifecycles: async (ids: string[], work: () => unknown) => {
        if (busy) throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' });
        events.push(`locks ${ids.join(',')}`);
        held = true;
        try { return await work(); } finally { held = false; }
      },
    },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: (error: unknown) => error instanceof Error && error.name === 'AppLifecycleBusyError' },
    '@/lib/pointer/managed-apps': { setPointerManagedActorState: async (id: string, state: string) => {
      if (pointerDown === true || pointerDown === state) throw new Error('YouEye AI is not answering');
      pointer.set(id, state);
    } },
    '@/lib/drive/service': { setHomeGoesWithPerson: async (id: string, goes: boolean) => { homes.push(`${id} goes=${goes}`); },
      setBackupsGoWithPerson: async (id: string, goes: boolean) => { backups.push(`${id} goes=${goes}`); } },
    '@/lib/drive/keeper': { requestDriveReconcile: () => { homes.push('drive reconcile'); } },
  });
  return {
    mod, users, records, events, pointer, removalErrors, actors, heldNames, forgotten, rewired, prunes, vaultPeople, homes, backups,
    setClock: (date: Date) => { clock = date.getTime(); },
    /** `true`: YouEye AI answers nothing; `'active'`: it stops just before taking someone back. */
    setPointerDown: (value: boolean | 'active') => { pointerDown = value; },
    refuseDelete: (message: string | null) => { deleteRefusal = message; },
    setBusy: (value: boolean) => { busy = value; },
  };
}

test('a removal disables the person, signs them out everywhere and keeps their data, restorable for 7 days', async () => {
  const box = world();
  const removal = await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T, onRemoved: () => box.events.push('removed') });
  assert.deepEqual(removal, { removedAt: T.toISOString(), restorableUntil: at(7 * DAY).toISOString(), retainedDataApps: ['notes'] });
  const tester = box.users.get(TESTER)!;
  assert.equal(tester.is_active, false);
  assert.equal(tester.removed_by, ADMIN);
  assert.equal(tester.removal_due_at, at(7 * DAY).toISOString());
  assert.equal(box.records[0].state, 'quarantined', 'kept, not deleted');
  assert.equal(box.pointer.get(TESTER), 'disabled');
  assert.deepEqual(box.events, [
    'retain notes',
    `write ${TESTER} active=false removed=true held=true`, 'removed',
    `logout ${TESTER}`, `revoke ${TESTER}`, `console ${TESTER}`, 'projections',
  ], 'the data is kept, then one write marks and disables under the same locks, then the sessions end');
  assert.equal(box.mod.PERSON_REMOVAL_GRACE_MS, 7 * DAY);
});

test('a second removal is 409 with the date; the owner, and a person with data without retainData, are refused', async () => {
  const box = world();
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  box.events.length = 0;
  await assert.rejects(box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: at(DAY) }), (error: Error & { details?: { restorableUntil?: string } }) =>
    isConflict('already_removed')(error) && /restored until 2026-12-08 10:00 UTC/.test(error.message)
      && error.details?.restorableUntil === at(7 * DAY).toISOString());
  assert.deepEqual(box.events, [], 'nothing changed');
  assert.equal(box.users.get(TESTER)!.removed_at, T.toISOString(), 'the first date stands');

  const owner = world();
  await assert.rejects(owner.mod.removePerson(OWNER, ADMIN, { retainData: true, now: T }), { name: 'IdentityDispositionError' });
  assert.deepEqual(owner.events, []);

  const data = world();
  await assert.rejects(data.mod.removePerson(TESTER, ADMIN, { now: T, onRemoved: () => assert.fail('it was refused') }), { name: 'IdentityDispositionError' });
  assert.equal(data.users.get(TESTER)!.removed_at, undefined);
  assert.equal(data.records[0].state, 'active');

  const empty = world({ records: [] });
  const plain = await empty.mod.removePerson(TESTER, ADMIN, { now: T });
  assert.deepEqual(plain.retainedDataApps, []);
  assert.equal(empty.users.get(TESTER)!.is_active, false);

  await assert.rejects(empty.mod.removePerson('40000000-0000-4000-8000-000000000004', ADMIN, { now: T }), isConflict('not_found'));
});

test('a removal whose mark fails hands back what it kept: a later removal keeps it again, and its Restore finds it', async () => {
  const box = world({ records: [{ app: 'notes', user: TESTER, state: 'active' }, { app: 'wiki', user: TESTER, state: 'active' }] });
  box.setPointerDown(true);
  const error = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const warn = console.warn;
    console.warn = () => {};
    try {
      await assert.rejects(box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T }), (failure: Error) =>
        isConflict('operation_in_progress')(failure) && failure.message === 'YouEye AI is not answering, so nothing was changed. Try again in a minute');
    } finally { console.warn = warn; }
  } finally { console.error = error; }
  assert.deepEqual(errors, []);
  const tester = box.users.get(TESTER)!;
  assert.equal(tester.is_active, true, 'not removed');
  assert.equal(tester.removed_at, undefined);
  assert.deepEqual(box.records.map(r => `${r.app}:${r.state}`), ['notes:active', 'wiki:active'], 'their data is theirs again');
  assert.deepEqual(box.events, ['retain notes,wiki', 'restore data', 'projections'],
    'kept, the mark refused, handed back under the same locks');

  // Tried again once YouEye AI answers: the data is kept again, and Restore hands all of it back.
  box.setPointerDown(false);
  box.setClock(at(DAY));
  const removal = await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: at(DAY) });
  assert.deepEqual(removal.retainedDataApps, ['notes', 'wiki']);
  assert.deepEqual(await box.mod.restorePerson(TESTER, ADMIN, { now: at(2 * DAY) }), { restoredApps: ['notes', 'wiki'], lostApps: [] });
  assert.deepEqual(box.records.map(r => `${r.app}:${r.state}`), ['notes:active', 'wiki:active']);
  assert.equal(box.users.get(TESTER)!.is_active, true);
});

test('Restore while YouEye AI is not answering changes nothing; if it stops in between, the 409 says they are restored', async () => {
  const quiet = console.warn;
  console.warn = () => {};
  try {
    const box = world();
    await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
    box.setPointerDown(true);
    box.events.length = 0;
    await assert.rejects(box.mod.restorePerson(TESTER, ADMIN, { now: at(DAY) }), (error: Error) =>
      isConflict('operation_in_progress')(error) && error.message === 'YouEye AI is not answering, so nothing was changed. Try again in a minute');
    assert.deepEqual(box.events, ['locks identity,notes'], 'asked before the data or the account changed');
    assert.equal(box.users.get(TESTER)!.removed_at, T.toISOString());
    assert.equal(box.records[0].state, 'quarantined');

    // It stops between YouEye ID's commit and its own step: restored, and the 409 says so and how to finish.
    box.setPointerDown('active');
    await assert.rejects(box.mod.restorePerson(TESTER, ADMIN, { now: at(DAY) }), (error: Error) =>
      isConflict('operation_in_progress')(error) && error.message
        === "tester is restored, but YouEye AI did not answer, so they can't use it yet. Open Manage for them and save to try again");
    assert.equal(box.users.get(TESTER)!.is_active, true);
    assert.equal(box.users.get(TESTER)!.removed_at, null);
    assert.equal(box.records[0].state, 'active');
    assert.equal(box.pointer.get(TESTER), 'disabled');

    // A person an older release enabled: the mark stays until YouEye AI takes them back, then the loop finishes it.
    const old = world();
    await old.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
    old.users.get(TESTER)!.is_active = true;
    old.setPointerDown(true);
    assert.deepEqual(await old.mod.finishDueRemovals(at(DAY)), { finished: [], waiting: [] });
    assert.equal(old.users.get(TESTER)!.removed_at, T.toISOString(), 'the mark stays');
    assert.equal(old.records[0].state, 'quarantined');
    old.setPointerDown(false);
    const log = console.log;
    console.log = () => {};
    try {
      assert.deepEqual(await old.mod.finishDueRemovals(at(DAY + 60 * 60_000)), { finished: [], waiting: [] });
    } finally { console.log = log; }
    assert.equal(old.users.get(TESTER)!.removed_at, null);
    assert.equal(old.records[0].state, 'active');
    assert.equal(old.pointer.get(TESTER), 'active');
  } finally { console.warn = quiet; }
});

test('a person an older release enabled again while removed is not removed: never made final, their data handed back', async () => {
  // Removed, then a System update rolled back and the older release enabled them (it knows no removal).
  const box = world();
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  box.users.get(TESTER)!.is_active = true;
  box.pointer.set(TESTER, 'active');
  box.events.length = 0;
  const log = console.log;
  console.log = () => {};
  try {
    // At the next pass, even after the date: what the removal kept is theirs again and the mark is cleared.
    assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY)), { finished: [], waiting: [] });
  } finally { console.log = log; }
  const tester = box.users.get(TESTER)!;
  assert.ok(box.users.has(TESTER), 'never deleted');
  assert.equal(tester.is_active, true);
  assert.equal(tester.removed_at, null);
  assert.equal(box.records[0].state, 'active');
  assert.equal(box.heldNames.size, 0);
  assert.deepEqual(box.events, ['locks identity,notes', 'restore data', `write ${TESTER} active=true removed=false held=true`,
    `console ${TESTER}`, 'projections']);
  await assert.rejects(box.mod.restorePerson(TESTER, ADMIN, { now: at(DAY) }), isConflict('not_removed'));
  await assert.rejects(box.mod.finishRemoval(TESTER, ADMIN), isConflict('not_removed'));

  // Removed again before the loop got to it: the earlier removal's data goes back first, so this Restore finds it all.
  const again = world();
  await again.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  again.users.get(TESTER)!.is_active = true;
  again.setClock(at(DAY));
  console.log = () => {};
  try {
    const removal = await again.mod.removePerson(TESTER, ADMIN, { retainData: true, now: at(DAY) });
    assert.deepEqual(removal.retainedDataApps, ['notes']);
  } finally { console.log = log; }
  assert.equal(again.users.get(TESTER)!.removed_at, at(DAY).toISOString());
  assert.deepEqual(await again.mod.restorePerson(TESTER, ADMIN, { now: at(2 * DAY) }), { restoredApps: ['notes'], lostApps: [] });
  assert.equal(again.records[0].state, 'active');
});

test('restore before the date hands back only what this removal kept and enables the person again', async () => {
  const box = world({ records: [
    { app: 'notes', user: TESTER, state: 'active' },
    { app: 'wiki', user: TESTER, state: 'active', policyRetained: true },
    // Retained in Photos' Access settings a day before the removal: not this removal's, it stays retained for no one.
    { app: 'photos', user: TESTER, state: 'quarantined', keptAt: at(-DAY).getTime() },
    { app: 'notes', user: ADMIN, state: 'active' },
  ] });
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  box.records[1].policyRetained = true;
  // The removal let Drive know at once too (the person's connections end; their Home stays).
  assert.deepEqual(box.homes, ['drive reconcile']);
  box.events.length = 0;
  box.homes.length = 0;
  const restored = await box.mod.restorePerson(TESTER, ADMIN, { now: at(7 * DAY - 60_000) });
  assert.deepEqual(restored, { restoredApps: ['notes', 'wiki'], lostApps: [] });
  assert.deepEqual(box.records.map(r => `${r.app}:${r.user === TESTER ? 'tester' : 'admin'}:${r.state}`), [
    'notes:tester:active', 'wiki:tester:retained', 'photos:tester:quarantined', 'notes:admin:active',
  ]);
  const tester = box.users.get(TESTER)!;
  assert.equal(tester.is_active, true);
  assert.equal(tester.removed_at, null);
  assert.equal(tester.removal_due_at, null);
  assert.equal(box.pointer.get(TESTER), 'active');
  assert.deepEqual(box.events, [
    'locks identity,notes,wiki', 'restore data', `write ${TESTER} active=true removed=false held=true`,
    `console ${TESTER}`, 'projections',
  ], 'YouEye ID\'s and the apps\' locks, the data back, then enabled');
  // Back again: their Drive Home is theirs again, no longer to be deleted with them, and Drive follows at once.
  assert.deepEqual(box.homes, [`${TESTER} goes=false`, 'drive reconcile']);
  assert.deepEqual(box.backups, [`${TESTER} goes=false`]);

  await assert.rejects(box.mod.restorePerson(TESTER, ADMIN, { now: at(DAY) }), isConflict('not_removed'));
});

test('restore at or after the date is 409, and an app whose kept data is gone is named as lost', async () => {
  const late = world();
  await late.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  await assert.rejects(late.mod.restorePerson(TESTER, ADMIN, { now: at(7 * DAY) }),
    (error: Error) => isConflict('removal_final')(error) && /became final on 2026-12-08 10:00 UTC/.test(error.message));
  assert.equal(late.users.get(TESTER)!.is_active, false);

  const lost = world({ records: [{ app: 'notes', user: TESTER, state: 'active' }, { app: 'wiki', user: TESTER, state: 'active' }] });
  await lost.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  lost.records[1].state = 'deleted'; // Wiki was removed with its data meanwhile.
  assert.deepEqual(await lost.mod.restorePerson(TESTER, ADMIN, { now: at(DAY) }), { restoredApps: ['notes'], lostApps: ['wiki'] });
  assert.equal(lost.users.get(TESTER)!.is_active, true);

  const busy = world();
  await busy.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  busy.setBusy(true);
  await assert.rejects(busy.mod.restorePerson(TESTER, ADMIN, { now: at(DAY) }), { name: 'AppLifecycleBusyError' });
  assert.equal(busy.users.get(TESTER)!.is_active, false, 'nothing restored');
  assert.equal(busy.records[0].state, 'quarantined');
});

test('the removal becomes final 7 days later, keeping what an app registered for the person meanwhile', async () => {
  const box = world();
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY - 60_000)), { finished: [], waiting: [] });
  assert.ok(box.users.has(TESTER), 'not final a minute before');
  assert.deepEqual(box.forgotten, [], 'their app keys stay while they can be restored');

  // An app installed during the 7 days registered an active record for them: kept too, not a refusal.
  box.records.push({ app: 'cinema', user: TESTER, state: 'active' });
  box.setClock(at(7 * DAY));
  box.events.length = 0;
  assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY)), { finished: ['tester'], waiting: [] });
  assert.equal(box.users.has(TESTER), false);
  assert.deepEqual(box.records.map(r => `${r.app}:${r.state}`), ['notes:quarantined', 'cinema:quarantined'], 'the data stays kept');
  assert.deepEqual(box.events, ['retain cinema', 'hold tester tester@example.test', `delete ${TESTER}`, 'projections'],
    'the username and email are held before the account is deleted');
  assert.deepEqual(box.heldNames.get(TESTER), { username: 'tester', email: 'tester@example.test' });
  assert.deepEqual(box.forgotten, [`${TESTER}:tester`], 'their app keys went with them, with what the apps need to find them');
  // Their connections that carried their key run again, after the answer: each says it has no key any more.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(box.rewired, [[null, TESTER]]);
  await assert.rejects(box.mod.restorePerson(TESTER, ADMIN, { now: at(7 * DAY) }), isConflict('not_found'));
});

test('vault entries of people YouEye ID no longer has are pruned at most hourly, never against an empty list', async () => {
  const box = world();
  // The module keeps when it last pruned: an hour after any earlier pass in this file.
  const late = at(400 * DAY);
  box.vaultPeople.push(ADMIN, 'gone-person');
  await box.mod.finishDueRemovals(late);
  assert.deepEqual(box.prunes, [[ADMIN, OWNER, TESTER].sort()]);
  // Through the key engine, so each app's remove: runs first; only the id is left of a person who is gone.
  assert.deepEqual(box.forgotten, ['gone-person']);
  await box.mod.finishDueRemovals(new Date(late.getTime() + 30 * 60_000));
  assert.equal(box.prunes.length, 1, 'not again within the hour');
  box.users.clear();
  await box.mod.finishDueRemovals(new Date(late.getTime() + 2 * 60 * 60_000));
  assert.equal(box.prunes.length, 1, 'an empty list of people is a fault: nothing is pruned');
});

test('a refused final step is recorded once, tried again an hour later, and done by the owner when the remover is gone', async () => {
  const box = world();
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  box.refuseDelete('This user administers or installed photos');
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY)), { finished: [], waiting: ['tester'] });
    assert.equal(box.users.get(TESTER)!.removal_error, 'This user administers or installed photos');
    assert.equal(box.heldNames.size, 0, 'a refused final step holds no names: the person is still there');
    assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY + 30 * 60_000)), { finished: [], waiting: ['tester'] });
    assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY + 60 * 60_000)), { finished: [], waiting: ['tester'] });
    assert.deepEqual(box.removalErrors, ['This user administers or installed photos'], 'the same reason is recorded once');
    assert.equal(warnings.length, 1, 'and logged once');
  } finally { console.warn = warn; }

  assert.deepEqual(box.actors, [ADMIN, ADMIN, ADMIN], 'the removal, then two tries by the administrator who removed them');

  // The administrator who removed them is no longer one: the appliance owner makes it final.
  box.users.get(ADMIN)!.is_admin = false;
  box.refuseDelete(null);
  assert.deepEqual(await box.mod.finishDueRemovals(at(7 * DAY + 2 * 60 * 60_000)), { finished: ['tester'], waiting: [] });
  assert.equal(box.users.has(TESTER), false);
  assert.equal(box.actors.at(-1), OWNER);
  assert.ok(box.heldNames.has(TESTER));

  // A busy app is tried again at the next pass, not an hour later, and is no recorded reason.
  const busy = world();
  await busy.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  busy.setBusy(true);
  assert.deepEqual(await busy.mod.finishDueRemovals(at(7 * DAY)), { finished: [], waiting: ['tester'] });
  assert.deepEqual(busy.removalErrors, []);
  busy.setBusy(false);
  assert.deepEqual(await busy.mod.finishDueRemovals(at(7 * DAY + 60_000)), { finished: ['tester'], waiting: [] });
});

test('Remove now makes a removal final at once; it is 409 for a person who is not removed', async () => {
  const box = world();
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: T });
  assert.deepEqual(await box.mod.finishRemoval(TESTER, ADMIN), { retainedDataApps: [] });
  assert.equal(box.users.has(TESTER), false);
  assert.deepEqual(box.forgotten, [`${TESTER}:tester`]);
  assert.equal(box.records[0].state, 'quarantined', 'the data stays kept');
  assert.deepEqual(box.heldNames.get(TESTER), { username: 'tester', email: 'tester@example.test' }, 'and the names stay held');

  const active = world();
  await assert.rejects(active.mod.finishRemoval(TESTER, ADMIN), isConflict('not_removed'));
  assert.ok(active.users.has(TESTER));
});

test('enabling a removed person through Manage is refused: Restore is the way', async () => {
  const removed = person(TESTER, 'tester', { is_active: false, removed_at: T.toISOString(), removal_due_at: at(7 * DAY).toISOString() });
  const written: unknown[] = [];
  const provider = load('src/lib/identity/provider.ts', {
    './store': {
      updateIdentityUser: async (_id: string, patch: (current: User) => Promise<unknown>) => { written.push(await patch(removed)); return removed; },
      identityDispositionError: dispositionError,
      isPersonRemoved,
    },
    './config': {}, './name': {}, '@/lib/caddy/client': {}, '@/lib/settings': {},
    '@/lib/console-access': { afterIdentityChange: async () => {} },
  });
  await assert.rejects(provider.updateUser(TESTER, { is_active: true }),
    (error: Error) => error.name === 'IdentityDispositionError' && /tester is removed: restore them instead/.test(error.message));
  assert.deepEqual(written, []);
  // Other changes still work.
  const updated = await provider.updateUser(TESTER, { firstName: 'Tess' });
  assert.equal(updated.removedAt, T.toISOString());
  assert.equal(updated.restorableUntil, at(7 * DAY).toISOString());
  assert.equal(updated.is_active, false);
  // Enabled again by an older release (the mark left): People shows them as present, and Manage works as for anyone.
  Object.assign(removed, { is_active: true });
  const enabled = await provider.updateUser(TESTER, { is_active: true });
  assert.deepEqual([enabled.removedAt, enabled.restorableUntil, enabled.removalError], [null, null, null]);
});

test('a removed person\'s username is held: creating it again is 409 with the date, a taken one is 409 too', async () => {
  const held = person(TESTER, 'tester', { is_active: false, removed_at: T.toISOString(), removal_due_at: at(7 * DAY).toISOString() });
  let holder: User | null = held;
  const inserts: string[] = [];
  const store = load('src/lib/identity/store.ts', {
    './standalone': { identityStandalone: () => false },
    './database': {
      identityDatabaseCommand: async (query: string) => {
        if (/INSERT INTO identity_users/.test(query)) { inserts.push(query); return JSON.stringify([person(ADMIN, 'new')]); }
        if (/WHERE username = /.test(query)) return JSON.stringify(holder ? [holder] : []);
        return '';
      },
    },
    './forward-auth-cache': { clearForwardAuthCaches: () => {} },
    './password-policy': passwordPolicy,
    './username-policy': usernamePolicy,
    '@/lib/copy/admission-schema': { ADMISSION_COPY_SCHEMA_SQL: '' },
    '@/lib/admission/schema': { ADMISSION_SCHEMA_SQL: '' },
    '@/lib/updates/core-schema': { runCoreSchemaOnce: async () => {} },
    '../market/update-admission': {
      withAppLifecycle: async (_app: string, work: () => unknown) => work(),
      withUserOperationLockWait: async (work: () => unknown) => work(),
    },
  });
  const create = () => store.createIdentityUser({ username: 'tester', password: 'correct horse battery staple', firstName: 'Tess' });
  await assert.rejects(create(), (error: Error & { code?: string; details?: { restorableUntil?: string } }) =>
    error.name === 'IdentityConflictError' && error.code === 'username_held'
    && error.message === 'tester belongs to a person removed until 2026-12-08 10:00 UTC: restore them or remove them now'
    && error.details?.restorableUntil === at(7 * DAY).toISOString());
  holder = person(TESTER, 'tester');
  await assert.rejects(create(), (error: Error & { code?: string }) => error.code === 'username_taken');
  assert.deepEqual(inserts, []);
  holder = null;
  await create();
  assert.equal(inserts.length, 1);
});

test('after a final removal the username and email stay held: creating either, or changing an email to it, is 409 until released', async () => {
  const OTHER = '40000000-0000-4000-8000-000000000004';
  const held: Array<{ removed_id: string; username: string; email: string }> = [];
  const people = new Map<string, User>([[OTHER, person(OTHER, 'other')]]);
  const inserts: string[] = [];
  const updates: string[] = [];
  const literal = (query: string, column: string) => new RegExp(`lower\\(${column}\\) = lower\\('([^']*)'\\)`).exec(query)?.[1];
  const store = load('src/lib/identity/store.ts', {
    './standalone': { identityStandalone: () => false },
    './database': {
      identityDatabaseCommand: async (query: string) => {
        if (/INSERT INTO identity_held_names/.test(query)) {
          const [, id, username, email] = /VALUES \('([^']+)'::uuid, '([^']*)', '([^']*)'\)/.exec(query)!;
          held.push({ removed_id: id, username, email });
          return '';
        }
        if (/DELETE FROM identity_held_names/.test(query)) {
          const id = /removed_id = '([^']+)'/.exec(query)![1];
          held.splice(0, held.length, ...held.filter(row => row.removed_id !== id));
          return '';
        }
        if (/FROM identity_held_names/.test(query)) {
          const username = literal(query, 'username')?.toLowerCase();
          const email = literal(query, 'email')?.toLowerCase();
          return JSON.stringify(held.filter(row => row.username.toLowerCase() === username
            || (row.email !== '' && row.email.toLowerCase() === email)));
        }
        if (/INSERT INTO identity_users/.test(query)) { inserts.push(query); return JSON.stringify([person(ADMIN, 'new')]); }
        if (/WHERE username = /.test(query)) return JSON.stringify([]);
        if (/UPDATE identity_users/.test(query)) { updates.push(query); return JSON.stringify([people.get(OTHER)]); }
        if (/WHERE id = /.test(query)) return JSON.stringify([people.get(/WHERE id = '([^']+)'/.exec(query)![1])].filter(Boolean));
        return '';
      },
    },
    './forward-auth-cache': { clearForwardAuthCaches: () => {} },
    './password-policy': passwordPolicy,
    './username-policy': usernamePolicy,
    '@/lib/copy/admission-schema': { ADMISSION_COPY_SCHEMA_SQL: '' },
    '@/lib/admission/schema': { ADMISSION_SCHEMA_SQL: '' },
    '@/lib/updates/core-schema': { runCoreSchemaOnce: async () => {} },
    '../market/update-admission': {
      withAppLifecycle: async (_app: string, work: () => unknown) => work(),
      withUserOperationLockWait: async (work: () => unknown) => work(),
    },
  });
  // The final removal of tester holds their names (finishRemoval calls this before the account is deleted).
  await store.holdIdentityNames(person(TESTER, 'Tester', { email: 'Tess@Example.test' }));
  const create = (username: string, email: string) =>
    store.createIdentityUser({ username, email, password: 'correct horse battery staple', firstName: 'New' });
  const heldAs = (field: string, name: string) => (error: Error & { code?: string; details?: { field?: string; name?: string } }) =>
    error.name === 'IdentityConflictError' && error.code === 'name_held' && error.details?.field === field
    && error.details?.name === name
    && error.message === `${name} belonged to a removed person whose data YouEye keeps: choose another`;

  await assert.rejects(create('tester', 'new@example.test'), heldAs('username', 'tester'), 'any case');
  await assert.rejects(create('newcomer', 'tess@example.test'), heldAs('email', 'tess@example.test'));
  await assert.rejects(store.updateIdentityUser(OTHER, { email: ' TESS@example.test ' }), heldAs('email', 'TESS@example.test'));
  assert.deepEqual([inserts.length, updates.length], [0, 0], 'nothing written');

  // Different names pass; keeping one's own address is not a change.
  await create('newcomer', 'new@example.test');
  people.get(OTHER)!.email = 'Tess@example.test';
  await store.updateIdentityUser(OTHER, { email: 'tess@example.test', firstName: 'Other' });
  assert.deepEqual([inserts.length, updates.length], [1, 1]);

  // Only deleting the person's kept data frees them.
  await store.releaseHeldNames(TESTER);
  await create('tester', 'tess@example.test');
  people.get(OTHER)!.email = 'other@example.test';
  await store.updateIdentityUser(OTHER, { email: 'Tess@Example.test' });
  assert.deepEqual([inserts.length, updates.length], [2, 2]);
});

test('a removed person\'s email is held during the 7 days too: creating a person with it, or changing an email to it, is 409', async () => {
  const OTHER = '40000000-0000-4000-8000-000000000004';
  const removed = person(TESTER, 'tester', { email: 'Tess@Example.test', is_active: false, removed_at: T.toISOString(),
    removal_due_at: at(7 * DAY).toISOString() });
  const people = new Map<string, User>([[OTHER, person(OTHER, 'other')], [TESTER, removed]]);
  const writes: string[] = [];
  const store = load('src/lib/identity/store.ts', {
    './standalone': { identityStandalone: () => false },
    './database': {
      identityDatabaseCommand: async (query: string) => {
        if (/FROM identity_users WHERE removed_at IS NOT NULL AND NOT is_active/.test(query)) {
          const email = /lower\(btrim\(email\)\) = lower\('([^']*)'\)/.exec(query)![1].toLowerCase();
          return JSON.stringify([...people.values()].filter(u => isPersonRemoved(u) && u.email.trim().toLowerCase() === email)
            .map(u => ({ username: u.username, removal_due_at: u.removal_due_at })));
        }
        if (/INSERT INTO identity_users|UPDATE identity_users/.test(query)) { writes.push(query); return JSON.stringify([people.get(OTHER)]); }
        if (/WHERE username = /.test(query)) return JSON.stringify([]);
        if (/WHERE id = /.test(query)) return JSON.stringify([people.get(/WHERE id = '([^']+)'/.exec(query)![1])].filter(Boolean));
        return '';
      },
    },
    './forward-auth-cache': { clearForwardAuthCaches: () => {} },
    './password-policy': passwordPolicy,
    './username-policy': usernamePolicy,
    '@/lib/copy/admission-schema': { ADMISSION_COPY_SCHEMA_SQL: '' },
    '@/lib/admission/schema': { ADMISSION_SCHEMA_SQL: '' },
    '@/lib/updates/core-schema': { runCoreSchemaOnce: async () => {} },
    '../market/update-admission': {
      withAppLifecycle: async (_app: string, work: () => unknown) => work(),
      withUserOperationLockWait: async (work: () => unknown) => work(),
    },
  });
  const create = (email: string) =>
    store.createIdentityUser({ username: 'newcomer', email, password: 'correct horse battery staple', firstName: 'New' });
  const held = (name: string) => (error: Error & { code?: string; details?: { field?: string; name?: string } }) =>
    error.name === 'IdentityConflictError' && error.code === 'name_held' && error.details?.field === 'email'
    && error.details?.name === name
    && error.message === `${name} belongs to a person removed until 2026-12-08 10:00 UTC: restore them, or choose another`;
  await assert.rejects(create('tess@example.test'), held('tess@example.test'));
  await assert.rejects(store.updateIdentityUser(OTHER, { email: ' TESS@example.test ' }), held('TESS@example.test'));
  assert.deepEqual(writes, [], 'nothing written');

  // Restored, or enabled again by an older release: the address is theirs as an active person's, not held.
  removed.is_active = true;
  await create('tess@example.test');
  await store.updateIdentityUser(OTHER, { email: 'tess@example.test' });
  assert.equal(writes.length, 2);
});

/** The People routes over a mocked removal library: what reaches it, and the answer to each refusal. */
function peopleRoutes(options: {
  user?: Partial<User> | null; admin?: string | null;
  remove?: () => Promise<unknown>; finish?: () => Promise<unknown>; restore?: () => Promise<unknown>;
  /** The real removal library (a `world().mod`) instead of the mocked one. */
  library?: Record<string, unknown>;
  /** Drive can't note whether the Home goes with the person. */
  homeFails?: boolean;
  backupFails?: boolean;
  /** The person reads as removed once the removal was asked for. */
  removedAfter?: boolean;
  /** The removal is written before `remove` answers (or fails). */
  removedFirst?: boolean;
  /** The Home's "delete with the person" mark before the request (null: no Home). */
  homeMark?: boolean | null;
  /** Drive can note the mark once, but not put it back. */
  homeRestoreFails?: boolean;
} = {}) {
  const calls: string[] = [];
  const home = { backups: false, mark: options.homeMark === undefined ? false : options.homeMark };
  const store = {
    getUserById: async () => options.user === null ? null : person(TESTER, 'tester', options.removedAfter && calls.some(call => call.startsWith('remove '))
      ? { is_active: false, removed_at: T.toISOString(), removal_due_at: at(7 * DAY).toISOString() } : options.user ?? {}),
    removalDate,
    isPersonRemoved,
    isIdentityConflictError: (error: unknown) => error instanceof Error && error.name === 'IdentityConflictError',
    isIdentityDispositionError: (error: unknown) => error instanceof Error && error.name === 'IdentityDispositionError',
  };
  const refusals = load('src/lib/identity/refusals.ts', {
    './store': store,
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: (error: unknown) => error instanceof Error && error.name === 'AppLifecycleBusyError' },
  });
  const removal = {
    removePerson: async (_id: string, actor: string, opts: { retainData?: boolean; onRemoved?: () => void }) => {
      calls.push(`remove actor=${actor} retainData=${Boolean(opts.retainData)}`);
      if (options.removedFirst) opts.onRemoved?.();
      return options.remove ? options.remove()
        : { removedAt: T.toISOString(), restorableUntil: at(7 * DAY).toISOString(), retainedDataApps: ['notes'] };
    },
    finishRemoval: async () => {
      calls.push('finish');
      return options.finish ? options.finish() : { retainedDataApps: [] };
    },
    restorePerson: async () => {
      calls.push('restore');
      return options.restore ? options.restore() : { restoredApps: ['notes'], lostApps: ['wiki'] };
    },
  };
  const mocks = {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true, authMethod: 'cli' }), verifyCSRFToken: async () => true },
    '@/lib/identity/provider': {
      getUser: async () => ({ groups: [] }),
      updateUser: async (id: string) => { calls.push(`update ${id}`); return { pk: id }; },
    },
    '@/lib/identity/store': store,
    '@/lib/admission/management': { admissionAdministrator: async () => options.admin === undefined ? ADMIN : options.admin },
    '@/lib/identity/removal': options.library ?? removal,
    '@/lib/identity/refusals': refusals,
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/drive/service': { setHomeGoesWithPerson: async (id: string, goes: boolean) => {
      if (options.homeFails || (options.homeRestoreFails && calls.some(call => call.startsWith('home ')))) {
        throw new Error('Drive could not be reached');
      }
      calls.push(`home ${id} goes=${goes}`);
      const before = home.mark;
      if (home.mark !== null) home.mark = goes;
      return before;
    }, setBackupsGoWithPerson: async (_id: string, goes: boolean) => {
      if (options.backupFails) throw new Error('Drive could not be reached');
      const before = home.backups;
      home.backups = goes;
      return before;
    } },
  };
  const route = load('src/app/api/people/[id]/route.ts', mocks);
  const restoreRoute = load('src/app/api/people/[id]/restore/route.ts', mocks);
  const request = (method: string, suffix: string) => {
    const url = new URL(`https://cp.example.test/api/people/${TESTER}${suffix}`);
    return Object.assign(new Request(url, { method, headers: { 'X-CSRF-Token': 't' } }), { nextUrl: url });
  };
  const context = { params: Promise.resolve({ id: TESTER }) };
  return {
    calls,
    home,
    remove: (query = '') => route.DELETE(request('DELETE', query), context) as Promise<Response>,
    restore: () => restoreRoute.POST(request('POST', '/restore'), context) as Promise<Response>,
    patch: (id: string, body: unknown) => {
      const url = new URL(`https://cp.example.test/api/people/${encodeURIComponent(id)}`);
      const req = Object.assign(new Request(url, { method: 'PATCH', headers: { 'X-CSRF-Token': 't', 'Content-Type': 'application/json' },
        body: JSON.stringify(body) }), { nextUrl: url });
      return route.PATCH(req, { params: Promise.resolve({ id }) }) as Promise<Response>;
    },
  };
}

test('DELETE /api/people/<id>: retainData and now reach the library; every refusal is 409 with its reason, never 500', async () => {
  const keep = peopleRoutes();
  const kept = await keep.remove('?retainData=true');
  assert.equal(kept.status, 200);
  assert.deepEqual(await kept.json(), { success: true, retainedDataApps: ['notes'], restorableUntil: at(7 * DAY).toISOString() });
  // The removal dialog's "Delete their Home too": unticked keeps the Home (and is noted at every removal, first).
  assert.deepEqual(keep.calls, [`home ${TESTER} goes=false`, `remove actor=${ADMIN} retainData=true`]);
  const withHome = peopleRoutes();
  assert.equal((await withHome.remove('?retainData=true&deleteHome=true')).status, 200);
  assert.deepEqual(withHome.calls, [`home ${TESTER} goes=true`, `remove actor=${ADMIN} retainData=true`]);
  // When it can't be noted, nothing is removed: an older "delete it" must not decide this removal.
  const unnoted = peopleRoutes({ homeFails: true });
  const notRemoved = await unnoted.remove('?retainData=true');
  assert.equal(notRemoved.status, 503);
  assert.equal((await notRemoved.json()).code, 'drive_home_unavailable');
  assert.deepEqual(unnoted.calls, []);
  assert.equal(unnoted.home.backups, false);
  assert.equal(keep.home.backups, true, 'Time Machine backups go with them once the removal is final');
  const halfNoted = peopleRoutes({ backupFails: true });
  assert.equal((await halfNoted.remove('?deleteHome=true')).status, 503);
  assert.equal(halfNoted.home.mark, false, 'the Home\'s mark goes back');

  const plain = peopleRoutes({ remove: async () => { throw dispositionError('Transfer application administration and explicitly retain/quarantine or dispose of private data before deleting this user'); } });
  const refused = await plain.remove();
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'disposition_required');
  assert.deepEqual(plain.calls, [`home ${TESTER} goes=false`, `remove actor=${ADMIN} retainData=false`]);

  const twice = peopleRoutes({ remove: async () => { throw identityConflict('already_removed', 'tester is already removed', { restorableUntil: 'x' }); } });
  const again = await twice.remove('?retainData=true');
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { restorableUntil: 'x', error: 'tester is already removed', code: 'already_removed' });

  const busy = peopleRoutes({ remove: async () => { throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' }); } });
  const waiting = await busy.remove('?retainData=true');
  assert.equal(waiting.status, 409);
  assert.equal((await waiting.json()).code, 'operation_in_progress');

  // now=true: remove, then make it final; for a person already removed, only the final step.
  const now = peopleRoutes();
  const final = await now.remove('?retainData=true&now=true');
  assert.deepEqual(await final.json(), { success: true, final: true, restorableUntil: null, retainedDataApps: ['notes'] });
  assert.deepEqual(now.calls, [`home ${TESTER} goes=false`, `remove actor=${ADMIN} retainData=true`, 'finish']);
  const removed = peopleRoutes({ user: { is_active: false, removed_at: T.toISOString(), removal_due_at: at(7 * DAY).toISOString() } });
  assert.equal((await removed.remove('?now=true')).status, 200);
  assert.deepEqual(removed.calls, ['finish']);
  // The final step refused after the removal: still 409, saying they are removed and restorable.
  const half = peopleRoutes({ finish: async () => { throw dispositionError('This user administers or installed photos'); } });
  const halfDone = await half.remove('?retainData=true&now=true');
  assert.equal(halfDone.status, 409);
  const body = await halfDone.json();
  assert.equal(body.removed, true);
  assert.match(body.error, /administers or installed photos\. They are removed and can be restored until 2026-12-08 10:00 UTC/);

  assert.equal((await peopleRoutes({ user: null }).remove()).status, 404);
  const noAdmin = peopleRoutes({ admin: null });
  assert.equal((await noAdmin.remove('?retainData=true')).status, 403);
  assert.deepEqual(noAdmin.calls, []);
  const broken = peopleRoutes({ remove: async () => { throw new Error('database is down'); } });
  assert.equal((await broken.remove('?retainData=true')).status, 500, 'a real failure is still one');
});

test('a refused removal leaves the Home\'s mark as it was: "Delete their Home" stands only for a removal that happened', async () => {
  // YouEye AI not answering while the person is disabled: 409, nothing changed, the person stays.
  const refused = peopleRoutes({ remove: async () => { throw identityConflict('removal_refused', 'YouEye AI is not answering. Try again in a minute'); } });
  const answer = await refused.remove('?retainData=true&deleteHome=true');
  assert.equal(answer.status, 409);
  assert.equal(refused.home.backups, false);
  assert.equal(refused.home.mark, false, 'a later keeper pass that no longer sees them (a restore from before) must keep their Home');
  assert.deepEqual(refused.calls, [`home ${TESTER} goes=true`, `remove actor=${ADMIN} retainData=true`, `home ${TESTER} goes=false`]);
  // A real failure (500) too.
  const broken = peopleRoutes({ remove: async () => { throw new Error('database is down'); } });
  assert.equal((await broken.remove('?retainData=true&deleteHome=true')).status, 500);
  assert.equal(broken.home.mark, false);
  // One that failed only after the person was removed keeps both marks: their removal goes on.
  const late = peopleRoutes({ removedFirst: true, remove: async () => { throw new Error('the database went away'); } });
  assert.equal((await late.remove('?retainData=true&deleteHome=true')).status, 500);
  assert.deepEqual([late.home.mark, late.home.backups], [true, true]);
  // A second removal of someone already removed with "Delete their Home" keeps the first removal's answer.
  const twice = peopleRoutes({ homeMark: true, removedAfter: true,
    remove: async () => { throw identityConflict('already_removed', 'tester is already removed', { restorableUntil: 'x' }); } });
  assert.equal((await twice.remove('?retainData=true')).status, 409);
  assert.deepEqual([twice.home.mark, twice.home.backups], [true, true]);
  // So does one that asks to delete the Home a first removal kept, however it fails.
  const removed = { is_active: false, removed_at: T.toISOString(), removal_due_at: at(7 * DAY).toISOString() };
  const halfNoted = peopleRoutes({ user: removed, backupFails: true });
  assert.equal((await halfNoted.remove('?deleteHome=true')).status, 503);
  assert.equal(halfNoted.home.mark, false);
  const overtaken = peopleRoutes({ removedAfter: true,
    remove: async () => { throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' }); } });
  assert.equal((await overtaken.remove('?deleteHome=true')).status, 409);
  assert.deepEqual([overtaken.home.mark, overtaken.home.backups], [false, true]);
  // Putting the mark back can fail too (best effort): the refusal is still the answer.
  const shaky = peopleRoutes({ homeRestoreFails: true,
    remove: async () => { throw identityConflict('removal_refused', 'YouEye AI is not answering'); } });
  const shakyAnswer = await shaky.remove('?deleteHome=true');
  assert.equal(shakyAnswer.status, 409);
  assert.equal((await shakyAnswer.json()).code, 'removal_refused');
  // A removal that happened keeps the mark for its final step; no person without a Home is marked.
  const done = peopleRoutes();
  assert.equal((await done.remove('?retainData=true&deleteHome=true')).status, 200);
  assert.equal(done.home.mark, true);
  const homeless = peopleRoutes({ homeMark: null, remove: async () => { throw identityConflict('removal_refused', 'no'); } });
  assert.equal((await homeless.remove('?deleteHome=true')).status, 409);
  assert.deepEqual(homeless.calls, [`home ${TESTER} goes=true`, `remove actor=${ADMIN} retainData=false`]);
});

test('POST /api/people/<id>/restore answers the apps restored and lost, or 409 when not removed', async () => {
  const ok = peopleRoutes();
  const restored = await ok.restore();
  assert.equal(restored.status, 200);
  assert.deepEqual(await restored.json(), { success: true, restoredApps: ['notes'], lostApps: ['wiki'] });

  const notRemoved = peopleRoutes({ restore: async () => { throw identityConflict('not_removed', 'tester is not removed'); } });
  const refused = await notRemoved.restore();
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'tester is not removed', code: 'not_removed' });

  // YouEye AI not answering: 409 with the reason, nothing changed (never "Failed to restore this person").
  // The route restores at the real time: removed just now.
  const box = world();
  const removedNow = new Date();
  box.setClock(removedNow);
  await box.mod.removePerson(TESTER, ADMIN, { retainData: true, now: removedNow });
  box.setPointerDown(true);
  const quiet = console.warn;
  console.warn = () => {};
  try {
    const down = await peopleRoutes({ library: box.mod }).restore();
    assert.equal(down.status, 409);
    assert.deepEqual(await down.json(), {
      error: 'YouEye AI is not answering, so nothing was changed. Try again in a minute', code: 'operation_in_progress' });
  } finally { console.warn = quiet; }
  assert.equal(box.users.get(TESTER)!.is_active, false, 'still removed');
  assert.equal(box.records[0].state, 'quarantined', 'their data still kept for Restore');
  assert.equal(box.pointer.get(TESTER), 'disabled');
  box.setPointerDown(false);
  const back = await peopleRoutes({ library: box.mod }).restore();
  assert.equal(back.status, 200);
  assert.equal(box.records[0].state, 'active');
  assert.equal(box.pointer.get(TESTER), 'active');

  const noAdmin = peopleRoutes({ admin: null });
  assert.equal((await noAdmin.restore()).status, 403);
  assert.deepEqual(noAdmin.calls, []);
});

test('PATCH /api/people/<id>: an id that is not a person\'s is 404 before YouEye ID is asked, never 500', async () => {
  const routes = peopleRoutes();
  const missing = await routes.patch('not-a-person', { firstName: 'X' });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'not_found');
  assert.deepEqual(routes.calls, []);
  const edited = await routes.patch(TESTER, { firstName: 'X' });
  assert.equal(edited.status, 200);
  assert.deepEqual(routes.calls, [`update ${TESTER}`]);
});
