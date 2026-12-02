import { withCaddyMutation } from '@/lib/caddy/serial';
import type { ManagedRouteDependencies } from '@/lib/caddy/client';
import { waitForIncusReady } from './readiness';

export const STARTUP_RECONCILIATION_ISSUE = 'platform.startup-reconciliation';
let inFlight: Promise<void> | null = null;
let outcome: 'pending' | 'failed' | 'healthy' = 'pending';

export interface StartupReconciliationDependencies {
  ready: () => Promise<void>;
  bootstrap: () => Promise<unknown>;
  apps: () => Promise<{ unresolved: string[] }>;
  routes: () => Promise<void>;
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
  options: { attempts?: number; retryMs?: number } = {},
): Promise<void> {
  if (inFlight) return inFlight;
  const dependencies: StartupReconciliationDependencies = {
    ready: () => waitForIncusReady(),
    bootstrap: async () => (await import('./app-network')).ensureAppNetworkBootstrapConfig(),
    apps: async () => (await import('@/lib/market/reconciler')).reconcileApps(),
    routes: async () => {
      // Every CP start (updates included) keeps Caddy's admin API on its static address only.
      await withCaddyMutation(async () => (await import('@/lib/caddy/client')).ensureAdminListenerPinned());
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
    ...overrides,
  };
  outcome = 'pending';
  inFlight = (async () => {
    for (let attempt = 0; attempt < (options.attempts ?? 5); attempt++) {
      try {
        await dependencies.ready();
        let appFailure: unknown;
        try {
          await dependencies.bootstrap();
          const result = await dependencies.apps();
          if (result.unresolved.length > 0) throw new Error('App reconciliation has unresolved divergences');
        } catch (error) {
          appFailure = error;
        }
        // App divergence must not prevent repairing Settings/Market access.
        await dependencies.routes();
        if (appFailure) throw appFailure;
        outcome = 'healthy';
        console.log('[instrumentation] authenticated Incus startup and managed routes verified');
        return;
      } catch {
        console.warn(`[instrumentation] startup reconciliation attempt ${attempt + 1} failed; working routes retained`);
      }
      if (attempt + 1 < (options.attempts ?? 5)) {
        await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 2_000));
      }
    }
    outcome = 'failed';
    throw new Error('Startup reconciliation exhausted; check Incus and use System Health repair');
  })().finally(() => { inFlight = null; });
  return inFlight;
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
