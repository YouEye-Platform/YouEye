/**
 * The connections an install makes: those the owner ticked in the install dialog (`InstallConfig.connections`), each
 * approved through the same code as Settings' Approve (`lib/bridges/approve.ts`) once the app is installed, and the
 * one line that says what was made, what failed and what is left for later. A connection that fails never fails the
 * install: its suggestion stays, with the reason, in Settings → Apps → Connections.
 */

import { approveConnection, type ConnectionApproval } from '../bridges/approve';
import { listSuggestions, noteSuggestionFailure, suggestionForPair, type Suggestion } from '../bridges/suggestions';
import { isLifecycleBusy } from '../http/lifecycle-busy';
import { readInstalledAppManifest } from './frozen-manifest';
import { logOperationFailure } from './install-tracker';
import type { InstallConnectionPair } from './install-connection-pairs';
import type { InstallEvent } from './types';

export interface InstallConnectionResult extends InstallConnectionPair {
  /** `failed`: not made (the reason says why); the others are `ConnectionApproval`'s states. */
  state: ConnectionApproval['state'] | 'failed';
  reason?: string;
  waitingFor?: string;
  /** With `setup-failed`: the person has no working key for this app (the dialog asks for one). */
  needsKey?: string;
}

type Emit = (status: InstallEvent['status'], message: string) => void;

async function appName(appId: string, names: Map<string, string>): Promise<string> {
  const known = names.get(appId);
  if (known) return known;
  const name = await readInstalledAppManifest(appId).then((m) => m.metadata.name || appId, () => appId);
  names.set(appId, name);
  return name;
}

/**
 * Make the ticked connections of `appId`, just installed (named `name`), one after the other, each shown in the
 * install's progress. Never throws: a pair the installed apps no longer declare (or a second provider of a type) is
 * reported and left, and a failed approval keeps its suggestion with the reason.
 */
