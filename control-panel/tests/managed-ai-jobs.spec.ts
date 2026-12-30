// An installed app's YouEye AI: what it is given, which container gets the key, and its switch.
// Run: node --import tsx --test tests/managed-ai-jobs.spec.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { connected, group, INSTALL_ID, oci, OTHER, OWNER, studio, world } from './fixtures/managed-ai-world';

const everything = { chat: ['gpt'], image: ['flux'], embedding: ['bge'] };

test('turning AI on gives the group\'s jobs, records them, and writes them into the app', async () => {
  const f = world({ groups: [group('home', everything)] });
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.deepEqual({ ...f.meta().aiModels }, { image: 'default', embedding: 'bge' });
  assert.deepEqual(f.env['app-studio'], { 'environment.KEY': 'ptr_fresh', 'environment.IMAGES': 'default', 'environment.SEARCH': 'bge' });
});

test('an older YouEye AI gives chat only: no field in the record, empty values', async () => {
  const f = world({ groups: [group('home')] });
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.equal('aiModels' in f.meta(), false);
  assert.equal('environment.IMAGES' in f.env['app-studio'], false, 'Incus keeps no empty value');
  assert.equal(f.env['app-studio']['environment.KEY'], 'ptr_fresh');
});

test('turned on again, the app gets what the group has now, but keeps its embedding model', async () => {
  const f = world({ meta: { aiConnection: { ...connected('disabled'), turnedOff: true }, aiModels: { embedding: 'e5' } }, groups: [group('home', everything)] });
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.deepEqual({ ...f.meta().aiModels }, { image: 'default', embedding: 'e5' });
  assert.equal(f.meta().aiConnection.state, 'active');
  assert.equal('turnedOff' in f.meta().aiConnection, false);
});

test('a group without a chat model is refused for turning on and for changing the group, before anything changes', async () => {
  const groups = [group('home', everything), group('pictures', { image: ['flux'] })];
  for (const meta of [{}, { aiConnection: connected() }]) {
    const f = world({ meta, groups });
    await assert.rejects(f.api.enableManagedAI('studio', OWNER, 'pictures'), (error: any) => error.code === 'ai-no-model' && /no chat model/.test(error.message));
    assert.deepEqual(f.calls, []);
  }
  const f = world({ meta: { aiConnection: connected() }, groups });
  await assert.rejects(f.api.changeManagedAIGroup('studio', OWNER, 'pictures'), /no chat model/);
  assert.deepEqual(f.calls, []);
});

test('another group changes neither the values nor the record, and restarts nothing', async () => {
  const f = world({ meta: { aiConnection: connected(), aiModels: { embedding: 'bge' } }, groups: [group('home', everything), group('work', everything)] });
  await f.api.changeManagedAIGroup('studio', OWNER, 'work');
  assert.deepEqual(f.calls, ['group:work', 'save']);
  assert.deepEqual({ ...f.meta().aiModels }, { embedding: 'bge' });
});

test('only a container that names AI values gets them: an nginx beside the app holds no key, also when it held one', async () => {
  const f = world({ groups: [group('home', everything)], containers: { 'app-studio-nginx': { 'environment.KEY': 'ptr_older', 'environment.IMAGES': '',
    'environment.TZ': 'UTC', 'environment.SEARCH': 'from-connection', 'user.youeye.bridge-env-base.SEARCH': '"older"' } } });
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.deepEqual(f.env['app-studio-nginx'], { 'environment.TZ': 'UTC', 'environment.SEARCH': 'from-connection', 'user.youeye.bridge-env-base.SEARCH': 'null' });
  assert.equal(f.env['app-studio']['environment.KEY'], 'ptr_fresh');
});

