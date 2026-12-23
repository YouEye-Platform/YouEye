/**
 * A server address change that stopped half-way settles by itself (lib/reconfigure/recovery.ts): the old name is put
 * back after a failure at the first stage (at start, on a back-off, or before a new change), and a change past it is
 * run again from the request it kept. The engine (lib/reconfigure/index.ts) runs here against an in-memory box:
 * settings, Caddy's configuration, YouEye AI's identity and the journal.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { changePointerIdentity, IdentityRecoveryIncompleteError } from '../src/lib/pointer/identity-rename';
import { dropRepeatedPolicySubjects, movePageFrameDomain } from '../src/lib/caddy/client';
import * as recovery from '../src/lib/reconfigure/recovery';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';
import { boxReadiness, recoveryProbes, type BoxProbes, type PartAnswer } from '../src/lib/health/box-ready';
import type { ReconfigureJournal } from '../src/lib/reconfigure/journal';
import type { CaddyConfig } from '../src/lib/caddy/types';
import type { RenameRecoveryDeps } from '../src/lib/reconfigure/recovery';

const require = createRequire(import.meta.url);
const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const engineCode = ts.transpileModule(readFileSync(path.join(root, 'src/lib/reconfigure/index.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const SUBDOMAINS = { identity: 'id', control: 'control', ui: 'ui' };
const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

/** Caddy's configuration with every name on `domain` (a route per part, one TLS policy). */
function caddyOn(domain: string): CaddyConfig {
  return {
    apps: {
      http: { servers: { srv0: { listen: [':443'], routes: [
        { match: [{ host: [`ui.${domain}`] }], handle: [] },
        { match: [{ host: [`id.${domain}`] }], handle: [] },
        { match: [{ host: [`control.${domain}`] }], handle: [] },
        { match: [{ host: [`notes.${domain}`] }], handle: [] },
      ] } } },
      tls: { automation: { policies: [
        { subjects: [domain, `*.${domain}`, `ui.${domain}`], issuers: [{ module: 'internal' }] },
        { on_demand: true, issuers: [{ module: 'internal' }] },
      ] } },
    },
  } as unknown as CaddyConfig;
}

interface Box {
  settings: { domain: string; subdomains: Record<string, string>; [key: string]: unknown };
  caddy: CaddyConfig;
  caddyDomain: string;
  identityRoute: string;
  pointerIssuer: string;
  pointerDown: boolean;
  /** Caddy's managed-route check fails once (a part that answers again a moment later). */
  routesFailOnce?: boolean;
  /** Called when a change waits for the box to finish starting. */
  waited?: number;
  waitedForNames?: boolean;
  journal: ReconfigureJournal | null;
  request: Record<string, unknown> | null;
  savedJournals: ReconfigureJournal[];
  scheduled: number[];
}

/** A box half-way through a change from a.test to b.test: its first stage moved everything it moves. */
function boxBetweenNames(stage: 'identity' | 'apps' = 'identity'): Box {
  return {
    settings: { domain: 'b.test', subdomains: { ...SUBDOMAINS }, site_name: 'Home' },
    caddy: caddyOn('b.test'),
    caddyDomain: 'b.test',
    identityRoute: 'id.b.test',
    pointerIssuer: 'https://id.b.test',
    pointerDown: false,
    journal: {
      oldDomain: 'a.test', oldSubdomains: { ...SUBDOMAINS }, newDomain: 'b.test', newSubdomains: { ...SUBDOMAINS },
      oldIdentityOrigin: 'https://id.a.test', phase: 'applying', processStartedAt: 1, stage,
    },
    request: null,
    savedJournals: [],
    scheduled: [],
  };
}

/** What a restore may change: compared between two runs. */
function snapshot(box: Box) {
  return clone({
    settings: box.settings, caddy: box.caddy, caddyDomain: box.caddyDomain, identityRoute: box.identityRoute,
    pointerIssuer: box.pointerIssuer, journal: box.journal,
  });
}

function hosts(config: CaddyConfig): string[] {
  return Object.values(config.apps?.http?.servers ?? {}).flatMap((server) =>
    (server.routes ?? []).flatMap((route) => (route.match ?? []).flatMap((match) => match.host ?? [])));
}

type Engine = {
  restartPlatformDatabase: () => Promise<void>;
  reconfigure: (req: Record<string, unknown>, onEvent: (event: { step: string; status: string }) => void) => Promise<unknown>;
  recoverInterruptedRename: () => Promise<recovery.RecoveryResult>;
  resumeUnfinishedRename: () => Promise<recovery.RecoveryResult>;
};

/** The probes a YouEye Name's change waits with (the box's parts and the Names service). */
const NAMES_PROBES = { names: async () => true };

