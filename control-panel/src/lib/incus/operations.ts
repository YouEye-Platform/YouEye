/**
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

/** Wait for one operation up to `seconds`; true when it ended (whatever its outcome). */
async function waitFor(id: string, seconds: number): Promise<boolean> {
  const waited = await incusRequest<IncusOperation>('GET', `/1.0/operations/${encodeURIComponent(id)}/wait?timeout=${Math.max(1, Math.ceil(seconds))}`,
    undefined, { timeout: (Math.ceil(seconds) + 30) * 1000 });
  // An operation Incus no longer knows has ended.
  if (waited.type === 'error') return waited.status_code === 404 || waited.error_code === 404;
  return !UNFINISHED.has(waited.metadata?.status_code ?? 0);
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
