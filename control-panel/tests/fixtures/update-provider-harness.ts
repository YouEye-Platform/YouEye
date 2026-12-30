import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { join } from 'node:path';
import ts from 'typescript';
import * as updateStages from '../../src/lib/market/update-stages';
import * as unanswered from '../../src/lib/incus/unanswered';
import * as householdLines from '../../src/lib/market/household-lines';
import * as environmentBase from '../../src/lib/bridges/environment-base';
import * as aiJobs from '../../src/lib/market/ai-jobs';
import * as deployError from '../../src/lib/infrastructure/deploy-error';

const SRC = join(import.meta.dirname, '../../src');

const SERVER_NAMES = ['./server', '../incus/server', '@/lib/incus/server', '../../incus/server', '../../lib/incus/server'];

/** lib/incus/operations.ts as `file` requires it (never operations.ts itself). */
const isOperations = (file: string, name: string) => !file.endsWith('incus/operations.ts')
  && (/(^|\/)incus\/operations$/.test(name) || (name === './operations' && file.startsWith('lib/incus/')));

/**
 * The one Incus operation wait (`waitForIncusOperation`) is the real one, over the spec's own fake Incus (the first
 * server module its `require` gives): a sync answer is done, an error answer throws, an async one is followed on the
 * fake. What the spec gives for the module itself wins.
 */
function operationsFor(require: (name: string) => unknown, name: string): unknown {
  const attempt = (candidate: string) => { try { return require(candidate) as Record<string, unknown> | undefined; } catch { return undefined; } };
  const given = attempt(name);
  if (given && typeof given.waitForIncusOperation === 'function') return given;
  const server = SERVER_NAMES.map(attempt).find((module) => typeof module?.incusRequest === 'function')
    ?? { incusRequest: async (method: string, url: string) => { throw new Error(`fake Incus: no server module for ${method} ${url}`); } };
  return { ...realOperations(server as { incusRequest: (...args: any[]) => Promise<any> }), ...given };
}

/**
 * A `require` for loaders of their own: the operations module is the real one over the fake Incus `require` gives
 * (unless it gives one with the wait), everything else as `require` says.
 */
export function withRealOperations<R extends (name: string) => unknown>(require: R): R {
  return ((name: string) => name.endsWith('/deploy-error') ? deployError : name === './operations' || /(^|\/)incus\/operations$/.test(name)
    ? operationsFor(require, name) : require(name)) as R;
}

/** lib/incus/operations.ts over a spec's fake Incus (`incusRequest`), for loaders of their own. */
export function realOperations(server: { incusRequest: (...args: any[]) => Promise<any> }): Record<string, any> {
  return loadSource('lib/incus/operations.ts', (wanted) => {
    if (wanted === './server') return server;
    throw new Error(`unexpected require ${wanted}`);
  });
}