/** The engine as one Control Panel process sees the box (a new call: a new process, the same disk). */
function engineFor(box: Box, extraModules: Record<string, unknown> = {}): Engine {
  const exports = {} as Engine;
  // The engine's globalThis (its change lock) is this context object.
  const context: Record<string, unknown> = {};
  const modules: Record<string, unknown> = {
    '@/lib/settings': { settingsService: {
      getRaw: async () => clone(box.settings),
      setRaw: async (patch: Record<string, unknown>) => { box.settings = { ...box.settings, ...clone(patch) }; },
    } },
    './journal': {
      processStartTime: 2,
      readReconfigureJournal: async () => clone(box.journal),
      saveReconfigureJournal: async (journal: ReconfigureJournal) => {
        box.journal = clone(journal);
        box.savedJournals.push(clone(journal));
      },
      clearReconfigureJournal: async () => { box.journal = null; box.request = null; },
      saveReconfigureRequest: async (request: Record<string, unknown>) => { box.request = clone(request); },
      readReconfigureRequest: async () => clone(box.request),
      clearReconfigureRequest: async () => { box.request = null; },
    },
    './recovery': {
      ...recovery,
      scheduleRenameRecovery: (ms = 60_000) => { box.scheduled.push(ms); },
      renameChangeRunning: () => Boolean(context.youeyeReconfigureRunning),
    },
    '@/lib/health/box-ready': {
      waitForBoxReady: async (options?: { probes?: unknown }) => {
        box.waited = (box.waited ?? 0) + 1;
        box.waitedForNames = options?.probes === NAMES_PROBES;
      },
      boxWaitingMessage: () => '',
      namesChangeProbes: NAMES_PROBES,
    },
    '@/lib/caddy/client': {
      getConfig: async () => clone(box.caddy),
      setConfig: async (config: CaddyConfig) => {
        // Caddy's own check: two policies naming one host are refused.
        const named = (config.apps?.tls?.automation?.policies ?? []).flatMap((policy) => policy.subjects ?? []);
        if (new Set(named).size !== named.length) throw new Error('Caddy API error: 500 - cannot apply more than one automation policy to host');
        box.caddy = clone(config);
      },
      setDomain: async (domain: string) => { box.caddyDomain = domain; },
      ensureIdentityRoute: async (host: string) => { box.identityRoute = host; },
      reconcileManagedRoutes: async () => {
        if (box.routesFailOnce) { box.routesFailOnce = false; throw new Error('Caddy route check failed'); }
      },
      movePageFrameDomain,
      dropRepeatedPolicySubjects,
    },
    '@/lib/identity/config': {
      identityConfigFromSettings: (raw: { domain: string; subdomains?: Record<string, string> }) =>
        ({ externalUrl: `https://${raw.subdomains?.identity || 'id'}.${raw.domain}` }),
    },
    '@/lib/identity/location': { IDENTITY_PORT: 9000, IDENTITY_CONTAINER: 'youeye-id', identityContainer: async () => 'youeye-id' },
    '@/lib/market/update-admission': { withAppLifecycle: async (_app: string, work: () => Promise<unknown>) => work() },
    '@/lib/pointer/identity-rename': { changePointerIdentity, IdentityRecoveryIncompleteError },
    '@/lib/pointer/identity-transition': {
      transitionPointerIdentity: async (change: { oldIssuer: string; newIssuer: string }, check: boolean) => {
        if (check) return box.pointerIssuer === change.newIssuer ? 'already-applied' : 'ready';
        box.pointerIssuer = change.newIssuer;
        return 'changed';
      },
    },
    '@/lib/infrastructure/deployer': {
      configurePointerForPlatform: async () => { if (box.pointerDown) throw new Error('YouEye AI did not answer'); },
    },
    '@/lib/acme/storage': { tlsStorage: { getCert: async () => null } },
    '@/lib/identity/store': { invalidatePublicOidcState: async () => undefined },
    '@/lib/market/metadata': { listInstalledApps: async () => [] },
    // The test's stop: the TLS step, the first one past the change's first stage.
    '@/lib/dns-providers/config': { getByoDnsProviderConfig: async () => { throw new Error('stopped at the TLS step'); } },
    'node:dns/promises': { default: { resolve4: async () => [] } },
    ...extraModules,
  };
  runInNewContext(engineCode, Object.assign(context, {
    exports, URL, Error, console,
    process: { env: { IDENTITY_URL: 'https://id.a.test', CONTROL_EXTERNAL_URL: 'https://control.a.test' } },
    require(id: string) {
      if (id in modules) return modules[id];
      if (id.startsWith('node:')) return require(id);
      return {};
    },
  }));
  return exports;
}

/** Fake timers and a clock for recovery.ts. */
function recoveryDeps(box: Box, overrides: Partial<RenameRecoveryDeps> = {}) {
  const timers: number[] = [];
  let now = 1_000_000;
  const deps: RenameRecoveryDeps = {
    read: async () => clone(box.journal),
    settings: async () => clone(box.settings),
    recover: () => engineFor(box).recoverInterruptedRename(),
    resume: async () => 'resumed',
    hasRequest: async () => Boolean(box.request),
    notReady: async () => ({ waiting: [], stopped: [] }),
    waitReady: async () => undefined,
    now: () => now,
    setTimer: (_run, ms) => { timers.push(ms); return timers.length; },
    clearTimer: () => undefined,
    ...overrides,
  };
  return { deps, timers, advance: (ms: number) => { now += ms; } };
}

