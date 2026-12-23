import { AsyncLocalStorage } from 'node:async_hooks';
import type { SessionPayload } from './session';

/**
 * An admin's AI agent acting through the Control Panel's agent door (`/api/internal/agent-admin`, lib/agents/door.ts):
 * while one of the door's fixed actions runs, `getSession()` answers this admin's session (`authMethod: 'agent'`) and
 * the CSRF check passes (the door's key, its peer and the agent's credential, checked again at YouEye ID, stand in for
 * them), so the action runs as it would in Settings for that admin, through the same code and its checks.
 *
 * The session holds only while the action itself runs: work it leaves behind (a queued install, a timer) carries the
 * async context on, but the flag is cleared when the action ends, so nothing later passes as the admin.
 */
interface Acting { session: SessionPayload; live: boolean }

const storeKey = Symbol.for('youeye.agent-acting');
const state = globalThis as typeof globalThis & { [storeKey]?: AsyncLocalStorage<Acting> };
const store = state[storeKey] ??= new AsyncLocalStorage<Acting>();

export interface AgentAdmin {
  /** The admin's YouEye ID id and user name. */
  userId: string;
  username: string;
}

/** The session an agent's action runs with: the admin, as an admin, never a CLI or box-password session. */
export function agentAdminSession(admin: AgentAdmin, now = Date.now()): SessionPayload {
  const at = Math.floor(now / 1000);
  return { username: admin.username, isAdmin: true, groups: [], authMethod: 'agent', identityId: admin.userId, iat: at, exp: at + 300 };
}

/** Run `action` as `admin` (see above); the session ends when `action` settles. */
export async function actAsAgentAdmin<T>(admin: AgentAdmin, action: () => Promise<T>): Promise<T> {
  const acting: Acting = { session: agentAdminSession(admin), live: true };
  try {
    return await store.run(acting, action);
  } finally {
    acting.live = false;
  }
}

/** The acting agent admin's session, while one of the door's actions runs; else null. */
export function agentActingSession(): SessionPayload | null {
  const acting = store.getStore();
  return acting?.live ? acting.session : null;
}
