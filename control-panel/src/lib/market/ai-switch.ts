import type { InstallMetadata } from './types';

/**
 * Whether a person turned AI off for an app. `aiConnection.turnedOff` says so since 0.14; before, a key that is off for
 * an app that runs, with nothing of a start or stop left to finish, is that: an older YouEye's stop turned the key off
 * with the app, and its failed start as unfinished.
 */
export function aiTurnedOff(meta: Pick<InstallMetadata, 'aiConnection' | 'enabled' | 'desiredState' | 'lifecycleOperation'>): boolean {
  const connection = meta.aiConnection;
  if (connection?.turnedOff !== undefined) return connection.turnedOff;
  return connection?.state === 'disabled' && meta.enabled !== false && meta.desiredState !== 'stopped'
    && (meta.lifecycleOperation?.state ?? 'completed') === 'completed';
}