test('(a) a failed recovery tries again on the back-off, and succeeds after a restart once YouEye AI answers', async () => {
  const box = boxBetweenNames();
  box.pointerDown = true;
  const first = recoveryDeps(box);
  recovery.resetRenameRecovery(first.deps);

  assert.equal(await recovery.startRenameRecovery(first.deps), 'none');
  let status = await recovery.renameRecoveryStatus(first.deps);
  assert.equal(status.pending, true);
  assert.equal(status.attempts, 1);
  assert.match(status.lastError ?? '', /YouEye AI did not answer/);
  assert.equal(status.nextAttemptAt, 1_000_000 + 60_000);
  // The journal stays for the next try; the settings already name the old address again.
  assert.equal(box.journal?.newDomain, 'b.test');

  // Each further failure waits longer: 1, 2, 5, then every 10 minutes.
  for (let i = 0; i < 4; i++) await recovery.attemptRenameRecovery(first.deps);
  assert.deepEqual(first.timers, [60_000, 120_000, 300_000, 600_000, 600_000]);

  // The Control Panel restarts (a new process, the same disk); YouEye AI answers now.
  box.pointerDown = false;
  const second = recoveryDeps(box);
  recovery.resetRenameRecovery(second.deps);
  assert.equal(await recovery.startRenameRecovery(second.deps), 'restored');
  assert.equal(box.journal, null);
  assert.equal(box.settings.domain, 'a.test');
  assert.equal(box.caddyDomain, 'a.test');
  assert.equal(box.identityRoute, 'id.a.test');
  assert.equal(box.pointerIssuer, 'https://id.a.test');
  assert.ok(hosts(box.caddy).every((host) => host.endsWith('.a.test')), hosts(box.caddy).join(' '));
  status = await recovery.renameRecoveryStatus(second.deps);
  assert.deepEqual([status.pending, status.unfinished, status.attempts], [false, false, 0]);
});

test('(b) a new name after a failed recovery: the old one is put back first, then the new change goes ahead', async () => {
  const box = boxBetweenNames();
  box.pointerDown = true;
  await assert.rejects(engineFor(box).recoverInterruptedRename(), /YouEye AI did not answer/);
  assert.ok(box.journal, 'the failed recovery keeps the journal');
  box.pointerDown = false;

  const events: string[] = [];
  await assert.rejects(
    engineFor(box).reconfigure({ domain: 'c.test', tls: 'selfsigned', resumable: true }, (event) => events.push(`${event.step}:${event.status}`)),
    /stopped at the TLS step/,
  );
  assert.ok(events.indexOf('restore:done') >= 0 && events.indexOf('restore:done') < events.indexOf('config:done'), events.join(' '));
  // The new change starts from the old name, not from the half-done one.
  const started = box.savedJournals.find((journal) => journal.newDomain === 'c.test');
  assert.ok(started);
  assert.deepEqual([started.oldDomain, started.oldIdentityOrigin, started.stage], ['a.test', 'https://id.a.test', 'identity']);
  // It got past its first stage: settings, Caddy and YouEye AI on c.test, the journal at stage apps with its request.
  assert.equal(box.journal?.stage, 'apps');
  assert.equal(box.settings.domain, 'c.test');
  assert.equal(box.pointerIssuer, 'https://id.c.test');
  assert.ok(hosts(box.caddy).every((host) => host.endsWith('.c.test')), hosts(box.caddy).join(' '));
  assert.deepEqual(box.request, { domain: 'c.test', tls: 'selfsigned' });
});

test('(c) a restore run twice (a stop before the journal was removed) changes nothing the second time', async () => {
  const box = boxBetweenNames();
  const journal = clone(box.journal);
  assert.equal(await engineFor(box).recoverInterruptedRename(), 'restored');
  const once = snapshot(box);
  assert.equal(once.settings.domain, 'a.test');
  assert.equal(once.settings.site_name, 'Home');

  box.journal = journal;
  assert.equal(await engineFor(box).recoverInterruptedRename(), 'restored');
  assert.deepEqual(snapshot(box), once);
});

test('a restore with a policy written back for the old name by a concurrent pass: no second policy for one host', async () => {
  const box = boxBetweenNames();
  // The start-up pass read the settings before the change and added the old name's subjects again.
  box.caddy.apps!.tls!.automation!.policies!.unshift({ subjects: ['ui.a.test'], issuers: [{ module: 'internal' }] } as never);
  assert.equal(await engineFor(box).recoverInterruptedRename(), 'restored');
  const subjects = box.caddy.apps!.tls!.automation!.policies!.flatMap((policy) => policy.subjects ?? []);
  assert.deepEqual(subjects.filter((subject) => subject === 'ui.a.test'), ['ui.a.test']);
});

