// What an install records about the internet and the home network (app-reach.ts), and the switch on an installed
// app (app-lan-access.ts): new installs reach the home network only when the manifest asks; a restore carries the
// backed-up record's choices and keeps an old record's absence; the switch rewrites the policy without a restart.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { installAccessMode, installReach, manifestAsksLan, restoredReachOf } from '../src/lib/market/app-reach';
import { appLanAccessStatus, changeAppLanAccess, LanAccessError, type LanAccessDeps } from '../src/lib/market/app-lan-access';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';

const manifest = (fields: Partial<AppManifest> = {}, internet = false) => ({
  containers: [{ name: 'main', network: internet ? 'internet' : 'isolated' }],
  ...fields,
}) as unknown as AppManifest;

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** The record and the NAT an install ends with. */
const ends = (reach: ReturnType<typeof installReach>) => ({ record: reach.record, nat: reach.nat });

test('a new install reaches the home network only when the manifest asks (lan_access or lan)', () => {
  assert.deepEqual(ends(installReach(manifest({}, true), {})), { record: { lanAccess: false, internet: true }, nat: true });
  assert.deepEqual(ends(installReach(manifest(), {})), { record: { lanAccess: false, internet: false }, nat: false });
  assert.deepEqual(ends(installReach(manifest({ lanAccess: { reason: 'NAS' } }, true), {})), { record: { lanAccess: true, internet: true }, nat: true });
  assert.equal(manifestAsksLan(manifest({ lan: { reason: 'Finds speakers', discovery: [] } })), true);
  // Asked without the internet: NAT for the home network, the internet rejected by the policy.
  assert.deepEqual(ends(installReach(manifest({ lan: { reason: 'Finds speakers', discovery: [] } }), {})), { record: { lanAccess: true, internet: false }, nat: true });
});

test('the installer\'s choices win over the manifest', () => {
  assert.deepEqual(installReach(manifest({ lanAccess: { reason: 'NAS' } }, true), { lanAccess: false }).record, { lanAccess: false, internet: true });
  assert.deepEqual(ends(installReach(manifest({}, true), { lanAccess: true, allowInternet: false })), { record: { lanAccess: true, internet: false }, nat: true });
  assert.deepEqual(ends(installReach(manifest(), { allowInternet: true })), { record: { lanAccess: false, internet: true }, nat: true });
});

test('a restore records exactly what the backed-up record held', () => {
  // A record from before the switch: nothing recorded, NAT as the manifest says (as every restore did before).
  assert.deepEqual(restoredReachOf({ appId: 'x', subdomain: 'x' }), {});
  assert.deepEqual(ends(installReach(manifest({ lanAccess: { reason: 'NAS' } }, true), { restoredReach: {} })), { record: {}, nat: true });
  assert.deepEqual(ends(installReach(manifest(), { restoredReach: {} })), { record: {}, nat: false });
  // A new record: its choices come back, the internet choice included (it used to be dropped).
  const record = restoredReachOf({ lanAccess: false, internet: true });
  assert.deepEqual(record, { lanAccess: false, internet: true });
  assert.deepEqual(ends(installReach(manifest(), { restoredReach: record })), { record, nat: true });
  assert.deepEqual(ends(installReach(manifest({}, true), { restoredReach: { lanAccess: true, internet: false } })), { record: { lanAccess: true, internet: false }, nat: true });
  assert.deepEqual(restoredReachOf({ lanAccess: 'true', internet: null }), {});
});

test('while the install runs the internet stays open; the home network is as recorded', () => {
  // Setup steps and first starts download through the install's NAT: no internet rejects until the install is done.
  const lanOnly = installReach(manifest({ lan: { reason: 'Finds speakers', discovery: [] } }), {});
  assert.deepEqual([lanOnly.installing, lanOnly.internetClosedAfterInstall], [{ lanAccess: true }, true]);
  const neither = installReach(manifest(), {});
  assert.deepEqual([neither.installing, neither.internetClosedAfterInstall], [{ lanAccess: false }, false]);
  const both = installReach(manifest({}, true), { lanAccess: true });
  assert.deepEqual([both.installing, both.internetClosedAfterInstall], [{ lanAccess: true }, false]);
  // A restore of a record from before the switch: the old policy throughout.
  const old = installReach(manifest(), { restoredReach: {} });
  assert.deepEqual([old.installing, old.internetClosedAfterInstall], [{}, false]);
});

