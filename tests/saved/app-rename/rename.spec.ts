/**
 * The counterexamples found in the reviews of the address change that still mean something now that a rename renders
 * every app again (control-panel/src/lib/reconfigure/index.ts `renameRender`, `renamePreflight`), each as it was
 * found: install, rename (interrupted in an env write and in a file write, then retried), run again, and put back.
 * cases.md beside this file names the round and finding each one holds.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { box, holdsCurrentNames, type Case } from '../../../control-panel/tests/fixtures/rename-box';

const base: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Home', password: 'pw-unrelated',
  username: 'owner@example.com', sso: 'on', native: false, subdomain: 'demo' };

/** Install, an optional owner edit, the interrupted rename and its retry, a second run, and the way back. */
async function roundTrip(c: Case, edit?: (file: string) => string) {
  const b = box(c);
  await b.install();
  const installed = b.state();
  const path = `${b.primary()}:/config/app.yaml`;
  if (edit) b.files.set(path, edit(b.files.get(path)!));
  if (!c.native) {
    b.refuse.envOf = b.primary();
    await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /test env write refused/);
    b.refuse.envOf = '';
  }
  b.refuse.fileOf = b.primary();
  await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /test file write refused/);
  b.refuse.fileOf = '';
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  assert.equal(b.meta.domain, c.newDomain);
  await holdsCurrentNames(b, c, c.newDomain, 'renamed');
  const renamed = b.state();
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  assert.deepEqual(b.state(), renamed, 'a second run (a later app failed) changes nothing');
  await b.rename(c.newDomain, c.oldDomain, c.oldSite);
  await holdsCurrentNames(b, c, c.oldDomain, 'put back');
  if (!edit) assert.deepEqual(b.state(), installed, 'put back exactly as installed');
  assert.equal(b.store.password, c.password, 'the stored password never changes');
  return b;
}

test('round 17 #1: a declared secret no YouEye wrote, used nowhere, neither stops the change nor the way back', async () => {
  const c: Case = { ...base, secrets: { admin_password: { length: 24 } }, lost: ['admin_password'] };
  const b = box(c);
  await b.install();
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  assert.equal(b.meta.domain, c.newDomain);
  await holdsCurrentNames(b, c, c.newDomain, 'renamed');
  await b.rename(c.newDomain, c.oldDomain, c.oldSite);
  assert.equal(b.meta.domain, c.oldDomain);
  await holdsCurrentNames(b, c, c.oldDomain, 'put back');
  assert.equal((await b.preflight()).error, undefined, 'the check before a change passes');
  // Nor one whose file the box cannot open: an unused secret is not read.
  c.lost = [];
  c.unreadable = ['admin_password'];
  assert.equal((await b.preflight()).error, undefined, 'an unreadable unused secret is not read');
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  await holdsCurrentNames(b, c, c.newDomain, 'renamed with the unused secret unreadable');
});

test('round 17 #1: a secret the app uses that the box cannot read refuses the change before it moves anything', async () => {
  const c: Case = { ...base, secrets: { admin_password: { length: 24 } }, env: { ADMIN: '${secret.admin_password}' } };
  const b = box(c);
  await b.install();
  const installed = b.state();
  c.lost = ['admin_password'];
  const { events, error } = await b.preflight();
  assert.equal(error?.code, 'rename_apps_refused');
  // The reason is in the error itself (a change the box runs again by itself shows no progress) and once in each line.
  assert.equal(error!.message, 'The address change did not start. '
    + 'An app cannot follow the new address: demo: the box cannot read a secret it uses, admin_password.');
  assert.deepEqual(events.map(event => [event.step, event.status]), [['app_demo', 'error']]);
  assert.equal(events[0].message, 'cannot follow the new address: the box cannot read a secret it uses, admin_password');
  c.lost = [];
  c.unreadable = ['admin_password'];
  assert.match((await b.preflight()).error!.message, /demo: the box cannot read a secret it uses, admin_password\.$/, 'an unreadable file too');
  c.unreadable = [];
  c.lost = ['admin_password'];
  // Reached all the same (the store changed after the check): the app refuses before its first write.
  await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /the box cannot read a secret it uses, admin_password/);
  assert.deepEqual(b.state(), installed);
  assert.equal(b.meta.domain, c.oldDomain);
});

