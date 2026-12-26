/**
 * Incus operations: the one wait every caller uses (`waitForIncusOperation`), and the operations still running on an
 * app's instances.
 *
 * Incus operations still running on an app's instances. Incus keeps an operation going after the request that started
 * it is gone: an install's create, cut by a Control Panel restart, goes on creating the instance, and a second create
 * of the same name meanwhile fails with "Instance is busy running a "create" operation". Before an install creates an
 * instance, and before the cleanup of an interrupted install, what still runs on those names is waited out (bounded),
 * then cancelled where Incus allows it.
 */
import { incusRequest } from './server';

/** Incus status codes of an operation that has not ended: created, running, cancelling, pending. */
const UNFINISHED = new Set([100, 103, 104, 105]);

export interface IncusOperation {
  id: string;
  class?: string;
  description?: string;
  status?: string;
  status_code: number;
  may_cancel?: boolean;
  err?: string;
  resources?: Record<string, string[]> | null;
}

export interface OperationWaitResult {
  /** Operations that ended while waited for (successfully or not). */
  ended: string[];
  /** Operations cancelled after the bound. */
  cancelled: string[];
  /** Operations still running after the bound and the cancel: the caller must not go ahead. */
  remaining: string[];
}

export interface OperationWaitOptions {
  /** How long the operations together may take before they are cancelled (default 10 minutes). */
  timeoutSec?: number;
  /** How long a cancel may take to end its operation (default 60 s). */
  cancelTimeoutSec?: number;
}

/** The instance an operation resource path names (`/1.0/instances/<name>`, also `?project=` or a snapshot of it). */
function instanceOf(resource: string): string | undefined {
  const match = /^\/1\.0\/(?:instances|containers)\/([^/?]+)/.exec(resource);
  return match ? decodeURIComponent(match[1]) : undefined;
}

/** The operations that have not ended and touch one of `names`. Throws when Incus cannot list them. */
export async function unfinishedInstanceOperations(names: string[]): Promise<IncusOperation[]> {
  if (names.length === 0) return [];
  const wanted = new Set(names);
  const listed = await incusRequest<Record<string, IncusOperation[] | null>>('GET', '/1.0/operations?recursion=1');
  if (listed.type === 'error' || !listed.metadata || typeof listed.metadata !== 'object') {
    throw new Error(`Incus operations could not be listed: ${listed.error || listed.status || 'no answer'}`);
  }
  const found = new Map<string, IncusOperation>();
  for (const group of Object.values(listed.metadata)) {
    for (const operation of group ?? []) {
      if (!operation?.id || !UNFINISHED.has(operation.status_code)) continue;
      const resources = Object.values(operation.resources ?? {}).flat();
      if (resources.some((resource) => wanted.has(instanceOf(resource) ?? ''))) found.set(operation.id, operation);
    }
  }
  return [...found.values()];
}

/** How an operation ended when it did not succeed. `request`: Incus refused the request that would start it. */
export type IncusOperationOutcome = 'failure' | 'cancelled' | 'timeout' | 'request';

/** An Incus operation that failed, was cancelled, was refused, or did not end in time; `message` names it and why. */
export class IncusOperationError extends Error {
  constructor(
    message: string,
    readonly outcome: IncusOperationOutcome,
    readonly reason?: string,
    /** The failed operation's own metadata (an exec's `return` code, for one). */
    readonly metadata?: Record<string, unknown>,
    /** The request that got no answer, when that is why the operation could not be followed. */
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'IncusOperationError';
  }
}

/** What an Incus request answers: an async answer names its operation. */
export interface IncusAnswer {
  type?: string;
  status?: string;
  status_code?: number;
  error_code?: number;
  error?: string;
  operation?: string;
  metadata?: unknown;
}

/** The longest single server-side wait: shorter than any socket timeout on the way. */
const WAIT_CHUNK_SECONDS = 30;

/** How a wait asks Incus (`incusRequest` unless a caller has its own, such as execCommand's transport). */
export type OperationRequest = (method: string, path: string, body?: undefined, options?: { timeout?: number }) => Promise<IncusAnswer>;
/** Failed wait requests in a row (a socket error, Incus restarting) before the wait gives up. */
const WAIT_REQUEST_FAILURES = 3;

const pauseMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function operationPath(operation: string): string {
  return operation.startsWith('/') ? operation : `/1.0/operations/${encodeURIComponent(operation)}`;
}

function isNotFound(answer: IncusAnswer): boolean {
  return answer.status_code === 404 || answer.error_code === 404;
}

/**
 * Wait for an Incus operation to end, at most `seconds`, and return its metadata (an exec's `return`, a create's
 * fingerprint…). `operation` is an operation path or id, or a whole Incus answer: an error answer throws with
 * Incus's reason, a sync answer returns its metadata at once, and an async answer is waited for.
 *
 * The wait is Incus's own (`/wait?timeout=`), in chunks of at most 30 s so no socket times out first. `Failure` and
 * `Cancelled` throw with Incus's `err`; an operation still running at the bound throws (outcome `timeout`), and so do
 * three failed wait requests in a row. An operation Incus no longer knows (it forgets one a few seconds after it
 * ended) has ended with an outcome nobody can read any more: `null`.
 */
