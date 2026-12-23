import { transient } from './startup-failure';
import { spineClient } from '../spine/client';
import { waitForSpineReady } from '../spine/readiness';
import { APP_QUEUE_START_FAILED_MESSAGE, stopAppQueue } from './app-queue';

const limit = 600_000;
const backoff = (attempt: number) => Math.min(30_000, 5000 * 2 ** attempt);
const issueId = 'market.app-queue.stopped';
type Registry = Pick<typeof import('../health/issues'), 'observeIssue' | 'resolveIssue'>;

// Instrumentation and Health routes have separate bundles. Keep one pending write,
// even if journal damage prevented the background health monitor from starting.
type Pending = { body: string | null; write?: Promise<void> };
const key = Symbol.for('youeye.queue-health');
const shared = globalThis as typeof globalThis & { [key]?: Pending };

export async function flushQueueHealth(registry?: Registry): Promise<void> {
  const pending = shared[key];
  if (!pending) return;
  if (!pending.write) pending.write = (async () => {
    const issues = registry ?? await import('../health/issues');
    if (pending.body === null) await issues.resolveIssue(issueId);
    else await issues.observeIssue({
      id: issueId, source: 'market-updater', severity: 'warning', fixable: false, debounce: 1,
      title: 'App installs and updates have stopped', body: pending.body,
    });
    if (shared[key] === pending) delete shared[key];
  })().catch(() => {
    pending.write = undefined;
    console.warn('[app-queue] Health could not be updated yet. Retrying when the database is available.');
  });
  await pending.write;
}

export async function reportQueueHealth(body: string | null, registry?: Registry) {
  const previous = shared[key]?.write;
  const pending = shared[key] = { body };
  await previous;
  const deadline = Date.now() + limit;
  async function tryWrite(attempt: number) {
    if (shared[key] !== pending) return;
    await flushQueueHealth(registry);
    if (shared[key] === pending && Date.now() < deadline) {
      setTimeout(() => void tryWrite(attempt + 1), backoff(attempt)).unref();
    }
  }
  await tryWrite(0);
}

export async function startMarket(
  check: () => Promise<void>, startQueue: () => Promise<void>,
  deps = {
    ready: waitForSpineReady, now: () => Date.now(),
    sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
    stop: stopAppQueue, report: reportQueueHealth,
  },
): Promise<boolean> {
  const reason = await deps.ready();
  console.log(`[app-queue] Spine readiness check: ${reason ?? 'ready'}`);
  const deadline = deps.now() + limit;
  for (let attempt = 0; ; attempt++) {
    try {
      await check();
      // An empty journal on a new box can pass without the database. When
      // readiness expired, still prove the socket before dispatching jobs.
      if (reason) await spineClient.health(5000);
      console.log('[app-queue] App update journals checked.');
      break;
    } catch (error) {
      const retry = transient(error);
      if (retry && deps.now() < deadline) {
        const delay = Math.min(backoff(attempt), deadline - deps.now());
        console.warn(`[app-queue] ${retry} Retrying in ${delay / 1000} seconds.`);
        await deps.sleep(delay);
        if (deps.now() < deadline) continue;
      }
      const damaged = error instanceof Error && error.message.includes('names no app');
      const why = damaged ? 'An update record is damaged. Follow the damaged record instructions in Health.'
        : (retry ?? 'The Control Panel could not check unfinished updates.');
      const message = `App installs and updates are refused. ${why} Restart the Control Panel in Settings → System → Services.`;
      console.error('[app-queue]', message, error);
      deps.stop(message);
      void deps.report(message);
      return false;
    }
  }
  try {
    await startQueue();
    void deps.report(null);
  } catch (error) {
    console.error('[app-queue]', APP_QUEUE_START_FAILED_MESSAGE, error);
    deps.stop(APP_QUEUE_START_FAILED_MESSAGE);
    void deps.report(APP_QUEUE_START_FAILED_MESSAGE);
  }
  return true;
}
