/**
 * Connection wiring.
 *
 * When an app→app connection is approved (by a bundle or by the owner), the consumer's
 * `connects[].setup` file configures the two apps to talk to each other, e.g. register Sonarr as an application in
 * Prowlarr: the file of the `app:` entry naming the peer (`for: connect:<app>`), else of the first `type:` entry the
 * peer provides (`for: connect-type:<type>`, once per provider; `connect-peer.ts`). It runs through the setup runner
 * with `${peer.*}` (the connected app) and `${self.*}` (the consumer) values; only its `http` steps
 * with `target: peer` reach the connected app, and only its primary container's API.
 *
 * Both apps' manifests come from their frozen installed copies, never the live catalog. An app's
 * API key (`${peer.api_key}`, `${self.api_key}`) is the secret its frozen manifest's `api_key:`
 * names, read from that app's own secret store.
 *
 * Non-fatal: a wiring failure is logged and never breaks connection approval; setup steps are
 * idempotent, so re-running is safe. A failure also says which step failed and why (`step`, `reason`, redacted), so
 * the connection can show "connected, but setup failed" with its cause.
 */

import { readAppSecret } from '@/lib/infrastructure/secrets';
import { connectionInterface } from '@/lib/incus/connection-nic';
import { loadBridges } from '../bridges/store';
import { connectionPort } from './connection-port';
import {
  connectFile, connectPurpose, consumerAppValues, linkEntryOf, networkConnectEntry, peerValues, type LinkEntry, type PeerValues,
} from './connect-peer';
import { readFrozenUpdateManifest } from './frozen-manifest';
import { describeErrorChainForLog } from './install-tracker';
import { readInstallMetadata } from './metadata';
import { setupContainers } from './setup-context';
import { redactSetupText, secretTerms, SETUP_OUTPUT_LIMITS } from './setup-output';
import { runSetup, SetupAbortedError, SetupStepError, type SetupTransport } from './setup-runner';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

export interface WiringDeps {
  readManifest(appId: string): Promise<AppManifest>;
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  /** Whether the from→to connection is approved and active. */
  isApproved(fromAppId: string, toAppId: string): Promise<boolean>;
  /** One secret from an installed app's secret store (null when it has none by that name). */
  readSecret(appId: string, name: string): Promise<string | null>;
  transport?: SetupTransport;
  /** Whether a container runs now (null when Incus can't say): asked only for an end with no address in a `remove:` run. */
  running?(container: string): Promise<boolean | null>;
}

async function readSecrets(deps: Pick<WiringDeps, 'readSecret'>, manifest: AppManifest, appId: string): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {};
  for (const secret of manifest.secrets) {
    const value = await deps.readSecret(appId, secret.name);
    if (value) secrets[secret.name] = value;
  }
  return secrets;
}