test('round 2 #1: a chosen sign-in whose installed manifest cannot be read refuses the change before it starts', async () => {
  const b = box({ ...base, password: 'my-first.test', username: 'person@first.test' });
  await b.install();
  b.frozen.manifest = null;
  const { error, events } = await b.preflight();
  assert.equal(error?.code, 'rename_apps_refused');
  assert.match(events[0].message!, /installed manifest could not be read, and its chosen sign-in needs it/);
});

test('round 1 #3 and round 3 #1: a chosen user name and password holding the old domain, in env, composed and in files', async () => {
  await roundTrip({ ...base, password: 'my-first.test', username: 'person@first.test', native: false });
  await roundTrip({ ...base, password: 'my-first.test', username: 'person@first.test', native: true });
});

test('round 3 #2: ${app.url}.${secret.password}.${app.id} and a two-line file, password first.test', async () => {
  // GLUED_: an address with text glued to it, which the address scan cannot split; checked here.
  const b = await roundTrip({ ...base, password: 'first.test', env: { GLUED_DOTTED: '${app.url}.${secret.password}.${app.id}' },
    file: ['two:', '  - ${app.url}', '  - ${secret.password}'] });
  assert.equal(b.state().env.main.GLUED_DOTTED, 'https://demo.first.test.first.test.demo');
  await b.rename('first.test', 'next.test', 'Home');
  assert.equal(b.state().env.main.GLUED_DOTTED, 'https://demo.next.test.first.test.demo');
  assert.match(b.state().file, /two:\n {2}- https:\/\/demo\.next\.test\n {2}- first\.test\n/);
});

test('round 5 #1, round 6 #1: two containers with AUTH and APP_URL, the second write refused, then retried (also nested)', async () => {
  await roundTrip({ ...base, password: 'my-first.test' });
  await roundTrip({ ...base, password: 'my-first.test', newDomain: 'new.first.test' });
});

test('round 5 #2, round 6 #2: a stale site name and locale beside the password in one value', async () => {
  await roundTrip({ ...base, password: 'first.test', newSite: 'Family',
    env: { MIX2: '${app.url}:${secret.password}:${platform.site_name}', Q: '${app.url}/?site=${platform.site_name}&lang=${platform.locale}' } });
});

test('alpha gate of 0.11: a value that holds the locale among other text keeps its text after the change', async () => {
  // The gate's app: ${app.url}/?site=…&lang=${platform.locale} held only "en" after the change. Each shape on its own,
  // so each is the first value naming the locale (the one the old step wrote over).
  for (const [key, template, rendered] of [
    ['Q', '${app.url}/?site=${platform.site_name}&lang=${platform.locale}', `https://demo.${base.newDomain}/?site=Home&lang=en`],
    ['APP_USER', '--user _youeye --language ${platform.locale}', '--user _youeye --language en'],
    // The locale alone still comes through as the current locale.
    ['LANG_ONLY', '${platform.locale}', 'en'],
  ]) {
    const b = await roundTrip({ ...base, env: { [key]: template } });
    await b.rename(base.oldDomain, base.newDomain, base.newSite);
    assert.equal(b.incus.instances.get(b.primary())!.config[`environment.${key}`], rendered, key);
  }
});

test('round 7 #1, round 8 #1: callback /login with the app label new, to and from a nested name', async () => {
  await roundTrip({ ...base, subdomain: 'new', callback: '/login', extraCallbacks: [], newDomain: 'new.first.test' });
  await roundTrip({ ...base, subdomain: 'new', callback: '/login', extraCallbacks: [], oldDomain: 'new.first.test', newDomain: 'first.test' });
});

test('round 7 #2: https://${app.subdomain}.${platform.domain} in two containers, the second refused, nested', async () => {
  await roundTrip({ ...base, newDomain: 'new.first.test', env: { HOST: 'https://${app.subdomain}.${platform.domain}' } });
});