export async function waitForIncusOperation(
  operation: string | IncusAnswer,
  seconds: number,
  label = 'Incus operation',
  options: { request?: OperationRequest } = {},
): Promise<Record<string, unknown> | null> {
  const request = options.request ?? incusRequest;
  let path: string;
  if (typeof operation === 'string') {
    path = operationPath(operation);
  } else {
    if (operation.type === 'error') {
      const reason = operation.error?.trim() || operation.status?.trim() || 'refused';
      throw new IncusOperationError(`${label} failed: ${reason}`, 'request', reason);
    }
    if (operation.type !== 'async' || !operation.operation) {
      const metadata = operation.metadata;
      return metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : null;
    }
    path = operationPath(operation.operation);
  }
  const bound = Math.max(1, Math.ceil(seconds));
  const deadline = Date.now() + bound * 1000;
  // Both the clock and the seconds asked of Incus bound the wait: Incus answers a wait early only when the operation
  // ended, so the two agree, and an answer that comes back early anyway can never make the loop spin.
  let asked = 0;
  let failures = 0;
  let lastFailure = '';
  let unanswered: unknown;
  for (;;) {
    const left = Math.min(Math.ceil((deadline - Date.now()) / 1000), bound - asked);
    if (left < 1) break;
    const chunk = Math.min(WAIT_CHUNK_SECONDS, left);
    asked += chunk;
    let waited: IncusAnswer;
    try {
      waited = await request('GET', `${path}/wait?timeout=${chunk}`, undefined, { timeout: (chunk + 10) * 1000 });
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
      unanswered = error;
      if (++failures >= WAIT_REQUEST_FAILURES) break;
      await pauseMs(500);
      continue;
    }
    if (waited.type === 'error') {
      if (isNotFound(waited)) return null;
      lastFailure = waited.error?.trim() || waited.status?.trim() || 'error';
      unanswered = undefined;
      if (++failures >= WAIT_REQUEST_FAILURES) break;
      await pauseMs(500);
      continue;
    }
    failures = 0;
    const op = (waited.metadata ?? {}) as { status?: string; status_code?: number; err?: string; metadata?: unknown };
    const status = (op.status ?? '').toLowerCase();
    const code = op.status_code ?? 0;
    if (status === 'success' || code === 200) {
      return op.metadata && typeof op.metadata === 'object' ? op.metadata as Record<string, unknown> : {};
    }
    if (status === 'failure' || code === 400) {
      const reason = op.err?.trim() || 'no reason given';
      const metadata = op.metadata && typeof op.metadata === 'object' ? op.metadata as Record<string, unknown> : undefined;
      throw new IncusOperationError(`${label} failed: ${reason}`, 'failure', reason, metadata);
    }
    if (status === 'cancelled' || status === 'canceled' || code === 401) {
      const reason = op.err?.trim() || 'cancelled';
      throw new IncusOperationError(`${label} was cancelled: ${reason}`, 'cancelled', reason);
    }
  }
  if (failures >= WAIT_REQUEST_FAILURES) {
    throw new IncusOperationError(`${label} could not be followed: ${lastFailure}`, 'timeout', lastFailure, undefined,
      { cause: unanswered });
  }
  throw new IncusOperationError(`${label} did not finish within ${bound} s`, 'timeout');
}

/** Wait for one operation up to `seconds`; true when it ended (whatever its outcome). */
async function waitFor(id: string, seconds: number): Promise<boolean> {
  try {
    await waitForIncusOperation(id, seconds);
    return true;
  } catch (error) {
    return !(error instanceof IncusOperationError) || error.outcome !== 'timeout';
  }
}

/**
 * Wait out every operation still running on `names`: each is waited for until the bound, then cancelled (an
 * operation Incus can cancel) and waited for again. What runs on after that is returned in `remaining`.
 */
export async function waitOutInstanceOperations(names: string[], options: OperationWaitOptions = {}): Promise<OperationWaitResult> {
  const result: OperationWaitResult = { ended: [], cancelled: [], remaining: [] };
  const operations = await unfinishedInstanceOperations(names);
  if (operations.length === 0) return result;
  const deadline = Date.now() + (options.timeoutSec ?? 600) * 1000;
  for (const operation of operations) {
    const left = (deadline - Date.now()) / 1000;
    if (left >= 1 && await waitFor(operation.id, left)) {
      result.ended.push(operation.id);
      continue;
    }
    const cancel = await incusRequest('DELETE', `/1.0/operations/${encodeURIComponent(operation.id)}`);
    if (cancel.type === 'error' && cancel.status_code !== 404 && cancel.error_code !== 404) {
      console.warn(`[incus] operation ${operation.id} (${operation.description ?? operation.class ?? 'unknown'}) could not be cancelled: ${cancel.error || cancel.status}`);
    }
    if (await waitFor(operation.id, options.cancelTimeoutSec ?? 60)) result.cancelled.push(operation.id);
    else result.remaining.push(operation.id);
  }
  return result;
}
