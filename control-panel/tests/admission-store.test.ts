import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstallMetadata } from '../src/lib/market/types';
import { scanCleanupWorld, type AccessRecord } from './fixtures/scan-cleanup';
import { assertRestoredAdmission } from '../src/lib/backup/app-restore-intent';
import { identityTestURL, withIdentityTestDatabase } from './fixtures/identity-database';

test('actual store SQL preserves grants, enforces administration and restores immutable ownership', { skip: !identityTestURL }, async () => {
  await withIdentityTestDatabase(async (database, schema) => {
  const { applyIdentitySchema, identityCommand, ensureClient, createIdentitySession,
  issueRefreshToken, rotateRefreshToken, enqueueLogoutDelivery, identityRows,
  deleteIdentityUser, createIdentityUser,
  createAuthCode, consumeAuthCode } = await import('../src/lib/identity/store');
  const { ensureAppAdmission, evaluateAppAdmission, getAdmissionSnapshot,
  updateAdmissionPolicy, saveResourceOwnership, evaluateClientAdmission, getAdmissionResourceOwners,
  reserveAppUserData, setAdmissionAppEnabled } = await import('../src/lib/admission/store');
  const { verifyRetainedAuthority } = await import('../src/lib/admission/retained-data');
  const { quarantineAdmissionData } = await import('../src/lib/admission/management');
  const { exportAppAdmission, validateAppAdmissionRestore } = await import('../src/lib/admission/backup');

  const owner = '10000000-0000-4000-8000-000000000001';
  const household = '10000000-0000-4000-8000-000000000002';
  const denied = '10000000-0000-4000-8000-000000000003';
  const uiId = '20000000-0000-4000-8000-000000000001';
    await database.command(`SET search_path = ${schema}, pg_catalog;
      CREATE TABLE identity_logout_deliveries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid, client_id text NOT NULL,
        uri text NOT NULL, logout_token text NOT NULL, attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now());
      CREATE UNIQUE INDEX identity_logout_session_client_idx ON identity_logout_deliveries(session_id,client_id)
        WHERE session_id IS NOT NULL;
      INSERT INTO identity_logout_deliveries(session_id,client_id,uri,logout_token,delivered_at)
        VALUES ('40000000-0000-4000-8000-000000000001','client-a','https://a.example.test/logout','legacy',now());`);
    await applyIdentitySchema();
    const logout = { sessionId: '40000000-0000-4000-8000-000000000001', clientId: 'client-a',
      uri: 'https://a.example.test/logout', token: 'fixture', userId: '10000000-0000-4000-8000-000000000001' };
    await enqueueLogoutDelivery(logout);
    for (const eventKey of ['admission:revision2', 'admission:revision3']) {
      await enqueueLogoutDelivery({ ...logout, eventKey });
      await enqueueLogoutDelivery({ ...logout, eventKey });
    }
    const deliveries = await identityRows<{ event_key: string; delivered: boolean }>(`
      SELECT event_key, delivered_at IS NOT NULL AS delivered FROM identity_logout_deliveries ORDER BY event_key`);
    assert.equal(deliveries.length, 3, 'retries deduplicate events, not every future revocation of a session');
    assert.equal(deliveries.filter(d => !d.delivered).length, 2, 'old delivered event cannot suppress new revocations');
    assert.ok(deliveries.some(d => d.event_key === `session:${logout.sessionId}:${logout.clientId}` && d.delivered),
      'migration retains historical delivery and normal logout deduplication');
    // Simulate a historical database replacing a newer one while the same
    // CP process retains its schema-ready cache.
    await identityCommand(`DELETE FROM identity_logout_deliveries WHERE event_key LIKE 'admission:%';
      DROP INDEX identity_logout_event_idx;
      ALTER TABLE identity_logout_deliveries DROP COLUMN event_key;
      CREATE UNIQUE INDEX identity_logout_session_client_idx ON identity_logout_deliveries(session_id,client_id)
        WHERE session_id IS NOT NULL;`);
    await applyIdentitySchema();
    assert.equal((await identityRows(`SELECT event_key FROM identity_logout_deliveries`)).length, 1);
    await enqueueLogoutDelivery({ ...logout, eventKey: 'admission:after-restore' });
    assert.equal((await identityRows(`SELECT event_key FROM identity_logout_deliveries`)).length, 2,
      'historical restore reapplies current migrations before admitting runtime consumers');
    await identityCommand(`INSERT INTO identity_users(id,username,password_hash,first_name,is_admin,groups)
      VALUES ('${owner}','owner','fixture','Owner',true,'["family"]'),
        ('${household}','household','fixture','Household',false,'["family"]'),
        ('${denied}','denied','fixture','Denied',true,'["other"]');
      UPDATE identity_appliance_claim SET owner_user_id='${owner}' WHERE singleton;
      INSERT INTO admission_ui_mappings VALUES ('${owner}','${uiId}');`);
    await ensureClient({ clientId: 'youeye-ui', clientSecret: '', name: 'UI', scopes: ['openid'], redirectUris: [] });
    assert.equal((await evaluateClientAdmission('youeye-ui', household)).allowed, true, 'fresh core client preserves platform access');
    await ensureClient({ clientId: 'client-a', clientSecret: '', name: 'App A', scopes: ['openid'], redirectUris: [] });
    // "Only me" at install (a new install defaults to the household since 0.6.20): the grants below start from owner-only.
    const first = await ensureAppAdmission({ appId: 'app-a', clientId: 'client-a', mode: 'owner',
      routes: [{ host: 'a.example.test' }] });
    assert.equal(first.ownerId, owner);
    assert.equal((await evaluateAppAdmission('app-a', owner)).reason, 'policy_pending');
    const acknowledge = () => identityCommand('UPDATE admission_outbox SET acknowledged_revision=revision');
    await acknowledge();
    assert.equal((await evaluateAppAdmission('app-a', owner)).allowed, true);
    assert.equal((await evaluateAppAdmission('app-a', household)).allowed, false);
    assert.equal((await evaluateAppAdmission('app-a', denied)).allowed, false, 'admin is not an app grant');
    const changed = await updateAdmissionPolicy({ actorId: owner, expectedRevision: first.revision,
      policy: { ...first, mode: 'users', userIds: [household] } });
    assert.equal(changed.revision, first.revision + 1);
    assert.equal((await evaluateAppAdmission('app-a', household)).reason, 'policy_pending');
    await acknowledge();
    assert.equal((await evaluateAppAdmission('app-a', household)).allowed, true);
    const ownerSession = await createIdentitySession(owner);
    const ownerCodeInput = { clientId: 'client-a', userId: owner, sessionId: ownerSession.id,
      redirectUri: 'https://a.example.test/callback', scope: 'openid' };
    const ownerCode = await createAuthCode(ownerCodeInput);
    assert.equal((await consumeAuthCode(ownerCode, 'client-a', ownerCodeInput.redirectUri))?.user_id, owner);
    assert.equal(await consumeAuthCode(ownerCode, 'client-a', ownerCodeInput.redirectUri), null);
    await assert.rejects(createAuthCode({ ...ownerCodeInput, clientId: 'unknown-client' }), /admission changed/);
    await assert.rejects(createAuthCode({ ...ownerCodeInput, userId: household }),
      /admission changed/, 'session subject must match even when both users are admitted');
    const refresh = await issueRefreshToken({ clientId: 'client-a', userId: owner,
      sessionId: ownerSession.id, scope: 'openid' });
    const rotated = await rotateRefreshToken(refresh, 'client-a');
    assert.ok(rotated);
    await ensureAppAdmission({ appId: 'app-b', mode: 'owner', routes: [{ host: 'b.example.test' }] });
    await acknowledge();
    assert.equal((await evaluateAppAdmission('app-b', household)).allowed, false);
    const stopped = await ensureAppAdmission({ appId: 'restore-stopped', routes: [] });
    await setAdmissionAppEnabled(stopped.appId, stopped.installationId, false);
    const archivedStopped = await exportAppAdmission(stopped.appId);
    await validateAppAdmissionRestore(archivedStopped, stopped.appId);
    await assert.rejects(ensureAppAdmission({ appId: stopped.appId, routes: [] }), { name: 'AppLeftoversError' });
    const rebuilt = await ensureAppAdmission({ appId: stopped.appId, routes: [{ host: 'stopped.example.test' }],
      restoredIdentity: { installationId: stopped.installationId, ownerId: owner } });
    assert.equal(rebuilt.state, 'pending');
    await acknowledge();
    assert.equal((await evaluateAppAdmission(stopped.appId, owner)).allowed, false,
      'restoring a stopped installation never makes its pending policy ready');
    await assert.rejects(ensureAppAdmission({ appId: stopped.appId, routes: [],
      restoredIdentity: { installationId: stopped.installationId, ownerId: household } }), /ownership is unavailable/);
    await ensureClient({ clientId: 'native-client', clientSecret: '', name: 'Native', scopes: ['openid'], redirectUris: [] });
    const native = await ensureAppAdmission({ appId: 'private-native', clientId: 'native-client', routes: [] });
    const nativeGrant = await updateAdmissionPolicy({ actorId: owner, expectedRevision: native.revision,
      policy: { ...native, mode: 'users', userIds: [denied] } });
    await identityCommand(`INSERT INTO admission_user_data_contracts VALUES ('${native.installationId}')`);
    await acknowledge();
    assert.equal((await evaluateAppAdmission('private-native', denied)).allowed, true);
    // Grant cutoffs conservatively invalidate the entire JWT issue second.
    // The pooled transport is fast enough to reach issuance in that same second.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const nativeSession = await createIdentitySession(denied);
    const nativeCode = await createAuthCode({ clientId: 'native-client', userId: denied,
      sessionId: nativeSession.id, redirectUri: 'https://native.example.test/callback', scope: 'openid' });
    const nativeRefresh = await issueRefreshToken({ clientId: 'native-client', userId: denied,
      sessionId: nativeSession.id, scope: 'openid' });
    const privateInventory = await exportAppAdmission('private-native');
    assert.ok(privateInventory.resources.some(r => r.scope === 'per_user'
      && r.identityUserId === denied && r.ownerId === denied && r.enforcement === 'app_native'));
    await assert.rejects(deleteIdentityUser(denied), /explicitly retain\/quarantine/);
    await quarantineAdmissionData({ appId: 'private-native', actorId: owner, principalId: denied,
      expectedRevision: nativeGrant.revision });
    await acknowledge();
    assert.equal((await evaluateAppAdmission('private-native', denied)).allowed, false,
      'quarantine closes admission even while the principal is still active and selected');
    assert.equal((await getAdmissionSnapshot('private-native'))?.principals.find(p => p.id === denied)?.active, false,
      'UI projection denies the same quarantined principal without reverse RPC');
    assert.equal(await rotateRefreshToken(nativeRefresh, 'native-client'), null,
      'resource quarantine also closes refresh admission in the database grant guard');
    assert.equal(await consumeAuthCode(nativeCode, 'native-client', 'https://native.example.test/callback'), null,
      'quarantine invalidates an issued code before exchange');
    await assert.rejects(createAuthCode({ clientId: 'native-client', userId: denied,
      sessionId: nativeSession.id, redirectUri: 'https://native.example.test/callback', scope: 'openid' }),
      /admission changed/, 'the store independently rejects code issuance after quarantine');
    assert.ok((await identityRows(`SELECT user_id FROM admission_logout_outbox
      WHERE client_id='native-client' AND user_id='${denied}'`)).length,
      'quarantine invalidates participating native sessions as part of the policy revision');
    await deleteIdentityUser(denied);
    const recreated = await createIdentityUser({ username: 'denied', firstName: 'Recreated', password: 'fixture-pass-123' });
    assert.notEqual(recreated.id, denied);
    await acknowledge();
    assert.equal((await evaluateAppAdmission('private-native', recreated.id)).allowed, false,
      'recreated labels cannot inherit the old selected-user grant');
    const recreatedInventory = await exportAppAdmission('private-native');
    assert.ok(recreatedInventory.resources.some(r => r.identityUserId === denied && r.state === 'quarantined'));
    assert.ok(recreatedInventory.resources.some(r => r.identityUserId === recreated.id && r.state === 'active'),
      'new UUID receives its own reserved namespace, never the deleted user namespace');
    await validateAppAdmissionRestore(recreatedInventory, 'private-native');
    await identityCommand(`UPDATE admission_policies SET state='retained',revision=revision+1
      WHERE app_id='private-native';
      UPDATE admission_resources SET state='retained',declaration=jsonb_set(declaration,'{state}','"retained"'::jsonb)
      WHERE installation_id='${native.installationId}' AND state='active';`);
    const adoptedNative = await ensureAppAdmission({ appId: 'private-native', actorId: owner,
      adoptRetainedData: true, routes: [] });
    assert.equal(adoptedNative.installationId, native.installationId);
    await acknowledge();
    assert.equal((await evaluateAppAdmission('private-native', recreated.id)).allowed, false);
    assert.ok((await exportAppAdmission('private-native')).resources.some(r =>
      r.identityUserId === denied && r.state === 'quarantined'),
    'adopting the same installation must preserve inaccessible tombstoned namespaces');
    await identityCommand(`UPDATE admission_policies SET state='deleted',revision=revision+1
      WHERE app_id='private-native';
      UPDATE admission_resources SET state='deleted',declaration=jsonb_set(declaration,'{state}','"deleted"'::jsonb)
      WHERE installation_id='${native.installationId}' AND state <> 'quarantined';`);
    const lateUser = await createIdentityUser({ username: 'late-user', firstName: 'Late', password: 'fixture-pass-123' });
    assert.ok(!(await exportAppAdmission('private-native')).resources.some(r => r.identityUserId === lateUser.id),
      'a deleted installation does not reserve new active data');
    const foreignResource = { schemaVersion: 1, appId: 'private-native', installationId: native.installationId,
      resourceId: 'runtime:foreign-deleted', scope: 'app_global', enforcement: 'needs_review',
      ownerId: household, identityUserId: null, uiUserId: null, shareId: null, consumerIds: [], state: 'deleted' };
    // A container of the removed app that somebody else owned: deleted with the app, so nobody's by the next install.
    await identityCommand(`INSERT INTO admission_resources
      (installation_id,resource_id,declaration,owner_id,state)
      VALUES ('${native.installationId}','runtime:foreign-deleted',
        '${JSON.stringify(foreignResource)}','${household}','deleted')`);
    const freshNative = await ensureAppAdmission({ appId: 'private-native', actorId: owner, routes: [] });
    assert.equal(freshNative.installationId, native.installationId,
      'deleted declared namespaces of other known users must not block a fresh empty reinstall');
    await reserveAppUserData(native.installationId, false);
    await reserveAppUserData(native.installationId);
    const freshInventory = await exportAppAdmission('private-native');
    assert.equal(freshInventory.resources.filter(r => r.identityUserId === lateUser.id).length, 1,
      'idempotent install reconciliation reserves users created while the app was uninstalled');
    assert.equal(freshInventory.resources.find(r => r.identityUserId === denied)?.state, 'quarantined',
      'fresh reinstall never reopens a deletion tombstone');
    assert.ok(!freshInventory.resources.some(r => r.resourceId === 'runtime:foreign-deleted'),
      'the records of what was deleted with the app are gone');
    await acknowledge();
    assert.equal((await evaluateAppAdmission('private-native', denied)).allowed, false);
    const noop = await updateAdmissionPolicy({ actorId: owner, expectedRevision: changed.revision, policy: changed });
    assert.equal(noop.revision, changed.revision);
    await assert.rejects(updateAdmissionPolicy({ actorId: household, expectedRevision: changed.revision, policy: changed }));
    await assert.rejects(updateAdmissionPolicy({ actorId: owner, expectedRevision: first.revision, policy: first }));
    const snapshot = await getAdmissionSnapshot('app-a');
    assert.equal(snapshot?.principals.find(p => p.id === household)?.groupIds.length, 1);
    const resource = { schemaVersion: 1 as const, appId: 'app-a', installationId: changed.installationId,
      resourceId: 'private-rows', scope: 'per_user' as const, enforcement: 'platform' as const,
      ownerId: owner, identityUserId: owner, uiUserId: uiId, shareId: null, consumerIds: [], state: 'active' as const };
    await saveResourceOwnership(resource);
    for (const resourceId of ['runtime:app-app-a', 'volume:fixture-data']) {
      await saveResourceOwnership({ ...resource, resourceId, scope: 'app_global',
        enforcement: 'needs_review', identityUserId: null, uiUserId: null });
    }
    const backup = await exportAppAdmission('app-a');
    await validateAppAdmissionRestore(backup, 'app-a');
    const transferred = await updateAdmissionPolicy({ actorId: owner, expectedRevision: changed.revision,
      policy: { ...changed, ownerId: household } });
    await acknowledge();
    assert.equal(await rotateRefreshToken(rotated.token, 'client-a'), null, 'removed owner refresh grant stays invalid');
    await assert.rejects(issueRefreshToken({ clientId: 'client-a', userId: owner,
      sessionId: ownerSession.id, scope: 'openid' }));
    assert.equal((await exportAppAdmission('app-a')).resources[0].ownerId, owner);
    await validateAppAdmissionRestore(backup, 'app-a');
    await quarantineAdmissionData({ appId: 'app-a', actorId: owner, principalId: owner,
      expectedRevision: transferred.revision });
    assert.equal((await exportAppAdmission('app-a')).resources[0].state, 'quarantined');
    const tampered = structuredClone(backup);
    tampered.resources[0].uiUserId = household;
    await assert.rejects(validateAppAdmissionRestore(tampered, 'app-a'));
    await identityCommand(`UPDATE admission_policies SET state='retained',revision=revision+1 WHERE app_id='app-a';`);
    await assert.rejects(ensureAppAdmission({ appId: 'app-a', actorId: denied, routes: [] }));
    await assert.rejects(ensureAppAdmission({ appId: 'app-a', actorId: household, routes: [] }));
    await assert.rejects(ensureAppAdmission({ appId: 'app-a', adoptRetainedData: true, routes: [] }));
    await assert.rejects(ensureAppAdmission({ appId: 'app-a', actorId: household, adoptRetainedData: true, routes: [] }),
      /explicit data disposition/, 'app administration cannot reopen quarantined private data');
    assert.equal((await exportAppAdmission('app-a')).resources[0].ownerId, owner);
    const second = (await getAdmissionSnapshot('app-b'))!.policy;
    assert.deepEqual(await getAdmissionResourceOwners('app-a'), { 'fixture-data': owner },
      'data ownership comes from resources, independently of the transferred policy owner');
    await verifyRetainedAuthority({
      appId: 'app-a', installationId: transferred.installationId,
      containers: [{ containerName: 'app-app-a', name: 'main', type: 'oci' }],
      retainedRoots: { schemaVersion: 1, state: 'ready', roots: [{
        sourceName: 'app-app-a', ownerId: owner, pool: 'default',
        retainedName: `ye-retained-${transferred.installationId.replaceAll('-', '')}-0`,
      }] },
    } as InstallMetadata);
    await identityCommand(`UPDATE admission_policies SET state='retained',revision=revision+1 WHERE app_id='app-b';`);
    const adopted = await ensureAppAdmission({ appId: 'app-b', actorId: owner, adoptRetainedData: true, routes: [] });
    assert.equal(adopted.installationId, second.installationId);
    assert.equal(adopted.mode, second.mode);
    const shareId = '30000000-0000-4000-8000-000000000001';
    await identityCommand(`INSERT INTO admission_shares(id, share_key, owner_id)
      VALUES ('${shareId}','shared-fixture','${owner}');`);
    await saveResourceOwnership({ schemaVersion: 1, appId: 'app-b', installationId: second.installationId,
      resourceId: 'volume:shared-fixture', scope: 'shared', enforcement: 'platform', ownerId: owner,
      identityUserId: null, uiUserId: null, shareId, consumerIds: [second.installationId], state: 'retained' });
    await identityCommand(`UPDATE admission_resources SET state='deleted',
      declaration=jsonb_set(declaration,'{state}','"deleted"'::jsonb)
      WHERE installation_id='${second.installationId}' AND resource_id='volume:shared-fixture';`);
    await identityCommand(`UPDATE admission_policies SET state='deleted',revision=revision+1 WHERE app_id='app-b';`);
    await assert.rejects(ensureAppAdmission({ appId: 'app-b', routes: [] }),
      /administrator/, 'fresh CLI reinstall must carry its resolved authenticated actor');
    const fresh = await ensureAppAdmission({ appId: 'app-b', actorId: owner, routes: [] });
    assert.equal(fresh.installationId, second.installationId);
    assert.equal(fresh.ownerId, owner);
    assert.deepEqual([fresh.mode, fresh.publicAccess], ['all_users', false], 'deleted data starts from the default of an install');
    assert.equal((await identityRows<{ state: string }>(`SELECT state FROM admission_resources
      WHERE installation_id='${second.installationId}' AND resource_id='volume:shared-fixture'`))[0].state, 'active',
    'a shared folder keeps its record and its owner');
  });
});

