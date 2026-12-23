import { isPlatformDatabaseUnavailable } from '../postgres/platform-transport';

export function transient(error: unknown): string | null {
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    if (e.name === 'SpineTransportError') return 'Spine did not answer.';
    if (e.message.startsWith('Incus authenticated API readiness exhausted')) return 'Incus was not ready.';
  }
  return isPlatformDatabaseUnavailable(error) ? 'The system database was unavailable.' : null;
}