export async function makeInstallConnections(
  appId: string, name: string, pairs: InstallConnectionPair[], emit: Emit, options: { person?: string } = {},
): Promise<InstallConnectionResult[]> {
  const names = new Map([[appId, name]]);
  const results: InstallConnectionResult[] = [];
  for (const { from, to } of pairs) {
    const fromName = await appName(from, names);
    const toName = await appName(to, names);
    const pair = `${fromName} → ${toName}`;
    let suggestion: Suggestion | null = null;
    try {
      suggestion = await suggestionForPair(from, to);
    } catch (error) {
      logOperationFailure(`Reading the connection ${from} → ${to} after installing ${appId}`, error);
    }
    if (!suggestion) {
      const reason = `${fromName} does not connect to ${toName} any more`;
      results.push({ from, to, state: 'failed', reason });
      emit('warning', `Not connected: ${pair}. ${reason}.`);
      continue;
    }
    emit('running', `Connecting ${pair}…`);
    try {
      const approval = await approveConnection(suggestion, false, options.person ? { person: options.person } : {});
      results.push({ from, to, state: approval.state,
        ...(approval.reason ? { reason: approval.reason } : {}), ...(approval.waitingFor ? { waitingFor: approval.waitingFor } : {}),
        ...(approval.needsKey ? { needsKey: approval.needsKey } : {}) });
      if (approval.state === 'connected') emit('success', `Connected ${pair}`);
      else if (approval.state === 'setup-failed' && approval.needsKey) {
        // The install dialog asks for the key (it reads the connection's `needsKey`); the CLI says where to add it.
        emit('warning', `Connected ${pair}, but it needs a key for ${await appName(approval.needsKey, names)}: ${approval.reason ?? ''}`);
      } else if (approval.state === 'setup-failed') {
        emit('warning', `Connected ${pair}, but its setup failed: ${approval.reason ?? 'no reason given'}. Try again in Settings → Apps → Connections.`);
      } else {
        emit('success', `Connected ${pair}; it is set up when ${await appName(approval.waitingFor ?? to, names)} starts`);
      }
    } catch (error) {
      logOperationFailure(`Connecting ${from} → ${to} at the install of ${appId}`, error);
      const code = isLifecycleBusy(error) ? 'busy' : 'error';
      const reason = code === 'busy'
        ? 'another operation was running on one of the apps'
        : 'the connection could not be set up; the cause is in the Control Panel log';
      results.push({ from, to, state: 'failed', reason });
      const kept = await noteSuggestionFailure(suggestion, code).then(() => true, (noteError) => {
        logOperationFailure(`Keeping why ${from} → ${to} was not connected`, noteError);
        return false;
      });
      emit('warning', `Not connected: ${pair}: ${reason}.${kept ? ' It waits in Settings → Apps → Connections.' : ''}`);
    }
  }
  return results;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const list = (items: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(items);

/**
 * The install's line about connections ("Connected 3 apps; 2 more when Byparr and SABnzbd are installed"): the apps
 * connected now, those whose setup failed or that were not connected, the suggestions left to approve, and the apps it
 * connects to once they are installed. For a bundle's member, `bundle` leaves out the connections the bundle wires and
 * the members it installs. Undefined when there is nothing to say.
 */
export function installConnectionsLine(
  appId: string,
  results: InstallConnectionResult[],
  suggestions: Suggestion[],
  options: { bundle?: { members: string[]; connections: InstallConnectionPair[] } } = {},
): { status: 'success' | 'warning'; message: string } | undefined {
  const other = (r: InstallConnectionPair) => r.from === appId ? r.to : r.from;
  const made = new Set(results.filter((r) => r.state !== 'failed' && r.state !== 'setup-failed').map(other));
  const setupFailed = results.filter((r) => r.state === 'setup-failed').length;
  const failed = results.filter((r) => r.state === 'failed').length;
  const same = (s: Suggestion) => (pair: InstallConnectionPair) => pair.from === s.fromAppId && pair.to === s.targetAppId;
  const mine = suggestions.filter((s) => s.type === 'bridge' && !s.dismissed && (s.fromAppId === appId || s.targetAppId === appId)
    && !results.some(same(s)) && !options.bundle?.connections.some(same(s)));
  const later = [...new Set(mine.filter((s) => s.fromAppId === appId && s.targetInstalled === false
    && !options.bundle?.members.includes(s.targetAppId ?? '')).map((s) => s.targetAppName || s.targetAppId || ''))].filter(Boolean);
  const toApprove = mine.filter((s) => s.targetInstalled !== false).length;

  const parts: string[] = [];
  if (made.size) parts.push(`Connected ${plural(made.size, 'app', 'apps')}`);
  if (setupFailed) parts.push(`${plural(setupFailed, 'connection', 'connections')} made but not set up (try again in Settings → Apps → Connections)`);
  if (failed) parts.push(`${plural(failed, 'connection', 'connections')} not made (waiting in Settings → Apps → Connections)`);
  if (toApprove) parts.push(`${plural(toApprove, 'connection', 'connections')} to approve in Settings → Apps → Connections`);
  if (later.length) parts.push(`${later.length} more when ${list(later)} ${later.length === 1 ? 'is' : 'are'} installed`);
  if (!parts.length) return undefined;
  return { status: setupFailed || failed ? 'warning' : 'success', message: parts.join('; ') };
}

/** `makeInstallConnections`, then `installConnectionsLine` over the suggestions as they are then. Never throws. */
export async function finishInstallConnections(
  appId: string, name: string, pairs: InstallConnectionPair[], emit: Emit,
  options: { bundle?: { members: string[]; connections: InstallConnectionPair[] }; person?: string } = {},
): Promise<InstallConnectionResult[]> {
  const results = pairs.length ? await makeInstallConnections(appId, name, pairs, emit, options.person ? { person: options.person } : {}) : [];
  try {
    const line = installConnectionsLine(appId, results, await listSuggestions(), options);
    if (line) emit(line.status, line.message);
  } catch (error) {
    logOperationFailure(`Summing up the connections of ${appId}`, error);
  }
  return results;
}
