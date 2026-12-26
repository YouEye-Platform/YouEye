/**
 * How a removal ended when its answer got lost: the request stays open for as long as the removal takes, minutes on a
 * busy box, and the connection (or the proxy before it) may not last. The removal itself goes on without it.
 */

export const REMOVAL_LOOKS = { every: 5_000, times: 60 };

/** Whether an answer is no answer of the Control Panel: the proxy gave up on it, or it is restarting. */
export function answerLost(response: Pick<Response, 'status' | 'headers'>): boolean {
  return [502, 503, 504].includes(response.status) && !(response.headers.get('content-type') ?? '').includes('json');
}

/**
 * Look whether the app is still installed, every 5 s for up to 5 minutes. `removed` needs two answers in a row without
 * the app: a single list can miss one. `unknown`: still there after that time, or `stopped` (the page was left).
 *
 * `refused`: the box answered that the app is busy or not installed. A browser sends a request again by itself when its
 * connection broke, so that can be this same removal, still running or just done. It looks at once, and only goes on
 * while the box lists the app as being removed.
 */
export async function removalOutcome(appId: string, deps: {
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  stopped?: () => boolean;
  refused?: boolean;
} = {}): Promise<'removed' | 'unknown'> {
  const ask = deps.fetch ?? fetch;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  let absent = 0;
  for (let look = 0; look < REMOVAL_LOOKS.times; look += 1) {
    if (look > 0 || !deps.refused) await wait(REMOVAL_LOOKS.every);
    if (deps.stopped?.()) return 'unknown';
    try {
      const response = await ask('/api/apps/unified', { cache: 'no-store' });
      if (!response.ok) continue;
      const { apps } = await response.json() as { apps?: Array<{ id?: string; removalUnfinished?: boolean }> };
      if (!Array.isArray(apps)) continue;
      const listed = apps.find((app) => app.id === appId);
      if (listed && deps.refused && !listed.removalUnfinished) return 'unknown';
      absent = listed ? 0 : absent + 1;
      if (absent >= 2) return 'removed';
    } catch { /* The Control Panel does not answer yet. */ }
  }
  return 'unknown';
}