const defaultDeps: WiringDeps = {
  readManifest: (appId) => readFrozenUpdateManifest(appId),
  readMetadata: readInstallMetadata,
  async isApproved(fromAppId, toAppId) {
    return (await loadBridges()).some((bridge) => bridge.from === fromAppId && bridge.to === toAppId
      && bridge.approved && bridge.active);
  },
  readSecret: readAppSecret,
  async running(container) {
    const { incusRequest } = await import('@/lib/incus/server');
    try {
      const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(container)}/state`);
      if (state.type === 'error') return state.error_code === 404 ? false : null;
      return state.metadata?.status === 'Running';
    } catch {
      return null;
    }
  },
};

interface Endpoint {
  container: string;
  /** A `remove:` run's end that is off (no address, and Incus says it is not running): its `wait:` steps fail at once. */
  stopped?: boolean;
  /** Absent: the app serves no port a connection could use (only a step that calls it fails). */
  port?: number;
  values: { host?: string; url?: string; api_key?: string };
}

/**
 * An app's primary container as seen on `network`'s bridge (the peer's network for both ends):
 * the peer on its own eth0, the consumer on its connection NIC (`iface`). The transport accepts
 * only an address inside that network's lease (see `appContainerAddress`).
 *
 * Its port is its web page's, or for an app with no web page (only `ports:`) the port of what it provides
 * (`connectionPort`, `types` the consumer wants); such an app has no `url`.
 *
 * `addressOptional` (remove steps): a stopped app has no address; its `host` and `url` are then left
 * out, and only a step that needs them fails (an unresolved variable, or `target: peer`'s own
 * address check). So a `remove:` that only calls the other app still runs. An app that is off is said as such
 * (`stopped`): its `wait:` steps then fail at once instead of polling it for their whole timeout.
 */
async function endpoint(
  appId: string, manifest: AppManifest, meta: InstallMetadata, deps: WiringDeps, network: string, iface?: string,
  addressOptional = false, types: readonly string[] = [],
): Promise<Endpoint> {
  const primary = manifest.containers.find((spec) => spec.primary) ?? manifest.containers[0];
  if (!primary) throw new Error(`${appId} has no containers`);
  const port = connectionPort({ port: primary.port, provides: manifest.provides, ports: primary.ports }, types);
  const container = setupContainers(manifest, meta)[primary.name];
  const io = deps.transport ?? (await import('./setup-transport')).incusSetupTransport;
  let host: string | undefined;
  let stopped = false;
  try {
    host = await io.address(container, network, iface);
  } catch (error) {
    if (!addressOptional) throw error;
    stopped = (await deps.running?.(container).catch(() => null)) === false;
    console.warn(`[wire] ${appId} has no address (${describeErrorChainForLog(error)}); its remove steps run without it`
      + (stopped ? ', and a wait for it fails at once: it is stopped' : ''));
  }
  let apiKey: string | undefined;
  if (manifest.apiKey) {
    apiKey = (await deps.readSecret(appId, manifest.apiKey.secret)) || undefined;
    if (!apiKey) console.warn(`[wire] ${appId}: its API key secret "${manifest.apiKey.secret}" is missing`);
  }
  // `url` is the app's web page: an app with no web page has none.
  const url = host && primary.port ? { url: `http://${host}:${primary.port}` } : {};
  return {
    container,
    ...(stopped ? { stopped } : {}),
    ...(port ? { port } : {}),
    values: { ...(host ? { host } : {}), ...url, ...(apiKey ? { api_key: apiKey } : {}) },
  };
}

/** What one run of a connect file did. */
export interface WiringResult {
  /** A setup file ran (to its end). */
  ran: boolean;
  /** The consumer's installed manifest could not be read: nothing is known about its connect file. */
  unread?: boolean;
  /** Fixed text naming the connection, without the cause (callers' messages). */
  error?: string;
  /** With `error`: the step that failed (`<file> step <n> (<kind>)`), when one did. */
  step?: string;
  /**
   * With `error`: why, on one line and bounded (an HTTP status with the end of the response, the end of a command's
   * output, a missing address). Every secret of the file's scope and every secret shape is redacted.
   */
  reason?: string;
  /** With `error`: the run was cancelled (`options.signal`) before it ended; nothing about the file is known. */
  aborted?: boolean;
}

/**
 * Output lines on one line: ` | ` between lines, but a JSON body's lines (`[`, `{`, `"key": value,`) joined with a
 * space, so Prowlarr's `[{"propertyName": "ApiKey", "errorMessage": "API Key is invalid"}]` reads as one value.
 */
function oneLine(text: string): string {
  const parts = text.split(/\n| \| /).map((part) => part.trim()).filter(Boolean);
  return parts.reduce((line, part) => {
    if (!line) return part;
    const joined = /[[{(,:]$/.test(line) || /^[\]})]/.test(part);
    return `${line}${joined ? ' ' : ' | '}${part}`;
  }, '');
}

/** A failure's step and reason, redacted against the scope's secrets (`terms`) and bounded. */
function failureOf(error: unknown, terms: readonly string[]): { step?: string; reason: string } {
  const step = error instanceof SetupStepError ? `${error.file} step ${error.step} (${error.kind})`.slice(0, 512) : undefined;
  const raw = error instanceof SetupStepError ? error.detail : describeErrorChainForLog(error);
  const line = oneLine(redactSetupText(raw, terms));
  // The step's own words come first (`POST /api/… returned HTTP 400`), the end of its output last: keep both ends.
  const max = SETUP_OUTPUT_LIMITS.messageChars + 200;
  const reason = line.length > max ? `${line.slice(0, 200)} … ${line.slice(-(max - 203))}` : line;
  return { ...(step ? { step } : {}), reason: reason || 'unknown error' };
}

/**
 * Run the consumer's (`from`) connect setup for `to`, if it declares one: its `steps:` when the
 * connection becomes active, its `remove:` steps (`options.remove`) before it is deactivated or
 * deleted. Returns whether a setup ran (and any error, with its step and redacted reason); never throws. Apps without
 * a setup file for the target are a no-op; a connection that is not approved and active is refused.
 */
export async function runConnectionWiring(
  fromAppId: string,
  toAppId: string,
  deps: WiringDeps = defaultDeps,
  options: { remove?: boolean; leaving?: string; deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<WiringResult> {
  const action = options.remove ? 'unwire' : 'wire';
  let fromManifest: AppManifest;
  try {
    fromManifest = await deps.readManifest(fromAppId);
  } catch {
    return { ran: false, unread: true };
  }
  // An entry naming the peer is known without the peer's manifest; one by type needs what the peer provides.
  let toManifest: AppManifest | undefined;
  let entry = networkConnectEntry(fromManifest.wants.filter((w) => w.appId), toAppId, []);
  if (!entry && fromManifest.wants.some((w) => !w.appId && !w.link && w.setup)) {
    try {
      toManifest = await deps.readManifest(toAppId);
    } catch {
      return { ran: false };
    }
    entry = networkConnectEntry(fromManifest.wants, toAppId, toManifest.provides);
  }
  if (!entry) return { ran: false };
  const { want, purpose } = entry;
  const file = connectFile(fromManifest, want, purpose);
  if (!file) return { ran: false };
  // Nothing to undo: skip the address lookups.
  if (options.remove && !file.remove?.length) return { ran: false };

  // The secrets the file could see, for the reason's redaction: known once both apps' values are read.
  let terms: string[] = [];
  try {
    if (!(await deps.isApproved(fromAppId, toAppId))) {
      const error = `connection ${fromAppId} → ${toAppId} is not approved`;
      return { ran: false, error, reason: error };
    }
    const [fromMeta, toMeta] = await Promise.all([deps.readMetadata(fromAppId), deps.readMetadata(toAppId)]);
    if (!fromMeta || !toMeta) return { ran: false, error: 'endpoint not installed', reason: `${fromMeta ? toAppId : fromAppId} is not installed` };
    toManifest ??= await deps.readManifest(toAppId);
    const removing = options.remove === true;
    const [self, peer] = await Promise.all([
      endpoint(fromAppId, fromManifest, fromMeta, deps, toAppId, connectionInterface(toAppId), removing),
      endpoint(toAppId, toManifest, toMeta, deps, toAppId, undefined, removing,
        want.type ? [want.type] : fromManifest.wants.flatMap((wanted) => (wanted.type && !wanted.link ? [wanted.type] : []))),
    ]);
    const variables: Partial<VariableContext> = {
      app: consumerAppValues(fromAppId, fromManifest, fromMeta),
      secret: await readSecrets(deps, fromManifest, fromAppId),
      self: self.values as VariableContext['self'],
      peer: { ...peerValues(toAppId, want, toManifest, toMeta), ...peer.values },
    };
    terms = secretTerms(variables);
    // A remove: step that failed with `allow_failure` did not block, but what it should have undone may still be
    // there: report it, unless it ran against the app that is leaving (being uninstalled) anyway.
    const missed: string[] = [];
    const ran = await runSetup(fromManifest, purpose, {
      appId: fromAppId,
      containers: setupContainers(fromManifest, fromMeta),
      variables,
      file,
      peer: { appId: toAppId, container: peer.container, port: peer.port },
      remove: options.remove,
      onAllowedFailure: removing
        ? (failure) => { if (failure.appId !== options.leaving && !missed.includes(failure.appId)) missed.push(failure.appId); }
        : undefined,
      transport: deps.transport,
      deadlineMs: options.deadlineMs,
      signal: options.signal,
      // `wait:` steps reach only the app's own containers.
      ...(self.stopped ? { stopped: [self.container] } : {}),
    });
    if (missed.length > 0) {
      console.warn(`[wire] Unwired ${fromAppId} → ${toAppId}, but remove steps against ${missed.join(', ')} failed`);
      return { ran, error: `Remove steps of ${fromAppId} → ${toAppId} failed against ${missed.join(', ')}` };
    }
    if (ran) console.log(`[wire] ${options.remove ? 'Unwired' : 'Wired'} ${fromAppId} → ${toAppId}`);
    return { ran };
  } catch (err) {
    if (err instanceof SetupAbortedError) {
      console.log(`[wire] Stopped ${action === 'wire' ? 'wiring' : 'unwiring'} ${fromAppId} → ${toAppId}: cancelled`);
      return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, reason: 'cancelled', aborted: true };
    }
    const failure = failureOf(err, terms);
    console.error(`[wire] Failed to ${action} ${fromAppId} → ${toAppId}: ${failure.step ? `${failure.step}: ` : ''}${failure.reason}`);
    return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, ...failure };
  }
}

/** What one run of a link's file did, and the provider's values it ran with (kept for its `remove:` steps). */
export interface LinkWiringResult extends WiringResult {
  values?: PeerValues;
}

/**
 * Run a link's file (`connects: - link: true`): the consumer's file of `entry` for `toAppId`, inside the consumer
 * only (no peer endpoint, no address lookup). Its `steps:`, or its `remove:` steps (`options.remove`) with the values
 * the last run kept (`options.values`), so they run once the provider is gone. Never throws; a consumer without the
 * entry or its file runs nothing (`ran: false`).
 */
export async function runLinkWiring(
  fromAppId: string,
  toAppId: string,
  entry: LinkEntry,
  options: { remove?: boolean; values?: PeerValues; deadlineMs?: number } = {},
  deps: Omit<WiringDeps, 'isApproved'> = defaultDeps,
): Promise<LinkWiringResult> {
  const action = options.remove ? 'unlink' : 'link';
  let fromManifest: AppManifest;
  try {
    fromManifest = await deps.readManifest(fromAppId);
  } catch {
    return { ran: false, unread: true };
  }
  const want = linkEntryOf(fromManifest.wants, entry);
  if (!want) return { ran: false };
  const purpose = connectPurpose(want, toAppId);
  const file = connectFile(fromManifest, want, purpose);
  if (!file || (options.remove ? !file.remove?.length : file.steps.length === 0)) {
    return { ran: false, ...(options.values ? { values: options.values } : {}) };
  }
  let terms: string[] = [];
  let values = options.remove ? options.values : undefined;
  try {
    const fromMeta = await deps.readMetadata(fromAppId);
    if (!fromMeta) return { ran: false, error: 'endpoint not installed', reason: `${fromAppId} is not installed` };
    if (!values) {
      const toMeta = await deps.readMetadata(toAppId);
      if (toMeta) values = peerValues(toAppId, want, await deps.readManifest(toAppId), toMeta);
      else if (options.remove) values = { id: toAppId, name: toAppId };
      else return { ran: false, error: 'endpoint not installed', reason: `${toAppId} is not installed` };
    }
    const variables: Partial<VariableContext> = {
      app: consumerAppValues(fromAppId, fromManifest, fromMeta),
      secret: await readSecrets(deps, fromManifest, fromAppId),
      peer: { ...values },
    };
    terms = secretTerms(variables);
    const ran = await runSetup(fromManifest, purpose, {
      appId: fromAppId,
      containers: setupContainers(fromManifest, fromMeta),
      variables,
      file,
      remove: options.remove,
      transport: deps.transport,
      deadlineMs: options.deadlineMs,
    });
    if (ran) console.log(`[links] ${options.remove ? 'Unlinked' : 'Linked'} ${fromAppId} → ${toAppId}`);
    return { ran, values };
  } catch (err) {
    const failure = failureOf(err, terms);
    console.error(`[links] Failed to ${action} ${fromAppId} → ${toAppId}: ${failure.step ? `${failure.step}: ` : ''}${failure.reason}`);
    return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, ...failure, ...(values ? { values } : {}) };
  }
}
