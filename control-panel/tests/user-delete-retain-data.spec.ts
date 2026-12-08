/**
 * `youeye user delete <user> --retain-data` (DELETE /api/people/<id>?retainData=true): the data apps keep private to
 * the user is retained (quarantined) in every app, the per-app "retain" choice of an app's Access settings, then the
 * user is removed (restorable for 7 days, then deleted). A user who administers or installed an app is refused with
 * nothing changed; refusals are 409.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as admission from '../../shared/admission';
import { load } from './fixtures/market-world';

const USER = '30000000-0000-4000-8000-000000000003';
const ADMIN = '20000000-0000-4000-8000-000000000002';

type Resource = { app_id: string; revision: number; app_wide: boolean };
function management(state: {
  administers?: string[]; resources?: Resource[];
  /** What the second read (under the locks) finds, when it differs from the first. */
  underLocks?: { administers?: string[]; resources?: Resource[] };
  /** An app whose lifecycle is busy. */
  busy?: string;
}) {
  const quarantined: Array<Record<string, unknown>> = [];
  const locked: string[] = [];
  let held = false;
  const mod = load('src/lib/admission/management.ts', {
    '../market/update-admission': {
      withAppLifecycle: async (_appId: string, work: () => unknown) => work(),
      withAppLifecycles: async (appIds: string[], work: () => unknown) => {
        if (state.busy && appIds.includes(state.busy)) throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' });
        locked.push(...appIds);
        held = true;
        if (state.underLocks) Object.assign(state, state.underLocks);
        try { return await work(); } finally { held = false; }
      },
    },
    '@/lib/identity/store': {
      ensureIdentitySchema: async () => {},
      identitySql: (value: unknown) => `'${String(value)}'`,
      identityRows: async (query: string) => query.includes('FROM admission_policies\n')
        || /SELECT app_id FROM admission_policies/.test(query)
        ? (state.administers ?? []).map((app_id) => ({ app_id }))
        : state.resources ?? [],
      identityStatementRows: async (query: string) => {
        const app = /p\.app_id = '([^']+)'/.exec(query)?.[1];
        const revision = /p\.revision = '([^']+)'/.exec(query)?.[1];
        assert.equal(held, true, 'retained only under the locks');
        quarantined.push({ app, revision, principal: query.includes(`'${USER}'::uuid`) });
        return [{ installation_id: 'i' }];
      },
    },
    '../../../../shared/admission': admission,
  });
  return { mod, quarantined, locked, held: () => held };
}

test('retaining a user\'s private data quarantines it in every app that keeps some, installed or retained', async () => {
  const { mod, quarantined } = management({ resources: [
    { app_id: 'notes', revision: 4, app_wide: false }, { app_id: 'wiki', revision: 2, app_wide: false },
  ] });
  assert.deepEqual(await mod.retainUserPrivateData(USER, ADMIN), ['notes', 'wiki']);
  assert.deepEqual(quarantined, [
    { app: 'notes', revision: '4', principal: true }, { app: 'wiki', revision: '2', principal: true },
  ]);
});

test('a user who administers or installed an app is refused before anything is retained', async () => {
  for (const state of [
    { administers: ['photos'], resources: [{ app_id: 'notes', revision: 1, app_wide: false }] },
    { resources: [{ app_id: 'notes', revision: 1, app_wide: false }, { app_id: 'photos', revision: 3, app_wide: true }] },
  ]) {
    const { mod, quarantined } = management(state);
    await assert.rejects(mod.retainUserPrivateData(USER, ADMIN),
      (error: Error) => error.name === 'IdentityDispositionError' && /administers or installed photos/.test(error.message));
    assert.deepEqual(quarantined, [], 'nothing is retained');
  }
});

test('a refusal leaves nothing retained: every lock first, the user\'s data read again under them, then the deletion', async () => {
  const resources = [{ app_id: 'notes', revision: 4, app_wide: false }, { app_id: 'wiki', revision: 2, app_wide: false }];

  const busy = management({ resources, busy: 'wiki' });
  await assert.rejects(busy.mod.retainUserPrivateData(USER, ADMIN), { name: 'AppLifecycleBusyError' });
  assert.deepEqual(busy.quarantined, [], 'a busy second app refuses before the first app\'s data is retained');

  // Under the locks the user turns out to have installed an app meanwhile, or to have data in one more app.
  for (const underLocks of [
    { resources: [...resources, { app_id: 'photos', revision: 1, app_wide: true }] },
    { resources: [...resources, { app_id: 'mail', revision: 1, app_wide: false }] },
  ]) {
    const changed = management({ resources, underLocks });
    let deleted = false;
    await assert.rejects(changed.mod.retainUserPrivateData(USER, ADMIN, async () => { deleted = true; }),
      { name: 'IdentityDispositionError' });
    assert.deepEqual(changed.quarantined, []);
    assert.equal(deleted, false);
  }

  // The revision retained against is the one read under the locks; the deletion runs under them, after the last app.
  const fresh = management({ resources, underLocks: { resources: [{ ...resources[0], revision: 5 }, resources[1]] } });
  const order: string[] = [];
  assert.deepEqual(await fresh.mod.retainUserPrivateData(USER, ADMIN, async () => {
    order.push(`delete held=${fresh.held()} after=${fresh.quarantined.length}`);
  }), ['notes', 'wiki']);
  assert.deepEqual(fresh.locked, ['identity', 'notes', 'wiki'], 'YouEye ID and every app, before anything');
  assert.equal(fresh.quarantined[0].revision, '5');
  assert.deepEqual(order, ['delete held=true after=2']);
});

test('a removal\'s own check runs under the locks before anything is retained', async () => {
  const resources = [{ app_id: 'notes', revision: 4, app_wide: false }];
  const refused = management({ resources });
  await assert.rejects(refused.mod.retainUserPrivateData(USER, ADMIN, async () => {}, async () => {
    assert.equal(refused.held(), true);
    throw Object.assign(new Error('already removed'), { name: 'IdentityConflictError' });
  }), { name: 'IdentityConflictError' });
  assert.deepEqual(refused.quarantined, [], 'nothing retained');

  const passed = management({ resources });
  const order: string[] = [];
  await passed.mod.retainUserPrivateData(USER, ADMIN, async () => { order.push('then'); }, async () => { order.push(`check ${passed.quarantined.length}`); });
  assert.deepEqual(order, ['check 0', 'then']);
});

// DELETE /api/people/<id>?retainData=true now removes the person, restorable for 7 days: tests/person-removal.spec.ts.
