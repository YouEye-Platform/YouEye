import { withCaddyMutation } from '@/lib/caddy/serial';
import type { ManagedRouteDependencies } from '@/lib/caddy/client';
import { waitForIncusReady } from './readiness';

export const STARTUP_RECONCILIATION_ISSUE = 'platform.startup-reconciliation';
let inFlight: Promise<void> | null = null;
let outcome: 'pending' | 'failed' | 'healthy' = 'pending';

/**
 * Whether this start's pass is running, on globalThis: a route's bundle may hold its own copy of this module, and
 * the box-readiness wait (lib/health/box-ready.ts) reads it there. A server address change waits for the pass, which
 * read the settings before the change and would write the old name's routes back into Caddy beside the new ones.
 */
const passHost = globalThis as typeof globalThis & { youeyeStartupReconciliation?: { running: number } };
function markPass(delta: 1 | -1): void {
  const pass = passHost.youeyeStartupReconciliation ??= { running: 0 };
  pass.running = Math.max(0, pass.running + delta);
}

/**
 * False while a start-up pass (or a repair from System Health, perhaps in another bundle's copy of this module) runs;
 * true once every one has ended, either way.
 */
export function startupReconciliationSettled(): boolean {
  return !(passHost.youeyeStartupReconciliation?.running ?? 0);
}

export interface StartupReconciliationDependencies {
  ready: () => Promise<void>;
  bootstrap: () => Promise<unknown>;
  apps: () => Promise<{ unresolved: string[]; skipped?: string[] }>;
  /** The start priorities of containers created before they were written (apps/autostart-order.ts). */
  autostartOrder: () => Promise<unknown>;
  /** `boot.autorestart` on system containers made before it was written (incus/platform-autorestart.ts). */
  autorestart: () => Promise<unknown>;
  routes: () => Promise<void>;
  /**
   * The watchdog's first pass, once Incus's autostart is done (`waitForAutostartSettled`), so an app container that
   * did not come up at boot starts then, not a minute later. Runs in the background: the reconciliation (and a
   * repair from System Health) does not wait for it.
   */
  watchdog: () => Promise<void>;
}

/**
 * The start-up repairs that rewrite the whole Caddy config: the managed routes (once set up), then the global header
 * strip, which an app install dropped before 0.6.21, and app-to-app grant routes written before 0.6.21, which passed
 * the caller's service-auth headers on to the target app (and their deny route, which an app install sorted behind
 * the app routes before 0.6.21). Each runs under the Caddy lock (`withCaddyMutation`), so a setup step, a Names
 * certificate load or an app install writing at the same time no longer gets Caddy's 412.
 * `ensureClientAddresses` locks its own writes and is not called here: the lock is not reentrant.
 */
export async function repairStartupRoutes(
  domain: string | null,
  managedRoutes: Partial<ManagedRouteDependencies> = {},
): Promise<void> {
  const caddy = await import('@/lib/caddy/client');
  if (domain) await withCaddyMutation(() => caddy.reconcileManagedRoutes(domain, managedRoutes));
  await withCaddyMutation(async () => {
    await caddy.ensureHeaderStrippingRoute();
    await caddy.ensureScopedAppGrantDenyRoute();
  });
}

