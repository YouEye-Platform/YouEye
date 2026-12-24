/**
 * The wait after an app update: reopening the app starts its containers once more, and "Update complete" is said once
 * they answer. The update is finished before it (committed, recorded, no lock held), so nothing here changes how it
 * ended: an app that takes longer is still updated, and its message says that it is still starting.
 */
import type { HealthCheckSpec } from './types';

/** The longest an update waits for the app to answer, all its containers together. */
export const ANSWER_WAIT_MS = 120_000;

/** A container the update reopened, with the health check its new manifest declares. */
export interface ReopenedContainer {
  name: string;
  check: HealthCheckSpec;
  port?: number;
}

export interface AnswerWaitDeps {
  /** `waitForHealthCheck` (health.ts). */
  healthCheck(name: string, check: HealthCheckSpec, port: number | undefined, giveUp: () => boolean): Promise<boolean>;
  /** The app was stopped or removed meanwhile: there is nothing to wait for any more. */
  closed(): Promise<boolean>;
  /** Said before each container's wait. */
  waiting(name: string): void;
  totalMs?: number;
  /** How often `closed` is asked, and the pause after a check that threw. */
  pollMs?: number;
}

/**
 * Waits until every container answers its health check, each as long as its check allows and all of them together at
 * most `totalMs`. `starting`: at least one did not in that time. `closed`: the app was stopped or removed. Never throws.
 */
export async function waitUntilAppAnswers(containers: readonly ReopenedContainer[], deps: AnswerWaitDeps): Promise<'answers' | 'starting' | 'closed'> {
  const deadline = Date.now() + (deps.totalMs ?? ANSWER_WAIT_MS);
  const pollMs = deps.pollMs ?? 3000;
  const isClosed = () => deps.closed().catch(() => false);
  let closed = false;
  const watch = setInterval(() => { void isClosed().then((now) => { closed ||= now; }); }, pollMs);
  try {
    for (const { name, check, port } of containers) {
      deps.waiting(name);
      const until = Math.min(deadline, Date.now() + check.timeout);
      let healthy = false;
      while (!healthy && !closed && Date.now() < until) {
        try {
          healthy = await deps.healthCheck(name, { ...check, timeout: until - Date.now() }, port, () => closed);
        } catch (error) {
          // The box could not be asked just now (Incus busy): asked again while there is time.
          console.warn(`[app-update] Checking whether ${name} answers after its update: ${error instanceof Error ? error.message : String(error)}`);
          await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(until - Date.now(), 0))));
        }
      }
      if (!healthy) return closed || await isClosed() ? 'closed' : 'starting';
    }
    return 'answers';
  } finally {
    clearInterval(watch);
  }
}
