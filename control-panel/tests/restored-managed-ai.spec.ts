import assert from 'node:assert/strict';
import test from 'node:test';
import { keptManagedAI, readRestoredManagedAI, restoredManagedAILives, type RestoredManagedAI } from '../src/lib/market/restored-managed-ai';
import type { PointerManagedInstallation } from '../src/lib/pointer/managed-apps';

const saved: RestoredManagedAI = {
  externalInstallationId: 'market:open-webui:20000000-0000-4000-8000-000000000001',
  ownerUserId: '10000000-0000-4000-8000-000000000001', pointerOwnerId: 'owner',
  pointerInstallationId: 'installation', pointerInstanceId: 'instance', modelGroupId: 'group',
  groupName: 'Models', keyPreview: 'protected-preview', credentialSecret: 'pointer_api_key',
  defaultModel: 'default', state: 'active',
};
const current: PointerManagedInstallation = {
  externalInstallationId: saved.externalInstallationId,
  app: { id: 'open-webui', displayName: 'Open WebUI', version: null, adapterRevision: null },
  pointer: { installationId: saved.pointerInstallationId, instanceId: saved.pointerInstanceId },
  routingOwner: { id: saved.pointerOwnerId, displayName: 'Owner', state: 'active', externalSubject: saved.ownerUserId },
  selectedGroup: { id: saved.modelGroupId, name: 'Models', isDefault: true, modelCount: 1, providerCount: 1, unavailableRouteCount: 0 },
  state: 'active', credential: { id: 'key', preview: saved.keyPreview, lifecycle: 'active', generation: 1,
    revoked: false, deliveryState: 'acknowledged' },
  drift: { codes: [], healthy: true, unavailableRouteCount: 0, recoveryActions: [] },
};

const lives = (live: PointerManagedInstallation) => restoredManagedAILives('open-webui', saved, live);

test('the record of a backup is read as it is, on, off or with its owner away', () => {
  for (const state of ['active', 'disabled', 'needs_attention'] as const) assert.deepEqual(readRestoredManagedAI('open-webui', { ...saved, state }), { ...saved, state });
  assert.equal(readRestoredManagedAI('open-webui', undefined), undefined);
  for (const changed of [{ ownerUserId: 'foreign' }, { externalInstallationId: 'market:other:20000000-0000-4000-8000-000000000001' },
    { credentialSecret: 'other' }, { state: 'archived' }, { pointerInstanceId: '' }])
    assert.throws(() => readRestoredManagedAI('open-webui', { ...saved, ...changed }));
});

test('its connection lives while YouEye AI has the same one with the same key, whatever its switch, group and owner', () => {
  const others: PointerManagedInstallation[] = [current, { ...current, state: 'disabled' },
    { ...current, selectedGroup: { ...current.selectedGroup!, id: 'other' } },
    { ...current, routingOwner: { ...current.routingOwner!, id: 'other', externalSubject: '10000000-0000-4000-8000-000000000002' } },
    { ...current, drift: { ...current.drift, codes: ['routing_owner_unavailable'] } }];
  for (const live of others) assert.equal(lives(live), true);
});

test('it does not when it is another, revoked, not delivered or damaged', () => {
  const variants: PointerManagedInstallation[] = [
    { ...current, externalInstallationId: 'foreign' }, { ...current, app: { ...current.app, id: 'foreign' } },
    { ...current, pointer: { ...current.pointer, instanceId: 'foreign' } }, { ...current, pointer: { ...current.pointer, installationId: 'foreign' } },
    { ...current, routingOwner: { ...current.routingOwner!, externalSubject: 'not a person' } }, { ...current, routingOwner: null },
    { ...current, selectedGroup: null }, { ...current, credential: { ...current.credential!, revoked: true } },
    { ...current, credential: { ...current.credential!, preview: 'foreign' } },
    { ...current, credential: { ...current.credential!, deliveryState: 'pending_acknowledgement' } },
    { ...current, credential: null }, { ...current, state: 'archived' }, { ...current, state: 'rotating' },
    { ...current, drift: { ...current.drift, codes: ['routing_owner_unavailable', 'instance_state_mismatch'] } },
  ];
  for (const variant of variants) assert.equal(lives(variant), false);
});

test('the app\'s new record keeps the key of the backup and takes the rest from YouEye AI', () => {
  const live = { ...current, selectedGroup: { ...current.selectedGroup!, id: 'kids', name: 'Kids' } };
  assert.deepEqual(keptManagedAI({ ...saved, turnedOff: true, state: 'disabled' }, live, true), { ...saved, modelGroupId: 'kids', groupName: 'Kids' });
  assert.deepEqual(keptManagedAI(saved, live, false), { ...saved, modelGroupId: 'kids', groupName: 'Kids', state: 'disabled', turnedOff: true });
});