test('AI named only in a sidecar, or only in a file, works; an app that names it nowhere is refused', async () => {
  const sidecar = studio({ env_mapping: { PLAIN: 'x' }, containers: [oci('main', true), oci('worker', false, { WORKER_KEY: 'Bearer ${ai.api_key}' })] });
  const f = world({ manifest: sidecar });
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.deepEqual(f.env, { 'app-studio': {}, 'app-studio-worker': { 'environment.WORKER_KEY': 'Bearer ptr_fresh' } });

  const file = world({ manifest: studio({ env_mapping: {}, configFiles: [{ container: 'main', path: '/data/ai.toml', template: 'key = "${ai.api_key}"' }] }) });
  await file.api.enableManagedAI('studio', OWNER, 'home');
  assert.deepEqual(file.files, { 'app-studio:/data/ai.toml': 'key = "ptr_fresh"' });
  assert.ok(file.restarts().length);

  const none = world({ manifest: studio({ env_mapping: { PLAIN: 'x' } }) });
  await assert.rejects(none.api.enableManagedAI('studio', OWNER, 'home'), /no AI environment mapping/);
});

const mixed = (template: string, more: object = {}) => studio({ database: { mode: 'shared' }, configFiles: [{ container: 'main', path: '/data/app.toml', template }], ...more });
const FILE = 'app-studio:/data/app.toml';

test('a file that holds the AI key beside the app\'s own credentials gets all of them', async () => {
  const signedIn = { hasSSO: true, ssoClientId: 'studio-client' };
  for (const [template, had] of [['${database.password}', 'db'], ['${secret.token}', 'app-secret'], ['${sso.client_secret}', 'client-secret'], ['${youeye.app_token}', 'token']]) {
    const manifest = mixed(`key=\${ai.api_key} image=\${ai.image_model} own=${template}`);
    const options = { manifest, groups: [group('home', everything)], secrets: { db_password: 'db', token: 'app-secret' } };
    const turned = world({ ...options, meta: signedIn });
    await turned.api.enableManagedAI('studio', OWNER, 'home');
    assert.equal(turned.files[FILE], `key=ptr_fresh image=default own=${had}`);
    const given = world({ ...options, meta: { ...signedIn, aiConnection: connected() } });
    await given.api.giveManagedAIJobs('studio', OWNER, ['image']);
    assert.equal(given.files[FILE], `key=ptr_key image=default own=${had}`);
    const again = world({ ...options, meta: signedIn });
    assert.equal(await again.api.connectRestoredManagedAI('studio', choice()), null);
    assert.equal(again.files[FILE], `key=ptr_fresh image= own=${had}`);
  }
  // Sign-in off for the app: its client's values are empty, as an install without it writes them.
  const off = world({ manifest: mixed('key=${ai.api_key} own=${sso.client_secret}'), meta: { hasSSO: false, ssoClientId: 'studio-client' } });
  await off.api.enableManagedAI('studio', OWNER, 'home');
  assert.equal(off.files[FILE], 'key=ptr_fresh own=');
});

test('a credential the box can\'t read refuses before anything of the app is written', async () => {
  for (const template of ['${database.password}', '${secret.token}']) {
    const options = { manifest: mixed(`key=\${ai.api_key} own=${template}`), groups: [group('home', everything)] };
    for (const f of [world(options), world({ ...options, meta: { aiConnection: connected() } })]) {
      const connection = f.meta().aiConnection;
      await assert.rejects(connection ? f.api.giveManagedAIJobs('studio', OWNER, ['image']) : f.api.enableManagedAI('studio', OWNER, 'home'),
        /cannot read a secret|unavailable installed credential/);
      assert.deepEqual([f.files, f.env['app-studio'], f.restarts(), f.meta().aiModels, f.meta().aiConnection], [{}, {}, [], undefined, connection]);
    }
  }
});

