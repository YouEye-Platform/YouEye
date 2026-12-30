/**
 * The Control Panel's side of the dashboard's `/api/ui-bridge/app-notify` (docs/app-notifications.md): which apps may
 * send, the box's people, the messages that wait to be sorted and the ones YouEye fetched itself. The dashboard never
 * calls the Control Panel; `notify-keeper.ts` asks it.
 */
import { readFile } from 'node:fs/promises';
import type {
  AppNotifyProjection, NoticeDeliveries, NotifyBridgeState, NotifyDirectoryPerson, WaitingNotice,
} from '../../../../shared/app-notify';

const TOKEN_FILE = '/etc/youeye/ui-bridge-token';
const TIMEOUT_MS = 10_000;

/** The dashboard did not take what it was told: `status` is its answer, absent when it gave none. */
export class NotifyBridgeError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'NotifyBridgeError';
  }
}

export interface NotifyBridge {
  state(): Promise<NotifyBridgeState>;
  /** Null: taken; a number: the dashboard holds that revision, which is not older. */
  publish(projection: AppNotifyProjection): Promise<number | null>;
  remove(appId: string): Promise<void>;
  savePeople(people: readonly NotifyDirectoryPerson[]): Promise<void>;
  waiting(appId: string): Promise<WaitingNotice[]>;
  deliver(appId: string, batch: NoticeDeliveries): Promise<void>;
  /** A message sent as the app would, with its own token, for one person. */
  sendTest(token: string, username: string, title: string, message: string): Promise<void>;
}

async function dashboard(): Promise<string> {
  const { getSystemStaticIP } = await import('@/lib/incus/static-ips');
  const address = await getSystemStaticIP('youeye-ui');
  if (!address) throw new NotifyBridgeError('the dashboard\'s address could not be read');
  return `http://${address}:3000`;
}

async function call(path: string, init: { method: string; headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; data: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${await dashboard()}${path}`, {
      method: init.method,
      headers: { ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch (error) {
    if (error instanceof NotifyBridgeError) throw error;
    throw new NotifyBridgeError('the dashboard did not answer');
  }
  return { status: response.status, data: await response.json().catch(() => null) };
}

async function bridge(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  const token = (await readFile(TOKEN_FILE, 'utf8').catch(() => '')).trim();
  if (!token) throw new NotifyBridgeError('the dashboard bridge token is not there yet');
  return call(`/api/ui-bridge/app-notify${path}`, { method, headers: { 'X-UI-Bridge-Token': token }, body });
}

function accepted(answer: { status: number; data: unknown }): unknown {
  if (answer.status >= 200 && answer.status < 300) return answer.data;
  const error = (answer.data as { error?: unknown } | null)?.error;
  throw new NotifyBridgeError(`the dashboard answered ${answer.status}${typeof error === 'string' ? `: ${error}` : ''}`, answer.status);
}

export const dashboardNotifyBridge: NotifyBridge = {
  state: async () => accepted(await bridge('GET', '')) as NotifyBridgeState,
  publish: async (projection) => {
    const answer = await bridge('POST', `/${encodeURIComponent(projection.appId)}`, projection);
    const revision = (answer.data as { revision?: unknown } | null)?.revision;
    if (answer.status === 409 && typeof revision === 'number' && Number.isSafeInteger(revision)) return revision;
    accepted(answer);
    return null;
  },
  remove: async (appId) => { accepted(await bridge('DELETE', `/${encodeURIComponent(appId)}`)); },
  savePeople: async (people) => { accepted(await bridge('PUT', '', { people })); },
  waiting: async (appId) => (accepted(await bridge('GET', `/${encodeURIComponent(appId)}/messages`)) as { messages: WaitingNotice[] }).messages,
  deliver: async (appId, batch) => { accepted(await bridge('POST', `/${encodeURIComponent(appId)}/messages`, batch)); },
  sendTest: async (token, username, title, message) => {
    accepted(await call('/api/apps/v1/notify/gotify/message', { method: 'POST', headers: { 'X-Gotify-Key': token }, body: { title, message, to: username } }));
  },
};
