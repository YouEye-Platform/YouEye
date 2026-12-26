/** What the transport says when Incus refused, dropped (also halfway through its answer) or never answered a request. */
const NOT_ANSWERING = /\bSocket (?:connection |absolute )?timeout\b|^Socket error: .*(?:\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOENT|ENETUNREACH|EHOSTUNREACH)\b|socket hang up)|^Incus response interrupted$|^Failed to parse Incus response$|^Incus request queue is full$|^Incus authenticated API readiness exhausted/;
/** A command in a container that Incus could not start or see end in time: the box is too busy for it. */
const TOO_BUSY = new Set(['ExecTimeoutError', 'ExecNotStartedError']);

/**
 * Whether `error` (or one of its causes) is Incus not answering, or not in time: right after a start, or on a very busy
 * box. The work itself found nothing wrong, so the same work can succeed a little later.
 */
export function incusNotAnswering(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth++) {
    if (TOO_BUSY.has(current.name) || NOT_ANSWERING.test(current.message)
      || (current as { incusNotAnswering?: unknown }).incusNotAnswering === true) return true;
  }
  return false;
}

/** A command in the platform database's container got no answer in time; an app update backs out as for any failure. */
export const DATABASE_COMMAND_TIMEOUT = 'database-command-timeout';
/** What a timed-out command was, as its message names it; null for any other message. */
export function timedOutDatabaseCommand(message: string | undefined): { command: string; seconds: number } | null {
  const match = /^App PostgreSQL checkpoint: database-command-timeout \(([a-z_]{1,20}) did not finish within (\d{1,5}) s\)$/.exec(message ?? '');
  return match ? { command: match[1], seconds: Number(match[2]) } : null;
}