test('dropRepeatedPolicySubjects keeps each name in its first policy and the catch-all policy', () => {
  const config = {
    apps: { tls: { automation: { policies: [
      { subjects: ['x.test', '*.x.test'], issuers: [] },
      { subjects: ['x.test'], issuers: [{ module: 'internal' }] },
      { subjects: ['ui.x.test', '*.x.test'] },
      { on_demand: true },
    ] } } },
  } as unknown as CaddyConfig;
  assert.equal(dropRepeatedPolicySubjects(config), 2);
  assert.deepEqual(config.apps!.tls!.automation!.policies!.map((policy) => policy.subjects ?? null),
    [['x.test', '*.x.test'], ['ui.x.test'], null]);
  assert.equal(dropRepeatedPolicySubjects(config), 0);
});

test('a change past its first stage runs again from its kept request, a few times by itself, then on the owner\'s Retry', async () => {
  const box = boxBetweenNames('apps');
  let resumed = 0;
  const { deps } = recoveryDeps(box, { resume: async () => { resumed += 1; return 'resumed'; } });
  recovery.resetRenameRecovery(deps);

  // Without its request (an earlier Control Panel started it) only the owner can finish it.
  assert.equal(await recovery.attemptRenameRecovery(deps), 'forward');
  assert.deepEqual(await recovery.renameRecoveryStatus(deps).then((s) => [s.pending, s.unfinished, s.resumable]), [false, true, false]);
  assert.equal(resumed, 0);

  box.request = { domain: 'b.test', tls: 'selfsigned' };
  assert.equal(await recovery.attemptRenameRecovery(deps), 'resumed');
  assert.equal(resumed, 1);

  box.journal!.resumes = recovery.MAX_RESUMES;
  assert.equal(await recovery.attemptRenameRecovery(deps), 'forward');
  assert.equal(resumed, 1);
  assert.equal(await recovery.attemptRenameRecovery(deps, { byOwner: true }), 'resumed');
  assert.equal(resumed, 2);

  // A restart already scheduled finishes it: nothing to do.
  box.journal!.phase = 'restart-scheduled';
  assert.equal(await recovery.startRenameRecovery(deps), 'forward');
  assert.equal(resumed, 2);
});

test('a new change while one is unfinished past its first stage: refused, and the box finishes the earlier one now', async () => {
  const box = boxBetweenNames('apps');
  box.request = { domain: 'b.test', tls: 'selfsigned' };
  const refusal = await engineFor(box).reconfigure({ domain: 'c.test' }, () => undefined).then(
    () => assert.fail('expected a refusal'), (error: unknown) => error as { code?: string; message: string });
  assert.equal(refusal.code, 'rename_unfinished');
  assert.match(refusal.message, /earlier change to b\.test did not finish, so the box is finishing it now/);
  assert.deepEqual(box.scheduled, [0]);
  assert.equal(box.settings.domain, 'b.test');

  box.request = null;
  box.scheduled = [];
  const without = await engineFor(box).reconfigure({ domain: 'c.test' }, () => undefined).then(
    () => assert.fail('expected a refusal'), (error: unknown) => error as { message: string });
  assert.match(without.message, /Run that same change again to finish it/);
  assert.deepEqual(box.scheduled, []);
});

test('a failure at the first stage whose own restore fails: 409 rename_restore_pending and a recovery in a minute', async () => {
  const box = boxBetweenNames();
  box.journal = null;
  box.settings.domain = 'a.test';
  box.caddy = caddyOn('a.test');
  box.caddyDomain = 'a.test';
  box.identityRoute = 'id.a.test';
  box.pointerIssuer = 'https://id.a.test';
  box.pointerDown = true; // YouEye AI stops during the apply: neither the change nor its restore can start it.
  const refusal = await engineFor(box).reconfigure({ domain: 'b.test', tls: 'selfsigned', resumable: true }, () => undefined).then(
    () => assert.fail('expected a refusal'), (error: unknown) => error as { code?: string; message: string });
  assert.equal(refusal.code, 'rename_restore_pending', refusal.message);
  assert.match(refusal.message, /The box keeps trying by itself/);
  assert.ok(box.scheduled.length > 0 && box.scheduled.every((ms) => ms === 60_000), box.scheduled.join(' '));
  assert.equal(box.journal?.stage, 'identity');
  assert.ok(recovery.journalRestorable(box.journal!, box.settings));

  // YouEye AI is back: the scheduled recovery puts a.test back.
  box.pointerDown = false;
  assert.equal(await engineFor(box).recoverInterruptedRename(), 'restored');
  assert.deepEqual([box.settings.domain, box.pointerIssuer, box.journal], ['a.test', 'https://id.a.test', null]);
});

