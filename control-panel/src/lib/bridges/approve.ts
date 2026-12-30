/**
 * Approving a connection: what `POST /api/suggestions` `approve` does, and what an install does for each connection
 * the owner ticked in the install dialog. One code for both, so a connection made at install is the same as one
 * approved later in Settings → Apps → Connections.
 */

import { connectApps } from './manager';
import { forgetBridgeSuggestion, type Suggestion } from './suggestions';

export interface ConnectionApproval {
  bridgeId: string;
  /**
   * `connected`: wired now. `waiting-start`: approved, set up when `waitingFor` starts. `waiting-install`: approved,
   * set up when `waitingFor` (the target) is installed. `setup-failed`: connected, but the consumer's connect file
   * failed (`step`, `reason`); Settings shows it with Try again.
   */
  state: 'connected' | 'waiting-start' | 'waiting-install' | 'setup-failed';
  waitingFor?: string;
  /** The apps restarted to finish the connection (an image with no DHCP client takes its connection NIC at its start). */
  restarted?: string[];
  step?: string;
  reason?: string;
  /** With `setup-failed`: the connection's person has no working key for this app (`LastWiring.needsKey`). */
  needsKey?: string;
}

/**
 * Approve `suggestion` (a bridge suggestion with a target) for `options.person` (who approves it, when a YouEye ID
 * person does; `Bridge.person`): the connection record, its activation when the target is
 * installed (the consumer's connect file runs; its failure is recorded, never thrown), then the suggestion is gone.
 * `alreadyConnected`: the pair is connected and has no suggestion (approving it again sets it up again). Throws when
 * the connection could not be made: the suggestion then stays.
 */
export async function approveConnection(
  suggestion: Pick<Suggestion, 'id' | 'type' | 'fromAppId' | 'targetAppId'>, alreadyConnected = false,
  options: { person?: string } = {},
): Promise<ConnectionApproval> {
  if (suggestion.type !== 'bridge' || !suggestion.targetAppId) throw new Error('Only bridge suggestions can be approved');
  const targetAppId = suggestion.targetAppId;
  const { bridge, waitingFor, setupFailed, restarted } = await connectApps(suggestion.fromAppId, targetAppId, 'settings',
    options.person ? { person: options.person } : {});
  if (!alreadyConnected) await forgetBridgeSuggestion(suggestion.fromAppId, targetAppId);
  const state = waitingFor ? 'waiting-start' : !bridge.active ? 'waiting-install' : setupFailed ? 'setup-failed' : 'connected';
  return {
    bridgeId: bridge.id,
    state,
    ...(restarted ? { restarted } : {}),
    ...(state === 'waiting-start' || state === 'waiting-install' ? { waitingFor: waitingFor ?? targetAppId } : {}),
    ...(state === 'setup-failed' && setupFailed ? setupFailed : {}),
  };
}
