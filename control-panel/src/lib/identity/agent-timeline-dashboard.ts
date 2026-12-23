import { createHash } from 'node:crypto';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import { signDashboardTimelineRequest } from './tokens';

/**
 * YouEye ID asking the dashboard about a person's timeline key for their agents (docs/youeye-id.md, "Timeline entries
 * for agents"): the dashboard keeps the PIN's salt and the timeline key's hash, YouEye ID the grants. Each request is
 * signed by YouEye ID (lib/identity/tokens.ts signDashboardTimelineRequest) and goes to the dashboard's own port, which
 * youeye-id's network rules already let it reach. The dashboard answers and keeps nothing:
 *
 * - `wrap`: checks the PIN (a few wrong ones, then a wait) and wraps the PIN-derived timeline key to each seal key given (shared/agent-timeline-seal.ts);
 * - `status`: whether the person has a timeline PIN, and its epoch (changes with every new PIN).
 *
 * Runs in YouEye ID only.
 */

export type TimelineWrapAnswer =
  | { status: 'ok'; wraps: Record<string, string>; epoch: string }
  | { status: 'wrong-pin' | 'no-pin' | 'wait' };

export interface TimelineStatusAnswer { pinSet: boolean; epoch: string | null }

/** The dashboard could not be asked, or answered something else. */
export class DashboardTimelineUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DashboardTimelineUnavailable';
  }
}

type Transport = (action: 'wrap' | 'status', body: string, assertion: string, timeoutMs: number) => Promise<{ status: number; json: unknown }>;

const transportKey = Symbol.for('youeye.identity.dashboard-timeline-transport');
const holder = globalThis as typeof globalThis & { [transportKey]?: Transport };

/** For specs: answer the dashboard's requests here (undefined puts the real one back). */
export function setDashboardTimelineTransport(transport: Transport | undefined): void {
  holder[transportKey] = transport;
}

const httpTransport: Transport = async (action, body, assertion, timeoutMs) => {
  const base = (process.env.UI_INTERNAL_URL || `http://youeye-ui.${CONTAINER_DOMAIN}:3000`).replace(/\/$/, '');
  const response = await fetch(`${base}/api/agent-timeline/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${assertion}` },
    body,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
};

async function ask(action: 'wrap' | 'status', identityId: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const body = JSON.stringify({ identity: identityId, ...payload });
  let answer: { status: number; json: unknown };
  try {
    const assertion = await signDashboardTimelineRequest(identityId, createHash('sha256').update(body, 'utf8').digest('base64url'), action);
    answer = await (holder[transportKey] ?? httpTransport)(action, body, assertion, timeoutMs);
  } catch {
    throw new DashboardTimelineUnavailable('The dashboard did not answer');
  }
  if (answer.status !== 200 || !answer.json || typeof answer.json !== 'object') {
    throw new DashboardTimelineUnavailable(`The dashboard answered ${answer.status}`);
  }
  return answer.json;
}

/** The PIN checked, and the timeline key wrapped to each of `keys`. */
export async function wrapTimelineKey(identityId: string, pin: string, keys: { id: string; publicKey: string }[]): Promise<TimelineWrapAnswer> {
  // The PIN's key derivation takes a moment on a small box.
  const json = await ask('wrap', identityId, { pin, keys }, 20_000) as Partial<{ status: string; wraps: Record<string, unknown>; epoch: unknown }>;
  if (json.status === 'wrong-pin' || json.status === 'no-pin' || json.status === 'wait') return { status: json.status };
  if (json.status !== 'ok' || typeof json.epoch !== 'string' || !json.wraps || typeof json.wraps !== 'object') {
    throw new DashboardTimelineUnavailable('The dashboard answered without the wrapped key');
  }
  const wraps: Record<string, string> = {};
  for (const key of keys) {
    const wrapped = json.wraps[key.id];
    if (typeof wrapped !== 'string' || !/^[A-Za-z0-9_-]{60,300}$/.test(wrapped)) {
      throw new DashboardTimelineUnavailable('The dashboard answered without the wrapped key');
    }
    wraps[key.id] = wrapped;
  }
  return { status: 'ok', wraps, epoch: json.epoch };
}

/** Whether the person has a timeline PIN, and its epoch. */
export async function timelineStatus(identityId: string, timeoutMs = 3_000): Promise<TimelineStatusAnswer> {
  const json = await ask('status', identityId, {}, timeoutMs) as Partial<{ pinSet: unknown; epoch: unknown }>;
  if (typeof json.pinSet !== 'boolean') throw new DashboardTimelineUnavailable('The dashboard answered without the PIN state');
  return { pinSet: json.pinSet, epoch: typeof json.epoch === 'string' ? json.epoch : null };
}