test('round 8 #2: both post-logout destinations on a nested rename, a replay and the way back', async () => {
  const b = await roundTrip({ ...base, subdomain: 'new', newDomain: 'new.first.test' });
  assert.deepEqual(b.state().client?.post_logout_redirect_uris, ['https://first.test/', 'https://new.first.test/']);
});

test('round 9 #1, round 15 #3, round 16 #3: a literal callback path /login/first.test stays literal in app and client', async () => {
  for (const newSite of ['Home', 'Home=Lab', 'Smith = Home', 'Home #2', 'Home {x}', 'Home $1']) {
    const b = await roundTrip({ ...base, callback: '/login/first.test', extraCallbacks: [], oldSite: 'Home=Lab', newSite,
      env: { LITERAL: '${app.url}/login/first.test' }, file: ['${platform.site_name}: ${app.url}/login/first.test', 'other:', '  enabled: true'] });
    assert.equal(b.state().client?.redirect_uris[0], 'https://demo.first.test/login/first.test');
  }
});

test('round 9 #2, round 10 #2, round 10 #3: extra callbacks with ${platform.domain} and ${platform.site_name}, coinciding at install', async () => {
  await roundTrip({ ...base, callback: '/login', extraCallbacks: ['/oidc/${platform.domain}'], env: { OTHER: '${app.url}/oidc/${platform.domain}' } });
  await roundTrip({ ...base, callback: '/oidc/first.test', extraCallbacks: ['/oidc/${platform.domain}'],
    env: { EXTRA2: '${app.url}/oidc/${platform.domain}' } });
  await roundTrip({ ...base, callback: '/login', extraCallbacks: ['/oidc/${platform.site_name}/${platform.domain}'], newSite: 'Family',
    env: { EXTRA3: '${app.url}/oidc/${platform.site_name}/${platform.domain}' } });
  await roundTrip({ ...base, callback: '/oidc/${platform.site_name}/${platform.domain}', extraCallbacks: [], newSite: 'Family' });
});

test('rounds 10-16: owner edits that keep the parsed file the same are replaced by the template, the password kept', async () => {
  const edits: Array<(file: string) => string> = [
    file => file.replace('url: https://demo.first.test', 'url: https://demo.first.test  # public address'),
    file => file.replace('url: https://demo.first.test', 'url:  "https://demo.first.test"'),
    file => file.replace('url: https://demo.first.test', 'url: >-\n  https://demo.first.test'),
    file => `${file}mirror: https://demo.first.test/copy\n`,
    file => `# settings\n${file}`,
    file => file.replace(/\n/g, '\r\n'),
    file => file.replace('password: first.test', 'password : first.test'),
  ];
  for (const edit of edits) await roundTrip({ ...base, password: 'first.test', newSite: 'Family' }, edit);
});

test('rounds 11-16: YAML lists, generated keys and a leading # beside the password', async () => {
  await roundTrip({ ...base, password: 'first.test', file: ['hosts_list:', '- ${platform.domain}', 'passwords_list:', '  - ${secret.password}'] });
  await roundTrip({ ...base, password: 'first.test', newSite: 'Family',
    file: ['by_site:', '  - ${platform.site_name}:${platform.domain}', '  - ${platform.site_name}:${secret.password}',
      'labels:', '  - ${platform.site_name}', 'urls:', '  - ${app.url}', 'locales:', '  - ${platform.locale}'] });
  await roundTrip({ ...base, password: 'first.test', file: ['keys:', '  demo: ${platform.domain}', '  app-${platform.site_name}: ${secret.password}',
    'p#1: ${secret.password}', '${platform.site_name}: ${platform.domain}'] });
  await roundTrip({ ...base, password: '#first.test', newSite: 'Family', env: { HASHED: '${secret.password},${sso.callback_url}' } });
  await roundTrip({ ...base, password: 'first.test', newSite: 'Family', file: ['# ${platform.site_name}: ${app.url}'] });
});

