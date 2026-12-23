import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installWantsPublicAccess } from '../src/lib/market/engine';
import { OFFICIAL_MARKET_SOURCE_ID, sourceTakesPublicAccess } from '../src/lib/market/source';
import { accessAfterPowerChange, entryChoices, explicitInstallPublicAccess, gateOnlyReason } from '../src/lib/market/public-access';

test('install public access: an explicit choice wins, else any market\'s default applies, never a URL app\'s', () => {
  const declares = { publicAccess: true as const };
  const closed = { publicAccess: false as const, credentials: [{ label: 'Admin', username: 'admin', passwordSecret: 'admin_password' }] };
  const silent = {};
  const official = OFFICIAL_MARKET_SOURCE_ID;
  // The manifest's default, from the official Market and from a market the owner added (and trusted) alike.
  assert.equal(installWantsPublicAccess(declares, { sourceId: official }), true);
  assert.equal(installWantsPublicAccess(declares, { sourceId: 'custom-1' }), true);
  assert.equal(installWantsPublicAccess(closed, { sourceId: 'custom-1' }), false, 'public_access: false is household-only');
  assert.equal(installWantsPublicAccess(closed, { sourceId: official }), false);
  // An app added by URL, or one with no source, never takes it.
  assert.equal(installWantsPublicAccess(declares, { sourceId: 'direct:abc' }), false);
  assert.equal(installWantsPublicAccess(declares, {}), false);
  assert.equal(installWantsPublicAccess(declares, { sourceId: '' }), false);
  assert.equal(installWantsPublicAccess(silent, { sourceId: official }), false);
  assert.equal(installWantsPublicAccess(silent, { sourceId: 'custom-1' }), false);
  // The installer's closed choice wins from any market.
  assert.equal(installWantsPublicAccess(declares, { sourceId: 'custom-1', publicAccess: false }), false);
  assert.equal(installWantsPublicAccess(declares, { sourceId: 'custom-1', forwardAuthGate: true }), false);
  // The installing administrator's explicit choice.
  assert.equal(installWantsPublicAccess(declares, { sourceId: official, publicAccess: false }), false);
  assert.equal(installWantsPublicAccess({ ...silent, credentials: [{ label: 'Admin', username: 'admin', passwordSecret: 'admin_password' }] },
    { sourceId: 'direct:abc', publicAccess: true }), true);
  // An app with no sign-in of its own stays for users only, whatever the choice (only-users-switch.spec.ts).
  assert.equal(installWantsPublicAccess(silent, { sourceId: 'direct:abc', publicAccess: true }), false);
});

test('every market counts alike for public access; only apps added by URL differ', () => {
  assert.equal(sourceTakesPublicAccess(OFFICIAL_MARKET_SOURCE_ID), true);
  assert.equal(sourceTakesPublicAccess('custom-1'), true);
  assert.equal(sourceTakesPublicAccess('direct:0123456789abcdef01234567'), false);
  assert.equal(sourceTakesPublicAccess(undefined), false);
  assert.equal(sourceTakesPublicAccess(null), false);
  assert.equal(sourceTakesPublicAccess(' '), false);
  // An app that protects itself only by `public_access: true` is not gate-only from an added market either.
  assert.equal(gateOnlyReason({ publicAccess: true }, sourceTakesPublicAccess('custom-1')), null);
  assert.equal(gateOnlyReason({ publicAccess: true }, sourceTakesPublicAccess('direct:abc')), 'no-sign-in');
});

test('a reinstall from any source never reopens what an administrator closed: the default is not an explicit choice', () => {
  // Only the installer's own switch is an explicit choice; a market's default, from any source, is not. The store
  // applies a default only while no administrator has decided (admission-public-access-install.test.ts, against the
  // database), so a reinstall that takes the default keeps an earlier closed choice.
  assert.equal(explicitInstallPublicAccess({}), undefined);
  assert.equal(explicitInstallPublicAccess({ publicAccess: false }), false);
  assert.equal(explicitInstallPublicAccess({ publicAccess: true }), true);
  assert.equal(explicitInstallPublicAccess({ forwardAuthGate: true }), false, 'the old gate flag is a closed choice');
  assert.equal(explicitInstallPublicAccess({ forwardAuthGate: false }), undefined);
});

test('the Access form after a stop or start: unsaved choices stay on the new revision, somebody else\'s change shows', () => {
  const policy = (extra = {}) => ({ schemaVersion: 1 as const, appId: 'a', installationId: 'i', ownerId: 'u1', mode: 'owner' as const, userIds: [], groupIds: [],
    revision: 1, state: 'ready' as const, publicAccess: false, createdAt: '', updatedAt: '', ...extra });
  const data = { policy: policy() };
  const stopped = { policy: policy({ revision: 2, state: 'pending' }) };
  assert.deepEqual(accessAfterPowerChange({ data, draft: data.policy }, stopped), { data: stopped, draft: stopped.policy });
  const chosen = policy({ mode: 'users', userIds: ['u2'] });
  assert.deepEqual(accessAfterPowerChange({ data, draft: chosen }, stopped), { data: stopped, draft: { ...chosen, revision: 2, state: 'pending' } });
  const others = { policy: policy({ revision: 3, ownerId: 'u2' }) };
  assert.deepEqual(accessAfterPowerChange({ data, draft: chosen }, others), { data: others, draft: others.policy });
  // The form's own save, found made after its answer was lost: what was chosen since stays.
  assert.deepEqual(accessAfterPowerChange({ data, draft: chosen }, others, [entryChoices(others.policy)]), { data: others, draft: { ...chosen, revision: 3 } });
  assert.deepEqual(accessAfterPowerChange({ data, draft: chosen }, others, [entryChoices(chosen)]), { data: others, draft: others.policy });
  // (The box keeps people in an order of its own.)
  const both = { policy: policy({ revision: 3, mode: 'users', userIds: ['u1', 'u2'] }) };
  assert.equal(entryChoices(both.policy), entryChoices({ ...both.policy, userIds: ['u2', 'u1'] }));
  assert.notEqual(entryChoices(both.policy), entryChoices({ ...both.policy, userIds: ['u2'] }));
  // An answer older than what a save just brought, and a form whose first read failed.
  assert.deepEqual(accessAfterPowerChange({ data: others, draft: others.policy }, stopped), { data: others, draft: others.policy });
  assert.deepEqual(accessAfterPowerChange({ data: null, draft: null }, stopped), { data: stopped, draft: stopped.policy });
});
