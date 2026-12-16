/**
 * Whether a stopped container was stopped while the box ran, or has not been started yet since the boot (shared by
 * lib/health/box-ready.ts and lib/apps/pihole-ready.ts; no I/O).
 */

/** An instance as Incus describes it (GET /1.0/instances/<name>). */
export interface StoppedCheckInstance {
  status?: string;
  config?: Record<string, string> | null;
}

/**
 * `stopped` or `not-started` for a stopped container, null for any other. Incus keeps `volatile.last_state.power` at
 * RUNNING for a container that ran when the box went down (a shutdown or a power cut), until it is started again, and
 * sets STOPPED when it is stopped while the box runs. So RUNNING on a stopped container is one not started yet since
 * the boot (Spine starts Pi-hole then: its `boot.autostart` is false), anything else one that was stopped.
 */
export function stoppedAnswer(instance: StoppedCheckInstance): 'stopped' | 'not-started' | null {
  if (instance.status !== 'Stopped') return null;
  return instance.config?.['volatile.last_state.power'] === 'RUNNING' ? 'not-started' : 'stopped';
}
