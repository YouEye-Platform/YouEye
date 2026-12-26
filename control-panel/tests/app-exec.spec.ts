// Manifest `exec:`: the format, the variable, and the Control Panel's side of Spine's Docker API stand-in
// (registration from the app's record, reconcile and audit, removal at uninstall and rollback).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';

import { AppFormatError, parseAppSource } from '../src/lib/market/app-format/parse';
import { requiresProblems, OLDEST_MARKET_READER } from '../src/lib/market/app-format/since';
import { checkVariable, findVariable } from '../src/lib/market/app-format/variables';
import { spineClient, type SpineAppExecRegistration, type SpineAppExecStatus } from '../src/lib/spine/client';
import { appExecRegistration, ensureAppExec, reconcileAppExec, removeAppExec } from '../src/lib/market/app-exec';
import { PIN, appDocument, appFixture } from './fixtures/app-format';

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
const source = (file: string) => readFileSync(path.join(root, file), 'utf8');
const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });

const workspace = { name: 'nod-workspace', image: `ghcr.io/example/workspace${PIN}` };
const browser = { name: 'nod-browser', image: `ghcr.io/example/browser${PIN}` };
const nod = (changes: Record<string, unknown> = {}) => appDocument({
  id: 'nod',
  requires: { youeye: '>=0.6.21' },
  sidecars: [workspace, browser],
  exec: ['nod-workspace', 'nod-browser'],
  env: { DOCKER_HOST: '${exec.docker_host}', WORKSPACE_CONTAINER: 'nod-workspace', BROWSER_CONTAINER: 'nod-browser' },
  ...changes,
});
const parse = (manifest: Record<string, unknown>) => parseAppSource({ manifest: yaml(manifest), setups: {} });

// ─── Format ─────────────────────────────────────────────────

test('exec: names the app\'s own sidecars, and compiles into the app model', () => {
  const app = appFixture(nod());
  assert.deepEqual(app.exec, ['nod-workspace', 'nod-browser']);
  assert.equal(app.env_mapping.DOCKER_HOST, '${exec.docker_host}');
  assert.equal(appFixture().exec, undefined);
});

test('exec: refuses main, a sidecar the app does not declare, duplicates and an empty list', () => {
  const refused: Array<[unknown, RegExp]> = [
    [['main'], /exec\.0.*main is the container that calls them/],
    [['nod-other'], /exec\.0.*unknown sidecar "nod-other"/],
    [['app-other-main'], /exec\.0.*unknown sidecar/],
    [['nod-workspace', 'nod-workspace'], /exec\.1.*duplicate exec sidecar/],
    [[], /exec/],
    [['Nod_Workspace'], /exec\.0/],
    ['nod-workspace', /exec/],
  ];
  for (const [exec, pattern] of refused) {
    assert.throws(() => parse(nod({ exec })), (error: unknown) => error instanceof AppFormatError && pattern.test(error.message), String(exec));
  }
  // An app with no sidecars has nothing to name.
  assert.throws(() => parse(appDocument({ exec: ['main'], requires: { youeye: '>=0.6.21' } })), AppFormatError);
});

test('exec: and ${exec.docker_host} need requires.youeye >= 0.6.21; the generator refuses an app without it', () => {
  assert.deepEqual(requiresProblems(parse(nod()), OLDEST_MARKET_READER), []);
  const problems = requiresProblems(parse(nod({ requires: undefined })), OLDEST_MARKET_READER);
  assert.ok(problems.some((problem) => /exec needs YouEye 0\.6\.21/.test(problem)), problems.join('\n'));
  assert.ok(problems.some((problem) => /\$\{exec\.docker_host\} needs YouEye 0\.6\.21/.test(problem)), problems.join('\n'));
  assert.ok(requiresProblems(parse(nod({ requires: { youeye: '>=0.6.20' } })), OLDEST_MARKET_READER).length > 0);
  // The generator checks every app against the oldest Market reader (scripts/market-build.ts).
  assert.match(source('scripts/market-build.ts'), /requiresProblems\(parsed, OLDEST_MARKET_READER\)/);
});

test('${exec.docker_host} is for apps with exec:, and never for setup files', () => {
  assert.ok(findVariable('exec.docker_host'));
  const scope = { sidecars: new Map(), database: false, sso: false, smtp: false, ai: false };
  assert.equal(checkVariable('exec.docker_host', { ...scope, exec: true }), null);
  assert.match(checkVariable('exec.docker_host', { ...scope, exec: false }) ?? '', /exec/);
  assert.match(checkVariable('exec.docker_host', { ...scope, exec: true, setupFor: 'install' }) ?? '', /not available in setup files/);
  assert.throws(() => parse(appDocument({ requires: { youeye: '>=0.6.21' }, env: { DOCKER_HOST: '${exec.docker_host}' } })), AppFormatError);
});

