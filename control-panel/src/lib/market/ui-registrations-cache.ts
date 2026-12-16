/**
 * The dashboard's app registrations (`youeye_ui.apps`: each app's id and connections), as the reconciler reads them
 * with a psql exec in youeye-postgres. The Control Panel's own database connection can't read them (they are in
 * the dashboard's database), so the list is kept between passes instead of read every 30 s:
 * - until the Control Panel changes a registration itself (registers or unregisters an app, pushes its
 *   connections): every such write calls `forgetUIRegistrations()`;
 * - until youeye-ui or youeye-postgres starts again (their `last_used_at`, part of `key`);
 * - and 10 minutes at most, for a change made anywhere else.
 * Kept on `globalThis`: the writers run in route bundles, the reconciler in the instrumentation hook's.
 */

/** How long a read list is used at most. */
export const UI_REGISTRATIONS_MAX_AGE_MS = 10 * 60_000;

type Registrations = Map<string, unknown>;
interface Kept { at: number; key: string; list: Registrations }
interface Holder { kept?: Kept; generation: number }

const HOLDER = Symbol.for('youeye.ui-registrations');
function holder(): Holder {
  const global = globalThis as unknown as Record<symbol, Holder | undefined>;
  return global[HOLDER] ??= { generation: 0 };
}

/** The Control Panel changed a registration: the next pass reads the list again. */
export function forgetUIRegistrations(): void {
  const state = holder();
  state.generation++;
  state.kept = undefined;
}

/**
 * The registrations for this pass: the kept list when it is still good for `key`, else a new `read()` (kept unless
 * a registration changed while it ran). `fresh` says whether it was read now.
 */
export async function uiRegistrationsFor(
  key: string,
  read: () => Promise<Registrations>,
  now = Date.now(),
): Promise<{ list: Registrations; fresh: boolean }> {
  const state = holder();
  const kept = state.kept;
  if (kept && kept.key === key && now - kept.at >= 0 && now - kept.at < UI_REGISTRATIONS_MAX_AGE_MS) {
    return { list: kept.list, fresh: false };
  }
  const generation = state.generation;
  const list = await read();
  if (state.generation === generation) state.kept = { at: now, key, list };
  return { list, fresh: true };
}