test('the kept request is encrypted, 0600, beside the journal, and goes with it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reconfigure-request-'));
  process.env.YOUEYE_RECONFIGURE_JOURNAL = join(dir, 'server-url-change.json');
  process.env.YOUEYE_DEPLOY_SECRET_FILE = join(dir, '.deploy_secret');
  await writeFile(process.env.YOUEYE_DEPLOY_SECRET_FILE, 'this box');
  const journal = await import('../src/lib/reconfigure/journal');
  await journal.saveReconfigureRequest({ domain: 'b.test', tls: 'byo-bundle', byoBundle: { tls: { keyPem: 'SECRET-KEY' } } });
  const file = join(dir, 'server-url-change.request.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const stored = await readFile(file, 'utf8');
  assert.doesNotMatch(stored, /SECRET-KEY|b\.test/);
  assert.deepEqual(await journal.readReconfigureRequest(), { domain: 'b.test', tls: 'byo-bundle', byoBundle: { tls: { keyPem: 'SECRET-KEY' } } });
  // Another box's copy (a backup restored elsewhere) reads as none.
  await writeFile(process.env.YOUEYE_DEPLOY_SECRET_FILE, 'another box');
  assert.equal(await journal.readReconfigureRequest(), null);
  await writeFile(process.env.YOUEYE_DEPLOY_SECRET_FILE, 'this box');
  assert.ok(await journal.readReconfigureRequest());
  await journal.clearReconfigureJournal();
  assert.equal(await journal.readReconfigureRequest(), null);
  await writeFile(file, '{not json');
  assert.equal(await journal.readReconfigureRequest(), null);
  await writeFile(file, JSON.stringify({ schema: 'other', request: {} }));
  assert.equal(await journal.readReconfigureRequest(), null);
  assert.ok((await readFile(file, 'utf8')).length > 0);
});

test('YouEye ID\'s name changed with the address is put back with it', async () => {
  const box = boxBetweenNames();
  box.settings.identity = { provider: 'youeye-id', name: 'New ID' };
  box.journal!.oldIdentity = { provider: 'youeye-id', name: 'Home ID' };
  assert.equal(await engineFor(box).recoverInterruptedRename(), 'restored');
  assert.deepEqual(box.settings.identity, { provider: 'youeye-id', name: 'Home ID' });
});

test('a first-stage failure with no identity to move back is put back at once', async () => {
  const box = boxBetweenNames();
  Object.assign(box, { journal: null, caddy: caddyOn('a.test'), caddyDomain: 'a.test', identityRoute: 'id.a.test', pointerIssuer: 'https://id.a.test' });
  box.settings.domain = 'a.test';
  box.routesFailOnce = true;
  await assert.rejects(
    engineFor(box).reconfigure({ subdomains: { ...SUBDOMAINS, ui: 'home' }, tls: 'selfsigned', resumable: true }, () => undefined),
    /Caddy route check failed/,
  );
  assert.deepEqual([box.journal, box.settings.subdomains.ui], [null, 'ui']);
  assert.ok(hosts(box.caddy).includes('ui.a.test'), hosts(box.caddy).join(' '));
  assert.deepEqual(box.scheduled, []);
});

test('a change that moves no address does not wait for the box', async () => {
  const box = boxBetweenNames();
  Object.assign(box, { journal: null });
  box.settings.domain = 'a.test';
  await engineFor(box).reconfigure({ identity_name: 'Home ID' }, () => undefined).catch(() => undefined);
  assert.equal(box.waited ?? 0, 0);
  await engineFor(box).reconfigure({ domain: 'c.test', tls: 'selfsigned' }, () => undefined).catch(() => undefined);
  assert.equal(box.waited, 1);
  assert.equal(box.waitedForNames, false);
});

test('a YouEye Name waits for the Names service too (its certificate step calls it past the first stage)', async () => {
  const box = boxBetweenNames();
  Object.assign(box, { journal: null });
  box.settings.domain = 'a.test';
  await engineFor(box).reconfigure({ tls: 'names-bundle', namesBundle: {} }, () => undefined).catch(() => undefined);
  assert.equal(box.waited, 1);
  assert.equal(box.waitedForNames, true);
});

test('a resumed change is counted under the change lock; past the limit only Retry runs it, and the banner says so', async () => {
  const box = boxBetweenNames('apps');
  box.request = { domain: 'b.test', tls: 'selfsigned' };
  await assert.rejects(engineFor(box).resumeUnfinishedRename(), /stopped at the TLS step/);
  assert.equal(box.journal?.resumes, 1);
  // A failed run is tried again on the back-off.
  assert.deepEqual(box.scheduled, [60_000]);

  box.journal!.resumes = recovery.MAX_RESUMES;
  const { deps } = recoveryDeps(box, { resume: () => engineFor(box).resumeUnfinishedRename() });
  recovery.resetRenameRecovery(deps);
  assert.equal(await recovery.attemptRenameRecovery(deps), 'forward');
  const status = await recovery.renameRecoveryStatus(deps);
  assert.deepEqual([status.unfinished, status.resumable, status.exhausted], [true, false, true]);
  const refusal = await engineFor(box).reconfigure({ domain: 'c.test' }, () => undefined).then(
    () => assert.fail('expected a refusal'), (error: unknown) => error as { message: string });
  assert.match(refusal.message, /stopped trying by itself\. Use Retry/);
});