test('the install context renders ${exec.docker_host} on the app gateway, only for apps with exec:', () => {
  const env = source('src/lib/market/platform-env.ts');
  assert.match(env, /if \(manifest\.exec\?\.length && systemProxyHost\) \{\n\s+ctx\.exec = \{ docker_host: `tcp:\/\/\$\{systemProxyHost\}:\$\{APP_EXEC_PORT\}` \};/);
  assert.match(source('src/lib/market/constants.ts'), /export const APP_EXEC_PORT = 2375;/);
});

// ─── The record → Spine ─────────────────────────────────────

const record = {
  appId: 'nod',
  installationId: 'inst-1',
  execSidecars: ['nod-workspace'],
  containers: [
    { name: 'main', containerName: 'app-nod-main', type: 'oci' as const, primary: true },
    { name: 'nod-workspace', containerName: 'app-nod-nod-workspace', type: 'oci' as const },
    { name: 'nod-browser', containerName: 'app-nod-nod-browser', type: 'oci' as const },
  ],
};

test('the registration names main and the exec: sidecars by their instances; nothing for an app without exec:', () => {
  assert.deepEqual(appExecRegistration(record, 'yeapp3'), {
    appId: 'nod', installationId: 'inst-1', network: 'yeapp3', main: 'app-nod-main',
    sidecars: { 'nod-workspace': 'app-nod-nod-workspace' },
  });
  assert.equal(appExecRegistration({ ...record, execSidecars: undefined }, 'yeapp3'), null);
  assert.throws(() => appExecRegistration({ ...record, execSidecars: ['main'] }, 'yeapp3'), /not one of nod's sidecars/);
  assert.throws(() => appExecRegistration({ ...record, execSidecars: ['db'] }, 'yeapp3'), /not one of nod's sidecars/);
});

function fakeSpine(initial: SpineAppExecStatus[] = []) {
  const state = { apps: [...initial], puts: [] as SpineAppExecRegistration[], deletes: [] as string[], listening: true };
  const original = { put: spineClient.putAppExec, list: spineClient.listAppExec, del: spineClient.deleteAppExec };
  spineClient.putAppExec = async (registration) => {
    state.puts.push(registration);
    const status = { ...registration, gateway: '10.76.0.65', address: '10.76.0.65:2375', listening: state.listening };
    state.apps = [...state.apps.filter((app) => app.appId !== registration.appId), status];
    return status;
  };
  spineClient.listAppExec = async () => ({ apps: state.apps });
  spineClient.deleteAppExec = async (appId) => {
    state.deletes.push(appId);
    state.apps = state.apps.filter((app) => app.appId !== appId);
    return { removed: true };
  };
  return { state, restore: () => {
    spineClient.putAppExec = original.put; spineClient.listAppExec = original.list; spineClient.deleteAppExec = original.del;
  } };
}

test('ensure registers with Spine and fails when Spine cannot listen; remove deletes', async () => {
  const spine = fakeSpine();
  try {
    await ensureAppExec(record, 'yeapp3');
    assert.equal(spine.state.puts.length, 1);
    await ensureAppExec({ ...record, execSidecars: [] }, 'yeapp3');
    assert.equal(spine.state.puts.length, 1, 'no exec: registers nothing');
    spine.state.listening = false;
    await assert.rejects(() => ensureAppExec(record, 'yeapp3'), /could not serve nod's Docker API/);
    await removeAppExec('nod');
    assert.deepEqual(spine.state.deletes, ['nod']);
  } finally {
    spine.restore();
  }
});

test('reconcile re-registers a missing or different stand-in, and an audit sends it to repair instead', async () => {
  const spine = fakeSpine();
  try {
    // Spine lost it (a restart without its state file, a restore): the audit refuses to write, the repair registers.
    await assert.rejects(() => reconcileAppExec(record, 'yeapp3', { audit: true }), /Network audit requires a fresh admitted repair/);
    assert.equal(spine.state.puts.length, 0);
    await reconcileAppExec(record, 'yeapp3', { audit: false });
    assert.equal(spine.state.puts.length, 1);
    // Equal: nothing to do, in an audit too.
    await reconcileAppExec(record, 'yeapp3', { audit: true });
    assert.equal(spine.state.puts.length, 1);
    // The record changed (an update added a sidecar to exec:): different, so repaired.
    const updated = { ...record, execSidecars: ['nod-workspace', 'nod-browser'] };
    await assert.rejects(() => reconcileAppExec(updated, 'yeapp3', { audit: true }), /repair/);
    await reconcileAppExec(updated, 'yeapp3', { audit: false });
    assert.deepEqual(spine.state.puts.at(-1)?.sidecars, { 'nod-workspace': 'app-nod-nod-workspace', 'nod-browser': 'app-nod-nod-browser' });
    // An app without exec: never calls Spine.
    spineClient.listAppExec = async () => { throw new Error('must not be called'); };
    await reconcileAppExec({ ...record, execSidecars: undefined }, 'yeapp3', { audit: true });
  } finally {
    spine.restore();
  }
});

test('reconcile never throws for Spine trouble: unreachable, slow or refusing is logged and retried next pass', async () => {
  const spine = fakeSpine();
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
  try {
    spineClient.listAppExec = async () => { throw new Error('connect ECONNREFUSED /var/run/youeye/youeye.sock'); };
    await reconcileAppExec(record, 'yeapp3', { audit: true });
    await reconcileAppExec(record, 'yeapp3', { audit: false });
    assert.equal(spine.state.puts.length, 0);
    assert.equal(warnings.filter((line) => /Spine did not answer/.test(line)).length, 2);
    // Spine answers but refuses the registration (its gateway port taken): the repair logs it, never throws.
    spineClient.listAppExec = async () => ({ apps: [] });
    spineClient.putAppExec = async () => { throw new Error('Spine: listen on 10.76.0.65:2375: address already in use'); };
    await reconcileAppExec(record, 'yeapp3', { audit: false });
    assert.ok(warnings.some((line) => /could not be registered; the next pass tries again/.test(line)));
    // A record that names no usable sidecar is logged too.
    await reconcileAppExec({ ...record, execSidecars: ['missing'] }, 'yeapp3', { audit: true });
    assert.ok(warnings.some((line) => /names no usable exec: sidecars/.test(line)));
  } finally {
    console.warn = warn;
    spine.restore();
  }
});

test('remove says whether Spine had a stand-in', async () => {
  const spine = fakeSpine();
  try {
    assert.equal(await removeAppExec('nod'), true);
    spineClient.deleteAppExec = async () => ({ removed: false });
    assert.equal(await removeAppExec('nod'), false);
  } finally {
    spine.restore();
  }
});

// ─── Lifecycle hooks ────────────────────────────────────────

test('install registers the stand-in in network isolation and records exec:; a failed install removes it', () => {
  const engine = source('src/lib/market/engine.ts');
  const isolation = engine.slice(engine.indexOf('// ── Step 6b'), engine.indexOf('// ── Steps 7-10'));
  assert.ok(isolation.indexOf('applyAppEgressAcl(') < isolation.indexOf('ensureAppExec('), 'after the egress ACL');
  assert.match(isolation, /rollbackCtx\.appExec = true;/);
  assert.equal(engine.match(/execSidecars: manifest\.exec\?\.length \? \[\.\.\.manifest\.exec\] : undefined,/g)?.length, 2,
    'the provisional and the final record');
  const rollback = engine.slice(engine.indexOf('async function rollbackInstall('), engine.indexOf('// 1b. Remove containers'));
  assert.match(rollback, /if \(ctx\.appExec\) \{[\s\S]*removeAppExec\(ctx\.appId\)/);
});

test('uninstall removes the stand-in before the containers; reconcile and the update reopen follow the record', () => {
  const uninstaller = source('src/lib/market/uninstaller.ts');
  assert.ok(uninstaller.indexOf('removeAppExec(appId)') > 0);
  assert.ok(uninstaller.indexOf('removeAppExec(appId)') < uninstaller.indexOf('// 1b. Stop and delete the recorded containers'));
  const network = source('src/lib/incus/app-network.ts');
  const reconcile = network.slice(network.indexOf('async function reconcileActiveAppNetwork('));
  assert.match(reconcile.slice(0, reconcile.indexOf('\n}\n')), /if \(metadata\.execSidecars\?\.length\) \{[\s\S]*reconcileAppExec\(metadata, lease\.bridgeName, \{ audit: Boolean\(readOnlyAudit\.getStore\(\)\) \}\)/);
  const updater = source('src/lib/market/updater.ts');
  assert.match(updater, /installMeta\.execSidecars = manifest\.exec\?\.length \? \[\.\.\.manifest\.exec\] : undefined;/);
  const provider = source('src/lib/market/update-provider.ts');
  const reopen = provider.slice(provider.indexOf('async reopen(record: AppUpdateRecord)'), provider.indexOf('async cleanup(record: AppUpdateRecord)'));
  assert.match(reopen, /if \(plan\.manifest\.exec\?\.length \|\| manifest\.exec\?\.length\) \{[\s\S]*syncAppExecFromRecord\(record\.appId\)/);
  assert.match(reopen, /syncAppExecFromRecord\(record\.appId\)\.catch\(/, 'Spine not answering never keeps the app closed');
  assert.ok(reopen.indexOf('syncAppExecFromRecord(') < reopen.indexOf('this.ingress(record, false)'));
  assert.ok(reopen.indexOf('startRuntime(') < reopen.indexOf('syncAppExecFromRecord('), 'after the containers start');
});
