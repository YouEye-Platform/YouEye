import type { Duplex } from 'node:stream';
import { createDefaultRouteGuard, type GuardDeps } from './default-route-guard';
import { instanceOfSource, watchLifecycleEvents, type LifecycleEvent } from './incus-events';
import { noteIncusRestart } from './incus-restarts';
import { incusEventsWatched, noteIncusEvent } from './kept-reads';

const STARTED = new Set(['instance-started', 'instance-restarted']);
const SWEEP_MS = 30_000;
/**
 * Sweeps after the stream opens, from the moment it opened. With Incus listening at the first try
 * the stream opens while Incus is still starting the apps: one that is not Running at the opening sweep, and whose
 * start event came before the subscription was live, is caught by one of these.
 */
const AFTER_OPEN_MS = [5_000, 15_000, 30_000];
/** Then a slow sweep while the stream is up: a missed start is repaired within a minute (unchanged pids cost nothing). */
const PERIODIC_MS = 60_000;

export interface WatchDeps extends GuardDeps {
  open(onReady: () => void): Duplex;
  waitForIncus(): Promise<void>;
  onInstanceStarted?(name: string): void;
  /** Before each sweep: `yelan` back on the box's wired interface when its own is gone or lost its cable to it. */
  homeNetwork?(): Promise<void>;
}

/**
 * Run the default-route guard for the life of the process. Incus lifecycle events trigger a repair after
 * each container start, about as soon as its DHCP leases are in. Each time the event stream (re)connects, a sweep
 * repairs every running container that started since its last repair (at Control Panel start: all of them, which
 * covers a box reboot, where Incus starts the apps before the Control Panel), again 5, 15 and 30 s later, and then
 * every minute while the stream is up (an app that starts while the stream connects sends its start event
 * before the subscription is live). While the stream is down, the sweep runs every 30 s instead.
 */
export function runDefaultRouteWatch(
  deps: WatchDeps,
  guard: ReturnType<typeof createDefaultRouteGuard> = createDefaultRouteGuard(deps),
  stop?: AbortSignal,
): Promise<void> {
  // A failing sweep is logged once until one succeeds (Incus down for a while must not fill the log).
  let sweepFailing = false;
  let homeFailing = false;
  const home = () => (deps.homeNetwork ? deps.homeNetwork() : Promise.resolve()).then(() => { homeFailing = false; }, (error) => {
    if (!homeFailing) deps.log(`home network check failed: ${error instanceof Error ? error.message : String(error)}`);
    homeFailing = true;
  });
  const sweep = (why: string) => home().then(() => guard.sweep(why)).then(() => { sweepFailing = false; }, (error) => {
    if (!sweepFailing) deps.log(`default route sweep (${why}) failed: ${error instanceof Error ? error.message : String(error)}`);
    sweepFailing = true;
  });
  const onEvent = (event: LifecycleEvent) => {
    noteIncusEvent(event);
    if (!STARTED.has(event.action) || (event.project && event.project !== 'default')) return;
    const name = instanceOfSource(event.source);
    if (!name) return;
    // Incus's own restart after a crash (no requestor): the watchdog counts it toward "keeps crashing".
    if (event.action === 'instance-restarted' && !event.requested) noteIncusRestart(name);
    void guard.schedule(name, event.action);
    deps.onInstanceStarted?.(name);
  };
  // Each opened stream gets a generation; its follow-up sweeps stop once it closed.
  let generation = 0;
  const followUp = (opened: number) => {
    for (const delay of AFTER_OPEN_MS) {
      void deps.sleep(delay).then(() => (opened === generation && !stop?.aborted ? sweep('after the stream opened') : undefined));
    }
    void (async () => {
      await deps.sleep(AFTER_OPEN_MS[AFTER_OPEN_MS.length - 1]);
      while (opened === generation && !stop?.aborted) {
        await deps.sleep(PERIODIC_MS);
        if (opened !== generation || stop?.aborted) return;
        await sweep('periodic');
      }
    })();
  };
  return (async () => {
    let downLogged = false;
    let current: { close(): void } | undefined;
    stop?.addEventListener('abort', () => current?.close(), { once: true });
    while (!stop?.aborted) {
      try {
        await deps.waitForIncus();
        const stream = watchLifecycleEvents(deps.open, onEvent, () => {
          deps.log(downLogged ? 'Incus event stream is back' : 'watching Incus lifecycle events');
          downLogged = false;
          incusEventsWatched(true);
          void sweep('stream opened');
          followUp(generation);
        });
        current = stream;
        await stream.closed.finally(() => { generation++; incusEventsWatched(false); });
      } catch (error) {
        if (!downLogged) deps.log(`Incus event stream unavailable (${error instanceof Error ? error.message : String(error)}); sweeping every 30 s`);
        downLogged = true;
      }
      if (stop?.aborted) break;
      await sweep('stream down');
      await deps.sleep(SWEEP_MS);
    }
  })();
}

/** The process-wide guard, also used right after a connection NIC is hot-plugged. */
let shared: Promise<{ deps: WatchDeps; guard: ReturnType<typeof createDefaultRouteGuard> }> | undefined;

let lanParentCache: { at: number; value: { address: string; gateway?: string } } | undefined;