test('a job the group has now is turned on with one restart: the record, the values, nothing else', async () => {
  const f = world({ meta: { aiConnection: connected(), aiModels: { embedding: 'e5' } }, groups: [group('home', everything)] });
  await f.api.giveManagedAIJobs('studio', OWNER, ['image']);
  assert.deepEqual({ ...f.meta().aiModels }, { image: 'default', embedding: 'e5' });
  assert.equal(f.env['app-studio']['environment.IMAGES'], 'default');
  assert.equal(f.env['app-studio']['environment.SEARCH'], 'e5');
  assert.deepEqual(f.restarts(), ['restart:app-studio-nginx', 'restart:app-studio']);
  assert.ok(!f.calls.some((call) => call.startsWith('key:')));
});

test('a stopped app gets the values and stays stopped', async () => {
  const f = world({ meta: { aiConnection: connected(), enabled: false, desiredState: 'stopped' }, groups: [group('home', everything)] });
  await f.api.giveManagedAIJobs('studio', OWNER, ['image']);
  assert.equal(f.env['app-studio']['environment.IMAGES'], 'default');
  assert.deepEqual(f.restarts(), []);
});

test('another embedding model is the one the person was shown', async () => {
  const f = world({ meta: { aiConnection: connected(), aiModels: { embedding: 'e5' } }, groups: [group('home', everything)] });
  for (const shown of [undefined, 'gone']) await assert.rejects(f.api.giveManagedAIJobs('studio', OWNER, ['embedding'], shown), /embedding model any more/);
  assert.deepEqual(f.calls, []);
  await f.api.giveManagedAIJobs('studio', OWNER, ['embedding'], 'bge');
  assert.deepEqual({ ...f.meta().aiModels }, { embedding: 'bge' });
  assert.equal(f.env['app-studio']['environment.SEARCH'], 'bge');
});

test('what the app got is recorded once it works', async () => {
  const f = world({ meta: { aiConnection: connected() }, groups: [group('home', everything)] });
  await f.api.giveManagedAIJobs('studio', OWNER, ['image']);
  assert.deepEqual(f.calls, ['write:app-studio', 'restart:app-studio-nginx', 'restart:app-studio', 'save']);
});

test('turning AI on that fails leaves the app with the values it had', async () => {
  const groups = [group('home', everything)];
  const off = { ...connected('disabled'), turnedOff: true };
  const f = world({ meta: { aiConnection: off, aiModels: { embedding: 'e5' } }, groups, failRestarts: 1 });
  await assert.rejects(f.api.enableManagedAI('studio', OWNER, 'home'), /does not start/);
  assert.deepEqual(f.env['app-studio'], { 'environment.KEY': 'ptr_key', 'environment.SEARCH': 'e5' });
  assert.deepEqual([{ ...f.meta().aiModels }, { ...f.meta().aiConnection }, f.pointer[INSTALL_ID].state], [{ embedding: 'e5' }, off, 'disabled']);
  // Never connected: no key and no model names stay in it.
  const fresh = world({ groups, failRestarts: 1 });
  await assert.rejects(fresh.api.enableManagedAI('studio', OWNER, 'home'), /does not start/);
  assert.deepEqual([fresh.env['app-studio'], fresh.pointer, fresh.meta().aiModels], [{}, {}, undefined]);
  assert.equal(fresh.restarts().at(-1), 'restart:app-studio', 'and it runs with them');
});

test('a connection an earlier try left unfinished goes once AI is turned on', async () => {
  const pending = { externalInstallationId: 'market:studio:cut', ownerUserId: OWNER.id };
  const f = world({ meta: { aiConnectionPending: pending } });
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.equal(f.calls[0], 'archive:market:studio:cut');
  assert.equal(f.meta().aiConnectionPending, undefined);
});