test('default_access: owner makes "Only me" the default, for every installer, unless they choose', () => {
  assert.equal(installAccessMode(manifest({ defaultAccess: 'owner' }), {}), 'owner');
  // A CLI or Pointer install sends no choice: the manifest's default applies (the policy's owner is the box's owner).
  assert.equal(installAccessMode(manifest({ defaultAccess: 'owner' }), { accessMode: undefined }), 'owner');
  assert.equal(installAccessMode(manifest({ defaultAccess: 'owner' }), { accessMode: 'all_users' }), 'all_users');
  assert.equal(installAccessMode(manifest(), {}), 'all_users');
  assert.equal(installAccessMode(manifest(), { accessMode: 'owner' }), 'owner');
});

function deps(meta: Partial<InstallMetadata> | null, nat: boolean | null, fields: Partial<AppManifest> = {}) {
  const saved: InstallMetadata[] = [];
  const applied: Array<{ lanAccess?: boolean; internet?: boolean }> = [];
  let natNow = nat;
  const record = meta ? { appId: 'files', lifecycleState: 'active', containers: [{ name: 'main', containerName: 'app-files', type: 'oci' }], ...meta } as InstallMetadata : null;
  const call: LanAccessDeps = {
    readMetadata: async () => record ? structuredClone(record) : null,
    saveMetadata: async (value) => { saved.push(structuredClone(value)); if (record) Object.assign(record, value); },
    readManifest: async () => manifest(fields),
    readNat: async () => natNow,
    applyReach: async (value) => {
      applied.push({ lanAccess: value.lanAccess, internet: value.internet });
      natNow = Boolean(value.internet || value.lanAccess);
    },
  };
  return { call, saved, applied };
}

test('an old install shows the home network on while its bridge NATs, and says it is from before the switch', async () => {
  const { call } = deps({}, true);
  assert.deepEqual(await appLanAccessStatus('files', call), {
    appId: 'files', lanAccess: true, recorded: false, asks: false, reason: null, joined: false, internet: true, awayFromHome: false,
  });
  const isolated = deps({}, false);
  assert.equal((await appLanAccessStatus('files', isolated.call)).lanAccess, false);
});

test('turning it off records the old install\'s internet first, then rewrites the policy, with no restart', async () => {
  const { call, saved, applied } = deps({}, true, { lanAccess: { reason: 'Reads your NAS' } });
  const status = await changeAppLanAccess('files', { lanAccess: false }, call);
  assert.deepEqual(saved.map((meta) => [meta.lanAccess, meta.internet]), [[false, true]]);
  assert.deepEqual(applied, [{ lanAccess: false, internet: true }]);
  assert.deepEqual(status, { appId: 'files', lanAccess: false, recorded: true, asks: true, reason: 'Reads your NAS', joined: false, internet: true, awayFromHome: false });
  // And on again.
  const again = await changeAppLanAccess('files', { lanAccess: true }, call);
  assert.equal(again.lanAccess, true);
  assert.deepEqual(applied.at(-1), { lanAccess: true, internet: true });
});

test('the policy and NAT change in the order that never opens more than the choices allow', () => {
  const lib = source('src/lib/market/app-lan-access.ts');
  // NAT off before the policy (a home-network-off policy has no internet rejects); NAT on after it (a home-network-on
  // policy without the internet rejects it before NAT carries anything).
  assert.match(lib, /if \(nat === false\) await network\.setAppNetworkNAT\(meta\.appId, false\);\n\s+await network\.applyAppEgressAcl\(meta\.appId, containers, network\.appEgressOptionsOf\(meta\)\);\n\s+if \(nat === true\) await network\.setAppNetworkNAT\(meta\.appId, true\);/);
  assert.match(lib, /applyReach: applyRecordedReach,/);
});