test('an app removed with its data comes back new; one whose data was kept comes back as it was', { skip: !identityTestURL }, async (t) => {
  await withIdentityTestDatabase(async () => {
    const identity = await import('../src/lib/identity/store');
    const store = await import('../src/lib/admission/store');
    const { closeAbandonedAdmission, putBackAbandonedAdmission, retainAdmissionOnUninstall } = await import('../src/lib/admission/lifecycle');
    const { quarantineAdmissionData } = await import('../src/lib/admission/management');
    await identity.applyIdentitySchema();
    const first = '10000000-0000-4000-8000-0000000000a1';
    const second = '10000000-0000-4000-8000-0000000000a2';
    const person = '10000000-0000-4000-8000-0000000000a3';
    const inactive = '10000000-0000-4000-8000-0000000000a4';
    const leaving = '10000000-0000-4000-8000-0000000000a5';
    await identity.identityCommand(`INSERT INTO identity_users(id,username,password_hash,first_name,is_admin,is_active,groups) VALUES
        ('${first}','first','fixture','First',true,true,'["family"]'), ('${second}','second','fixture','Second',true,true,'[]'),
        ('${person}','person','fixture','Person',false,true,'["family"]'), ('${inactive}','inactive','fixture','Inactive',true,false,'[]'),
        ('${leaving}','leaving','fixture','Leaving',false,true,'[]');
      UPDATE identity_appliance_claim SET owner_user_id='${first}' WHERE singleton;`);
    const [{ id: family }] = await identity.identityRows<{ id: string }>(`SELECT id::text FROM admission_groups WHERE group_key='family'`);
    const access = async (appId: string) => {
      const { ownerId, mode, userIds, groupIds, publicAccess, state } = (await store.getAdmissionPolicy(appId))!;
      return { ownerId, mode, userIds, groupIds, publicAccess, state };
    };
    const fresh = (ownerId: string, mode: 'owner' | 'all_users') =>
      ({ ownerId, mode, userIds: [], groupIds: [], publicAccess: false, state: 'ready' });
    /** An installed app: its access record and the records of its container and its data, as the end of an install writes them. */
    const install = async (appId: string, actorId: string, mode: 'owner' | 'all_users', extra: { chosen?: boolean; adoptRetainedData?: boolean } = {}) => {
      const policy = await store.ensureAppAdmission({ appId, actorId, mode, ...extra, routes: [{ host: `${appId}.example.test` }] });
      const owners = await store.getAdmissionResourceOwners(appId);
      for (const resourceId of [`runtime:app-${appId}`, `volume:ye-${appId}-main-data`]) {
        await store.saveResourceOwnership({ schemaVersion: 1, appId, installationId: policy.installationId, resourceId,
          scope: 'app_global', enforcement: 'needs_review', ownerId: owners[`ye-${appId}-main-data`] ?? policy.ownerId,
          identityUserId: null, uiUserId: null, shareId: null, consumerIds: [], state: 'active' });
      }
      return policy;
    };
    const change = async (appId: string, wanted: object) => {
      const policy = (await store.getAdmissionPolicy(appId))!;
      await store.updateAdmissionPolicy({ actorId: first, expectedRevision: policy.revision, policy: { ...policy, ...wanted } });
    };
    const audits = (installationId: string) => identity.identityRows<{ action: string; actor: string; details: Record<string, unknown> }>(
      `SELECT action, actor_id::text AS actor, details FROM admission_audit WHERE installation_id='${installationId}' ORDER BY id`);

    const opened: Array<[string, object]> = [['everyone', { mode: 'all_users' }], ['people', { mode: 'users', userIds: [person] }],
      ['groups', { mode: 'groups', groupIds: [family] }], ['public', { mode: 'all_users', publicAccess: true }]];
    for (const [name, wanted] of opened) {
      await t.test(`opened to ${name}, removed with its data: the default again`, async () => {
        const appId = `opened-${name}`;
        const before = await install(appId, first, 'owner');
        await change(appId, wanted);
        await retainAdmissionOnUninstall(appId, false);
        const after = await install(appId, first, 'owner');
        assert.deepEqual(await access(appId), fresh(first, 'owner'));
        assert.equal(after.installationId, before.installationId, 'a backup is restored only onto the same installation');
        assert.deepEqual((await audits(before.installationId)).at(-1),
          { action: 'install_baseline', actor: first, details: { mode: 'owner', reinstalled: true } });
      });
    }

    await t.test('removed with its data: another administrator installs it and owns it', async () => {
      const before = await install('handed-on', first, 'all_users');
      await identity.identityCommand(`INSERT INTO admission_user_data_contracts VALUES ('${before.installationId}')`);
      const { revision } = (await store.getAdmissionPolicy('handed-on'))!;
      await quarantineAdmissionData({ appId: 'handed-on', actorId: first, principalId: leaving, expectedRevision: revision });
      await identity.identityCommand(`UPDATE identity_users SET is_active=false, removed_at=now() WHERE id='${leaving}'`);
      await retainAdmissionOnUninstall('handed-on', false);

      await assert.rejects(store.ensureAppAdmission({ appId: 'handed-on', mode: 'owner', routes: [] }), 'nobody asked');
      for (const actorId of [person, inactive]) {
        await assert.rejects(store.ensureAppAdmission({ appId: 'handed-on', actorId, mode: 'owner', routes: [] }));
      }
      assert.equal((await access('handed-on')).state, 'deleted', 'a refusal changes nothing');

      await install('handed-on', second, 'owner', { chosen: true });
      assert.deepEqual(await access('handed-on'), fresh(second, 'owner'));
      assert.deepEqual(await store.getAdmissionResourceOwners('handed-on'), { 'ye-handed-on-main-data': second });
      const resources = await identity.identityRows<{ id: string; owner: string; state: string; declared: string }>(`SELECT resource_id AS id,
        owner_id::text AS owner, state, declaration->>'state' AS declared FROM admission_resources
        WHERE installation_id='${before.installationId}' ORDER BY resource_id`);
      const state = (id: string) => resources.find((row) => row.id === `user-data:${id}`);
      assert.deepEqual([state(person)?.state, state(person)?.declared], ['active', 'active']);
      assert.deepEqual([state(leaving)?.state, state(leaving)?.declared], ['quarantined', 'quarantined'], 'a removed person\'s place stays set aside');
      const baseline = (await audits(before.installationId)).at(-1);
      assert.deepEqual(baseline?.details, { mode: 'owner', chosen: true, reinstalled: true });
      assert.equal(baseline?.actor, second, 'a shared database made by this install is theirs too');
    });

    await t.test('somebody removed after the app was: their place is as in any new app, so restoring them needs nothing', async () => {
      const before = await install('later', first, 'all_users');
      await identity.identityCommand(`INSERT INTO admission_user_data_contracts VALUES ('${before.installationId}')`);
      await retainAdmissionOnUninstall('later', false);
      const goner = await identity.createIdentityUser({ username: 'goner', firstName: 'Goner', password: 'fixture-pass-123' });
      await identity.identityCommand(`INSERT INTO admission_resources (installation_id,resource_id,declaration,owner_id,private_user_id,state)
          SELECT installation_id, 'user-data:${goner.id}', jsonb_set(jsonb_set(jsonb_set(declaration,'{resourceId}','"user-data:${goner.id}"'),
            '{ownerId}','"${goner.id}"'),'{identityUserId}','"${goner.id}"'), '${goner.id}', '${goner.id}', 'deleted'
          FROM admission_resources WHERE installation_id='${before.installationId}' AND resource_id='user-data:${person}';
        UPDATE identity_users SET is_active=false, removed_at=now() WHERE id='${goner.id}'`);
      await install('later', second, 'all_users');
      const [row] = await identity.identityRows<{ state: string }>(`SELECT state FROM admission_resources
        WHERE installation_id='${before.installationId}' AND resource_id='user-data:${goner.id}'`);
      assert.equal(row.state, 'active');
    });

    await t.test('two administrators install it at the same moment: one record, one owner', async () => {
      const before = await install('raced', first, 'owner');
      await retainAdmissionOnUninstall('raced', false);
      const tries = await Promise.allSettled([first, second].map((actorId) =>
        store.ensureAppAdmission({ appId: 'raced', actorId, mode: 'owner', routes: [] })));
      const { ownerId, state } = await access('raced');
      assert.equal(state, 'ready');
      const baselines = (await audits(before.installationId)).filter((row) => row.action === 'install_baseline');
      assert.equal(baselines.length, 2, 'the first install and one reinstall');
      assert.equal(baselines[1].actor, ownerId);
      assert.ok(tries.some((result) => result.status === 'fulfilled'));
    });

    await t.test('data that is set aside for another reason still refuses', async () => {
      const before = await install('aside', first, 'owner');
      await retainAdmissionOnUninstall('aside', false);
      await identity.identityCommand(`UPDATE admission_resources SET state='quarantined'
        WHERE installation_id='${before.installationId}' AND resource_id='volume:ye-aside-main-data'`);
      for (const actorId of [first, second]) {
        await assert.rejects(store.ensureAppAdmission({ appId: 'aside', actorId, mode: 'owner', routes: [] }),
          { name: 'SetAsideAppDataError' });
      }
    });

    await t.test('a removal finished later, by the network pass or --force: another administrator installs the app', async () => {
      const removal = async (appId: string, options: Partial<Parameters<typeof scanCleanupWorld>[0]>) => {
        const { installationId } = await install(appId, first, 'all_users');
        // What the removal did before it failed: the app is switched off.
        await store.setAdmissionAppEnabled(appId, installationId, false);
        return scanCleanupWorld({ appId, installationId, ...options, access: {
          read: async () => await store.getAdmissionPolicy(appId) as AccessRecord | null,
          close: (keepData) => retainAdmissionOnUninstall(appId, keepData),
        } });
      };
      const pass = await removal('later-pass', { fail: { dns: 1 } });
      assert.ok((await pass.cleanup({ keepData: false })).unresolved.length, 'the DNS step failed');
      await assert.rejects(store.ensureAppAdmission({ appId: 'later-pass', actorId: second, mode: 'owner', routes: [] }),
        { name: 'AppLeftoversError', message: /youeye app remove later-pass --force/ });
      assert.deepEqual((await pass.cleanup({ keepData: false })).unresolved, []);
      const forced = await removal('later-forced', { record: null, instances: [] });
      assert.deepEqual((await forced.cleanup({ keepData: false, force: true })).unresolved, []);
      for (const appId of ['later-pass', 'later-forced']) {
        await install(appId, second, 'owner');
        assert.deepEqual(await access(appId), fresh(second, 'owner'), appId);
      }
      // Nothing but the record is left (a box an older release left so): the next install closes it itself.
      const stuck = await removal('later-stuck', { record: null, instances: [], volumes: [] });
      stuck.world.lease = null;
      await stuck.reconciler.closeAbandonedAccessRecord('later-stuck');
      await install('later-stuck', second, 'owner');
      assert.deepEqual(await access('later-stuck'), fresh(second, 'owner'));
    });

    await t.test('a new install that fails gives back the record it closed: state, owner, who may use the app, what it owned', async () => {
      const before = await install('given-back', first, 'owner');
      const { installationId } = before;
      await identity.identityCommand(`INSERT INTO admission_user_data_contracts VALUES ('${installationId}')`);
      await change('given-back', { mode: 'users', userIds: [person], groupIds: [] });
      // A restore removed the app and failed, and so did its way back: the record is open, nothing else is here.
      await store.setAdmissionAppEnabled('given-back', installationId, false);
      const left = await access('given-back');
      const owned = () => identity.identityRows(`SELECT resource_id, owner_id::text, private_user_id::text, state, declaration
        FROM admission_resources WHERE installation_id='${installationId}' ORDER BY resource_id`);
      const resources = await owned();
      const box = scanCleanupWorld({ appId: 'given-back', installationId, record: null, instances: [], volumes: [], access: {
        read: async () => await store.getAdmissionPolicy('given-back') as AccessRecord | null,
        close: (keepData) => retainAdmissionOnUninstall('given-back', keepData),
        closeAbandoned: () => closeAbandonedAdmission('given-back'), putBack: () => putBackAbandonedAdmission('given-back'),
      } });
      box.world.lease = null;
      const failed = () => box.reconciler.closeFailedInstallRecord('given-back', { adopting: false });
      for (const reached of ['nothing', 'its record', 'the end'] as const) {
        await box.reconciler.closeAbandonedAccessRecord('given-back');
        assert.equal((await access('given-back')).state, 'deleted');
        if (reached === 'its record') await store.ensureAppAdmission({ appId: 'given-back', actorId: second, mode: 'all_users', routes: [{ host: 'given-back.example.test' }] });
        if (reached === 'the end') await install('given-back', second, 'all_users');
        await failed();
        assert.deepEqual(await access('given-back'), left, reached);
        // A clean-up that runs once more (its network could not be deleted the first time) leaves it given back.
        await failed();
        assert.deepEqual(await access('given-back'), left, `${reached}, cleaned up twice`);
        assert.deepEqual(await owned(), resources, reached);
        assert.deepEqual(await identity.identityRows(`SELECT host FROM admission_routes WHERE installation_id='${installationId}'`), []);
        const policy = await store.getAdmissionPolicy('given-back');
        assert.doesNotThrow(() => assertRestoredAdmission(policy, { installationId, ownerId: first }));
      }
      // Its decisions still count as those of the app that is there (sinceBaselineSql).
      assert.equal((await audits(installationId)).filter((row) => row.action === 'install_baseline').length, 1);
      // Given back once. The owner removes what is left, and somebody else's failed install finds nothing to give back.
      await retainAdmissionOnUninstall('given-back', false);
      await store.ensureAppAdmission({ appId: 'given-back', actorId: second, mode: 'owner', routes: [] });
      await failed();
      assert.equal((await access('given-back')).state, 'deleted');
    });

    await t.test('an install that worked ends it: a later removal and a later failed install close the record as ever', async () => {
      const { installationId } = await install('worked', first, 'owner');
      await store.setAdmissionAppEnabled('worked', installationId, false);
      await closeAbandonedAdmission('worked');
      await install('worked', second, 'owner');
      await retainAdmissionOnUninstall('worked', false);
      await store.ensureAppAdmission({ appId: 'worked', actorId: second, mode: 'owner', routes: [] });
      assert.equal(await putBackAbandonedAdmission('worked'), false);
      assert.deepEqual(await access('worked'), fresh(second, 'owner'));
      // Kept data is never touched.
      await closeAbandonedAdmission('worked');
      await install('worked', second, 'owner');
      await retainAdmissionOnUninstall('worked', true);
      assert.equal(await putBackAbandonedAdmission('worked'), false);
      assert.equal((await access('worked')).state, 'retained');
    });

    await t.test('removed keeping its data: the same access and owner, and nobody else takes it', async () => {
      const before = await install('kept', first, 'owner');
      await change('kept', { mode: 'users', userIds: [person] });
      const wanted = await access('kept');
      await retainAdmissionOnUninstall('kept', true);
      await assert.rejects(store.ensureAppAdmission({ appId: 'kept', actorId: second, mode: 'owner', adoptRetainedData: true, routes: [] }));
      await assert.rejects(store.ensureAppAdmission({ appId: 'kept', actorId: first, mode: 'owner', routes: [] }));
      const after = await install('kept', first, 'owner', { adoptRetainedData: true });
      assert.equal(after.installationId, before.installationId);
      assert.deepEqual(await access('kept'), wanted);
      assert.deepEqual(await store.getAdmissionResourceOwners('kept'), { 'ye-kept-main-data': first });
    });

    await t.test('choices made for the removed app do not count for the new one', async () => {
      const gate = (appId: string) => store.closeGateForYouEyeSignIn({ appId, actorId: first, at: 'install', onlyMeUnlessChosen: true });
      const everyone = { mode: 'all_users' };
      // Everyone, chosen in Access settings and at the install; removed with its data; installed with YouEye sign-in and no choice.
      for (const appId of ['chose-everyone', 'chose-everyone-kept']) {
        await install(appId, first, 'all_users', { chosen: true });
        await change(appId, { mode: 'owner' });
        await change(appId, everyone);
        assert.equal(await store.unchosenEveryone(appId), false);
      }
      await retainAdmissionOnUninstall('chose-everyone', false);
      await install('chose-everyone', first, 'all_users');
      assert.equal(await store.unchosenEveryone('chose-everyone'), true);
      assert.deepEqual(await gate('chose-everyone'), { closed: false, onlyMe: true });
      assert.equal((await access('chose-everyone')).mode, 'owner');
      // With its data kept the choice still counts.
      await retainAdmissionOnUninstall('chose-everyone-kept', true);
      await install('chose-everyone-kept', first, 'all_users', { adoptRetainedData: true });
      assert.deepEqual(await gate('chose-everyone-kept'), { closed: false, onlyMe: false });
      assert.equal((await access('chose-everyone-kept')).mode, 'all_users');
      // A choice at the new install counts.
      await retainAdmissionOnUninstall('chose-everyone', false);
      await install('chose-everyone', first, 'all_users', { chosen: true });
      assert.deepEqual(await gate('chose-everyone'), { closed: false, onlyMe: false });

      // Closed by an administrator; its Market file opens the app at a first install.
      for (const [appId, keep, open] of [['closed', false, true], ['closed-kept', true, false]] as const) {
        await install(appId, first, 'all_users');
        const manifest = { appId, actorId: first, explicit: false };
        assert.equal(await store.applyInstallPublicAccess(manifest), true);
        await change(appId, { publicAccess: false });
        await store.applyInstallPublicAccess({ appId, actorId: first, explicit: true, publicAccess: false });
        assert.equal(await store.applyInstallPublicAccess(manifest), false, 'an administrator decided');
        await retainAdmissionOnUninstall(appId, keep);
        await install(appId, first, 'all_users', keep ? { adoptRetainedData: true } : {});
        assert.equal(await store.applyInstallPublicAccess(manifest), open, appId);
      }
    });

    await t.test('the one-time start pass: only what an older release reopened, by the choices of the app as it is now', async () => {
      // As 0.10 to 0.12 left it: reopened after a removal, with the old choices and no new baseline.
      const legacy = async (appId: string, action: string) => {
        const policy = await install(appId, first, 'all_users');
        await identity.identityCommand(`INSERT INTO admission_audit (installation_id,actor_id,action,revision)
          VALUES ('${policy.installationId}','${first}','${action}',1)`);
      };
      await legacy('legacy-empty', 'empty_data_reinstalled');
      await legacy('legacy-kept', 'retained_data_adopted');
      await legacy('legacy-new', 'retained_data_adopted');
      await retainAdmissionOnUninstall('legacy-new', false);
      await install('legacy-new', second, 'all_users');
      await install('never-removed', first, 'all_users');
      const appIds = ['legacy-empty', 'legacy-kept', 'legacy-new', 'never-removed'];
      assert.deepEqual(await store.narrowYouEyeSignInOnce({ appIds, release: '0.13.0' }), ['legacy-empty', 'legacy-kept']);
      assert.equal(await store.narrowYouEyeSignInOnce({ appIds, release: '0.13.0' }), null, 'once');
      assert.equal((await access('legacy-new')).mode, 'all_users');
    });
  });
});