test('a container that is not an image\'s keeps its values in its own file, written also while the app is stopped', async () => {
  const manifest = studio({ containers: [{ ...oci('main', true), type: 'lxd' }, { ...oci('worker'), type: 'lxd' }] });
  const f = world({ manifest, meta: { enabled: false, desiredState: 'stopped' }, groups: [group('home', everything)] });
  f.files['app-studio-worker:/etc/app-studio-worker.env'] = 'TZ=UTC\nKEY=ptr_older\nKEYS=2\n';
  await f.api.enableManagedAI('studio', OWNER, 'home');
  assert.deepEqual(f.files, { 'app-studio:/etc/app-studio.env': 'KEY=ptr_fresh\nIMAGES=default\nSEARCH=bge\n',
    'app-studio-worker:/etc/app-studio-worker.env': 'TZ=UTC\nKEYS=2\n' });
  assert.deepEqual(f.restarts(), []);
});

test('a restart that fails puts the values back and records nothing', async () => {
  const f = world({ meta: { aiConnection: connected(), aiModels: { embedding: 'e5' } }, groups: [group('home', everything)], failRestarts: 1 });
  await assert.rejects(f.api.giveManagedAIJobs('studio', OWNER, ['image']), /does not start/);
  assert.deepEqual({ ...f.meta().aiModels }, { embedding: 'e5' });
  assert.equal('environment.IMAGES' in f.env['app-studio'], false, 'Incus keeps no empty value');
  assert.equal(f.env['app-studio']['environment.SEARCH'], 'e5');
});

test('refused: another administrator, AI switched off, a job the group or the app does not have', async () => {
  const f = world({ meta: { aiConnection: connected() }, groups: [group('home', everything)] });
  await assert.rejects(f.api.giveManagedAIJobs('studio', OTHER, ['image']), /Take over/);
  for (const kind of ['video', 'chat', 'tts']) await assert.rejects(f.api.giveManagedAIJobs('studio', OWNER, [kind]), /no model for this/);
  const off = world({ meta: { aiConnection: { ...connected('disabled'), turnedOff: true } }, groups: [group('home', everything)] });
  await assert.rejects(off.api.giveManagedAIJobs('studio', OWNER, ['image']), /Turn on AI Settings/);
  assert.deepEqual([...f.calls, ...off.calls], []);
});

test('the settings say what the app has, from its owner\'s group also when another administrator looks', async () => {
  const meta = { aiConnection: connected(), aiModels: { image: 'default' } };
  const f = world({ meta, groups: [group('home', { chat: ['gpt'], embedding: ['bge'] })] });
  const states = (status: any) => Object.fromEntries(status.jobs.map((job: any) => [job.kind, job.state]));
  const theirs = await f.api.getManagedAIStatus('studio', OTHER);
  assert.deepEqual(states(theirs), { chat: 'on', image: 'lost', embedding: 'new' });
  assert.equal(theirs.groups[0].id, 'theirs');
  // Capabilities that do not answer hide nothing.
  const quiet = await world({ meta, noKinds: true }).api.getManagedAIStatus('studio', OWNER);
  assert.equal(quiet.modelKinds, null);
  const unconnected = await world({ groups: [group('home', everything)] }).api.getManagedAIStatus('studio', OWNER);
  assert.deepEqual([[...unconnected.appJobs], unconnected.jobs, unconnected.keptEmbedding], [['chat', 'image', 'embedding'], null, null]);
  // Not connected any more, but its search index stays readable with one model only.
  assert.equal((await world({ meta: { aiModels: { embedding: 'e5' } } }).api.getManagedAIStatus('studio', OWNER)).keptEmbedding, 'e5');
});

test('the settings ask YouEye AI without holding the app up, and never write over a change made meanwhile', async () => {
  const f = world({ meta: { aiConnection: connected() } });
  await f.api.getManagedAIStatus('studio', OWNER);
  assert.deepEqual([f.asked, f.calls], [[false], []], 'nothing changed: nothing is written');
  let turned = false;
  const changed = world({ meta: { aiConnection: connected() }, whileAsked: (meta) => {
    if (!turned) { turned = true; Object.assign(meta.aiConnection, { modelGroupId: 'work', turnedOff: true, state: 'disabled' }); }
  } });
  changed.pointer[INSTALL_ID].state = 'disabled';
  const status = await changed.api.getManagedAIStatus('studio', OWNER);
  assert.deepEqual(changed.asked, [false, false]);
  assert.deepEqual([status.enabled, changed.meta().aiConnection.turnedOff], [false, true]);
});

