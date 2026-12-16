/**
 * A connection that needs its target app running now (a scoped connection: its route goes to the app's address) and
 * found it stopped. Routes answer it 409 with the message ("Start Prowlarr first, then connect"), never 500.
 */
export class ConnectionTargetStoppedError extends Error {
  readonly code = 'connection-target-stopped';
  constructor(readonly targetName: string) {
    super(`Start ${targetName} first, then connect`);
    this.name = 'ConnectionTargetStoppedError';
  }
}

export function isConnectionTargetStopped(error: unknown): error is ConnectionTargetStoppedError {
  return error instanceof ConnectionTargetStoppedError
    || (error instanceof Error && error.name === 'ConnectionTargetStoppedError');
}
