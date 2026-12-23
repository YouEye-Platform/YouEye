import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

// The start gate lives beside the app reconcile queue (tests/app-reconciler.spec.ts covers the queue).
function fixture(options: { busy?: boolean; maintenance?: boolean; stopped?: boolean; running?: boolean; storage?: boolean; disabledAutostart?: boolean; fail?: boolean; startedMeanwhile?: boolean; places?: 'ok' | 'refused' | 'unreachable' } = {}) {
  let held = false;
  let reads = 0;
  const events: string[] = [];
  const code = ts.transpileModule(readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'src/lib/apps/app-reconciler.ts'), 'utf8'), {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText;
  const api: any = {};
  runInNewContext(code, {exports: api, encodeURIComponent, Error, console: {warn() {}}, require(id: string) {
    if (id.endsWith('update-admission')) return {async withContainerLifecycle(_name: string, work: () => Promise<unknown>, lifecycle: { automatic?: boolean }) {
      assert.equal(lifecycle.automatic, true, 'an automatic start announces no operation');
      if (options.busy) throw Error('App update executor lock is busy');
      held = true; events.push('lock');
      try { return await work(); } finally { held = false; events.push('unlock'); }
    }};
    if (id.endsWith('container-maintenance')) return {isContainerMaintenanceActive() {assert.ok(held); return !!options.maintenance;}};
    if (id.endsWith('metadata')) return {async listInstalledApps() {assert.ok(held); return [{appId:'searxng', containers:[{name:'redis',containerName:'app-searxng-redis',type:'oci'}], desiredState: options.stopped ? 'stopped' : 'running',
      ...(options.places ? {householdFolders: [{kind: 'movies'}], storageVolumes: []} : {})}];}};
    // Read only for an app with household folders.
    if (options.places && id === '../market/household-folders') return {async makeHouseholdPlaces() {
      assert.ok(held); events.push('places');
      if (options.places === 'refused') throw Object.assign(Error('movies in media/movies is a link, not a folder'), {name: 'HouseholdPlaceRefusedError'});
      if (options.places === 'unreachable') throw Error('Spine did not answer');
    }};
    if (id.endsWith('storage')) return {async inspectAppStorage() {assert.ok(held); return {available: options.storage !== false};}};
    if (id.endsWith('server')) return {async incusRequest(method: string) {
      assert.ok(held); events.push(method);
      // startedMeanwhile: the read after a refused start finds it Running (Incus's autostart got there first).
      const running = options.running || (options.startedMeanwhile && reads++ > 0);
      return method === 'GET' ? {metadata: {status: running ? 'Running' : 'Stopped', config: {'boot.autostart': options.disabledAutostart ? 'false' : 'true'}}} : {operation: '/1.0/operations/start'};
    }};
    // The shared start sends the start and waits for its terminal operation (then repairs the default route).
    if (id === '../incus/snapshot') return {async startContainer() {
      assert.ok(held); events.push('PUT'); await Promise.resolve(); assert.ok(held); events.push('terminal');
      if (options.startedMeanwhile) throw Error('Container app-x could not start: The instance is already running');
      if (options.fail) throw Error('operation failed');
    }};
    if (id === './container-order' || id === './container-readiness' || id === './intended-restarts') return {};
    throw Error(id);
  }});
  return {api, events};
}

