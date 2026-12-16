/**
 * Swap-aware memory throttling of apps. When the host's available memory and free swap together fall under 1 GB,
 * each running app container gets a soft memory limit at its current use (Incus `limits.memory` with
 * `limits.memory.enforce=soft`, the cgroup's `memory.high`): the kernel reclaims from it before the box runs out.
 * Over 2 GB the limits go again.
 *
 * - The containers of an app an operation holds (an install, an update, a restore) are left alone, and lose a limit
 *   set before the operation took the app: a container that has just started uses a few MiB, and a limit at that size
 *   starves it (a machine-learning sidecar got 64 MiB).
 * - A limit is never under 256 MiB.
 * - Every limit set here carries `user.youeye.memory_throttle`, and the release clears every container with the mark,
 *   read from Incus, whatever its name (an update's rollback copy keeps its app's config): a Control Panel restart
 *   (each Control Panel update) never leaves a limit on.
 * - Before its first check after a start, the throttle clears the marked limits and the unmarked soft limits that
 *   earlier versions left on app containers (they set them without the mark; nothing else in YouEye sets a soft
 *   `limits.memory`). A hard limit is left alone. A container Incus refused is tried again at the next checks, that
 *   container only: a limit this run has set since (the box low on memory at start) stays.
 */

export const MEMORY_THROTTLE_MARK = 'user.youeye.memory_throttle';
export const THROTTLE_FLOOR_MIB = 256;
export const THROTTLE_ENTER_KB = 1_048_576; // 1 GB
export const THROTTLE_EXIT_KB = 2_097_152; // 2 GB

type IncusAnswer<T> = { type?: string; error?: string; metadata?: T; operation?: string };
type Instance = { name: string; status?: string; config?: Record<string, string> };

export interface MemoryThrottleDeps {
  incus<T>(method: string, path: string, body?: unknown): Promise<IncusAnswer<T>>;
  /** Wait until Incus has done a change `incus` answered (`waitForIncusOperation`); throws when it failed. */
  wait(answer: IncusAnswer<unknown>, label: string): Promise<unknown>;
  /** The host's /proc/meminfo; null when it cannot be read. */
  meminfo(): string | null;
  /** An operation holds the app (install, update, restore). */
  busy(appId: string): boolean;
  notify(title: string, message: string, type: 'info' | 'warning'): Promise<void>;
  log(message: string): void;
}

const MIB = 1024 * 1024;
/** Checks that retry the start's clearing of a container Incus refused. */
const START_ATTEMPTS = 4;
const CLEARED = { 'limits.memory': '', 'limits.memory.enforce': '', [MEMORY_THROTTLE_MARK]: '' };

/** A `/proc/meminfo` value in kB; 0 when it is missing. */
export function memInfoKB(meminfo: string, key: string): number {
  const match = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'));
  return match ? parseInt(match[1], 10) : 0;
}

const isAppContainer = (name: string) => name.startsWith('app-') || name.startsWith('ye-app-');

/** A soft limit an earlier version's throttle left (it set no mark). */
function legacyLimit(config: Record<string, string>): boolean {
  return Boolean(config['limits.memory']) && config['limits.memory.enforce'] === 'soft';
}

