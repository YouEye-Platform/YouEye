import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// A consumer whose connection's DNS rule was just added is restarted once, when free.
class AppLifecycleBusyError extends Error {}

// `realm`: a global object shared by several loads, as two copies of the module in one process share globalThis.
function load(realm?: vm.Context) {
  const exports: Record<string, any> = {};
  const mocks: Record<string, any> = {
    '../incus/server': { incusRequest: async () => ({ type: 'error' }) },
    '../market/install-tracker': { describeErrorChainForLog: String },
    '../market/update-admission': { AppLifecycleBusyError, isAppHeld: () => false, outsideOperation: (work: () => unknown) => work() },
    '../market/update-executor-lock': { isAppUpdateExecutorLockBusy: (error: any) => error?.message === 'App update executor lock is busy' },
  };
  const source = ts.transpileModule(readFileSync('src/lib/bridges/dns-repair.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const context = realm ?? vm.createContext({ console: { log() {}, warn() {} }, setTimeout });
  vm.runInContext(`(function (exports, require) {\n${source}\n})`, context)(exports, (name: string) => mocks[name] ?? {});
  return exports;
}

function deps(overrides: { held?: number; pids?: Array<number | null>; failures?: Error[] } = {}) {
  const log: string[] = [];
  let held = overrides.held ?? 0;
  const pids = [...(overrides.pids ?? [])];
  const failures = [...(overrides.failures ?? [])];
  return {
    log,
    deps: {
      isHeld: () => held-- > 0,
      pid: async (container: string) => { log.push(`pid ${container}`); return pids.length ? pids.shift()! : 7; },
      restart: async (appId: string) => { log.push(`restart ${appId}`); const failure = failures.shift(); if (failure) throw failure; },
      sleep: async () => { log.push('sleep'); },
    },
  };
}

test('a running consumer is restarted once its lifecycle is free, whatever its DNS file says now', async () => {
  const { repairAppDns } = load();
  const d = deps({ held: 2, failures: [new AppLifecycleBusyError()] });
  assert.equal(await repairAppDns('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps), 'restarted');
  assert.deepEqual(d.log, ['pid app-nextcloud-main', 'sleep', 'sleep', 'pid app-nextcloud-main', 'restart nextcloud',
    'sleep', 'pid app-nextcloud-main', 'restart nextcloud']);
});

test('a stopped app, or one that restarted meanwhile, is left alone; another restart error is not retried', async () => {
  const { repairAppDns } = load();
  const stopped = deps({ pids: [null] });
  assert.equal(await repairAppDns('nextcloud', 'app-nextcloud-main', 'onlyoffice', stopped.deps), 'not-running');
  assert.ok(!stopped.log.some((line) => line.startsWith('restart')));
  const restarted = deps({ held: 1, pids: [7, 9] });
  assert.equal(await repairAppDns('nextcloud', 'app-nextcloud-main', 'onlyoffice', restarted.deps), 'restarted-meanwhile');
  assert.ok(!restarted.log.some((line) => line.startsWith('restart')));
  const stoppedMeanwhile = deps({ pids: [7, null] });
  assert.equal(await repairAppDns('nextcloud', 'app-nextcloud-main', 'onlyoffice', stoppedMeanwhile.deps), 'not-running');
  const failing = deps({ failures: [new Error('container failed to start')] });
  assert.equal(await repairAppDns('nextcloud', 'app-nextcloud-main', 'onlyoffice', failing.deps), 'failed');
  assert.deepEqual(failing.log, ['pid app-nextcloud-main', 'pid app-nextcloud-main', 'restart nextcloud']);
});

test('an app held for the whole window is not restarted', async () => {
  const { repairAppDns, DNS_REPAIR_TRIES } = load();
  const d = deps({ held: 1000 });
  assert.equal(await repairAppDns('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps), 'gave-up');
  assert.equal(d.log.filter((line) => line === 'sleep').length, DNS_REPAIR_TRIES - 1);
  assert.ok(!d.log.some((line) => line.startsWith('restart')));
});

test('one repair per app at a time', async () => {
  const { scheduleAppDnsRepair } = load();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const d = deps();
  d.deps.restart = async (appId: string) => { d.log.push(`restart ${appId}`); await gate; };
  scheduleAppDnsRepair('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps);
  scheduleAppDnsRepair('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  release();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(d.log.filter((line) => line.startsWith('restart')), ['restart nextcloud']);
  // Once done, a later pass may ask again.
  scheduleAppDnsRepair('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(d.log.filter((line) => line.startsWith('restart')).length, 2);
});

test('two copies of the module share one set: an app is restarted once whichever copy asks', async () => {
  const realm = vm.createContext({ console: { log() {}, warn() {} }, setTimeout });
  const first = load(realm);
  const second = load(realm);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const d = deps();
  d.deps.restart = async (appId: string) => { d.log.push(`restart ${appId}`); await gate; };
  first.scheduleAppDnsRepair('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps);
  second.scheduleAppDnsRepair('nextcloud', 'app-nextcloud-main', 'onlyoffice', d.deps);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  release();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(d.log.filter((line) => line.startsWith('restart')), ['restart nextcloud']);
});

test('a route restart restarts a running app once, says so in its history, and folds with a DNS repair under way', async () => {
  const { scheduleAppDnsRepair, scheduleAppRouteRestart } = load();
  const d = deps();
  const by: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  d.deps.restart = async (appId: string, who?: string) => { d.log.push(`restart ${appId}`); by.push(String(who)); await gate; };
  scheduleAppRouteRestart('changedetection', 'app-changedetection', 'mosquitto', d.deps);
  scheduleAppRouteRestart('changedetection', 'app-changedetection', 'mosquitto', d.deps);
  scheduleAppDnsRepair('changedetection', 'app-changedetection', 'mosquitto', d.deps);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  release();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(d.log.filter((line) => line.startsWith('restart')), ['restart changedetection'], 'one restart serves both');
  assert.deepEqual(by, ['youeye (route repair)']);
  // A stopped app is left alone.
  const stopped = deps({ pids: [null] });
  scheduleAppRouteRestart('chaptarr', 'app-chaptarr', 'qbittorrent', stopped.deps);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!stopped.log.some((line) => line.startsWith('restart')));
});