test('a kept request that no longer reads is dropped: the owner runs the change again', async () => {
  const box = boxBetweenNames('apps');
  box.request = { domain: 'b.test', tls: 'names-bundle', namesBundle: { broken: true } };
  assert.equal(await engineFor(box).resumeUnfinishedRename(), 'forward');
  assert.equal(box.request, null);
  assert.equal(box.journal?.resumes, undefined);
});

test('while a change is running its journal is no leftover: no attempt, no banner', async () => {
  const box = boxBetweenNames();
  let recovered = 0;
  const { deps } = recoveryDeps(box, { recover: async () => { recovered += 1; return 'restored'; } });
  recovery.resetRenameRecovery(deps);
  const lock = globalThis as typeof globalThis & { youeyeReconfigureRunning?: boolean };
  lock.youeyeReconfigureRunning = true;
  try {
    assert.equal(await recovery.attemptRenameRecovery(deps, { byOwner: true }), 'none');
    assert.equal(recovered, 0);
    const status = await recovery.renameRecoveryStatus(deps);
    assert.deepEqual([status.changeRunning, status.pending, status.unfinished, status.lastError], [true, false, false, undefined]);
  } finally {
    lock.youeyeReconfigureRunning = false;
  }
  assert.equal(await recovery.attemptRenameRecovery(deps), 'restored');
});

test('a restart that did not take is looked at again once its journal reads as unfinished', async () => {
  const box = boxBetweenNames('apps');
  box.journal!.phase = 'restart-scheduled';
  box.journal!.scheduledAt = 1_000_000 - 10_000;
  const { deps, timers } = recoveryDeps(box);
  recovery.resetRenameRecovery(deps);
  assert.equal(await recovery.startRenameRecovery(deps), 'forward');
  assert.deepEqual(timers, [21_000]);
});

/** A box whose parts all answer, but Pi-hole as given (an admin stopped it, or an update's recovery left it stopped). */
function piholeProbes(pihole: () => PartAnswer): BoxProbes {
  const up = async () => true;
  return { pointer: up, identity: up, caddy: up, pihole: async () => pihole(), control: up };
}

test('Pi-hole stopped: a change left between two names is still put back (a restore does not use Pi-hole)', async () => {
  const box = boxBetweenNames();
  const probes = piholeProbes(() => 'stopped');
  const { deps } = recoveryDeps(box, { notReady: (kind) => boxReadiness(recoveryProbes(kind, probes)) });
  recovery.resetRenameRecovery(deps);
  assert.equal(await recovery.attemptRenameRecovery(deps), 'restored');
  assert.equal(box.journal, null);
  assert.equal(box.settings.domain, 'a.test');
  assert.equal(box.pointerIssuer, 'https://id.a.test');
});

test('Pi-hole stopped: a change past its first stage waits for it, says so, and goes on once it is started', async () => {
  const box = boxBetweenNames('apps');
  box.request = { domain: 'b.test', tls: 'selfsigned' };
  let pihole: PartAnswer = 'stopped';
  let resumed = 0;
  const probes = piholeProbes(() => pihole);
  const { deps, timers } = recoveryDeps(box, {
    notReady: (kind) => boxReadiness(recoveryProbes(kind, probes)),
    resume: async () => { resumed += 1; return 'resumed'; },
  });
  recovery.resetRenameRecovery(deps);
  assert.equal(await recovery.attemptRenameRecovery(deps), 'none');
  assert.equal(resumed, 0, 'not run while Pi-hole is stopped');
  let status = await recovery.renameRecoveryStatus(deps);
  assert.deepEqual(status.stoppedParts, ['pihole']);
  assert.match(status.lastError ?? '', /network shield is stopped/);
  assert.deepEqual(timers, [60_000]);
  // A run not started is not counted against the box's own runs.
  assert.equal(box.journal?.resumes, undefined);

  pihole = true;
  assert.equal(await recovery.attemptRenameRecovery(deps), 'resumed');
  assert.equal(resumed, 1);
  status = await recovery.renameRecoveryStatus(deps);
  assert.equal(status.stoppedParts, undefined);
});

