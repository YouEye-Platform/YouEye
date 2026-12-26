import test from 'node:test';
import assert from 'node:assert/strict';
import { readAdmissionBackup, validateResourceRestore } from '../../shared/admission-backup';
import type { AdmissionPolicy, AdmissionPrincipal, ResourceOwnership } from '../../shared/admission';

const owner = '10000000-0000-4000-8000-000000000001';
const deleted = '10000000-0000-4000-8000-000000000002';
const installationId = '20000000-0000-4000-8000-000000000001';
const principals: AdmissionPrincipal[] = [
  { id: owner, active: true, deleted: false, groupIds: [], uiUserId: null },
  { id: deleted, active: false, deleted: true, groupIds: [], uiUserId: null },
];
const policy: AdmissionPolicy = {
  schemaVersion: 1, appId: 'app-a', installationId, ownerId: owner, mode: 'owner',
  userIds: [], groupIds: [], revision: 5, state: 'ready', publicAccess: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const resource: ResourceOwnership = {
  schemaVersion: 1, appId: 'app-a', installationId, resourceId: `user-data:${deleted}`,
  scope: 'per_user', enforcement: 'app_native', ownerId: deleted, identityUserId: deleted,
  uiUserId: null, shareId: null, consumerIds: [], state: 'quarantined',
};
const backup = () => readAdmissionBackup({ schemaVersion: 1, policy, principals,
  groups: [], shares: [], resources: [resource] }, 'app-a');

test('coherent quarantined data restores under its exact tombstone without resurrecting a principal', () => {
  assert.doesNotThrow(() => validateResourceRestore(backup(), principals, [resource], [], owner));
  assert.throws(() => validateResourceRestore(backup(), [principals[0]], [resource], [], owner), /unknown or foreign/);
  assert.throws(() => validateResourceRestore({ ...backup(), resources: [{ ...resource, state: 'active' }] },
    principals, [resource], [], owner), /unknown or foreign/);
  assert.throws(() => validateResourceRestore(backup(), principals, [{ ...resource, state: 'active' }], [], owner));
  assert.throws(() => validateResourceRestore(backup(), principals, [{ ...resource, state: 'deleted' }], [], owner));
  assert.throws(() => validateResourceRestore(backup(), principals, [{ ...resource, identityUserId: owner }], [], owner));
});

test('ordinary restore cannot revive a resource removed after backup, even for a surviving owner', () => {
  const owned = { ...resource, ownerId: owner, identityUserId: owner, state: 'active' as const };
  const value = { ...backup(), resources: [owned] };
  assert.doesNotThrow(() => validateResourceRestore(value, principals, [owned], [], owner));
  assert.throws(() => validateResourceRestore(value, principals, [{ ...owned, state: 'deleted' }], [], owner));
  assert.throws(() => readAdmissionBackup({ ...value, schemaVersion: 2 }, 'app-a'));
  assert.throws(() => readAdmissionBackup({ ...backup(), principals: [principals[0]] }, 'app-a'),
    /principal, share or UI mapping/);
});

test('a backup from before the app was removed and installed by somebody else restores its own data to them, and nothing else', () => {
  const next = '10000000-0000-4000-8000-000000000003';
  const third = '10000000-0000-4000-8000-000000000004';
  const people = [...principals, ...[next, third].map((id) => ({ id, active: true, deleted: false, groupIds: [], uiUserId: null }))];
  const own = (over: Partial<ResourceOwnership> = {}): ResourceOwnership => ({ ...resource, resourceId: 'volume:ye-app-a-main-data',
    scope: 'app_global', enforcement: 'needs_review', ownerId: owner, identityUserId: null, state: 'active', ...over });
  const value = readAdmissionBackup({ ...backup(), principals: people, resources: [own()] }, 'app-a');
  const restore = (current: ResourceOwnership[], policyOwner = next, from = value) =>
    validateResourceRestore(from, people, current, [], policyOwner);
  assert.deepEqual(restore([own({ ownerId: next })]), [{ resourceId: 'volume:ye-app-a-main-data', from: owner, to: next }]);
  assert.deepEqual(restore([own()], owner), [], 'nobody else installed it: nothing changes hands');
  assert.deepEqual(restore([own()]), [], 'the app was only given to another administrator: its data stays with its owner');

  const refused = /unknown or foreign/;
  assert.throws(() => restore([own({ ownerId: third })]), refused, 'a third owner');
  assert.throws(() => restore([own({ ownerId: next })], third), refused, 'not the present app owner\'s');
  assert.throws(() => restore([own({ ownerId: next, state: 'deleted' })]), refused, 'a deleted record');
  assert.throws(() => restore([own({ ownerId: next, installationId: '20000000-0000-4000-8000-000000000002' })]), refused, 'another installation');
  assert.throws(() => restore([own({ ownerId: deleted })], deleted), refused, 'a deleted person');
  const personal = own({ resourceId: `user-data:${owner}`, scope: 'per_user', enforcement: 'app_native', identityUserId: owner });
  assert.throws(() => restore([{ ...personal, ownerId: next }], next, { ...value, resources: [personal] }), refused, 'a person\'s data');
  assert.throws(() => restore([{ ...personal, ownerId: next, identityUserId: next }], next, { ...value, resources: [personal] }), refused);
  const foreign = { ...value, resources: [own({ ownerId: third })] };
  assert.throws(() => restore([own({ ownerId: next })], next, foreign), refused, 'it was not the app owner\'s in the backup');
});

test('a backup that names a part the app dropped before it was removed and installed again still restores', () => {
  const next = '10000000-0000-4000-8000-000000000003';
  const people = [...principals, { id: next, active: true, deleted: false, groupIds: [], uiUserId: null }];
  const own = (name: string, over: Partial<ResourceOwnership> = {}): ResourceOwnership => ({ ...resource, resourceId: name,
    scope: 'app_global', enforcement: 'needs_review', ownerId: owner, identityUserId: null, state: 'active', ...over });
  const kept = own('runtime:app-a-web');
  const dropped = own('runtime:app-a-redis');
  const value = (...resources: ResourceOwnership[]) => ({ ...backup(), principals: people, resources });
  const restore = (from: ReturnType<typeof value>, current: ResourceOwnership[], policyOwner: string) =>
    validateResourceRestore(from, people, current, [], policyOwner);
  // The new install wrote the records of its own parts only: nothing of the box says who else could own the other one.
  assert.deepEqual(restore(value(kept, dropped), [kept], owner), [], 'the same administrator installed it again');
  assert.deepEqual(restore(value(kept, dropped), [own('runtime:app-a-web', { ownerId: next })], next), [
    { resourceId: 'runtime:app-a-web', from: owner, to: next }, { resourceId: 'runtime:app-a-redis', from: owner, to: next }]);

  const refused = /unknown or foreign/;
  assert.throws(() => restore(value(kept, dropped), [kept, { ...dropped, state: 'deleted' }], owner), refused, 'a deleted record');
  assert.throws(() => restore(value(kept, dropped), [kept, { ...dropped, scope: 'shared' }], owner), refused, 'a record that says something else');
  assert.throws(() => restore(value({ ...dropped, state: 'quarantined' }), [], owner), refused, 'set aside in the backup');
  assert.throws(() => restore(value({ ...dropped, ownerId: next }), [], owner), refused, 'not the app owner\'s in the backup');
  assert.throws(() => restore(value(dropped), [], deleted), refused, 'the present owner was deleted');
  const personal = own(`user-data:${owner}`, { scope: 'per_user', enforcement: 'app_native', identityUserId: owner });
  assert.throws(() => restore(value(personal), [], owner), refused, 'a person\'s data');
});