test('watchdog holds shared lifecycle admission until terminal start operation', async () => {
  const f = fixture(); assert.equal(await f.api.startWatchdogContainer('app-searxng-redis'), true);
  assert.deepEqual(f.events, ['lock','GET','PUT','terminal','unlock']);
});
test('an app with household folders gets its places before the watchdog starts it; a link there fails the start', async () => {
  for (const places of ['ok', 'unreachable'] as const) {
    const f = fixture({places}); assert.equal(await f.api.startWatchdogContainer('app-searxng-redis'), true);
    assert.deepEqual(f.events, ['lock','GET','places','PUT','terminal','unlock']);
  }
  const f = fixture({places: 'refused'}); await assert.rejects(f.api.startWatchdogContainer('app-searxng-redis'), /is a link, not a folder/);
  assert.ok(!f.events.includes('PUT')); assert.equal(f.events.at(-1), 'unlock');
});
test('rename holding app admission prevents the watchdog from starting its stopped dependency', async () => {
  const f = fixture({busy:true}); await assert.rejects(f.api.startWatchdogContainer('app-searxng-redis'), /busy/); assert.deepEqual(f.events, []);
});
test('stale stopped observations cannot override current state, owner intent, maintenance or unavailable storage', async () => {
  for (const options of [{running:true}, {stopped:true}, {maintenance:true}, {storage:false}, {disabledAutostart:true}]) {
    const f = fixture(options); assert.equal(await f.api.startWatchdogContainer('app-searxng-redis'), false); assert.ok(!f.events.includes('PUT')); assert.equal(f.events.at(-1),'unlock');
  }
});
test('failed Incus operation propagates and releases admission without claiming a start', async () => {
  const f=fixture({fail:true}); await assert.rejects(f.api.startWatchdogContainer('app-searxng-redis'), /operation failed/); assert.equal(f.events.at(-1),'unlock');
});
test('a start refused because the container already runs (Incus autostart at boot) is no start and no failure', async () => {
  const f = fixture({startedMeanwhile: true});
  assert.equal(await f.api.startWatchdogContainer('app-searxng-redis'), false);
  assert.deepEqual(f.events, ['lock','GET','PUT','terminal','GET','unlock']);
  // Still Stopped after the refusal: the failure stands.
  const g = fixture({fail: true});
  await assert.rejects(g.api.startWatchdogContainer('app-searxng-redis'), /operation failed/);
  assert.deepEqual(g.events, ['lock','GET','PUT','terminal','GET','unlock']);
});

test('actual URL update re-reads app intent under admission and never restarts a now-stopped app', async () => {
  let held=false;
  const events:string[]=[];
  const current={appId:'searxng',containers:[{name:'redis',containerName:'app-searxng-redis',type:'oci'},{name:'main',containerName:'app-searxng-main',type:'oci'}],desiredState:'stopped',domain:'first.test',marker:'concurrent-change'};
  const root=process.env.CONTROL_PANEL_ROOT||process.cwd();
  const source=readFileSync(path.join(root,'src/lib/reconfigure/index.ts'),'utf8')+'\nexport { updateInstalledApp };';
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const api:any={};
  runInNewContext(code,{exports:api,console,process:{env:{}},require(id:string){
    if(id==='@/lib/market/update-admission')return {async withAppLifecycle(_id:string,work:()=>Promise<unknown>){held=true;events.push('lock');try{return await work();}finally{held=false;events.push('unlock');}}};
    if(id==='@/lib/market/metadata')return {async readInstallMetadata(){assert.ok(held);events.push('read');return {...current};},async saveInstallMetadata(meta:any){assert.ok(held);assert.equal(meta.marker,'concurrent-change');assert.equal(meta.domain,'next.test');events.push('save');}};
    if(id==='@/lib/incus/server')return {async execShell(){assert.ok(held);return {exitCode:1};},async incusRequest(method:string){assert.ok(held);assert.equal(method,'GET');return {metadata:{config:{}}};}};
    if(id==='@/lib/infrastructure/oci-deployer')return {async restartContainerAndWait(){assert.fail('owner-stopped app restarted');}};
    if(id==='@/lib/market/catalog')return {async fetchManifestFromSource(){return null;}};
    // The stopped app's containers lose their restart mark: they read the new environment at their next start.
    if(id==='@/lib/incus/snapshot')return {async containerState(){assert.ok(held);return 'Stopped';}};
    if(id==='@/lib/market/propagation')return {async clearEnvRestartPending(name:string){assert.ok(held);events.push(`unmark:${name}`);}};
    return {};
  }});
  await api.updateInstalledApp({...current,desiredState:'running',marker:'stale'},'first.test','next.test',()=>{});
  assert.deepEqual(events,['lock','read','unmark:app-searxng-redis','unmark:app-searxng-main','save','unlock']);
});

/**
 * health/monitor.ts's watchdog over a fake Incus listing (`youeye-caddy` alone; `autorestart` sets its key). Each
 * `tick(status, restartsByIncus)` runs one pass; Incus's own restarts are noted as its event stream would.
 */
