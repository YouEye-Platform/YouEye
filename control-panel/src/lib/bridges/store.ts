/**
 * Bridge Storage
 *
 * Stores app-to-app network bridge records on disk.
 * Bridges allow specific inter-container communication
 * that's otherwise blocked by default-deny ACLs.
 */

import { chmod, lstat, mkdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { writeJsonAtomically } from './atomic-json-store';
import { withAppNetworkOperationLock } from '../incus/app-network-ipam';

const BRIDGES_DIR = '/var/lib/youeye/bridges';
const BRIDGES_FILE = `${BRIDGES_DIR}/bridges.json`;

export interface EnvMapping {
  container: string;
  key: string;
  template: string;
  resolved?: string;
}

export interface Bridge {
  id: string;
  from: string;
  to: string;
  direction: 'one-way' | 'both-ways';
  approved: boolean;
  active: boolean;
  envMappings: EnvMapping[];
  aclName?: string;
  accessMode?: 'network' | 'proxy' | 'caddy';
  url?: string;
  allowedPaths?: string[];
  allowedMethods?: string[];
  approvedBy: string;
  approvedAt: string;
  activatedAt?: string;
  /**
   * The connection is recorded active but its wiring was undone: an uninstall ran its `remove:` steps and then did
   * not complete, or its connect file could not run because one of its apps was stopped when it was
   * approved (`wiringDeferred`). The app's next start runs the connect file again and clears it.
   */
  rewirePending?: boolean;
  /**
   * With `rewirePending`: the connect file never ran (an app was stopped at the approval), so the re-wiring
   * runs it whole, as activation does: outside the apps' locks, within the file's own limits, not 20 s.
   */
  wiringDeferred?: boolean;
  /**
   * How the consumer's connect file went the last time it ran for this connection: an activation, Try
   * again, or the re-wiring after an app start. A failure keeps the connection active and says which step failed and
   * why (redacted). Absent: not known (a record from before, a connection without a connect file, or one whose
   * wiring waits for a stopped app).
   */
  lastWiring?: LastWiring;
  /**
   * The person who made the connection (their YouEye ID id): who approved it in Settings or ticked it in the install
   * dialog. A connection that carries a person's key (`connects[].key: person`, or a target with no key of its own
   * that takes a person's) uses theirs. Absent: made before, or by the CLI or a bundle with no person.
   */
  person?: string;
}

export interface LastWiring {
  state: 'ok' | 'failed';
  /** When the run ended (ISO 8601). */
  at: string;
  /**
   * When the run started (ISO 8601): of two runs that overlap, the one that started later is kept, whichever ends
   * first (`recordWiring`).
   */
  startedAt?: string;
  /** With `failed`: the step that failed (`<file> step <n> (<kind>)`), when one did. */
  step?: string;
  /** With `failed`: why, one line, redacted (`wire-runner.ts`). */
  reason?: string;
  /**
   * With `failed`: the run had no working key of the connection's person for this app (its id): they add one (the
   * install dialog, Settings → Apps → Connections, or Settings → Keys and access) and the file runs again.
   */
  needsKey?: string;
}

/** A stored `lastWiring` this release can show; anything else is dropped on read, never a reason to refuse the store. */
export function validLastWiring(value: unknown): value is LastWiring {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const wiring = value as Partial<LastWiring>;
  const text = (field: unknown, max: number) => field === undefined || (typeof field === 'string' && field.length <= max);
  return (wiring.state === 'ok' || wiring.state === 'failed') && typeof wiring.at === 'string' && wiring.at.length <= 64
    && text(wiring.startedAt, 64) && text(wiring.step, 512) && text(wiring.reason, 4096)
    && (wiring.needsKey === undefined || (typeof wiring.needsKey === 'string' && BRIDGE_APP_ID.test(wiring.needsKey)));
}

const BRIDGE_APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A YouEye ID person id as a connection keeps it (a UUID; checked loosely: one line of id characters). */
export const BRIDGE_PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The bridge store's directory, made with its rules (a real directory, 0700); the link store (`links.ts`) shares it. */
export async function ensureBridgeStoreDir(): Promise<void> {
  return ensureDir();
}

async function ensureDir(): Promise<void> {
  if (!existsSync(BRIDGES_DIR)) {
    await mkdir(BRIDGES_DIR, { recursive: true, mode: 0o700 });
  }
  const directory = await lstat(BRIDGES_DIR);
  if (!directory.isDirectory()) throw new Error('Bridge store directory is not a real directory');
  await chmod(BRIDGES_DIR, 0o700);
}

function validateBridge(value: unknown, index: number): Bridge {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Bridge record ${index} must be an object`);
  }
  const bridge = value as Partial<Bridge>;
  const validAppId = (candidate: unknown): candidate is string =>
    typeof candidate === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(candidate);
  if (!validAppId(bridge.from) || !validAppId(bridge.to) || bridge.from === bridge.to
    || bridge.id !== `${bridge.from}-to-${bridge.to}`
    || !['one-way', 'both-ways'].includes(String(bridge.direction))
    || typeof bridge.approved !== 'boolean' || typeof bridge.active !== 'boolean'
    || !Array.isArray(bridge.envMappings) || typeof bridge.approvedBy !== 'string'
    || typeof bridge.approvedAt !== 'string'
    || (bridge.rewirePending !== undefined && typeof bridge.rewirePending !== 'boolean')
    || (bridge.wiringDeferred !== undefined && typeof bridge.wiringDeferred !== 'boolean')) {
    throw new Error(`Bridge record ${index} is invalid`);
  }
  for (const mapping of bridge.envMappings) {
    if (!mapping || typeof mapping !== 'object' || typeof mapping.container !== 'string'
      || typeof mapping.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(mapping.key)
      || typeof mapping.template !== 'string'
      || (mapping.resolved !== undefined
        && (typeof mapping.resolved !== 'string' || /[\r\n\0]/.test(mapping.resolved)))) {
      throw new Error(`Bridge record ${index} contains an invalid environment mapping`);
    }
  }
  // A field this release cannot use is dropped on read, never a reason to refuse the store.
  let kept = bridge;
  if (bridge.lastWiring !== undefined && !validLastWiring(bridge.lastWiring)) {
    kept = { ...kept };
    delete kept.lastWiring;
  }
  if (bridge.person !== undefined && (typeof bridge.person !== 'string' || !BRIDGE_PERSON_ID.test(bridge.person))) {
    kept = { ...kept };
    delete kept.person;
  }
  return kept as Bridge;
}

export async function loadBridges(): Promise<Bridge[]> {
  await ensureDir();
  try {
    const file = await lstat(BRIDGES_FILE);
    if (!file.isFile()) throw new Error('Bridge store is not a regular file');
    await chmod(BRIDGES_FILE, 0o600);
    const data = await readFile(BRIDGES_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(data);
    if (!Array.isArray(parsed)) throw new Error('Bridge store must contain an array');
    const bridges = parsed.map(validateBridge);
    if (new Set(bridges.map((bridge) => bridge.id)).size !== bridges.length) {
      throw new Error('Bridge store contains duplicate records');
    }
    return bridges;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('Bridge store is corrupt or insecure');
  }
}

export async function saveBridges(bridges: Bridge[]): Promise<void> {
  await ensureDir();
  await writeJsonAtomically(BRIDGES_FILE, bridges);
}

export async function getBridge(id: string): Promise<Bridge | null> {
  const bridges = await loadBridges();
  return bridges.find(b => b.id === id) ?? null;
}

export async function getBridgesForApp(appId: string): Promise<Bridge[]> {
  const bridges = await loadBridges();
  return bridges.filter(b => b.from === appId || b.to === appId);
}

export async function getPendingBridgesForTarget(targetAppId: string): Promise<Bridge[]> {
  const bridges = await loadBridges();
  return bridges.filter(b => b.to === targetAppId && b.approved && !b.active);
}

export async function addBridge(bridge: Bridge): Promise<void> {
  await withAppNetworkOperationLock('bridge-store', 'bridge-add', async () => {
    validateBridge(bridge, 0);
    const bridges = await loadBridges();
    const existing = bridges.findIndex(b => b.id === bridge.id);
    if (existing >= 0) {
      bridges[existing] = bridge;
    } else {
      bridges.push(bridge);
    }
    await saveBridges(bridges);
  }, { waitMs: 30_000 });
}

export async function updateBridge(id: string, updates: Partial<Bridge>): Promise<Bridge | null> {
  return withAppNetworkOperationLock('bridge-store', 'bridge-update', async () => {
    const bridges = await loadBridges();
    const idx = bridges.findIndex(b => b.id === id);
    if (idx < 0) return null;
    const updated = { ...bridges[idx], ...updates };
    validateBridge(updated, idx);
    bridges[idx] = updated;
    await saveBridges(bridges);
    return updated;
  }, { waitMs: 30_000 });
}

/**
 * Compare and update under the store's lock: `decide` sees the record as stored and returns the updates, or null to
 * leave it as it is. Returns the updated record, or null when the record is gone or nothing was written.
 */
export async function updateBridgeIf(
  id: string, decide: (current: Bridge) => Partial<Bridge> | null,
): Promise<Bridge | null> {
  return withAppNetworkOperationLock('bridge-store', 'bridge-update', async () => {
    const bridges = await loadBridges();
    const idx = bridges.findIndex(b => b.id === id);
    if (idx < 0) return null;
    const updates = decide(bridges[idx]);
    if (!updates) return null;
    const updated = { ...bridges[idx], ...updates };
    validateBridge(updated, idx);
    bridges[idx] = updated;
    await saveBridges(bridges);
    return updated;
  }, { waitMs: 30_000 });
}

export async function removeBridge(id: string): Promise<boolean> {
  return withAppNetworkOperationLock('bridge-store', 'bridge-remove', async () => {
    const bridges = await loadBridges();
    const idx = bridges.findIndex(b => b.id === id);
    if (idx < 0) return false;
    bridges.splice(idx, 1);
    await saveBridges(bridges);
    return true;
  }, { waitMs: 30_000 });
}