export function createMemoryThrottle(deps: MemoryThrottleDeps) {
  let throttled = false;
  let running = false;
  /** The start's clearing has run; afterwards only the containers Incus refused are tried again (`startPending`). */
  let started = false;
  const startPending = new Set<string>();
  let startAttempts = 0;

  async function instances(): Promise<Instance[]> {
    const answer = await deps.incus<Instance[]>('GET', '/1.0/instances?recursion=1');
    if (answer.type === 'error' || !Array.isArray(answer.metadata)) throw new Error(answer.error || 'Incus listed no instances');
    return answer.metadata;
  }

  const heldApp = (config: Record<string, string>) => {
    const appId = config['user.youeye.app_id'];
    return Boolean(appId && deps.busy(appId));
  };

  /**
   * Clear limits: every container with the mark, whatever its name (an update's rollback copy carries its app's
   * config), or only those of apps an operation holds (`heldOnly`), or only the named ones (`only`), and at start also
   * the legacy ones on app containers. Failures are logged; the names Incus refused are returned. A container cleared
   * here is no longer waiting for the start's clearing.
   */
  async function clear(why: string, options: { legacy?: boolean; heldOnly?: boolean; only?: Set<string> } = {}): Promise<Set<string>> {
    const failed = new Set<string>();
    for (const instance of await instances()) {
      const config = instance.config ?? {};
      const marked = MEMORY_THROTTLE_MARK in config;
      if (options.only && !options.only.has(instance.name)) continue;
      if (!marked && !(options.legacy && isAppContainer(instance.name) && legacyLimit(config))) continue;
      if (options.heldOnly && !heldApp(config)) continue;
      const answer = await deps.incus('PATCH', `/1.0/instances/${encodeURIComponent(instance.name)}`, { config: CLEARED })
        .then(async (answer) => { await deps.wait(answer, `Lifting the memory limit of ${instance.name}`); return answer; })
        .catch((error: unknown) => ({ type: 'error', error: error instanceof Error ? error.message : String(error) }));
      if (answer.type === 'error') {
        failed.add(instance.name);
        deps.log(`could not lift the memory limit of ${instance.name}: ${answer.error || 'Incus refused'}`);
        continue;
      }
      startPending.delete(instance.name);
      deps.log(`lifted the memory limit of ${instance.name} (${config['limits.memory'] || 'none'}${marked ? '' : ', left by an earlier version'}; ${why})`);
    }
    return failed;
  }

  async function enter(availableKB: number): Promise<void> {
    deps.log(`entering throttle mode: available ${Math.round(availableKB / 1024)} MB`);
    let limited = 0;
    for (const instance of await instances()) {
      if (!isAppContainer(instance.name) || instance.status !== 'Running') continue;
      const config = instance.config ?? {};
      if (heldApp(config)) continue;
      // An owner's own hard limit stays as it is.
      if (config['limits.memory'] && !(MEMORY_THROTTLE_MARK in config) && config['limits.memory.enforce'] !== 'soft') continue;
      try {
        const state = await deps.incus<{ memory?: { usage?: number } }>('GET', `/1.0/instances/${encodeURIComponent(instance.name)}/state`);
        const usage = state.metadata?.memory?.usage ?? 0;
        if (!usage) continue;
        const limit = `${Math.max(THROTTLE_FLOOR_MIB, Math.ceil(usage / MIB))}MiB`;
        const answer = await deps.incus('PATCH', `/1.0/instances/${encodeURIComponent(instance.name)}`, {
          config: { 'limits.memory': limit, 'limits.memory.enforce': 'soft', [MEMORY_THROTTLE_MARK]: limit },
        });
        if (answer.type === 'error') throw new Error(answer.error || 'Incus refused');
        await deps.wait(answer, `Limiting the memory of ${instance.name}`);
        // Its earlier limit is replaced by this one: the start's clearing no longer applies to it.
        startPending.delete(instance.name);
        limited++;
      } catch (error) {
        deps.log(`could not limit the memory of ${instance.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (limited > 0) {
      await deps.notify('Server memory is low',
        'Apps are running slower to stay stable. Consider closing unused apps or adding more RAM.', 'warning');
    }
  }

  /** One check: called every 15 s. */
  async function check(): Promise<void> {
    if (running) return;
    running = true;
    try {
      if (!started) {
        for (const name of await clear('Control Panel start', { legacy: true })) startPending.add(name);
        started = true;
      } else if (startPending.size > 0) {
        // Only the containers Incus refused, a few times: never a limit this run has set since.
        const failed = await clear('Control Panel start', { legacy: true, only: new Set(startPending) });
        if (++startAttempts >= START_ATTEMPTS - 1) startPending.clear();
        else for (const name of [...startPending]) if (!failed.has(name)) startPending.delete(name);
      }
      const meminfo = deps.meminfo();
      if (meminfo === null) return;
      const availableKB = memInfoKB(meminfo, 'MemAvailable') + memInfoKB(meminfo, 'SwapFree');
      if (availableKB < THROTTLE_ENTER_KB && !throttled) {
        throttled = true;
        await enter(availableKB);
      } else if (throttled && availableKB <= THROTTLE_EXIT_KB) {
        // Still throttled: an app an operation took since (an update, a restore) gets its limit lifted.
        await clear('an app operation started', { heldOnly: true });
      } else if (availableKB > THROTTLE_EXIT_KB && throttled) {
        deps.log(`leaving throttle mode: available ${Math.round(availableKB / 1024)} MB`);
        // Throttled until Incus lists the containers: a failed listing is tried again at the next check.
        await clear('memory recovered');
        throttled = false;
        await deps.notify('Memory recovered', 'All apps running at full speed again.', 'info');
      }
    } catch (error) {
      deps.log(`check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  }

  return { check };
}
