/**
 * Swap-aware memory throttling of apps. When the host's available memory and free swap together fall under 1 GB,
 * each running app container gets a soft memory limit at its current use (Incus `limits.memory` with
 * `limits.memory.enforce=soft`, the cgroup's `memory.high`): the kernel reclaims from it before the box runs out.
 * Over 2 GB the limits go again.
 *
 * - The containers of an app an operation holds (an install, an update, a restore) are left alone, and lose a limit
 *   set before the operation took the app: a container that has just started uses a few MiB, and a limit at that size
 *   starves it (a machine-learning sidecar got 64 MiB).
 * - An app that serves AI models is never limited: a model that loads would be pushed into swap, which keeps memory low
 *   and the limit on, and the model never answers. While the install records cannot be read nobody is limited; the next
 *   check tries again.
 * - A limit is never under 256 MiB.
 * - While the box stays low, a limited container whose memory and swap together have grown by a quarter, and by at
 *   least 256 MiB, since it was limited loses its limit and stays free until the box has recovered. A stopped container
 *   loses its limit too: its next start is not held at its old size.
 * - A limit Incus does not lift (a container that is stopping) is tried again at every check until it is gone.
 * - The notice names the app that uses the most memory and swap, also one that is not limited.
 * - Every limit set here carries `user.youeye.memory_throttle`, and the release clears every container with the mark,
 *   read from Incus, whatever its name (an update's rollback copy keeps its app's config): a Control Panel restart
 *   (each Control Panel update) never leaves a limit on. A marked container can come back after the release (an
 *   update's rollback renames its copy to the app's name), so while memory is fine the marks are looked for every
 *   10 minutes too.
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
  /** The installed apps that serve AI models; throws when the install records cannot be read. */
  aiApps(): Promise<Set<string>>;
  /** The app's name on this box; null when it has none that can be read. */
  appName(appId: string): Promise<string | null>;
  notify(title: string, message: string, type: 'info' | 'warning'): Promise<void>;
  log(message: string): void;
}

const MIB = 1024 * 1024;
const APP_TAG = 'user.youeye.app_id';
/** A limited container that grew by less than this keeps its limit. */
const GROWTH_FLOOR = 256 * MIB;
/** Checks that retry the start's clearing of a container Incus refused. */
const START_ATTEMPTS = 4;
/** While memory is fine, every how many checks (15 s apart) the marks are looked for: every 10 minutes. */
export const CALM_LOOK_CHECKS = 40;
const CLEARED = { 'limits.memory': '', 'limits.memory.enforce': '', [MEMORY_THROTTLE_MARK]: '' };

/** A `/proc/meminfo` value in kB; 0 when it is missing. */
export function memInfoKB(meminfo: string, key: string): number {
  const match = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'));
  return match ? parseInt(match[1], 10) : 0;
}

