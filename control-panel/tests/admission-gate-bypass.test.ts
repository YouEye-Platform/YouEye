import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';

/**
 * An app that moves to YouEye sign-in only (manifest `gate_bypass:`), against a real PostgreSQL: an install that took
 * the manifest's public default (a public app from an earlier release, e.g. an *arr with its own Forms login) whose
 * administrator chose who may enter; the update to the release with the bypass list closes the gate, keeps the people,
 * and hands the list to forward auth.
 */
const databaseURL = process.env.YOUEYE_ADMISSION_TEST_DB_URL;
test('moving an installed app to YouEye sign-in only: gate closed and audited, people kept, bypass applied', { skip: !databaseURL }, async () => {
  const target = new URL(databaseURL!);
  const databaseName = target.pathname.slice(1);
  assert.match(databaseName, /^youeye_admission_test_[a-z0-9_]+$/);
  const database = createPlatformDatabase(async () => ({ host: target.hostname, port: target.port || '5432',
    user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), database: databaseName }));
  // Run as YouEye ID does (its own process, its own pool), on a dedicated test database.
  const key = Symbol.for('youeye.platform-postgres');
  const identityKey = Symbol.for('youeye.identity-postgres');
  const state = globalThis as typeof globalThis & { [key]?: typeof database; [identityKey]?: typeof database };
  assert.equal(state[key], undefined);
  state[key] = database;
  state[identityKey] = database;
  const previous = { service: process.env.IDENTITY_SERVICE, standalone: process.env.IDENTITY_STANDALONE };
  process.env.IDENTITY_SERVICE = 'true';
  process.env.IDENTITY_STANDALONE = 'true';
  const schema = `admission_bypass_${randomUUID().replaceAll('-', '')}`;
  await database.command(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, pg_catalog;`);
  const { applyIdentitySchema, identityCommand, identityRows } = await import('../src/lib/identity/store');
  const {
    ensureAppAdmission, updateAdmissionPolicy, applyInstallPublicAccess, getAdmissionPolicy, closeGateForYouEyeSignIn,
    setGateBypass, listAdmissionHostRoutes, switchYouEyeSignInGate, unchosenEveryone, narrowYouEyeSignInOnce,
  } = await import('../src/lib/admission/store');
  const owner = '10000000-0000-4000-8000-000000000001';
  const member = '10000000-0000-4000-8000-000000000002';
  const host = 'sonarr.example.test';
  const api = { paths: ['/api/*'], methods: ['GET', 'POST', 'PUT', 'DELETE'] as never, why: 'Sonarr checks its API key' };
  try {
    await applyIdentitySchema();
    await identityCommand(`INSERT INTO identity_users(id,username,password_hash,first_name,is_admin,groups)
      VALUES ('${owner}','owner','fixture','Owner',true,'[]'), ('${member}','member','fixture','Member',false,'[]');
      UPDATE identity_appliance_claim SET owner_user_id='${owner}' WHERE singleton;`);

    // The earlier release: public from the manifest's default; the administrator chose who may enter.
    await ensureAppAdmission({ appId: 'sonarr', actorId: owner, routes: [{ host }] });
    assert.equal(await applyInstallPublicAccess({ appId: 'sonarr', actorId: owner, explicit: false }), true);
    const before = (await getAdmissionPolicy('sonarr'))!;
    await updateAdmissionPolicy({ actorId: owner, expectedRevision: before.revision,
      policy: { ...before, mode: 'users', userIds: [member] } });
    const chosen = (await getAdmissionPolicy('sonarr'))!;
    assert.equal(chosen.publicAccess, true);

    // The update to the release that signs in with YouEye only (unattended: no administrator acts).
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'sonarr', at: 'update', version: '4.0.21', onlyMeUnlessChosen: true }),
      { closed: true, onlyMe: false }, 'an administrator chose who may enter: kept');
    const closed = (await getAdmissionPolicy('sonarr'))!;
    assert.equal(closed.publicAccess, false);
    assert.equal(closed.revision, chosen.revision + 1);
    assert.deepEqual([closed.mode, closed.userIds, closed.ownerId], ['users', [member], owner], 'who may enter is kept');
    const [audit] = await identityRows<{ action: string; actor: string; at: string; version: string; public: string; mode: string }>(`
      SELECT action, actor_id::text AS actor, details->>'at' AS at, details->>'version' AS version,
        details->>'publicAccess' AS public, details->>'mode' AS mode FROM admission_audit
      WHERE installation_id = '${closed.installationId}' ORDER BY id DESC LIMIT 1`);
    assert.deepEqual({ ...audit }, { action: 'public_access_closed_youeye_sign_in', actor: owner, at: 'update',
      version: '4.0.21', public: 'false', mode: 'users' });
    // Closed already: nothing changes, nothing is audited.
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'sonarr', actorId: member, at: 'install', onlyMeUnlessChosen: true }),
      { closed: false, onlyMe: false });
    assert.equal((await getAdmissionPolicy('sonarr'))!.revision, closed.revision);
    // An install's "everyone" no administrator ever changed: the update that moves the app starts it "Only me"
    // (everyone let in would be its administrator), also behind a gate already closed.
    await ensureAppAdmission({ appId: 'lidarr', actorId: owner, routes: [{ host: 'lidarr.example.test' }] });
    assert.equal((await getAdmissionPolicy('lidarr'))!.mode, 'all_users');
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'lidarr', at: 'update', onlyMeUnlessChosen: true }), { closed: false, onlyMe: true });
    assert.deepEqual([(await getAdmissionPolicy('lidarr'))!.mode, (await getAdmissionPolicy('lidarr'))!.publicAccess], ['owner', false]);
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'lidarr', at: 'update', onlyMeUnlessChosen: true }), { closed: false, onlyMe: false });
    // "Only users" turned on and off again is not choosing people: still "everyone" nobody chose, so "Only me".
    await ensureAppAdmission({ appId: 'readarr', actorId: owner, routes: [{ host: 'readarr.example.test' }] });
    await applyInstallPublicAccess({ appId: 'readarr', actorId: owner, explicit: false });
    for (const publicAccess of [false, true]) {
      const current = (await getAdmissionPolicy('readarr'))!;
      await updateAdmissionPolicy({ actorId: owner, expectedRevision: current.revision, policy: { ...current, publicAccess } });
    }
    assert.equal((await identityRows(`SELECT 1 FROM admission_audit a JOIN admission_policies p USING (installation_id)
      WHERE p.app_id = 'readarr' AND a.action = 'policy_changed'`)).length, 2);
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'readarr', at: 'update', onlyMeUnlessChosen: true }), { closed: true, onlyMe: true });
    assert.deepEqual([(await getAdmissionPolicy('readarr'))!.mode, (await getAdmissionPolicy('readarr'))!.publicAccess], ['owner', false]);
    // People chosen once and then "everyone" again: an administrator's choice, kept.
    await ensureAppAdmission({ appId: 'whisparr', actorId: owner, routes: [{ host: 'whisparr.example.test' }] });
    await applyInstallPublicAccess({ appId: 'whisparr', actorId: owner, explicit: false });
    for (const people of [{ mode: 'users', userIds: [member] }, { mode: 'all_users', userIds: [] }] as const) {
      const current = (await getAdmissionPolicy('whisparr'))!;
      await updateAdmissionPolicy({ actorId: owner, expectedRevision: current.revision, policy: { ...current, ...people, userIds: [...people.userIds] } });
    }
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'whisparr', at: 'update', onlyMeUnlessChosen: true }), { closed: true, onlyMe: false });
    assert.equal((await getAdmissionPolicy('whisparr'))!.mode, 'all_users');
    // A policy that started "Only me" (a recovery path) and an administrator opened to everyone: chosen, kept.
    await ensureAppAdmission({ appId: 'bazarr', actorId: owner, installed: true, routes: [{ host: 'bazarr.example.test' }] });
    const started = (await getAdmissionPolicy('bazarr'))!;
    assert.equal(started.mode, 'owner');
    await updateAdmissionPolicy({ actorId: owner, expectedRevision: started.revision,
      policy: { ...started, mode: 'all_users', publicAccess: true } });
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'bazarr', at: 'update', onlyMeUnlessChosen: true }), { closed: true, onlyMe: false });
    assert.equal((await getAdmissionPolicy('bazarr'))!.mode, 'all_users');
    // An administrator who acts is the one audited; someone not known is the owner. An install keeps who may enter.
    await ensureAppAdmission({ appId: 'radarr', actorId: owner, routes: [{ host: 'radarr.example.test' }] });
    await applyInstallPublicAccess({ appId: 'radarr', actorId: owner, explicit: false });
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'radarr', actorId: '10000000-0000-4000-8000-00000000ffff', at: 'install' }),
      { closed: true, onlyMe: false });
    assert.equal((await getAdmissionPolicy('radarr'))!.mode, 'all_users');
    const [radarrAudit] = await identityRows<{ actor: string }>(`SELECT actor_id::text AS actor FROM admission_audit a
      JOIN admission_policies p USING (installation_id) WHERE p.app_id = 'radarr' ORDER BY a.id DESC LIMIT 1`);
    assert.equal(radarrAudit.actor, owner);
    await assert.rejects(() => closeGateForYouEyeSignIn({ appId: 'sonarr', actorId: 'nope', at: 'update' }), /Invalid app/);

    // The switch in Access settings: on closes (audited even when already closed), off never opens.
    const radarr = (await getAdmissionPolicy('radarr'))!;
    assert.deepEqual(await switchYouEyeSignInGate({ appId: 'radarr', actorId: owner, on: false }), { publicAccess: false });
    assert.equal((await getAdmissionPolicy('radarr'))!.revision, radarr.revision);
    // Opened by an administrator ("Only users" off), then on closes it.
    await updateAdmissionPolicy({ actorId: owner, expectedRevision: radarr.revision, policy: { ...radarr, publicAccess: true } });
    assert.deepEqual(await switchYouEyeSignInGate({ appId: 'radarr', actorId: owner, on: true }), { publicAccess: false });
    assert.deepEqual(await switchYouEyeSignInGate({ appId: 'radarr', actorId: owner, on: true }), { publicAccess: false });
    assert.deepEqual(await switchYouEyeSignInGate({ appId: 'radarr', actorId: owner, on: false }), { publicAccess: false });
    const switches = await identityRows<{ action: string; public: string; revision: number }>(`
      SELECT a.action, a.details->>'publicAccess' AS public, a.revision FROM admission_audit a
      JOIN admission_policies p USING (installation_id) WHERE p.app_id = 'radarr' AND a.action LIKE 'youeye_sign_in_%' ORDER BY a.id`);
    assert.deepEqual(switches.map(row => [row.action, row.public, row.revision - radarr.revision]), [
      ['youeye_sign_in_off', 'false', 0], ['youeye_sign_in_on', 'false', 2], ['youeye_sign_in_on', 'false', 2],
      ['youeye_sign_in_off', 'false', 2]]);
    assert.equal((await getAdmissionPolicy('radarr'))!.mode, 'all_users', 'who may enter stays');
    await assert.rejects(() => switchYouEyeSignInGate({ appId: 'nothing', actorId: owner, on: true }), /no access policy/);

    // A reinstall with YouEye sign-in on (the install's call, as the update's): a kept "everyone" nobody chose ends
    // "Only me", audited by the administrator who installs; people chosen stay; a fresh install is "Only me" already.
    await ensureAppAdmission({ appId: 'prowlarr', actorId: owner, routes: [{ host: 'prowlarr.example.test' }] });
    assert.equal(await unchosenEveryone('prowlarr'), true);
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'prowlarr', actorId: owner, at: 'install', version: '2.3.0',
      onlyMeUnlessChosen: true }), { closed: false, onlyMe: true });
    assert.equal((await getAdmissionPolicy('prowlarr'))!.mode, 'owner');
    assert.equal(await unchosenEveryone('prowlarr'), false);
    const [reinstallAudit] = await identityRows<{ action: string; actor: string; at: string; mode: string }>(`
      SELECT a.action, a.actor_id::text AS actor, a.details->>'at' AS at, a.details->>'mode' AS mode FROM admission_audit a
      JOIN admission_policies p USING (installation_id) WHERE p.app_id = 'prowlarr' ORDER BY a.id DESC LIMIT 1`);
    assert.deepEqual({ ...reinstallAudit }, { action: 'public_access_closed_youeye_sign_in', actor: owner, at: 'install', mode: 'owner' });
    // An administrator opens it to everyone after that: a choice, which a later reinstall keeps.
    const narrowed = (await getAdmissionPolicy('prowlarr'))!;
    await updateAdmissionPolicy({ actorId: owner, expectedRevision: narrowed.revision, policy: { ...narrowed, mode: 'all_users' } });
    assert.equal(await unchosenEveryone('prowlarr'), false);
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'prowlarr', actorId: owner, at: 'install', onlyMeUnlessChosen: true }),
      { closed: false, onlyMe: false });
    assert.equal((await getAdmissionPolicy('prowlarr'))!.mode, 'all_users');
    // A fresh install that asked for everyone (the dialog's choice): no "Only me" (the engine passes false then); its
    // baseline says so, so a later reinstall (which passes true) keeps it too.
    await ensureAppAdmission({ appId: 'jackett', actorId: owner, mode: 'all_users', chosen: true, routes: [{ host: 'jackett.example.test' }] });
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'jackett', actorId: owner, at: 'install', onlyMeUnlessChosen: false }),
      { closed: false, onlyMe: false });
    assert.equal(await unchosenEveryone('jackett'), false);
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'jackett', actorId: owner, at: 'install', onlyMeUnlessChosen: true }),
      { closed: false, onlyMe: false });
    assert.equal((await getAdmissionPolicy('jackett'))!.mode, 'all_users');
    await ensureAppAdmission({ appId: 'sabnzbd', actorId: owner, mode: 'owner', routes: [{ host: 'sabnzbd.example.test' }] });
    assert.deepEqual(await closeGateForYouEyeSignIn({ appId: 'sabnzbd', actorId: owner, at: 'install', onlyMeUnlessChosen: true }),
      { closed: false, onlyMe: false });

    // Once per box at a start: the apps given (those with YouEye sign-in on) that a reinstall kept at an "everyone"
    // nobody chose become "Only me", audited with the release; chosen ones stay, and so does one never reinstalled
    // (a first install with YouEye sign-in that chose everyone before the baseline recorded it); the second start
    // does nothing.
    await ensureAppAdmission({ appId: 'nzbget', actorId: owner, routes: [{ host: 'nzbget.example.test' }] });
    await identityCommand(`INSERT INTO admission_audit (installation_id, actor_id, action, revision, details)
      SELECT installation_id, owner_id, 'empty_data_reinstalled', revision, '{}'::jsonb FROM admission_policies
      WHERE app_id = 'nzbget'`);
    await ensureAppAdmission({ appId: 'mylar', actorId: owner, routes: [{ host: 'mylar.example.test' }] });
    await ensureAppAdmission({ appId: 'qbittorrent', actorId: owner, routes: [{ host: 'qbittorrent.example.test' }] });
    assert.deepEqual(await narrowYouEyeSignInOnce({ appIds: ['nzbget', 'mylar', 'sonarr', 'whisparr'], release: '0.10.0' }), ['nzbget']);
    const modes = async (...ids: string[]) => Promise.all(ids.map(async id => (await getAdmissionPolicy(id))!.mode));
    assert.deepEqual(await modes('nzbget', 'mylar', 'sonarr', 'whisparr', 'qbittorrent'), ['owner', 'all_users', 'users', 'all_users', 'all_users'],
      'never reinstalled, or not given (YouEye sign-in off): left alone');
    const [startAudit] = await identityRows<{ at: string; version: string; actor: string }>(`
      SELECT a.details->>'at' AS at, a.details->>'version' AS version, a.actor_id::text AS actor FROM admission_audit a
      JOIN admission_policies p USING (installation_id) WHERE p.app_id = 'nzbget' ORDER BY a.id DESC LIMIT 1`);
    assert.deepEqual({ ...startAudit }, { at: 'start', version: '0.10.0', actor: owner });
    assert.equal(await narrowYouEyeSignInOnce({ appIds: ['qbittorrent'], release: '0.10.0' }), null, 'once per box');
    assert.equal((await getAdmissionPolicy('qbittorrent'))!.mode, 'all_users');
    await assert.rejects(() => narrowYouEyeSignInOnce({ appIds: ['Bad App'], release: '0.10.0' }), /Invalid app/);

    // A numbered segment ({int}) travels to forward auth as written.
    await setGateBypass(narrowed.installationId, 'prowlarr.example.test', [
      { paths: ['/api/v1/*'], methods: ['GET'] as never, why: 'API' },
      { paths: ['/{int}/api', '/{int}/download'], methods: ['GET'] as never, why: 'Feeds' }]);
    assert.deepEqual([...(await listAdmissionHostRoutes('prowlarr.example.test'))[0].gateBypass!]
      .sort((a, b) => (a.path < b.path ? -1 : 1)), [
      { path: '/api/v1', prefix: true, methods: ['GET'] },
      { path: '/{int}/api', prefix: false, methods: ['GET'] },
      { path: '/{int}/download', prefix: false, methods: ['GET'] },
    ]);
    await assert.rejects(() => setGateBypass(narrowed.installationId, 'prowlarr.example.test',
      [{ paths: ['/{int}'], methods: ['GET'] as never, why: 'x' }]), /Invalid gate bypass list/);

    // The binding hands the record's list to forward auth: the host's routes carry it.
    await setGateBypass(closed.installationId, host, [api, { paths: ['/feed', '/api'], methods: ['GET'] as never, why: 'Feeds' }]);
    let [route] = await listAdmissionHostRoutes(host);
    assert.deepEqual(route.gateBypass, [
      { path: '/api', prefix: false, methods: ['GET'] },
      { path: '/api', prefix: true, methods: ['GET', 'POST', 'PUT', 'DELETE'] },
      { path: '/feed', prefix: false, methods: ['GET'] },
    ]);
    // The same list again writes nothing.
    const rows = async () => identityRows<{ xmin: string }>(`SELECT xmin::text FROM admission_gate_bypass ORDER BY path, prefix`);
    const written = await rows();
    await setGateBypass(closed.installationId, host, [api, { paths: ['/feed', '/api'], methods: ['GET'] as never, why: 'Feeds' }]);
    assert.deepEqual(await rows(), written);
    // A new address moves the list; another app's host has none.
    await setGateBypass(closed.installationId, 'tv.example.test', [api]);
    assert.equal((await listAdmissionHostRoutes(host))[0].gateBypass, undefined);
    assert.equal((await identityRows(`SELECT 1 FROM admission_gate_bypass WHERE host = '${host}'`)).length, 0);
    await setGateBypass(closed.installationId, host, [api]);
    [route] = await listAdmissionHostRoutes(host);
    assert.deepEqual(route.gateBypass, [{ path: '/api', prefix: true, methods: ['GET', 'POST', 'PUT', 'DELETE'] }]);
    assert.equal((await listAdmissionHostRoutes('radarr.example.test'))[0].gateBypass, undefined);
    // A release without the list removes it; a malformed one is refused before anything is written.
    await assert.rejects(() => setGateBypass(closed.installationId, host, [{ ...api, paths: ['/'] }]), /Invalid gate bypass list/);
    assert.ok((await listAdmissionHostRoutes(host))[0].gateBypass);
    await setGateBypass(closed.installationId, host, []);
    assert.equal((await listAdmissionHostRoutes(host))[0].gateBypass, undefined);
  } finally {
    await database.command(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
    await database.close();
    delete state[key];
    delete state[identityKey];
    for (const [name, value] of [['IDENTITY_SERVICE', previous.service], ['IDENTITY_STANDALONE', previous.standalone]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