test('the same change run again by a person replaces the kept request; the box\'s own run keeps it; a copy leaves it', async () => {
  const box = boxBetweenNames('apps');
  // The first run's request (an expired bundle, say): the box's runs of it keep failing.
  box.request = { domain: 'b.test', tls: 'selfsigned', site_name: 'First' };
  box.journal!.resumes = recovery.MAX_RESUMES;
  await assert.rejects(
    engineFor(box).reconfigure({ domain: 'b.test', tls: 'selfsigned', site_name: 'Fresh', resumable: true }, () => undefined),
    /stopped at the TLS step/,
  );
  assert.deepEqual(box.request, { domain: 'b.test', tls: 'selfsigned', site_name: 'Fresh' });
  assert.equal(box.journal?.stage, 'apps');
  // The newest request gets the box's own runs afresh.
  assert.equal(box.journal?.resumes, 0);

  // The box runs it again from the newest request, and keeps it.
  await assert.rejects(engineFor(box).resumeUnfinishedRename(), /stopped at the TLS step/);
  assert.deepEqual(box.request, { domain: 'b.test', tls: 'selfsigned', site_name: 'Fresh' });
  assert.equal(box.journal?.resumes, 1);

  // A copy's run of the same name (it keeps no request of its own) leaves the earlier change's request as it is.
  await assert.rejects(engineFor(box).reconfigure({ domain: 'b.test', tls: 'selfsigned' }, () => undefined), /stopped at the TLS step/);
  assert.deepEqual(box.request, { domain: 'b.test', tls: 'selfsigned', site_name: 'Fresh' });
});

test('a resumed change restarts PostgreSQL only while no night rebuild or backup dump holds it', async () => {
  const order: string[] = [];
  const engine = engineFor(boxBetweenNames('apps'), {
    '@/lib/infrastructure/system-container-lock': systemContainerLock,
    '@/lib/infrastructure/oci-deployer': {
      restartContainerAndWait: async (name: string) => {
        order.push(`restart ${name} (held: ${systemContainerLock.systemContainerBusy(name)})`);
      },
    },
    '@/lib/market/update-admission': {
      withAppLifecycle: async (_app: string, work: () => Promise<unknown>) => work(),
      withContainerLifecycle: async (name: string, work: () => Promise<unknown>) => {
        order.push(`lifecycle ${name}`);
        return work();
      },
    },
  });
  // The night's rebuild of PostgreSQL holds it (system-updater.ts).
  let finish!: () => void;
  const rebuild = systemContainerLock.withSystemContainerLock('youeye-postgres', async () => {
    order.push('rebuild');
    await new Promise<void>((done) => { finish = done; });
    order.push('rebuilt');
  });
  await new Promise((resolve) => setImmediate(resolve));
  const restart = engine.restartPlatformDatabase();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(order, ['rebuild', 'lifecycle youeye-postgres'], 'the restart waits for the rebuild');
  finish();
  await rebuild;
  await restart;
  assert.deepEqual(order, ['rebuild', 'lifecycle youeye-postgres', 'rebuilt', 'restart youeye-postgres (held: true)']);
  assert.equal(systemContainerLock.systemContainerBusy('youeye-postgres'), false, 'let go after the restart');
});

test('an app a new change cannot render refuses it before anything moves, naming the app; a change past its first stage is not checked and goes on', async () => {
  // An app with a chosen sign-in whose installed manifest cannot be read (the frozen copy is missing here).
  const apps = { '@/lib/market/metadata': { listInstalledApps: async () => [{ appId: 'demo', subdomain: 'demo', domain: 'a.test',
    containers: [], credentials: [{ id: 'signin', username: 'owner', password: 'password', choose: { password: true, change: 'restart' } }] }] } };
  const box = boxBetweenNames();
  Object.assign(box, { journal: null, caddy: caddyOn('a.test'), caddyDomain: 'a.test', identityRoute: 'id.a.test', pointerIssuer: 'https://id.a.test' });
  box.settings.domain = 'a.test';
  const before = snapshot(box);
  const events: string[] = [];
  const refusal = await engineFor(box, apps).reconfigure({ domain: 'c.test', tls: 'selfsigned', resumable: true },
    (event) => events.push(`${event.step}:${event.status}`)).then(() => assert.fail('the change went ahead'), (error: Error & { code?: string }) => error);
  assert.equal(refusal.code, 'rename_apps_refused');
  assert.equal(refusal.message, 'The address change did not start. '
    + "An app cannot follow the new address: demo: demo's installed manifest could not be read, and its chosen sign-in needs it.");
  assert.ok(events.includes('app_demo:error'), events.join(' '));
  // The apps step ends with the refusal: Settings shows no step still running beside "the change did not start".
  assert.equal(events.filter(event => event.startsWith('apps:')).at(-1), 'apps:error', events.join(' '));
  assert.deepEqual(snapshot(box), before, 'nothing moved');
  assert.deepEqual([box.savedJournals, box.request, box.scheduled], [[], null, []]);

  // Half-way through a change (past its first stage): the check does not stop it. It goes on to DNS and the
  // certificate (this harness stops every change at its TLS step); the app fails later, in the apps step, as on any
  // run, and the change stays for the box to run again.
  const half = boxBetweenNames('apps');
  const steps: string[] = [];
  const resumed = await engineFor(half, apps).reconfigure({ domain: 'b.test', tls: 'selfsigned' }, (event) => steps.push(`${event.step}:${event.status}`))
    .then(() => assert.fail('the change finished'), (error: Error & { code?: string }) => error);
  assert.notEqual(resumed.code, 'rename_apps_refused');
  assert.match(resumed.message, /stopped at the TLS step/);
  for (const step of ['apps:done', 'dns:running']) assert.ok(steps.includes(step), `${step} in ${steps.join(' ')}`);
  assert.ok(!steps.includes('app_demo:error'), 'not checked again before it goes on');
  assert.equal(half.journal?.stage, 'apps', 'the change is kept');
  assert.equal(half.scheduled.length, 1, 'the box runs it again on its back-off');
});