const size = (bytes: number) => bytes >= 1024 * MIB ? `${(bytes / (1024 * MIB)).toFixed(1)} GB` : `${Math.round(bytes / MIB)} MB`;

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
  /** The checks since the marks were last looked for while memory was fine. */
  let calmChecks = 0;
  /** The containers this run limited, with the memory and swap each used then, in bytes. */
  const limited = new Map<string, number>();
  /** The containers whose limit Incus did not lift, with the reason it goes. */
  const refused = new Map<string, string>();

  async function instances(): Promise<Instance[]> {
    const answer = await deps.incus<Instance[]>('GET', '/1.0/instances?recursion=1');
    if (answer.type === 'error' || !Array.isArray(answer.metadata)) throw new Error(answer.error || 'Incus listed no instances');
    return answer.metadata;
  }

  const heldApp = (config: Record<string, string>) => {
    const appId = config[APP_TAG];
    return Boolean(appId && deps.busy(appId));
  };

  /** What a container uses, in bytes of memory and of swap. */
  async function memoryOf(name: string): Promise<{ memory: number; total: number }> {
    const answer = await deps.incus<{ memory?: { usage?: number; swap_usage?: number } }>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
    const memory = answer.metadata?.memory?.usage ?? 0;
    return { memory, total: memory + (answer.metadata?.memory?.swap_usage ?? 0) };
  }

  /** Take a container's limit and mark off, with one line when it is done; Incus' reason when it refuses. */
  async function lift(instance: Instance, why: string): Promise<string | null> {
    const config = instance.config ?? {};
    try {
      const answer = await deps.incus('PATCH', `/1.0/instances/${encodeURIComponent(instance.name)}`, { config: CLEARED });
      if (answer.type === 'error') return answer.error || 'Incus refused';
      await deps.wait(answer, `Lifting the memory limit of ${instance.name}`);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    startPending.delete(instance.name);
    refused.delete(instance.name);
    limited.delete(instance.name);
    deps.log(`lifted the memory limit of ${instance.name} (${config['limits.memory'] || 'none'}${MEMORY_THROTTLE_MARK in config ? '' : ', left by an earlier version'}; ${why})`);
    return null;
  }

  /**
   * The start's clearing: every container with the mark, whatever its name, and the legacy limits on app containers, or
   * of those only the named ones (`only`). Failures are logged; the names Incus refused are returned, with whether they
   * carry the mark.
   */
  async function clearAtStart(only?: Set<string>): Promise<Map<string, boolean>> {
    const failed = new Map<string, boolean>();
    for (const instance of await instances()) {
      const config = instance.config ?? {};
      if (only && !only.has(instance.name)) continue;
      if (!(MEMORY_THROTTLE_MARK in config) && !(isAppContainer(instance.name) && legacyLimit(config))) continue;
      const error = await lift(instance, 'Control Panel start');
      if (error === null) continue;
      failed.set(instance.name, MEMORY_THROTTLE_MARK in config);
      deps.log(`could not lift the memory limit of ${instance.name}: ${error}`);
    }
    return failed;
  }

  /**
   * Lift the limit of each marked container `reason` gives a reason for, whatever its name (an update's rollback copy
   * carries its app's config), and of those Incus refused before. A refusal is logged once and kept in `refused` for the
   * next check, until Incus takes it or the container or its mark is gone.
   */
  async function release(reason: (instance: Instance) => string | null | Promise<string | null>): Promise<void> {
    const all = await instances();
    const marked = all.filter((instance) => MEMORY_THROTTLE_MARK in (instance.config ?? {}));
    for (const [name, why] of [...refused]) {
      if (marked.some((instance) => instance.name === name)) continue;
      refused.delete(name);
      // Incus finished it after its answer was given up on; a container that is gone needs no line.
      if (all.some((instance) => instance.name === name)) deps.log(`the memory limit of ${name} is gone (${why})`);
    }
    for (const instance of marked) {
      const why = refused.get(instance.name) ?? await reason(instance);
      if (!why) continue;
      const error = await lift(instance, why);
      if (error === null || refused.has(instance.name)) continue;
      refused.set(instance.name, why);
      deps.log(`could not lift the memory limit of ${instance.name}: ${error}; trying again at every check`);
    }
  }

  /** Why a limit goes while memory is still low; null when it stays. */
  async function reasonWhileLow(instance: Instance): Promise<string | null> {
    if (heldApp(instance.config ?? {})) return 'an app operation started';
    if (instance.status === 'Stopped') return 'it is stopped';
    const before = limited.get(instance.name);
    // Left by an earlier run (its start's tries were refused), or it came with a container an update gave back.
    if (before === undefined) return 'it was not set in this spell';
    const { total } = await memoryOf(instance.name).catch(() => ({ total: 0 }));
    if (total - before < Math.max(before / 4, GROWTH_FLOOR)) return null;
    return `it needs more: ${size(total)}, ${size(before)} when it was limited`;
  }

  async function enter(availableKB: number): Promise<void> {
    const aiApps = await deps.aiApps();
    const containers = await instances();
    throttled = true;
    limited.clear();
    deps.log(`entering throttle mode: available ${Math.round(availableKB / 1024)} MB`);
    const usedBy = new Map<string, number>();
    let slowed = false;
    for (const instance of containers) {
      if (!isAppContainer(instance.name) || instance.status !== 'Running') continue;
      const config = instance.config ?? {};
      const appId = config[APP_TAG];
      try {
        const { memory, total } = await memoryOf(instance.name);
        if (appId) usedBy.set(appId, (usedBy.get(appId) ?? 0) + total);
        if (!memory || heldApp(config) || (appId && aiApps.has(appId))) continue;
        // An owner's own hard limit stays as it is.
        if (config['limits.memory'] && !(MEMORY_THROTTLE_MARK in config) && config['limits.memory.enforce'] !== 'soft') continue;
        const limit = `${Math.max(THROTTLE_FLOOR_MIB, Math.ceil(memory / MIB))}MiB`;
        // Kept also when the change is not seen to end: Incus may have set the limit all the same.
        limited.set(instance.name, total);
        const answer = await deps.incus('PATCH', `/1.0/instances/${encodeURIComponent(instance.name)}`, {
          config: { 'limits.memory': limit, 'limits.memory.enforce': 'soft', [MEMORY_THROTTLE_MARK]: limit },
        });
        if (answer.type === 'error') throw new Error(answer.error || 'Incus refused');
        await deps.wait(answer, `Limiting the memory of ${instance.name}`);
        // Its earlier limit is replaced by this one: no earlier clearing applies to it any more.
        startPending.delete(instance.name);
        refused.delete(instance.name);
        slowed = true;
      } catch (error) {
        deps.log(`could not limit the memory of ${instance.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await deps.notify('Server memory is low', [
      slowed ? 'Apps are running slower to stay stable.' : '',
      await usesTheMost(usedBy),
      'Consider closing unused apps or adding more RAM.',
    ].filter(Boolean).join(' '), 'warning');
  }

  /** "Ollama uses the most: 3.2 GB."; empty when nothing was read or the app's name cannot be. */
  async function usesTheMost(usedBy: Map<string, number>): Promise<string> {
    const [top] = [...usedBy].sort((a, b) => b[1] - a[1]);
    if (!top?.[1]) return '';
    const name = (await deps.appName(top[0]).catch(() => null))?.trim();
    return name ? `${name} uses the most: ${size(top[1])}.` : '';
  }

  /** One check: called every 15 s. */
  async function check(): Promise<void> {
    if (running) return;
    running = true;
    try {
      if (!started) {
        for (const name of (await clearAtStart()).keys()) startPending.add(name);
        started = true;
      } else if (startPending.size > 0) {
        // Only the containers Incus refused, a few times: never a limit this run has set since.
        const failed = await clearAtStart(new Set(startPending));
        if (++startAttempts >= START_ATTEMPTS - 1) {
          startPending.clear();
          // One with the mark is a limit of ours: from here on it is tried like any lift Incus refused.
          for (const [name, marked] of failed) if (marked) refused.set(name, refused.get(name) ?? 'Control Panel start');
        } else for (const name of [...startPending]) if (!failed.has(name)) startPending.delete(name);
      }
      const meminfo = deps.meminfo();
      if (meminfo === null) return;
      const availableKB = memInfoKB(meminfo, 'MemAvailable') + memInfoKB(meminfo, 'SwapFree');
      if (!throttled && availableKB < THROTTLE_ENTER_KB) {
        // Throttled once the install records and the containers are read: until then the next check tries again.
        await enter(availableKB);
      } else if (throttled && availableKB <= THROTTLE_EXIT_KB) {
        await release(reasonWhileLow);
      } else if (throttled) {
        deps.log(`leaving throttle mode: available ${Math.round(availableKB / 1024)} MB`);
        // Throttled until Incus lists the containers: a failed listing is tried again at the next check. A container it
        // refuses stays in `refused`.
        await release(() => 'memory recovered');
        throttled = false;
        limited.clear();
        calmChecks = 0;
        await deps.notify('Memory recovered', 'All apps running at full speed again.', 'info');
      } else {
        const due = ++calmChecks >= CALM_LOOK_CHECKS;
        if (due || refused.size > 0) await release(() => due ? 'left behind' : null);
        // A failed listing is tried again at the next check.
        if (due) calmChecks = 0;
      }
    } catch (error) {
      deps.log(`check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  }

  return { check };
}