test('review of round 17 #1: an app still being installed is named as such, not as a broken app', async () => {
  // Its install record (with the chosen sign-in) is written first, its installed manifest at the install's end.
  const b = box(base);
  await b.install();
  const installed = b.state();
  b.meta.lifecycleState = 'installing';
  b.frozen.manifest = null;
  b.installing.push('demo');
  const { error, events } = await b.preflight();
  assert.equal(error?.code, 'rename_apps_refused');
  assert.equal(events[0].message, 'cannot follow the new address: it is still being installed; '
    + 'try the address change again when it has finished');
  assert.match(error!.message, /demo: it is still being installed; try the address change again when it has finished\.$/);
  assert.doesNotMatch(error!.message, /manifest/);
  assert.deepEqual(b.state(), installed, 'nothing moves');
  // An install that stopped (an interrupted restore keeps its record until the owner restores or removes the app)
  // never finishes by itself: the owner is told so, not told to wait.
  b.installing.length = 0;
  const stopped = await b.preflight();
  assert.equal(stopped.error?.code, 'rename_apps_refused');
  assert.equal(stopped.events[0].message, 'cannot follow the new address: its install did not finish; '
    + 'finish or remove the app, then try the address change again');
  assert.doesNotMatch(stopped.error!.message, /still being installed|manifest/);
  // The installs cannot be read (a damaged record): the app's own reason stands, and the refusal keeps its code.
  b.installing.unreadable = true;
  const unread = await b.preflight();
  assert.equal(unread.error?.code, 'rename_apps_refused');
  assert.match(unread.events[0].message!, /installed manifest could not be read, and its chosen sign-in needs it/);
  b.installing.unreadable = false;
  // A finished install whose manifest cannot be read keeps that reason.
  b.meta.lifecycleState = 'active';
  assert.match((await b.preflight()).error!.message, /installed manifest could not be read/);
});