test('why AI is off outlives an owner who goes away, also in a record from before 0.14', async () => {
  for (const [more, mark, on] of [[{}, true, false], [{ enabled: false, desiredState: 'stopped' }, false, true]] as const) {
    const f = world({ meta: { aiConnection: connected('disabled'), ...more } });
    f.pointer[INSTALL_ID].drift.codes = ['routing_owner_unavailable'];
    assert.equal((await f.api.getManagedAIStatus('studio', OWNER)).connection.state, 'needs_attention');
    assert.equal(f.meta().aiConnection.turnedOff, mark);
    f.pointer[INSTALL_ID].drift.codes = [];
    assert.equal((await f.api.getManagedAIStatus('studio', OWNER)).enabled, on);
  }
});

test('the switch stays on while whoever connected the app is away, and another administrator sees what it has', async () => {
  const f = world({ meta: { aiConnection: connected(), aiModels: { image: 'default' } }, groups: [group('home', everything)] });
  Object.assign(f.pointer[INSTALL_ID], { drift: { codes: ['routing_owner_unavailable'] } });
  for (let read = 0; read < 2; read += 1) {
    const status = await f.api.getManagedAIStatus('studio', OTHER);
    assert.deepEqual([status.connection.state, status.enabled, status.installation.state], ['needs_attention', true, 'active']);
    assert.ok(status.jobs.some((job: any) => job.kind === 'image' && job.state === 'on'));
  }
  await f.api.disableManagedAI('studio', OTHER);
  const off = await f.api.getManagedAIStatus('studio', OTHER);
  assert.deepEqual([off.connection.state, off.enabled], ['needs_attention', false]);
});

test('the switch as a person left it: off stays off; an app an older YouEye stopped shows it on', async () => {
  const on = async (meta: object) => (await world({ meta: { aiConnection: connected('disabled'), ...meta } }).api.getManagedAIStatus('studio', OWNER)).enabled;
  assert.equal(await on({ enabled: false, desiredState: 'stopped' }), true);
  assert.equal(await on({ enabled: false, desiredState: 'stopped', aiConnection: { ...connected('disabled'), turnedOff: true } }), false);
  assert.equal(await on({}), false, 'a running app whose key is off');
  const f = world({ meta: { aiConnection: connected() } });
  await f.api.disableManagedAI('studio', OWNER);
  assert.equal(f.meta().aiConnection.turnedOff, true);
});

test('after a server restore a kept app is connected again with what it had, never with a new job', async () => {
  const groups = [group('home', { image: ['flux'], embedding: ['bge'], video: ['sora'] })];
  for (const [had, gets] of [[{ embedding: 'e5' }, { embedding: 'e5' }], [undefined, undefined]] as const) {
    const f = world({ meta: { aiConnection: connected(), ...(had ? { aiModels: had } : {}) }, groups });
    delete f.pointer[INSTALL_ID];
    assert.equal(await f.api.reconcileKeptManagedAI('studio'), 'reconnected');
    assert.deepEqual(f.meta().aiModels ? { ...f.meta().aiModels } : undefined, gets);
    assert.equal('environment.IMAGES' in f.env['app-studio'], false, 'Incus keeps no empty value');
    assert.equal(f.env['app-studio']['environment.KEY'], 'ptr_fresh');
    assert.equal(f.env['app-studio-nginx']['environment.KEY'], undefined);
  }
});

test('a kept app that was off is off again for the same reason', async () => {
  for (const mark of [true, false, undefined]) {
    const f = world({ meta: { aiConnection: { ...connected('disabled'), ...(mark === undefined ? {} : { turnedOff: mark }) } } });
    delete f.pointer[INSTALL_ID];
    await f.api.reconcileKeptManagedAI('studio');
    assert.equal(f.meta().aiConnection.state, 'disabled');
    assert.equal(f.meta().aiConnection.turnedOff, mark);
  }
});

