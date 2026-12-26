import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityTestURL, withIdentityTestDatabase } from './fixtures/identity-database';

test('install-time public access: manifest default only until an administrator decides; explicit choice wins', { skip: !identityTestURL }, async () => {
  await withIdentityTestDatabase(async () => {
  const { applyIdentitySchema, identityCommand, identityRows } = await import('../src/lib/identity/store');
  const { ensureAppAdmission, updateAdmissionPolicy, applyInstallPublicAccess, getAdmissionPolicy } =
    await import('../src/lib/admission/store');
  const owner = '10000000-0000-4000-8000-000000000001';
  const member = '10000000-0000-4000-8000-000000000002';
    await applyIdentitySchema();
    await identityCommand(`INSERT INTO identity_users(id,username,password_hash,first_name,is_admin,groups)
      VALUES ('${owner}','owner','fixture','Owner',true,'[]'), ('${member}','member','fixture','Member',false,'[]');
      UPDATE identity_appliance_claim SET owner_user_id='${owner}' WHERE singleton;`);

    // A fresh install with a manifest default: public, audited as coming from the manifest.
    await ensureAppAdmission({ appId: 'quiz', actorId: owner, routes: [{ host: 'quiz.example.test' }] });
    assert.equal(await applyInstallPublicAccess({ appId: 'quiz', actorId: owner, explicit: false }), true);
    const quiz = (await getAdmissionPolicy('quiz'))!;
    assert.equal(quiz.publicAccess, true);
    assert.equal(quiz.mode, 'all_users', 'a new install is for the whole household');
    const audit = await identityRows<{ action: string; source: string }>(`SELECT action, details->>'source' AS source
      FROM admission_audit a JOIN admission_policies p USING (installation_id) WHERE p.app_id = 'quiz' ORDER BY a.id`);
    assert.deepEqual(audit.map((row) => row.action), ['install_baseline', 'public_access_at_install']);
    assert.equal(audit[1].source, 'manifest');
    // Applying again is a no-op that still reports the current state.
    assert.equal(await applyInstallPublicAccess({ appId: 'quiz', actorId: owner, explicit: false }), true);
    assert.equal((await getAdmissionPolicy('quiz'))!.revision, quiz.revision);

    // An administrator closed it once: the manifest default never reopens it; an explicit choice does.
    await ensureAppAdmission({ appId: 'game', actorId: owner, routes: [{ host: 'game.example.test' }] });
    const game = (await getAdmissionPolicy('game'))!;
    await updateAdmissionPolicy({ actorId: owner, expectedRevision: game.revision,
      policy: { ...game, mode: 'users', userIds: [member], publicAccess: false } });
    assert.equal(await applyInstallPublicAccess({ appId: 'game', actorId: owner, explicit: false }), false);
    assert.equal((await getAdmissionPolicy('game'))!.publicAccess, false);
    assert.equal(await applyInstallPublicAccess({ appId: 'game', actorId: owner, explicit: true }), true);
    const reopened = (await getAdmissionPolicy('game'))!;
    assert.equal(reopened.publicAccess, true);
    assert.deepEqual(reopened.userIds, [member], 'public access leaves the chosen users in place');

    // An administrator installed it closed while the policy was closed already (nothing to change): the choice is
    // still recorded, so a reinstall that takes the manifest's open default keeps it closed.
    await ensureAppAdmission({ appId: 'vault', actorId: owner, routes: [{ host: 'vault.example.test' }] });
    const vault = (await getAdmissionPolicy('vault'))!;
    assert.equal(vault.publicAccess, false);
    assert.equal(await applyInstallPublicAccess({ appId: 'vault', actorId: owner, explicit: true, publicAccess: false }), false);
    assert.equal((await getAdmissionPolicy('vault'))!.revision, vault.revision, 'an unchanged policy keeps its revision');
    const vaultAudit = await identityRows<{ action: string; source: string; public: string }>(`SELECT action,
      details->>'source' AS source, details->>'publicAccess' AS public FROM admission_audit
      WHERE installation_id = '${vault.installationId}' ORDER BY id`);
    assert.deepEqual(vaultAudit.map((row) => [row.action, row.source, row.public]), [
      ['install_baseline', null, null], ['public_access_at_install', 'administrator', 'false']]);
    assert.equal(await applyInstallPublicAccess({ appId: 'vault', actorId: owner, explicit: false }), false);
    assert.equal((await getAdmissionPolicy('vault'))!.publicAccess, false);
    // An administrator's later explicit choice still applies.
    assert.equal(await applyInstallPublicAccess({ appId: 'vault', actorId: owner, explicit: true }), true);

    // "Only me": owner-only; a reinstall keeps the policy it had, whatever the new choice says.
    await ensureAppAdmission({ appId: 'diary', actorId: owner, mode: 'owner', routes: [{ host: 'diary.example.test' }] });
    const diary = (await getAdmissionPolicy('diary'))!;
    assert.equal(diary.mode, 'owner');
    const [diaryBaseline] = await identityRows<{ action: string; mode: string }>(`SELECT action, details->>'mode' AS mode
      FROM admission_audit WHERE installation_id = '${diary.installationId}' ORDER BY id LIMIT 1`);
    assert.deepEqual({ ...diaryBaseline }, { action: 'install_baseline', mode: 'owner' });
    await ensureAppAdmission({ appId: 'diary', actorId: owner, mode: 'all_users', routes: [{ host: 'diary.example.test' }] });
    assert.equal((await getAdmissionPolicy('diary'))!.mode, 'owner');
    assert.equal((await getAdmissionPolicy('diary'))!.revision, diary.revision);
    await ensureAppAdmission({ appId: 'quiz', actorId: owner, mode: 'owner', routes: [{ host: 'quiz.example.test' }] });
    assert.equal((await getAdmissionPolicy('quiz'))!.mode, 'all_users');
    // A policy created for an app that is already installed (a recovery path) stays owner-only, as before.
    await ensureAppAdmission({ appId: 'legacy', installed: true, routes: [{ host: 'legacy.example.test' }] });
    assert.equal((await getAdmissionPolicy('legacy'))!.mode, 'owner');
    // An invalid mode is refused before anything is written.
    await assert.rejects(() => ensureAppAdmission({ appId: 'bad', actorId: owner,
      mode: 'everyone' as unknown as 'owner', routes: [{ host: 'bad.example.test' }] }), /Invalid install access mode/);
    assert.equal(await getAdmissionPolicy('bad'), null);

    // Only an active administrator can apply it.
    await ensureAppAdmission({ appId: 'notes', actorId: owner, routes: [{ host: 'notes.example.test' }] });
    await assert.rejects(() => applyInstallPublicAccess({ appId: 'notes', actorId: 'not-a-uuid', explicit: true }));
    assert.equal(await applyInstallPublicAccess({ appId: 'notes', actorId: member, explicit: true }), false);
    assert.equal((await getAdmissionPolicy('notes'))!.publicAccess, false);
  });
});
