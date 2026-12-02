/**
 * The retained-data route and the install agree on who may adopt kept data. The install resolves the actor with
 * `admissionAdministrator` (the appliance owner for a CLI session); the route did it from `session.identityId`, which a
 * CLI session has not got, so the CLI was told `canAdopt: false` while the install accepted the adoption.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isActiveRetainedOwner, retainedDataAnswer, RETAINED_ADOPTION_MESSAGE, type RetainedAnswerDeps } from '../src/lib/admission/retained-answer';
import type { AdmissionPolicy, AdmissionPrincipal } from '../../shared/admission';
import type { SessionPayload } from '../src/lib/auth/session';
import type { InstallMetadata } from '../src/lib/market/types';

const OWNER = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const INSTALLATION = '20000000-0000-4000-8000-000000000001';

const policy: AdmissionPolicy = {
  appId: 'homeassistant', installationId: INSTALLATION, ownerId: OWNER, mode: 'owner', userIds: [], groupIds: [],
  revision: 3, state: 'retained', publicAccess: false,
} as AdmissionPolicy;
const principal = (id: string, over: Partial<AdmissionPrincipal> = {}) => ({ id, active: true, deleted: false, groupIds: [], ...over }) as AdmissionPrincipal;
const retained = { appId: 'homeassistant', installationId: INSTALLATION, installedVersion: '2026.11.3.3', retainedRoots: { state: 'ready' } } as unknown as InstallMetadata;

const cli = { authMethod: 'cli', isAdmin: true } as unknown as SessionPayload;
const signedIn = (identityId: string) => ({ authMethod: 'sso', identityId, isAdmin: true }) as unknown as SessionPayload;

/** As `admissionAdministrator` resolves it: the signed-in identity, or the appliance owner for a CLI or PAM session. */
function deps(over: Partial<RetainedAnswerDeps> & { principals?: AdmissionPrincipal[]; record?: InstallMetadata | null } = {}): RetainedAnswerDeps {
  return {
    retained: async () => (over.record === undefined ? retained : over.record),
    snapshot: async () => ({ policy, principals: over.principals ?? [principal(OWNER), principal(OTHER)] }),
    administrator: async (session) => session.identityId || (session.authMethod === 'cli' || session.authMethod === 'pam' ? OWNER : null),
    ...over,
  };
}

test('a CLI session acts as the appliance owner: the route says it may adopt, as the install lets it', async () => {
  const answer = await retainedDataAnswer('homeassistant', cli, deps());
  assert.equal(answer.retained, true);
  assert.equal('canAdopt' in answer && answer.canAdopt, true);
});

test('the signed-in owner may adopt (the dialog path); another administrator may not, and is told why', async () => {
  assert.deepEqual(await retainedDataAnswer('homeassistant', signedIn(OWNER), deps()), {
    retained: true, version: '2026.11.3.3', existingAccess: { publicAccess: false, mode: 'owner' }, canAdopt: true, ports: [],
    message: RETAINED_ADOPTION_MESSAGE,
  });
  const other = await retainedDataAnswer('homeassistant', signedIn(OTHER), deps());
  assert.equal('canAdopt' in other && other.canAdopt, false);
  assert.equal('message' in other && other.message, RETAINED_ADOPTION_MESSAGE);
});

test('no adoption for an owner who is inactive, deleted or not an administrator, or for data not ready', async () => {
  for (const owner of [principal(OWNER, { active: false }), principal(OWNER, { deleted: true })]) {
    const answer = await retainedDataAnswer('homeassistant', cli, deps({ principals: [owner] }));
    assert.equal('canAdopt' in answer && answer.canAdopt, false);
  }
  const noAdministrator = await retainedDataAnswer('homeassistant', cli, deps({ administrator: async () => null }));
  assert.equal('canAdopt' in noAdministrator && noAdministrator.canAdopt, false);
  const preparing = { ...retained, retainedRoots: { state: 'preparing' } } as unknown as InstallMetadata;
  const notReady = await retainedDataAnswer('homeassistant', cli, deps({ record: preparing }));
  assert.equal('canAdopt' in notReady && notReady.canAdopt, false);
  // Nothing retained: only the kept policy, for the dialog's switch; the actor is not even asked.
  let asked = false;
  assert.deepEqual(await retainedDataAnswer('homeassistant', cli, deps({ record: null, administrator: async () => { asked = true; return OWNER; } })),
    { retained: false, existingAccess: { publicAccess: false, mode: 'owner' } });
  assert.equal(asked, false);
});

test('the route and the install use one rule for the owner', () => {
  const principals = [principal(OWNER), principal(OTHER)];
  assert.equal(isActiveRetainedOwner(policy, principals, OWNER), true);
  assert.equal(isActiveRetainedOwner(policy, principals, OTHER), false);
  assert.equal(isActiveRetainedOwner(policy, principals, null), false);
  assert.equal(isActiveRetainedOwner(null, principals, OWNER), false);
  assert.equal(isActiveRetainedOwner(policy, [], OWNER), false);
});