function watchdogFixture(options: { autorestart: boolean }) {
  const code = ts.transpileModule(readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'src/lib/health/monitor.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const restarts = loadRestartRegistry();
  const starts: string[] = [];
  const issues: string[] = [];
  const notes: string[] = [];
  const lines: string[] = [];
  let status = 'Running';
  let clock = 1_000_000;
  const config: Record<string, string> = options.autorestart ? { 'boot.autorestart': 'true' } : {};
  const api: any = {};
  // Any other module does nothing (never a thenable: a dynamic import of it resolves).
  const noop = new Proxy({}, { get: (_t, key) => key === '__esModule' ? true : key === 'then' ? undefined : () => undefined });
  runInNewContext(code, {
    exports: api, Date: { now: () => clock }, Promise, Map, Set, setTimeout, clearTimeout,
    console: { log: (line: string) => lines.push(line), warn() {}, error: (line: string) => lines.push(line) },
    require(id: string) {
      if (id === '@/lib/incus/server') return { incusRequest: async () => ({ metadata: [{ name: 'youeye-caddy', status, config }] }) };
      if (id === '@/lib/incus/incus-restarts') return restarts;
      if (id === '@/lib/apps/app-reconciler') return {
        appReconciler: () => ({ retainContainers() {}, observeContainer() {} }), shouldSuppressAppRecovery: () => false,
        startWatchdogContainer: async (name: string) => { starts.push(name); status = 'Running'; return true; },
      };
      if (id === '@/lib/market/metadata') return { listReadableInstalledApps: async () => [] };
      if (id === '@/lib/maintenance/container-maintenance') return { isContainerMaintenanceActive: () => false, isContainerHeldByOperation: () => false };
      if (id === './issues') return {
        observeIssue: async (issue: { id: string }) => { issues.push(issue.id); }, resolveIssue: async () => {}, recordTimelineEvent: async () => {},
      };
      if (id === './notification-bridge') return { sendNotificationToUI: async (n: { title: string }) => { notes.push(n.title); } };
      return noop;
    },
  });
  return {
    starts, issues, notes, lines,
    /** Incus restarts it by itself (its event, no requestor). */
    crash() { restarts.noteIncusRestart('youeye-caddy', clock); },
    async tick(next: string, minutes = 1) { status = next; clock += minutes * 60_000; await api.runWatchdogPassNow(); },
  };
}

/** A fresh incus-restarts registry per fixture (the real module keeps one per process). */
function loadRestartRegistry() {
  const code = ts.transpileModule(readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'src/lib/incus/incus-restarts.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const api: any = {};
  runInNewContext(code, { exports: api, globalThis: {}, Symbol, Map, Date });
  return api;
}

test('a container Incus restarts itself: no watchdog start, each restart counted, the crash-loop issue at 3', async () => {
  const w = watchdogFixture({ autorestart: true });
  await w.tick('Running');
  w.crash();
  await w.tick('Running');
  assert.deepEqual(w.starts, [], 'Incus restarted it: the watchdog starts nothing');
  assert.deepEqual(w.notes, ['youeye-caddy was restarted automatically']);
  // A tick that finds it Stopped (between the exit and Incus's start) starts nothing either.
  await w.tick('Stopped');
  w.crash();
  await w.tick('Running');
  w.crash();
  await w.tick('Running');
  assert.deepEqual(w.starts, []);
  assert.deepEqual(w.issues, ['container.youeye-caddy.crash-loop']);
  assert.ok(w.lines.some(line => /restarted by Incus once/.test(line)));
  assert.ok(!w.lines.some(line => /starting|restarting/.test(line)), w.lines.join('\n'));
});

test('a container Incus gave up on (Stopped on two ticks) is started once', async () => {
  const w = watchdogFixture({ autorestart: true });
  await w.tick('Running');
  await w.tick('Stopped');
  assert.deepEqual(w.starts, []);
  await w.tick('Stopped');
  assert.deepEqual(w.starts, ['youeye-caddy']);
  await w.tick('Running');
  assert.deepEqual(w.starts, ['youeye-caddy']);
  // Seen Stopped at the very first pass (Incus never started it): started only at the second.
  const fresh = watchdogFixture({ autorestart: true });
  await fresh.tick('Stopped');
  assert.deepEqual(fresh.starts, []);
  await fresh.tick('Stopped');
  assert.deepEqual(fresh.starts, ['youeye-caddy']);
});

test('without the key the watchdog restarts as before: at once, and pauses after 3 in 5 minutes', async () => {
  const w = watchdogFixture({ autorestart: false });
  await w.tick('Running');
  await w.tick('Stopped');
  assert.deepEqual(w.starts, ['youeye-caddy']);
  // A restart noted for it (none should be) changes nothing: only a container with the key is Incus's.
  w.crash();
  await w.tick('Stopped');
  await w.tick('Stopped');
  assert.deepEqual(w.starts, ['youeye-caddy', 'youeye-caddy', 'youeye-caddy']);
  assert.deepEqual(w.issues, ['container.youeye-caddy.crash-loop']);
  await w.tick('Stopped');
  assert.equal(w.starts.length, 3, 'paused in the crash loop');
});