test('review of round 17 #2: the refusal reaches Settings and the CLI with its code, and Settings says nothing changed', async () => {
  const c: Case = { ...base, secrets: { admin_password: { length: 24 } }, env: { ADMIN: '${secret.admin_password}' } };
  const b = box(c);
  await b.install();
  c.lost = ['admin_password'];
  const { error } = await b.preflight();
  assert.deepEqual({ ...b.errorEvent(error) }, { error: error!.message, code: 'rename_apps_refused', httpStatus: 409 });

  // A route that answers the refusal outright (not as a progress stream) gives it 409 and its code.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { createRequire } = await import('node:module');
  const root = join(import.meta.dirname, '../../../control-panel');
  // The Control Panel's own packages: the repository root has none (a checkout installs them in control-panel/).
  const fromControlPanel = createRequire(join(root, 'package.json'));
  const ts: typeof import('typescript') = fromControlPanel('typescript');
  const nextServer: typeof import('next/server') = fromControlPanel('next/server');
  const output = ts.transpileModule(readFileSync(join(root, 'src/lib/http/lifecycle-busy.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const busy: { lifecycleRefusalResponse?: (error: unknown) => Response | null } = {};
  class Unrelated extends Error {}
  const deps: Record<string, unknown> = {
    'next/server': nextServer, '@/lib/market/update-admission': { AppLifecycleBusyError: Unrelated },
    '@/lib/incus/app-network-ipam': { AppNetworkLockBusyError: Unrelated },
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/market/app-queue': { isAppQueueStopped: () => false, laneHolderText: () => null },
    '@/lib/bridges/target-stopped': { isConnectionTargetStopped: () => false },
  };
  new Function('require', 'exports', output)((name: string) => deps[name] ?? {}, busy);
  const answer = busy.lifecycleRefusalResponse!(error);
  assert.equal(answer?.status, 409);
  assert.deepEqual(await answer!.json(), { error: error!.message, code: 'rename_apps_refused' });

  // Settings gives the refusal its own sentence, in every language the Control Panel speaks.
  const client = readFileSync(join(root, 'src/components/settings-shell/network-client.tsx'), 'utf8');
  assert.match(client, /code === "rename_apps_refused"\) return t\("rename\.appsRefused"\)/);
  for (const lang of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(join(root, `messages/${lang}.json`), 'utf8'));
    const text: unknown = messages.settingsServer.network.rename.appsRefused;
    assert.ok(typeof text === 'string' && text.length > 20, `${lang}: rename.appsRefused`);
  }
  const en = JSON.parse(readFileSync(join(root, 'messages/en.json'), 'utf8')).settingsServer.network.rename.appsRefused;
  assert.match(en, /did not start/);
  assert.match(en, /nothing changed/);
});

test('0.11 review: an app being installed refuses a change even with no installed manifest and no chosen sign-in', async () => {
  const b = box({ ...base, sso: 'off' });
  await b.install();
  const installed = b.state();
  b.meta.credentials = undefined;
  b.meta.lifecycleState = 'installing';
  b.frozen.manifest = null;
  b.installing.push('demo');
  const { error, events } = await b.preflight();
  assert.equal(error?.code, 'rename_apps_refused');
  assert.equal(events[0].message, 'cannot follow the new address: it is still being installed; '
    + 'try the address change again when it has finished');
  assert.deepEqual(b.state(), installed, 'nothing moves');
  // Its manifest readable already (the install has written it, and runs on): still refused.
  b.frozen.manifest = b.manifest;
  assert.match((await b.preflight()).error!.message, /demo: it is still being installed/);
  // A finished install with no chosen sign-in and no readable manifest passes, as before.
  b.installing.length = 0;
  b.meta.lifecycleState = 'active';
  b.frozen.manifest = null;
  assert.equal((await b.preflight()).error, undefined);
});

test('0.11 review: an install still on its first steps, with no install record yet, refuses a change', async () => {
  // A Market install is tracked from its start but saves its install record only after its downloads, network and
  // storage: until then no list of installed apps holds it, and it finishes on the names it read at its start.
  const b = box({ ...base, sso: 'off' });
  await b.install();
  const installed = b.state();
  b.installing.push('newapp');
  const { error, events } = await b.preflight();
  assert.equal(error?.code, 'rename_apps_refused');
  assert.deepEqual(events.map(event => [event.step, event.status, event.message]), [['app_newapp', 'error',
    'cannot follow the new address: it is still being installed; try the address change again when it has finished']]);
  assert.match(error!.message, /An app cannot follow the new address: newapp: it is still being installed/);
  assert.deepEqual(b.state(), installed, 'nothing moves');
  // The box's only app (no record yet): refused all the same.
  assert.match((await b.preflight([])).error!.message, /newapp: it is still being installed/);
  // An app listed as installing and running is named once.
  b.installing.push('demo');
  b.meta.lifecycleState = 'installing';
  const both = await b.preflight();
  assert.deepEqual(both.events.map(event => event.step), ['app_demo', 'app_newapp']);
  // The install has ended: the change goes.
  b.installing.length = 0;
  b.meta.lifecycleState = 'active';
  assert.equal((await b.preflight()).error, undefined);
  // The tracker cannot read its records: the install records decide, as before.
  b.installing.unreadable = true;
  assert.equal((await b.preflight()).error, undefined);
  b.installing.unreadable = false;
  // Its turn in the app queue has come but the tracker does not follow it yet (it reads its manifest first), or a
  // bundle runs (its members are never tracked; it read the domain at its start): refused, each app named once.
  b.queue.running = { kind: 'install', apps: ['newapp'] };
  assert.match((await b.preflight()).error!.message, /An app cannot follow the new address: newapp: it is still being installed/);
  b.queue.running = { kind: 'bundle', apps: ['alpha', 'newapp'] };
  b.installing.push('newapp');
  const bundle = await b.preflight();
  assert.deepEqual(bundle.events.map(event => event.step), ['app_alpha', 'app_newapp']);
  // An update runs: the apps' own records decide (the change takes each app's lock in turn).
  b.installing.length = 0;
  b.queue.running = { kind: 'update', apps: ['demo'] };
  assert.equal((await b.preflight()).error, undefined);
  // An install that ran when the change began and ended while it listed the apps is in neither list now: refused.
  b.queue.running = null;
  assert.match((await b.preflight([structuredClone(b.meta)], ['gone'])).error!.message, /gone: it is still being installed/);
});

test('0.11 review: a stored config file or folder with another mode than the manifest\'s refuses a change before anything moves', async () => {
  // An OCI app whose file sits on its volume, in a folder of its own (as Radicale's /var/lib/radicale/etc/config).
  const c: Case = { ...base, volumes: true, filePath: '/config/etc/app.yaml' };
  const b = box(c);
  await b.install();
  const installed = b.state();
  const file = `${b.primary()}:/config/etc/app.yaml`;
  const folder = `${b.primary()}:/config/etc`;
  b.modes.set(folder, '0700');
  assert.equal((await b.preflight()).error, undefined, 'modes as the manifest says: the check passes');

  // The owner changed the file's mode: the writer cannot change it, so the change would stop at the file write, past
  // its first stage, on every retry. The check before the change refuses it, naming the app and the folder.
  b.modes.set(file, '0600');
  const { error, events } = await b.preflight();
  assert.equal(error?.code, 'rename_apps_refused');
  assert.equal(events[0].message, 'cannot follow the new address: the app file in /config/etc has mode 0600; YouEye writes it with 0644');
  assert.match(error!.message, /demo: the app file in \/config\/etc has mode 0600; YouEye writes it with 0644\.$/);
  assert.deepEqual(b.state(), installed, 'nothing moves');

  // Without the check, the change itself stops at that file, after the app's environment moved.
  await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /permissions do not match durable storage/);
  assert.notDeepEqual(b.state().env, installed.env);
  // Its folder's mode, the same.
  b.modes.set(file, '0644');
  b.modes.set(folder, '0755');
  assert.match((await b.preflight()).error!.message, /demo: the app folder \/config\/etc has mode 0755; YouEye writes it with 0700\.$/);

  // Put back: the check passes and the change goes through the volume.
  b.modes.set(folder, '0700');
  assert.equal((await b.preflight()).error, undefined);
  await b.rename(c.oldDomain, c.newDomain, c.newSite);
  await holdsCurrentNames(b, c, c.newDomain, 'renamed through the volume');
  assert.equal(b.modes.get(file), '0644', 'the file keeps its mode');
});