test('a kept app a person turned AI off for is off after a server restore, also when its owner was away since', async () => {
  for (const known of [true, false]) {
    const f = world({ meta: { aiConnection: { ...connected('needs_attention'), turnedOff: true } }, state: 'active' });
    if (!known) delete f.pointer[INSTALL_ID];
    assert.equal(await f.api.reconcileKeptManagedAI('studio'), known ? 'kept' : 'reconnected');
    assert.ok(f.calls.includes('key:off') && !f.calls.includes('key:on'), f.calls.join(' '));
    assert.equal(f.meta().aiConnection.turnedOff, true);
    assert.deepEqual(Object.values(f.pointer).map((one: any) => one.state), ['disabled']);
  }
  const on = world({ meta: { aiConnection: connected('needs_attention') }, state: 'active' });
  await on.api.reconcileKeptManagedAI('studio');
  assert.equal(on.pointer[INSTALL_ID].state, 'active');
});

const choice = (more: object = {}) => ({ on: true, ownerUserId: OWNER.id, modelGroupId: 'home', ...more });

test('a restored app whose connection is gone gets a new one, with what the backup gave it', async () => {
  const groups = [group('home', { chat: ['gpt'], image: ['flux'], embedding: ['bge'] }), group('kids', { chat: ['tiny'] })];
  const f = world({ meta: { aiModels: { embedding: 'e5' } }, groups });
  assert.equal(await f.api.connectRestoredManagedAI('studio', choice({ modelGroupId: 'kids' }), ['old']), null);
  assert.equal(f.calls[0], 'archive:old');
  assert.deepEqual([f.meta().aiConnection.state, f.meta().aiConnection.modelGroupId, f.meta().aiConnection.turnedOff], ['active', 'kids', undefined]);
  assert.deepEqual({ ...f.meta().aiModels }, { embedding: 'e5' }, 'its search was built with it');
  assert.equal(f.env['app-studio']['environment.KEY'], 'ptr_fresh');
  assert.equal(f.secrets.pointer_api_key, 'ptr_fresh');
  assert.ok(f.restarts().length > 0);
  // The group is gone: its owner's default one.
  const other = world({ groups });
  assert.equal(await other.api.connectRestoredManagedAI('studio', choice({ modelGroupId: 'gone' })), null);
  assert.equal(other.meta().aiConnection.modelGroupId, 'home');
});

test('one whose AI a person turned off is connected with the key off before it starts', async () => {
  const f = world();
  assert.equal(await f.api.connectRestoredManagedAI('studio', choice({ on: false })), null);
  assert.deepEqual([f.meta().aiConnection.state, f.meta().aiConnection.turnedOff], ['disabled', true]);
  assert.ok(f.calls.indexOf('key:off') < f.calls.indexOf(f.restarts()[0]), f.calls.join(' '));
  assert.ok(!f.calls.includes('key:on'));
});

test('one that can\'t be connected is back with AI off and without the old key, and says why', async () => {
  for (const [options, more, why] of [[{}, { ownerUserId: OTHER.id }, /owner of studio's AI connection is not on this server/],
    [{ groups: [group('home', {})] }, {}, /No AI model group is available/], [{ pointerDown: true }, {}, /fetch failed/],
    [{ failRestarts: 1 }, {}, /it does not start/]] as const) {
    const f = world(options as object);
    assert.match(await f.api.connectRestoredManagedAI('studio', choice(more), ['old']), why);
    assert.equal(f.meta().aiConnection, undefined);
    assert.equal(f.meta().aiConnectionPending, undefined);
    assert.equal(f.secrets.pointer_api_key, undefined);
    assert.ok(Object.keys(f.pointer).length === 0, 'and nothing is left in YouEye AI');
  }
});
