/**
 * The approved connections of an app across a backup and a restore.
 *
 * A restore replaces the app: it is uninstalled (its connection records, ACL grants and connection NICs go with it)
 * and installed again. Before 0.6.21 nothing put the connections back: `GET /api/bridges` was empty afterwards and
 * the household approved them again. Now the app's backup carries its approved connections (`connections.json`),
 * the restore also notes the ones the box has before it removes the app, and once the restored app is healthy each
 * one is approved again for its original approver and activated (`connectApps`: the record, the grant and NIC, the
 * consumer's connect file), and the suggestion the reinstall made for it is dropped. A connection whose consumer is
 * the restored app and whose target is not installed is recorded waiting, and is wired when the target is installed
 * or restored; one whose consumer is not installed is left to the consumer's own restore.
 *
 * A connection keeps the person who made it (whose key it carries) when the box still has it before the restore. The
 * backup does not carry the person: a file could hand a connection someone else's key. A connection put back from the
 * backup alone has none, and asks for a key when its file needs one (docs/app-manifest.md, "Connections that carry a
 * person's key").
 */
import { connectApps, loadBridges } from '@/lib/bridges/manager';
import { disconnectedTargets, forgetBridgeSuggestion } from '@/lib/bridges/suggestions';
import { readInstallMetadata } from '@/lib/market/metadata';
import { describeErrorChainForLog } from '@/lib/market/install-tracker';

export const APP_CONNECTIONS_SCHEMA = 'youeye.backup.app-connections.v1';

export interface RecordedConnection {
  from: string;
  to: string;
  approvedBy: string;
  /** The connection's person, from the box's own record only (never from a backup). */
  person?: string;
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The app's approved connections on this box, both ways. */
export async function approvedConnectionsOf(appId: string): Promise<RecordedConnection[]> {
  return (await loadBridges())
    .filter((bridge) => bridge.approved && (bridge.from === appId || bridge.to === appId))
    .map(({ from, to, approvedBy, person }) => ({ from, to, approvedBy, ...(person ? { person } : {}) }));
}

/** What an app backup writes as `connections.json` (without the person: see above). */
export async function exportAppConnections(appId: string) {
  return { schema: APP_CONNECTIONS_SCHEMA, appId, connections: (await approvedConnectionsOf(appId)).map(({ from, to, approvedBy }) => ({ from, to, approvedBy })) };
}

/**
 * The connections of a backup's `connections.json` (none when the backup has none: made before 0.6.21). An entry that
 * does not name the app, or names an invalid app, is left out; a file of another schema or app is refused.
 */
export function readBackupConnections(value: unknown, appId: string): RecordedConnection[] {
  if (value === undefined) return [];
  const record = value as { schema?: unknown; appId?: unknown; connections?: unknown } | null;
  if (!record || typeof record !== 'object' || record.schema !== APP_CONNECTIONS_SCHEMA || record.appId !== appId
    || !Array.isArray(record.connections)) {
    throw new Error('Backup connections record is invalid');
  }
  return record.connections.filter((entry): entry is RecordedConnection => {
    const candidate = entry as Partial<RecordedConnection> | null;
    return !!candidate && typeof candidate.from === 'string' && typeof candidate.to === 'string'
      && APP_ID.test(candidate.from) && APP_ID.test(candidate.to) && candidate.from !== candidate.to
      && (candidate.from === appId || candidate.to === appId)
      && typeof candidate.approvedBy === 'string' && candidate.approvedBy.length > 0 && candidate.approvedBy.length <= 200;
  }).map(({ from, to, approvedBy }) => ({ from, to, approvedBy }));
}

/** One entry per pair, the first list's first; a person a later list knows for the pair is kept. */
export function mergeConnections(...lists: RecordedConnection[][]): RecordedConnection[] {
  const seen = new Map<string, RecordedConnection>();
  for (const connection of lists.flat()) {
    const key = `${connection.from}-to-${connection.to}`;
    const first = seen.get(key);
    if (!first) seen.set(key, connection);
    else if (!first.person && connection.person) seen.set(key, { ...first, person: connection.person });
  }
  return [...seen.values()];
}

export interface RestoredConnection {
  from: string;
  to: string;
  /**
   * `waiting`: the target is not installed, its install wires the connection. `waiting-start`: approved, and wired
   * when `waitingFor` (a stopped app, the restored one's peer or the target) starts. `setup-failed`:
   * connected, but its connect file failed (`reason`, redacted).
   */
  status: 'wired' | 'waiting' | 'waiting-start' | 'setup-failed' | 'left' | 'failed';
  waitingFor?: string;
  reason?: string;
}

/** A backup's connections without those an admin disconnected and has not connected again (`onBox`: the box's now). */
export async function withoutDisconnected(fromBackup: RecordedConnection[], onBox: RecordedConnection[]): Promise<RecordedConnection[]> {
  const kept: RecordedConnection[] = [];
  for (const connection of fromBackup) {
    const connected = onBox.some((other) => other.from === connection.from && other.to === connection.to);
    if (connected || !(await disconnectedTargets(connection.from)).has(connection.to)) kept.push(connection);
  }
  return kept;
}

/**
 * After the restored app is healthy: approve and activate its connections again. Never throws; a connection that
 * fails is logged and reported `failed` (the restore summary names it, and the household can connect it again).
 */
export async function restoreAppConnections(appId: string, connections: RecordedConnection[]): Promise<RestoredConnection[]> {
  const results: RestoredConnection[] = [];
  for (const { from, to, approvedBy, person } of connections) {
    const other = from === appId ? to : from;
    try {
      if (!await readInstallMetadata(other)) {
        // The consumer is not installed: its own restore (or install) brings the connection back.
        if (from === other) {
          results.push({ from, to, status: 'left' });
          continue;
        }
      }
      const { activated, waitingFor, setupFailed } = await connectApps(from, to, approvedBy, person ? { person } : {});
      // The reinstall suggested the pair again (its connection was not there yet): it is approved, not waiting.
      await forgetBridgeSuggestion(from, to).catch((error) =>
        console.error(`[Restore] The suggestion ${from} → ${to} could not be dropped: ${describeErrorChainForLog(error)}`));
      results.push(activated && setupFailed ? { from, to, status: 'setup-failed', reason: setupFailed.reason }
        : activated ? { from, to, status: 'wired' }
        : waitingFor ? { from, to, status: 'waiting-start', waitingFor }
        : { from, to, status: 'waiting' });
    } catch (error) {
      console.error(`[Restore] Connection ${from} → ${to} of ${appId} could not be restored: ${describeErrorChainForLog(error)}`);
      results.push({ from, to, status: 'failed' });
    }
  }
  return results;
}