// Collabora Office for Web's own line: YouEye AI's values beside fixed options, so it is never empty.
const OFFICE = '--o:ssl.enable=false --o:ssl.termination=true --o:ai.enabled=true --o:ai.allow_user_settings=false '
  + '--o:ai.api_url=${ai.anthropic_base_url} --o:ai.api_key=${ai.api_key} --o:ai.model=${ai.default_model}';

test('0.14: an app whose AI values share a line with other options follows an address change, AI Settings on or off', async () => {
  const c: Case = { ...base, ai: { extra_params: OFFICE } };
  const off = await roundTrip(c);
  assert.equal(off.state().env.main.extra_params, OFFICE.replace(/\$\{[^}]+\}/g, ''));
  assert.equal((await off.preflight()).error, undefined);
  // On, and on once but turned off later (the app keeps its connection, key and values).
  for (const state of ['active', 'disabled'] as const) {
    const on = await roundTrip({ ...c, aiConnection: { state, key: 'stored-key' } });
    assert.match(on.state().env.main.extra_params, /api_url=http:\/\/10\.76\.0\.33:3003 --o:ai\.api_key=stored-key --o:ai\.model=default$/);
    assert.equal((await on.preflight()).error, undefined);
  }
});

test('0.14: with AI Settings on and a key the box cannot read, that app refuses the change and nothing is written', async () => {
  const c: Case = { ...base, ai: { extra_params: OFFICE }, aiConnection: { state: 'active', key: 'stored-key' } };
  const b = box(c);
  await b.install();
  const installed = b.state();
  c.aiConnection!.key = null;
  assert.equal((await b.preflight()).error?.code, 'rename_apps_refused');
  await assert.rejects(b.rename(c.oldDomain, c.newDomain, c.newSite), /unavailable installed credential/);
  assert.deepEqual(b.state(), installed);
});
