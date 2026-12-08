import { incusRequest } from './server';

/** Keep transport diagnostics useful without exposing URLs, credentials or response bodies. */
export function safeIncusFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = message.match(/\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENOENT|EACCES)\b/)?.[1];
  if (code) return code;
  if (/timeout|timed out/i.test(message)) return 'TIMEOUT';
  if (/untrusted|unauthori[sz]ed|forbidden/i.test(message)) return 'AUTHENTICATION';
  return 'API_UNAVAILABLE_OR_INVALID_RESPONSE';
}

export async function waitForIncusReady(
  options: { timeoutMs?: number; retryMs?: number; probeTimeoutMs?: number } = {},
  probe: (timeout: number) => Promise<void> = async (timeout) => {
    const response = await incusRequest<{ auth?: string }>('GET', '/1.0', undefined, { timeout, deadlineMs: timeout });
    if (response.type !== 'sync' || response.metadata?.auth !== 'trusted') {
      throw new Error('Incus transport is untrusted');
    }
  },
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  const retryMs = options.retryMs ?? 2_000;
  let reason = 'API_UNAVAILABLE_OR_INVALID_RESPONSE';
  do {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = Math.min(options.probeTimeoutMs ?? 5_000, remaining);
      await Promise.race([
        probe(timeout),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Incus readiness probe timeout')), timeout);
        }),
      ]);
      return;
    } catch (error) {
      reason = safeIncusFailure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const delay = Math.min(retryMs, deadline - Date.now());
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  } while (Date.now() < deadline);
  throw new Error(`Incus authenticated API readiness exhausted (${reason}); check Incus and retry reconciliation`);
}

interface AutostartInstance {
  name: string;
  status?: string;
  config?: Record<string, string> | null;
}

/**
 * The containers Incus's own autostart will still start: Stopped, with `boot.autostart` true, or unset while the
 * container ran when the box went down (`volatile.last_state.power`), as Incus decides. Incus answers GET /1.0 long
 * before it has started them (one by one, by `boot.autostart.priority`), and holds every start sent meanwhile until
 * it is done; such a start then fails with "The instance is already running".
 */
export function autostartPending(instances: AutostartInstance[]): string[] {
  return instances.filter(instance => {
    if (instance.status !== 'Stopped') return false;
    const autostart = instance.config?.['boot.autostart'];
    if (autostart === 'true' || autostart === '1') return true;
    return autostart === undefined && instance.config?.['volatile.last_state.power'] === 'RUNNING';
  }).map(instance => instance.name).sort();
}

export interface AutostartSettledDependencies {
  instances(): Promise<AutostartInstance[]>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const defaultAutostartDependencies: AutostartSettledDependencies = {
  instances: async () => {
    const listed = await incusRequest<AutostartInstance[]>('GET', '/1.0/instances?recursion=1');
    if (listed.type === 'error' || !Array.isArray(listed.metadata)) throw new Error('Incus instances unreadable');
    return listed.metadata;
  },
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/**
 * Wait until Incus's autostart has started every container it will start (`autostartPending` is empty). A container
 * that fails to start at boot stays Stopped: once the pending set has not shrunk for `stallMs` (Incus retries a
 * failed start 3 times, 5 s apart), or after `maxMs`, the wait ends and says which containers were still pending.
 */
export async function waitForAutostartSettled(
  options: { pollMs?: number; stallMs?: number; maxMs?: number } = {},
  dependencies: AutostartSettledDependencies = defaultAutostartDependencies,
): Promise<{ settled: boolean; pending: string[] }> {
  const pollMs = options.pollMs ?? 2_000;
  const stallMs = options.stallMs ?? 30_000;
  const started = dependencies.now();
  let lastProgress = started;
  let previous: string[] | undefined;
  for (;;) {
    const pending = autostartPending(await dependencies.instances());
    if (pending.length === 0) return { settled: true, pending };
    if (previous === undefined || pending.length < previous.length || pending.some(name => !previous!.includes(name))) {
      lastProgress = dependencies.now();
    }
    previous = pending;
    const now = dependencies.now();
    if (now - lastProgress >= stallMs || now - started >= (options.maxMs ?? 180_000)) return { settled: false, pending };
    await dependencies.sleep(pollMs);
  }
}
