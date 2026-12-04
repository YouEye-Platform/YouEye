/**
 * Who holds an image of the box's Incus store by its fingerprint right now, in this process. An app update and a
 * System container update (Caddy, Pi-hole, PostgreSQL) look up or download their new image and keep the old one as
 * their way back, then rebuild from those fingerprints minutes later. The unused image pruning (image-prune.ts) must
 * not delete such an image in between, although no container names it yet (or any more):
 *
 * - while an operation holds the store (`withImageStoreUse`), the pruning deletes nothing (`imageStoreUser` says
 *   who, the pruning counts it as busy and tries again later);
 * - a deletion runs alone (`deleteWhenStoreUnused`): an operation that starts while one is under way waits for it to
 *   end before it looks up an image, so it never takes an image that is being deleted (it downloads it again).
 *
 * It imports nothing, so the updaters can use it without loading the pruning.
 */

interface ImageStoreState { users: Map<symbol, string>; deletion: Promise<void> | null }
const stateKey = Symbol.for('youeye.image-store-use');
const stateGlobal = globalThis as typeof globalThis & { [stateKey]?: ImageStoreState };
const state = stateGlobal[stateKey] ??= { users: new Map(), deletion: null };

/**
 * Runs `work` as a holder of the image store: first waits for a deletion under way, then no image is deleted until
 * `work` has ended. `what` names the operation in the pruning's log ("an app update").
 */
export async function withImageStoreUse<T>(what: string, work: () => T | Promise<T>): Promise<T> {
  while (state.deletion) await state.deletion;
  // No await between the check above and this: a deletion can't start in between.
  const id = Symbol(what);
  state.users.set(id, what);
  try {
    return await work();
  } finally {
    state.users.delete(id);
  }
}

/** The operation that holds the image store now, or null. */
export function imageStoreUser(): string | null {
  for (const what of state.users.values()) return what;
  return null;
}

/**
 * Runs one deletion when no operation holds the image store, and holds back every operation that starts meanwhile.
 * Returns `{ ran: false }` without running it when one holds the store.
 */
export async function deleteWhenStoreUnused<T>(
  work: () => Promise<T>,
): Promise<{ ran: true; value: T } | { ran: false; user: string }> {
  const user = imageStoreUser();
  if (user) return { ran: false, user };
  if (state.deletion) return { ran: false, user: 'another deletion' };
  let done!: () => void;
  state.deletion = new Promise<void>((resolve) => { done = resolve; });
  try {
    return { ran: true, value: await work() };
  } finally {
    state.deletion = null;
    done();
  }
}
