export interface PointerIdentityChange { oldIssuer: string; newIssuer: string }

/**
 * The change failed and putting the old name back failed too: the box is between the two names. The caller keeps its
 * journal so the restore runs again (lib/reconfigure/recovery.ts); `cause` is the restore's failure, `failure` the
 * change's own.
 */
export class IdentityRecoveryIncompleteError extends Error {
  constructor(readonly failure: unknown, cause: unknown) {
    super('The name change failed and the previous name could not be put back yet', { cause });
    this.name = 'IdentityRecoveryIncompleteError';
  }
}

/** Keep the identity transition and the platform's routing/configuration change together. */
export async function changePointerIdentity(
  change: PointerIdentityChange,
  operations: {
    transition: (change: PointerIdentityChange, checkOnly: boolean) => Promise<'ready' | 'changed' | 'already-applied'>;
    apply: () => Promise<void>;
    restore: () => Promise<void>;
    start: () => Promise<void>;
  },
): Promise<void> {
  // The caller also preflights before its first mutation. Recheck at the write boundary.
  await operations.transition(change, true);
  let transitionAttempted = false;
  try {
    await operations.apply();
    transitionAttempted = true;
    await operations.transition(change, false);
    await operations.start();
  } catch (failure) {
    // A failed exec response may have committed. Read-only checks distinguish that case
    // from an unchanged database before attempting the exact reverse transition.
    try {
      await operations.restore();
      if (transitionAttempted) {
        if (await operations.transition(change, true) === 'already-applied') {
          await operations.transition({ oldIssuer: change.newIssuer, newIssuer: change.oldIssuer }, false);
        }
      }
      await operations.start();
    } catch (recoveryFailure) {
      throw new IdentityRecoveryIncompleteError(failure, recoveryFailure);
    }
    throw failure;
  }
}
