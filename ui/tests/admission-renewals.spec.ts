/**
 * A renewal (the Control Panel's batched lease renewal) extends only a projection the dashboard holds unchanged whose
 * people keep the dashboard accounts it was applied with: a first sign-in, an account made again, or a deletion since
 * means the app is sent in full, which maps the accounts again or refuses, as every round did before renewals.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AdmissionLeaseStore, type AdmissionProjection } from '../../shared/admission';
import { admissionProjectionDigest } from '../../shared/admission-digest';
import { grantRenewals } from '../src/lib/admission/renewals';

const owner = randomUUID();
const guest = randomUUID();
const ownerAccount = randomUUID();

function held() {
  let mono = 0;
  const store = new AdmissionLeaseStore(randomUUID(), () => mono);
  const now = Date.now();
  const projection: AdmissionProjection = {
    schemaVersion: 1, challenge: store.challenge, sequence: 1, issuedAt: now - 1_000, expiresAt: now + 59_000,
    policy: { schemaVersion: 1, appId: 'notes', installationId: randomUUID(), ownerId: owner, mode: 'all_users',
      userIds: [], groupIds: [], revision: 2, state: 'ready', publicAccess: false,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    principals: [
      { id: owner, active: true, deleted: false, groupIds: [], uiUserId: ownerAccount },
      { id: guest, active: true, deleted: false, groupIds: [], uiUserId: null },
    ],
  };
  assert.ok(store.apply(projection, admissionProjectionDigest(projection.policy, projection.principals)));
  const renewal = (sequence: number) => ({
    appId: 'notes', installationId: projection.policy.installationId, revision: 2,
    digest: admissionProjectionDigest(projection.policy, projection.principals),
    sequence, issuedAt: Date.now() - 500, expiresAt: Date.now() + 59_000,
  });
  return { store, renewal, advance: (ms: number) => { mono += ms; } };
}

const accounts = [{ id: ownerAccount, identityId: owner }, { id: randomUUID(), identityId: null }];

test('an unchanged projection whose people keep their accounts is renewed', () => {
  const { store, renewal } = held();
  assert.deepEqual(grantRenewals(store, store.challenge, [renewal(2)], accounts, []), ['notes']);
  assert.deepEqual(grantRenewals(store, store.challenge, [renewal(3), { appId: 7 }, null], accounts, []), ['notes']);
});

test('a first sign-in, an account made again or removed, or a deletion since: not renewed', () => {
  const signedIn = held();
  assert.deepEqual(grantRenewals(signedIn.store, signedIn.store.challenge, [signedIn.renewal(2)],
    [...accounts, { id: randomUUID(), identityId: guest }], []), [], 'the guest has an account now');
  const remade = held();
  assert.deepEqual(grantRenewals(remade.store, remade.store.challenge, [remade.renewal(2)],
    [{ id: randomUUID(), identityId: owner }], []), [], 'the owner\'s account was made again');
  const removed = held();
  assert.deepEqual(grantRenewals(removed.store, removed.store.challenge, [removed.renewal(2)], [], []), [],
    'the owner\'s account is gone');
  const deleted = held();
  assert.deepEqual(grantRenewals(deleted.store, deleted.store.challenge, [deleted.renewal(2)], accounts, [guest]), [],
    'the guest\'s identity was deleted');
});

test('nothing the store would refuse is renewed: another challenge, an expired lease, an app it does not hold', () => {
  const { store, renewal, advance } = held();
  assert.deepEqual(grantRenewals(store, randomUUID(), [renewal(2)], accounts, []), []);
  assert.deepEqual(grantRenewals(store, store.challenge, [{ ...renewal(2), appId: 'wiki' }], accounts, []), []);
  advance(60_000);
  assert.deepEqual(grantRenewals(store, store.challenge, [renewal(2)], accounts, []), []);
});