/** Transpile one source file and run it with the given `require`. */
export function loadSource(file: string, require: (name: string) => unknown, globals: Record<string, unknown> = {}): any {
  const output = ts.transpileModule(readFileSync(join(SRC, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: any = {};
  // The update stages' names and texts, and the household folder lines, are plain data, and what an unanswered Incus
  // request looks like, an app's own values under its connections', what an app was given of YouEye AI and the parts of
  // a deployment are pure: every loaded module gets the real ones.
  const resolve = (name: string) => /(^|\/)update-stages$/.test(name) ? updateStages
    : /(^|\/)household-lines$/.test(name) ? householdLines
    : /(^|\/)incus\/unanswered$/.test(name) ? unanswered
    : /(^|\/)environment-base$/.test(name) ? environmentBase
    : /(^|\/)ai-jobs$/.test(name) ? aiJobs
    : name.endsWith('/deploy-error') ? deployError
    : isOperations(file, name) ? operationsFor(require, name) : require(name);
  new Function('require', 'exports', ...Object.keys(globals), output)(resolve, exports, ...Object.values(globals));
  return exports;
}

export const containerOrder = () => loadSource('lib/apps/container-order.ts', () => ({}));

type FakeInstance = {
  name: string; status: 'Running' | 'Stopped' | 'Frozen'; config: Record<string, string>; profiles: string[];
  devices: Record<string, Record<string, string>>; expanded_devices: Record<string, Record<string, string>>;
  /** A stop Incus is still finishing (`settles`): its state cannot be read from `unreadableAt`, until `at`. */
  settling?: { unreadableAt: number; at: number };
};
type FakeVolume = { name: string; description: string; config: Record<string, string>; content_type: string;
  used_by: string[]; data: string; snapshots: Map<string, { description: string; data: string }>; usage?: number };

/**
 * A small Incus: instances with a state, custom volumes with snapshots. A clean stop of a container in `stuck` times
 * out (the container stays Running, and the whole timeout passes on `clock`); a clean stop of a container in
 * `refused` is rejected at once. A forced stop always works. `log` records every state change and effect.
 *
 * An OCI app (`addInstance(…, { config: ociApp(…) })`) is stopped from inside first (`letAppFinish`): its stop script
 * is logged as `app-stop:<name>:<signal>:<seconds>`, and `appStops` says what its app does: `exits` (the default:
 * the container stops with it), `orphans` (it exits, other processes keep the container running), `hangs` (still
 * running when the time is up), `no-shell`, or `settles` (as seen live: Incus reads the container Stopped at once,
 * cannot read it from 150 ms on, and sends `instance-shutdown` at 1.8 s, when it has finished the stop). The fake
 * lifecycle event stream (`events`) delivers due events as the fake clock passes them; `eventsDown` keeps it shut. `imageMetadata` holds the Incus metadata of images by fingerprint;
 * `metadataReads` lists each read of it.
 */
export function fakeIncus() {
  const instances = new Map<string, FakeInstance>();
  const appStops = new Map<string, 'exits' | 'orphans' | 'hangs' | 'no-shell' | 'settles'>();
  const imageMetadata = new Map<string, Buffer>();
  const metadataReads: string[] = [];
  /** Incus's lifecycle event stream: subscribers, and events due at a time of the fake clock. */
  const events = {
    down: false,
    subscribers: new Set<(event: { action: string; source: string }) => void>(),
    due: [] as Array<{ at: number; action: string; source: string }>,
    opened: 0,
    tick() {
      for (const event of events.due.filter(e => e.at <= clock.t)) {
        events.due.splice(events.due.indexOf(event), 1);
        for (const subscriber of events.subscribers) subscriber({ action: event.action, source: event.source });
      }
    },
  };
  /** What snapshot.ts warned (loadSnapshot). */
  const warnings: string[] = [];
  const volumes = new Map<string, FakeVolume>();
  const stuck = new Set<string>();
  /**
   * A clean stop that runs out and goes on: seconds after its timeout until the container is down. `inIncus`: Incus's
   * operation lasts as long (a start meanwhile is refused); otherwise only the app is still on its way down.
   */
  const slowStops = new Map<string, { seconds: number; inIncus: boolean }>();
  const goingDown = new Map<string, { at: number; inIncus: boolean }>();
  /**
   * As Incus does (driver_lxc.go Shutdown, operationlock.go): a clean stop that ran out keeps its hold on the instance
   * until the container is really down, long after its operation failed. Every change to the instance is refused then.
   */
  const heldByStop = new Set<string>();
  const settleStops = () => {
    for (const [name, { at }] of goingDown) {
      if (clock.t < at) continue;
      goingDown.delete(name);
      const instance = instances.get(name);
      if (instance) instance.status = 'Stopped';
      heldByStop.delete(name);
    }
  };
  const refused = new Set<string>();
  const trackDevices = new Set<string>();
  /**
   * Set to refuse an instance PUT (true: Incus answers with an error), or to answer one as Incus does while another
   * operation holds the instance (`busy`: the operation fails, nothing changes).
   */
  const faults: { put?: (name: string, body: any) => boolean; busy?: (name: string, body: any) => boolean } = {};
  /** The time snapshot.ts sees (loadSnapshot): its waits move it, and so does a stop that times out. */
  const clock = { t: 0 };
  const log: string[] = [];
  let macs = 0;
  const notFound = { type: 'error', error_code: 404, status_code: 404 };
  const ok = (metadata?: unknown) => ({ type: 'sync', status_code: 200, metadata });
  function addInstance(name: string, status: FakeInstance['status'], extra: Partial<FakeInstance> = {}) {
    const devices = extra.devices ?? { eth0: { type: 'nic', network: 'yeapp1' }, root: { type: 'disk', path: '/', pool: 'default' } };
    instances.set(name, { name, status, profiles: ['default'], devices, expanded_devices: structuredClone(devices),
      ...extra, config: { 'volatile.uuid': `uuid-${name}`, 'volatile.base_image': `image-${name}`, 'image.id': `image-${name}`,
        'volatile.eth0.hwaddr': `10:66:6a:00:00:${String(++macs).padStart(2, '0')}`, ...extra.config } });
  }
  function addVolume(name: string, users: string[], data: string, appId = 'fixture') {
    volumes.set(name, { name, description: '', content_type: 'filesystem', data, snapshots: new Map(),
      config: { 'user.youeye.kind': 'app', 'user.youeye.app_id': appId },
      used_by: users.map(user => `/1.0/instances/${user}`) });
  }
  async function incusRequest(method: string, url: string, body?: any): Promise<any> {
    const parts = url.split('?')[0].split('/').slice(2).map(decodeURIComponent);
    settleStops();
    if (parts[0] === 'operations' && !parts[1] && method === 'GET') {
      return ok({ running: [...goingDown].filter(([, stop]) => stop.inIncus).map(([name]) => ({ id: `stop-${name}`, status_code: 103,
        description: 'Stopping instance', resources: { instances: [`/1.0/instances/${name}`] } })) });
    }
    // The store holds every image an update downloaded (a rebuild asks for its fingerprint first).
    if (parts[0] === 'images' && parts[1] && method === 'GET') return ok({ fingerprint: parts[1] });
    if (parts[0] === 'instances') {
      const instance = instances.get(parts[1]);
      if (parts[2] === 'state') {
        if (!instance) return notFound;
        if (method === 'GET') {
          const settling = instance.settling;
          if (settling && clock.t >= settling.at) delete instance.settling;
          else if (settling && clock.t >= settling.unreadableAt) return { type: 'error', error_code: 500, status_code: 500, error: 'Invalid PID -1' };
          return ok({ status: instance.status });
        }
        if (goingDown.get(instance.name)?.inIncus) {
          return { type: 'error', error_code: 500, status_code: 500, error: 'Instance is busy running a "stop" operation' };
        }
        if (body.action === 'start') { log.push(`start:${instance.name}`); instance.status = 'Running'; }
        else if (body.force) { log.push(`kill:${instance.name}`); instance.status = 'Stopped'; heldByStop.delete(instance.name); }
        else {
          log.push(`stop:${instance.name}:${body.timeout}`);
          if (refused.has(instance.name)) return { type: 'error', error_code: 500, status_code: 500, error: 'Instance is busy running a "stop" operation' };
          const slow = slowStops.get(instance.name);
          if (slow) {
            clock.t += body.timeout * 1000;
            slowStops.delete(instance.name);
            goingDown.set(instance.name, { at: clock.t + slow.seconds * 1000, inIncus: slow.inIncus });
            heldByStop.add(instance.name);
          } else if (stuck.has(instance.name)) {
            clock.t += body.timeout * 1000;
            heldByStop.add(instance.name);
          } else {
            instance.status = 'Stopped';
            heldByStop.delete(instance.name);
          }
        }
        return ok();
      }
      if (method === 'GET') return instance ? ok(structuredClone(instance)) : notFound;
      if (method === 'POST' && parts[2] === 'rebuild') {
        // A rebuild replaces the root from another image; the instance, its config and its devices stay.
        if (!instance) return notFound;
        log.push(`rebuild:${instance.name}>${body.source.alias ?? body.source.fingerprint}`);
        instance.config = { ...instance.config, 'image.id': `rebuilt-${instance.name}`, 'volatile.base_image': `rebuilt-${instance.name}` };
        return ok();
      }
      if (method === 'POST' && !parts[1]) {
        const source = instances.get(body.source.source)!;
        log.push(`copy:${source.name}>${body.name}`);
        // The worst case seen live: a copy comes back with new MAC addresses.
        const config = Object.fromEntries(Object.entries({ ...source.config, ...body.config })
          .filter(([key]) => !/^volatile\..*\.hwaddr$/.test(key) && key !== 'volatile.uuid'));
        const devices = body.devices ?? structuredClone(source.devices);
        instances.set(body.name, { ...structuredClone(source), name: body.name, status: 'Stopped',
          config: { ...config, 'volatile.uuid': `uuid-${body.name}` }, devices, expanded_devices: structuredClone(devices) });
        return ok();
      }
      if (!instance) return notFound;
      if (method === 'PUT') {
        if (faults.put?.(instance.name, body)) return { type: 'error', error_code: 400, status_code: 400, error: 'Invalid config' };
        if (heldByStop.has(instance.name) || faults.busy?.(instance.name, body)) {
          log.push(`busy:${instance.name}`);
          return { type: 'error', error_code: 500, status_code: 500, error: 'Failed to create instance update operation: Instance is busy running a "stop" operation' };
        }
        const before = instance.devices;
        Object.assign(instance, { config: body.config ?? instance.config, devices: body.devices ?? instance.devices,
          profiles: body.profiles ?? instance.profiles });
        // As Incus does (deviceResetVolatile): a device added or whose type changed loses its volatile keys, even
        // ones set in the same request. Seen live: a NIC masked as `none` and put back got a new MAC.
        for (const [name, device] of Object.entries(instance.devices)) {
          if (before[name]?.type === device.type) continue;
          instance.config = Object.fromEntries(Object.entries(instance.config)
            .filter(([key]) => !key.startsWith(`volatile.${name}.`)));
        }
        instance.expanded_devices = structuredClone(instance.devices);
        return ok();
      }
      if (method === 'POST') {
        log.push(`rename:${instance.name}>${body.name}`);
        instances.delete(instance.name);
        instances.set(body.name, { ...instance, name: body.name });
        return ok();
      }
      if (method === 'DELETE') { log.push(`delete:${instance.name}`); instances.delete(instance.name); return ok(); }
      if (method === 'PATCH') {
        log.push(`patch:${instance.name}`);
        instance.config = { ...instance.config, ...body.config };
        return ok();
      }
    }
    if (parts[0] === 'storage-pools') {
      if (method === 'GET' && parts[2] === 'resources') return ok({ space: { total: 1024 ** 4, used: 1024 ** 3 } });
      if (method === 'GET' && !parts[2]) return ok({ status: 'Created' });
      if (method === 'POST' && parts[3] === 'custom' && !parts[4]) {
        if (volumes.has(body.name)) return { type: 'error', error_code: 409, status_code: 409, error: 'exists' };
        log.push(`create-volume:${body.name}`);
        volumes.set(body.name, { name: body.name, description: body.description ?? '', content_type: body.content_type,
          data: '', snapshots: new Map(), config: { ...body.config }, used_by: [] });
        return ok();
      }
      const volume = volumes.get(parts[4]);
      if (!volume) return notFound;
      if (volume.config['user.youeye.kind'] === 'app-update-staging' || trackDevices.has(volume.name)) {
        volume.used_by = [...instances.values()].filter(instance => Object.values(instance.expanded_devices)
          .some(d => d.type === 'disk' && d.source === volume.name && d.pool === parts[1]))
          .map(instance => '/1.0/instances/' + instance.name);
      }
      if (parts[5] === 'state') return ok({ usage: { used: volume.usage ?? 1024 * 1024 * 1024 } });
      if (method === 'DELETE' && !parts[5]) {
        if (volume.used_by.length) return { type: 'error', error_code: 400, status_code: 400, error: 'in use' };
        log.push(`delete-volume:${volume.name}`);
        volumes.delete(volume.name);
        return ok();
      }
      if (parts[5] === 'snapshots') {
        if (method === 'POST') {
          log.push(`snapshot:${volume.name}`);
          volume.snapshots.set(body.name, { description: volume.description, data: volume.data });
          return ok();
        }
        const snapshot = volume.snapshots.get(parts[6]);
        if (!snapshot) return notFound;
        if (method === 'DELETE') { volume.snapshots.delete(parts[6]); return ok(); }
        return ok({ name: parts[6], description: snapshot.description, config: volume.config, content_type: 'filesystem', used_by: [] });
      }
      if (method === 'GET') return ok({ type: 'custom', ...structuredClone({ ...volume, snapshots: undefined, data: undefined }) });
      if (body.restore) {
        log.push(`restore:${volume.name}`);
        volume.data = volume.snapshots.get(body.restore)!.data;
      } else volume.description = body.description ?? volume.description;
      return ok();
    }
    throw new Error(`fake Incus: ${method} ${url}`);
  }
  return { instances, volumes, trackDevices, stuck, slowStops, refused, faults, clock, log, addInstance, addVolume, incusRequest, appStops, imageMetadata, metadataReads, warnings, events };
}

/** An OCI app container's config as Incus keeps it: its app runs under LXC's init unless `entrypoint` is an init. */
export function ociApp(fingerprint: string, entrypoint = '/usr/local/bin/docker-entrypoint.sh postgres') {
  return { 'volatile.container.oci': 'true', 'image.type': 'oci', 'oci.entrypoint': entrypoint, 'volatile.base_image': fingerprint };
}

/** An image's Incus metadata: a tar with umoci's `config.json`, naming its stop signal when `stopSignal` is given. */
export function ociImageMetadata(stopSignal?: string, args = ['/usr/local/bin/docker-entrypoint.sh', 'postgres']): Buffer {
  const body = Buffer.from(JSON.stringify({ process: { args },
    annotations: stopSignal ? { 'org.opencontainers.image.stopSignal': stopSignal } : {} }));
  const header = Buffer.alloc(512);
  header.write('config.json', 0);
  header.write(body.length.toString(8).padStart(11, '0'), 124);
  header.write('0', 156);
  return Buffer.concat([header, body, Buffer.alloc(512 - (body.length % 512 || 512)), Buffer.alloc(1024)]);
}

/** The real snapshot.ts (clean stop, forced stop, timeouts) over a fake Incus. */
export function loadSnapshot(incus: ReturnType<typeof fakeIncus>,
  options: { routeRepair?: (name: string, reason: string) => Promise<void> } = {}) {
  // Waiting costs no real time: a wait moves the fake's clock and resumes at once.
  const setTimeout = (run: () => void, ms = 0) => { incus.clock.t += ms; incus.events.tick(); return setImmediate(run); };
  const clearTimeout = (handle: ReturnType<typeof setImmediate>) => clearImmediate(handle);
  // The DHCP clients of a container's connection NICs end before its stop: logged as `dhcp-stop:<name>`.
  const execShell = async (name: string, script: string) => {
    if (script.includes('DH=dhclient')) {
      incus.log.push(`dhcp-stop:${name}`);
      return { exitCode: 0, stdout: 'stopped 1\n' };
    }
    const appStop = /^sig=([A-Z0-9]+); n=(\d+);/.exec(script);
    if (appStop) {
      const behaviour = incus.appStops.get(name) ?? 'exits';
      if (behaviour === 'no-shell') return { exitCode: 127, stdout: '', stderr: 'exec: "sh": executable file not found' };
      incus.log.push(`app-stop:${name}:${appStop[1]}:${appStop[2]}`);
      if (behaviour === 'hangs') { incus.clock.t += Number(appStop[2]) * 1000; return { exitCode: 2, stdout: '' }; }
      if (behaviour === 'orphans') return { exitCode: 0, stdout: '' };
      if (behaviour === 'settles') {
        const instance = incus.instances.get(name)!;
        instance.status = 'Stopped';
        instance.settling = { unreadableAt: incus.clock.t + 150, at: incus.clock.t + 1800 };
        incus.events.due.push({ at: incus.clock.t + 1800, action: 'instance-shutdown', source: `/1.0/instances/${name}` });
        return { exitCode: 0, stdout: '' };
      }
      // The app exits, LXC's init with it: the container stops and the exec ends with it.
      incus.instances.get(name)!.status = 'Stopped';
      throw new Error(`Incus exec wait failed for ${name}: the instance stopped`);
    }
    return { exitCode: 0, stdout: 'ready' };
  };
  const imageMetadataFile = async (fingerprint: string) => {
    incus.metadataReads.push(fingerprint);
    const metadata = incus.imageMetadata.get(fingerprint);
    if (!metadata) throw new Error(`Incus has no image ${fingerprint}`);
    return metadata;
  };
  const ociImageVolumes = loadSource('lib/incus/oci-image-volumes.ts', (name) => name === 'node:zlib' ? zlib : {});
  const caddyNic = loadSource('lib/incus/app-network-caddy-nic.ts', (name) => name === 'node:crypto' ? crypto : {});
  // Incus's lifecycle events: the real parsing helpers, a fake stream fed by `incus.events`.
  const websocket = loadSource('lib/incus/websocket.ts', (name) => name === 'node:crypto' ? crypto : {});
  const realEvents = loadSource('lib/incus/incus-events.ts', (name) => name === './websocket' ? websocket : {});
  const incusEvents = { ...realEvents, watchLifecycleEvents: (_open: unknown,
    onEvent: (event: { action: string; source: string }) => void, onOpen: () => void) => {
    if (incus.events.down) return { close: () => undefined, closed: Promise.reject(new Error('Incus events are down')) };
    incus.events.opened++;
    incus.events.subscribers.add(onEvent);
    queueMicrotask(onOpen);
    return { close: () => { incus.events.subscribers.delete(onEvent); }, closed: new Promise<void>(() => undefined) };
  } };
  return loadSource('lib/incus/snapshot.ts', (name) => name === './server'
    ? { incusRequest: incus.incusRequest, execShell, forgetExecPath: () => {}, incusImageMetadataFile: imageMetadataFile }
    : name === './app-network-caddy-nic' ? caddyNic
    : name === './oci-image-volumes' ? ociImageVolumes
    : name === './incus-events' ? incusEvents
    : name === '../infrastructure/image-fetch-retry' ? { retryImageFetch: (run: () => Promise<unknown>) => run() }
    // The default route repair after each start (`lib/incus/default-route-repair.ts`): nothing unless a spec asks.
    : name === './default-route-repair' ? { repairDefaultRouteAfterStart: options.routeRepair ?? (async () => undefined) } : {},
  { Date: { now: () => incus.clock.t }, setTimeout, clearTimeout, console: { ...console, log: () => undefined, warn: (...args: unknown[]) => { incus.warnings.push(args.map(String).join(' ')); console.warn(...args); } } });
}

/** Spine's leftover-path call for the restore: `answer` decides (default: nothing was at the path). */
export class FakeSpineAPIError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code?: string) { super(message); }
}
export function fakeSpineLeftover(incus: ReturnType<typeof fakeIncus>,
  answer: (pool: string, name: string) => Promise<unknown> = async () => ({ state: 'absent' })) {
  return {
    SpineAPIError: FakeSpineAPIError,
    spineClient: {
      clearLeftoverInstancePath: async (pool: string, name: string) => {
        incus.log.push(`leftover:${pool}/${name}`);
        return answer(pool, name);
      },
    },
  };
}

/**
 * The real update-provider.ts over a fake Incus, with the real stop helpers, container order and preflight error;
 * everything else comes from `stubs` (by import name) or is empty.
 */
export function loadUpdateProvider(incus: ReturnType<typeof fakeIncus>, stubs: Record<string, unknown> = {}) {
  const journal = { updateResourceKey: (r: { kind: string; name: string }) => `${r.kind}:${r.name}` };
  const inventory = loadSource('lib/market/update-inventory.ts', () => journal);
  const real: Record<string, unknown> = {
    '@/lib/incus/server': { incusRequest: incus.incusRequest },
    '@/lib/incus/snapshot': loadSnapshot(incus),
    '@/lib/apps/container-order': containerOrder(),
    '@/lib/apps/container-readiness': loadSource('lib/apps/container-readiness.ts', () => ({})),
    './update-journal': journal,
    './update-inventory': inventory,
    '../bridges/environment': loadSource('lib/bridges/environment.ts', () => ({})),
    '../bridges/store': { getBridgesForApp: async () => [] },
    './update-database-move': loadSource('lib/market/update-database-move.ts', (name) => name === './update-inventory' ? inventory : {}),
    // A rollback deletes the secrets its update generated; none here unless a test stubs it.
    './manifest-secrets': { removeGeneratedSecrets: async () => [] },
    // So does it the values given with the update for new inputs; none here unless a test stubs it.
    './app-inputs': { removeSetInputs: async () => [] },
    // And the YouEye ID client's back-channel logout URI it set: the real module, which writes nothing unless the
    // journal names its step and the plan holds the URI from before.
    './update-sso': loadSource('lib/market/update-sso.ts', () => ({})),
    // And sign-in it added or the issuer kind it changed: the real module, which undoes nothing unless the journal
    // names its steps.
    './update-sign-in': loadSource('lib/market/update-sign-in.ts', () => ({})),
    // A restore asks Spine to clear the failed instance's path before its rename: logged as `leftover:<pool>/<name>`,
    // nothing there unless a test stubs it.
    '@/lib/spine/client': fakeSpineLeftover(incus),
  };
  return loadSource('lib/market/update-provider.ts', (name) => stubs[name] ?? real[name] ?? {});
}