/** One bounded coordinator; imports never start workers in the identity process. */
export function runStartupReconciliation(
  overrides: Partial<StartupReconciliationDependencies> = {},
  options: { attempts?: number; retryMs?: number; busyRetryMs?: number; busyForMs?: number } = {},
): Promise<void> {
  if (inFlight) return inFlight;
  const dependencies: StartupReconciliationDependencies = {
    ready: () => waitForIncusReady(),
    bootstrap: async () => (await import('./app-network')).ensureAppNetworkBootstrapConfig(),
    apps: async () => (await import('@/lib/market/reconciler')).reconcileApps(),
    autostartOrder: async () => (await import('@/lib/apps/autostart-order')).reconcileAutostartOrder(),
    autorestart: async () => (await import('./platform-autorestart')).reconcilePlatformAutorestart(),
    routes: async () => {
      // Every CP start (updates included) keeps Caddy's admin API on its static address only.
      await withCaddyMutation(async () => (await import('@/lib/caddy/client')).ensureAdminListenerPinned());
      // A reload lets the previous config's connections finish for 30 minutes at most and keeps proxied streams
      // open for 10, from the first reload on.
      if (await (await import('@/lib/caddy/client')).ensureReloadSettings()) {
        console.log('[Caddy] reload settings written: grace period 30 min, proxied streams kept 10 min');
      }
      // Then the PROXY protocol wrappers, and the proxy devices in line with them. Its failure is thrown
      // only after the managed routes are repaired.
      let clientAddressFailure: unknown;
      await (await import('@/lib/caddy/client-address')).ensureClientAddresses()
        .catch((error: unknown) => { clientAddressFailure = error; });
      // The container's Caddyfile too, which a box deployed before 0.6.16 has without the wrappers: Caddy loads it
      // when its saved config is lost. A failure is logged; the next start tries again.
      await (await import('@/lib/caddy/caddyfile')).ensureContainerCaddyfile()
        .then((written) => { if (written) console.log('[Caddy] the container Caddyfile was rewritten (PROXY protocol wrappers, certificate permission)'); })
        .catch((error: unknown) => console.warn('[Caddy] container Caddyfile:', error instanceof Error ? error.message : String(error)));
      const raw = await (await import('@/lib/settings')).settingsService.getRaw();
      await repairStartupRoutes(raw.setup_completed && raw.domain ? raw.domain : null);
      if (clientAddressFailure) throw clientAddressFailure;
    },
    watchdog: async () => {
      // Before autostart is done the pass would ask Incus to start containers it is about to start itself.
      const { waitForAutostartSettled } = await import('./readiness');
      const autostart = await waitForAutostartSettled();
      if (!autostart.settled) {
        console.warn(`[instrumentation] Incus has not started ${autostart.pending.join(', ')} at boot; the watchdog looks at them now`);
      }
      await (await import('@/lib/health/monitor')).runWatchdogPassNow();
    },
    ...overrides,
  };
  // Never fails the reconciliation: the watchdog's own loop runs again within about a minute.
  const watchdogPass = () => dependencies.watchdog().catch((error: unknown) => {
    console.warn('[instrumentation] the first watchdog pass failed:', error instanceof Error ? error.message : String(error));
  });
  outcome = 'pending';
  markPass(1);
  inFlight = (async () => {
    for (let attempt = 0; attempt < (options.attempts ?? 5); attempt++) {
      try {
        await dependencies.ready();
        // A few config writes; a failure holds nothing up (the next start tries again).
        await dependencies.autorestart().catch((error: unknown) => {
          console.warn('[instrumentation] automatic restart of system containers:', error instanceof Error ? error.message : String(error));
        });
        let appFailure: unknown;
        let busy: string[] = [];
        try {
          await dependencies.bootstrap();
          const result = await dependencies.apps();
          // Safe on every Incus and at any time; a failure here fails nothing else (the next start tries again).
          await dependencies.autostartOrder().catch((error: unknown) => {
            console.warn('[instrumentation] container start priorities:', error instanceof Error ? error.message : String(error));
          });
          if (result.unresolved.length > 0) throw new Error('App reconciliation has unresolved divergences');
          busy = result.skipped ?? [];
        } catch (error) {
          appFailure = error;
        }
        // App divergence must not prevent repairing Settings/Market access.
        await dependencies.routes();
        if (appFailure) throw appFailure;
        outcome = 'healthy';
        console.log('[instrumentation] authenticated Incus startup and managed routes verified');
        if (busy.length > 0) void followBusyApps(dependencies.apps, busy, options.busyRetryMs ?? 5_000, options.busyForMs ?? 120_000);
        void watchdogPass();
        return;
      } catch (error) {
        // At boot the Control Panel starts before the platform containers with a start priority (Caddy, Pointer):
        // a managed route's probe can then fail once (Pointer's /v1/models through Caddy, 502), and the next attempt,
        // 2 s later, finds it answering. The reason says which step it was.
        console.warn(`[instrumentation] startup reconciliation attempt ${attempt + 1} failed; working routes retained: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (attempt + 1 < (options.attempts ?? 5)) {
        await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 2_000));
      }
    }
    outcome = 'failed';
    void watchdogPass();
    throw new Error('Startup reconciliation exhausted; check Incus and use System Health repair');
  })().finally(() => { inFlight = null; markPass(-1); });
  return inFlight;
}

/**
 * The apps the start-up pass found busy get the app pass again every `retryMs` until none is busy, for `forMs` at
 * most. A System update holds every app until it commits, which comes after the new Control Panel has started: without
 * this, what the start-up pass writes for an app (its short names on its bridge, a missing route) waited for the first
 * health check, 60–90 s after the start. A failed pass is left to the health loop, as is an app still busy at the end.
 */
async function followBusyApps(
  apps: StartupReconciliationDependencies['apps'], busy: string[], retryMs: number, forMs: number,
): Promise<void> {
  const until = Date.now() + forMs;
  console.log(`[instrumentation] busy at start-up, checked again in ${retryMs / 1000} s: ${busy.join(', ')}`);
  while (Date.now() + retryMs <= until) {
    await new Promise((resolve) => setTimeout(resolve, retryMs));
    try {
      if (!(await apps()).skipped?.length) return;
    } catch (error) {
      console.warn('[instrumentation] app pass after a busy start-up failed:', error instanceof Error ? error.message : String(error));
      return;
    }
  }
}

/** The existing health loop persists this once its Incus-backed store is available. */
export async function syncStartupReconciliationIssue(): Promise<void> {
  const { observeIssue, resolveIssue } = await import('@/lib/health/issues');
  if (outcome === 'failed') {
    await observeIssue({
      id: STARTUP_RECONCILIATION_ISSUE, severity: 'error', source: 'startup-reconciliation',
      title: 'Startup reconciliation needs repair',
      body: 'Authenticated Incus readiness or app/proxy reconciliation exhausted its retries. Check Incus, then run this repair. Existing proxy routes were retained where discovery failed.',
      fixable: true, repairFn: 'reconcile-startup', debounce: 1,
    });
  } else if (outcome === 'healthy') {
    await resolveIssue(STARTUP_RECONCILIATION_ISSUE);
  }
}