test('a new address change while a Control Panel restart is owed is refused before anything moves, and goes once it is made', async () => {
  // `youeye domain set A`, an app install at once (Spine holds the restart A asked for until the install ends), then
  // B: the held restart would stop B part-way. B is refused up front, with a code Settings and the CLI read.
  const restart = { waiting: true, restarting: false };
  const spine = { '@/lib/spine/client': { spineClient: { controlRestartStatus: async () => ({ ...restart }) } } };
  const box = boxBetweenNames();
  Object.assign(box, { journal: null, caddy: caddyOn('a.test'), caddyDomain: 'a.test', identityRoute: 'id.a.test', pointerIssuer: 'https://id.a.test' });
  box.settings.domain = 'a.test';
  const before = snapshot(box);
  const attempt = () => engineFor(box, spine).reconfigure({ domain: 'c.test', tls: 'selfsigned', resumable: true }, () => undefined)
    .then(() => assert.fail('the change finished'), (error: Error & { code?: string }) => error);
  for (const state of [{ waiting: true, restarting: false }, { waiting: false, restarting: true }]) {
    Object.assign(restart, state);
    const refusal = await attempt();
    assert.equal(refusal.code, 'restart_owed', JSON.stringify(state));
    assert.equal(refusal.message, 'YouEye is finishing the last change; try again in a minute.');
    const engine = engineFor(box, spine) as Engine & { reconfigureErrorEvent: (error: unknown) => Record<string, unknown> };
    assert.deepEqual({ ...engine.reconfigureErrorEvent(refusal) }, { error: refusal.message, code: 'restart_owed', httpStatus: 409 });
    assert.deepEqual(snapshot(box), before, 'nothing moved');
    assert.deepEqual([box.savedJournals, box.request, box.scheduled, box.waited ?? 0], [[], null, [], 0]);
  }
  // A change that moves no address (YouEye ID's name alone) restarts nothing: it runs as it does with no restart owed.
  const nameChange = () => engineFor(box, spine).reconfigure({ identity_name: 'Home ID' }, () => undefined)
    .then(() => 'finished', (error: Error) => error.message);
  const namedWhileOwed = await nameChange();
  Object.assign(restart, { waiting: false, restarting: false });
  assert.equal(namedWhileOwed, await nameChange());
  // The restart is made: the change goes ahead (this harness stops every change at its TLS step).
  const went = await attempt();
  assert.match(went.message, /stopped at the TLS step/);
  // A restart asked for while the change waited for the box to finish starting refuses it after the wait.
  const late = boxBetweenNames();
  Object.assign(late, { journal: null });
  late.settings.domain = 'a.test';
  const lateBefore = snapshot(late);
  const waitThenOwe = {
    ...spine,
    '@/lib/health/box-ready': {
      waitForBoxReady: async (options: { onWaiting?: (parts: string[]) => void }) => {
        options.onWaiting?.(['identity']);
        Object.assign(restart, { waiting: true });
      },
      boxWaitingMessage: () => 'waiting for YouEye ID',
      namesChangeProbes: [],
    },
  };
  const afterWait = await engineFor(late, waitThenOwe).reconfigure({ domain: 'c.test', tls: 'selfsigned' }, () => undefined)
    .then(() => assert.fail('the change finished'), (error: Error & { code?: string }) => error);
  assert.equal(afterWait.code, 'restart_owed');
  assert.deepEqual(snapshot(late), lateBefore, 'nothing moved');
  assert.deepEqual([late.savedJournals, late.request], [[], null]);
  // A Spine that does not answer refuses nothing here.
  const silent = boxBetweenNames();
  Object.assign(silent, { journal: null });
  silent.settings.domain = 'a.test';
  const unanswered = await engineFor(silent, { '@/lib/spine/client': { spineClient: { controlRestartStatus: async () => { throw new Error('no answer'); } } } })
    .reconfigure({ domain: 'c.test', tls: 'selfsigned' }, () => undefined).then(() => null, (error: Error) => error);
  assert.match(unanswered!.message, /stopped at the TLS step/);
});