test('turning it on for an app without the internet keeps the internet off', async () => {
  const { call, applied } = deps({ lanAccess: false, internet: false }, false);
  const status = await changeAppLanAccess('files', { lanAccess: true }, call);
  assert.deepEqual(applied, [{ lanAccess: true, internet: false }]);
  assert.equal(status.internet, false);
});

test('the switch refuses bad input, missing apps, installs in progress and apps on the home network', async () => {
  await assert.rejects(changeAppLanAccess('files', { lanAccess: 'off' }, deps({}, true).call), (error) => error instanceof LanAccessError && error.status === 400);
  await assert.rejects(changeAppLanAccess('files', { lanAccess: false }, deps(null, null).call), (error) => error instanceof LanAccessError && error.status === 404);
  await assert.rejects(changeAppLanAccess('files', { lanAccess: false }, deps({ lifecycleState: 'installing' }, true).call),
    (error) => error instanceof LanAccessError && error.status === 409);
  const joined = deps({ lan: { enabled: true, hwaddr: '10:66:6a:12:34:56' } }, true, { lan: { reason: 'Finds speakers', discovery: [] } });
  await assert.rejects(changeAppLanAccess('files', { lanAccess: false }, joined.call), (error) => error instanceof LanAccessError && error.code === 'joined');
  assert.deepEqual(joined.applied, []);
  const status = await appLanAccessStatus('files', joined.call);
  assert.equal(status.joined, true);
  assert.equal(status.lanAccess, true);
  assert.equal(status.reason, 'Finds speakers');
});

test('updates keep the record\'s choices; restores carry them; requests can\'t set the restored ones', async () => {
  // The updater publishes the record it read, and never touches lanAccess or internet.
  const updater = source('src/lib/market/updater.ts');
  assert.match(updater, /const installMeta = await readInstallMetadata\(appId\);/);
  assert.match(updater, /saveInstallMetadata\(installMeta\)/);
  assert.doesNotMatch(updater, /installMeta\.(lanAccess|internet)\b|delete installMeta\.(lanAccess|internet)/);
  // A restore hands the backed-up record's fields to the install (absent stays absent: restoredReachOf).
  assert.match(source('src/lib/backup/app-restore.ts'), /restoredReach: restoredReachOf\(backedUpInstallMeta\),/);
  assert.match(source('src/lib/market/install-jobs.ts'), /delete config\.restoredReach;/); // the install route's job
  // The install records them and keeps NAT for the internet or the home network.
  const engine = source('src/lib/market/engine.ts');
  assert.match(engine, /const reach = installReach\(manifest, config\);/);
  assert.match(engine, /\.\.\.reach\.record,\n\s+\.\.\.\(devicePlan\.usb\.length/);
  assert.match(engine, /if \(appBridgeName && !reach\.nat\) \{\n\s+await setAppNetworkNAT\(appId, false\);/);
  // The install-time policies leave the internet open; the record's policy is written once the install is done.
  assert.match(engine, /needsAI: usesManagedAI\(manifest, config\),\n\s+\.\.\.installReach\(manifest, config\)\.installing,\n\s+\}\);/);
  assert.match(engine, /await applyAppEgressAcl\(appId, containerNames, \{ \.\.\.egressNeeds, \.\.\.reach\.installing \}\);/);
  assert.match(engine, /if \(finalEgress && reach\.internetClosedAfterInstall\) \{\n\s+await applyAppEgressAcl\(appId, containerNames, finalEgress\);/);
  assert.match(engine, /mode: installAccessMode\(manifest, config\),/);
  // Every rebuild of the policy carries the record's choices.
  assert.match(source('src/lib/market/sign-in.ts'), /needsAI, \.\.\.appReachOf\(meta\) \}/);
  assert.match(source('src/lib/market/managed-ai.ts'), /needsAI: given !== null,\n\s+\.\.\.appReachOf\(meta\),/);
  const network = source('src/lib/incus/app-network.ts');
  assert.match(network, /const options = appEgressOptionsOf\(metadata\);/);
  assert.match(network, /await reconcileAppBridgeNat\(network, lease, appNatWanted\(metadata\)\);/);
});