/**
 * `yelan` follows the box's wired interface when the one it was made on is gone or the cable moved to another one
 * (`home-network.ts`); on a box with `yelan`, every app on it lists only its app network's DNS server (`home-network-dns.ts`).
 */
function homeNetworkCheck(): () => Promise<void> {
  let check: Promise<() => Promise<unknown>> | undefined;
  return async () => {
    check ??= (async () => {
      const { createHomeNetworkRepair, readLanParent } = await import('@/lib/market/home-network');
      const { createLanDnsKeeper } = await import('@/lib/market/home-network-dns');
      const { isAppHeld } = await import('@/lib/market/update-admission');
      const { incusRequest } = await import('./server');
      const { appReconciler } = await import('@/lib/apps/app-reconciler');
      const dns = createLanDnsKeeper({
        incus: (method, path, body) => incusRequest(method, path, body) as never,
        log: (message) => console.log(`[home-network] ${message}`),
        busy: isAppHeld,
      });
      const repair = createHomeNetworkRepair({
        incus: (method, path, body) => incusRequest(method, path, body) as never,
        lanParent: () => readLanParent(),
        log: (message) => console.log(`[home-network] ${message}`),
        startApp: (appId) => {
          appReconciler().resetCrashLoop(appId);
          appReconciler().request(appId, 'start', 'the home network moved to the wired interface');
        },
        restartApp: (appId) => appReconciler().request(appId, 'restart', 'the home network moved to the wired interface'),
      });
      return async () => {
        if (await repair.check() !== 'none') await dns.check();
      };
    })();
    await (await check)();
  };
}

async function serverDeps(): Promise<WatchDeps> {
  const { incusRequest, execShell, openIncusConnection } = await import('./server');
  const { waitForIncusReady } = await import('./readiness');
  const { isAppHeld } = await import('@/lib/market/update-admission');
  return {
    incus: (method, path) => incusRequest(method, path),
    exec: (container, script) => execShell(container, script, { timeout: 15_000 }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.log(`[default-route] ${message}`),
    open: (onReady) => openIncusConnection(onReady),
    waitForIncus: () => waitForIncusReady(),
    onInstanceStarted: (name) => {
      if (name !== 'youeye-pointer') return;
      // The Incus event precedes database migration and the listeners. A separate app update also asks for
      // a pass at commit, since it may finish before this watcher connects.
      void import('@/lib/pointer/lifecycle').then(async ({ waitForPointer }) => {
        await waitForPointer();
        const { reconcileAppProvidersAfterLifecycle } = await import('@/lib/pointer/app-providers');
        await reconcileAppProvidersAfterLifecycle('pointer');
      }).catch(() => undefined);
    },
    busy: (instance) => {
      const appId = instance.config?.['user.youeye.app_id'];
      return Boolean(appId && isAppHeld(appId));
    },
    lanParent: async () => {
      // An answer with the box's address is kept a minute (it changes rarely, and every LAN app's start asks); a
      // failed read or one without the address is not kept: the guard tries again and must not wait a minute more.
      if (lanParentCache && Date.now() - lanParentCache.at <= 60_000) return lanParentCache.value;
      const { readLanParent } = await import('@/lib/market/home-network');
      const parent = await readLanParent();
      if (parent.kind !== 'wired' || !parent.address) return undefined;
      lanParentCache = { at: Date.now(), value: { address: parent.address, gateway: parent.gateway } };
      return lanParentCache.value;
    },
    homeNetwork: homeNetworkCheck(),
    routeAnswers: async (instance) => {
      const state = await incusRequest<{ network?: Record<string, { addresses?: Array<{ family?: string; address?: string }> }> | null }>(
        'GET', `/1.0/instances/${encodeURIComponent(instance.name)}/state`);
      const address = state.type === 'error' ? undefined
        : state.metadata?.network?.eth0?.addresses?.find((entry) => entry.family === 'inet' && entry.address)?.address;
      return address ? tcpAnswers(address, ROUTE_PROBE_PORT, ROUTE_PROBE_MS) : undefined;
    },
  };
}

/** The port the route probe knocks on: any answer will do, a refusal (closed port) included. */
const ROUTE_PROBE_PORT = 9;
const ROUTE_PROBE_MS = 3_000;

/**
 * Whether `host` answers a TCP connection to `port` within `timeoutMs`: accepted or refused, its reply came back
 * (true); nothing at all (false); any other error says nothing about its route (undefined).
 */
async function tcpAnswers(host: string, port: number, timeoutMs: number): Promise<boolean | undefined> {
  const { connect } = await import('node:net');
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (answer: boolean | undefined) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED' ? true : undefined));
  });
}

function sharedGuard() {
  shared ??= serverDeps().then((deps) => ({ deps, guard: createDefaultRouteGuard(deps) }));
  return shared;
}

export async function defaultRouteGuard(): Promise<ReturnType<typeof createDefaultRouteGuard>> {
  return (await sharedGuard()).guard;
}

export async function startDefaultRouteWatch(): Promise<void> {
  const { deps, guard } = await sharedGuard();
  void runDefaultRouteWatch(deps, guard).catch((error) => {
    console.error(`[default-route] watch stopped: ${error instanceof Error ? error.message : String(error)}`);
  });
}
