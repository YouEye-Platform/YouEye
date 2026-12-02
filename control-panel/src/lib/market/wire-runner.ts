/**
 * Connection wiring.
 *
 * When an app→app connection is approved (by a bundle or by the owner), the consumer's
 * `connects[].setup` file (`for: connect:<app>`) configures the two apps to talk to each other,
 * e.g. register Sonarr as an application in Prowlarr. It runs through the setup runner with
 * `${peer.*}` (the connected app) and `${self.*}` (the consumer) values; only its `http` steps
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
import { readFrozenUpdateManifest } from './frozen-manifest';
import { describeErrorChainForLog } from './install-tracker';
import { readInstallMetadata } from './metadata';
import { setupContainers } from './setup-context';
import { redactSetupText, secretTerms, SETUP_OUTPUT_LIMITS } from './setup-output';
import { runSetup, setupFor, SetupStepError, type SetupTransport } from './setup-runner';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

export interface WiringDeps {
  readManifest(appId: string): Promise<AppManifest>;
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  /** Whether the from→to connection is approved and active. */
  isApproved(fromAppId: string, toAppId: string): Promise<boolean>;
  /** One secret from an installed app's secret store (null when it has none by that name). */
  readSecret(appId: string, name: string): Promise<string | null>;
  transport?: SetupTransport;
}

async function readSecrets(deps: WiringDeps, manifest: AppManifest, appId: string): Promise<Record<string, string>> {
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
};

interface Endpoint {
  container: string;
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
 * address check). So a `remove:` that only calls the other app still runs.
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
  try {
    host = await io.address(container, network, iface);
  } catch (error) {
    if (!addressOptional) throw error;
    console.warn(`[wire] ${appId} has no address (${describeErrorChainForLog(error)}); its remove steps run without it`);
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
  options: { remove?: boolean; leaving?: string; deadlineMs?: number } = {},
): Promise<WiringResult> {
  const action = options.remove ? 'unwire' : 'wire';
  let fromManifest: AppManifest;
  try {
    fromManifest = await deps.readManifest(fromAppId);
  } catch {
    return { ran: false, unread: true };
  }
  const want = fromManifest.wants.find((w) => w.appId === toAppId);
  if (!want?.setup) return { ran: false };
  // Nothing to undo: skip the address lookups.
  if (options.remove && !(setupFor(fromManifest, `connect:${toAppId}`)?.remove?.length)) return { ran: false };

  // The secrets the file could see, for the reason's redaction: known once both apps' values are read.
  let terms: string[] = [];
  try {
    if (!(await deps.isApproved(fromAppId, toAppId))) {
      const error = `connection ${fromAppId} → ${toAppId} is not approved`;
      return { ran: false, error, reason: error };
    }
    const [fromMeta, toMeta] = await Promise.all([deps.readMetadata(fromAppId), deps.readMetadata(toAppId)]);
    if (!fromMeta || !toMeta) return { ran: false, error: 'endpoint not installed', reason: `${fromMeta ? toAppId : fromAppId} is not installed` };
    const toManifest = await deps.readManifest(toAppId);
    const removing = options.remove === true;
    const [self, peer] = await Promise.all([
      endpoint(fromAppId, fromManifest, fromMeta, deps, toAppId, connectionInterface(toAppId), removing),
      endpoint(toAppId, toManifest, toMeta, deps, toAppId, undefined, removing,
        fromManifest.wants.flatMap((wanted) => (wanted.type ? [wanted.type] : []))),
    ]);
    const variables: Partial<VariableContext> = {
      app: {
        id: fromAppId,
        name: fromManifest.metadata.name,
        subdomain: fromMeta.subdomain,
        fqdn: `${fromMeta.subdomain}.${fromMeta.domain}`,
        url: `https://${fromMeta.subdomain}.${fromMeta.domain}`,
      } as VariableContext['app'],
      secret: await readSecrets(deps, fromManifest, fromAppId),
      self: self.values as VariableContext['self'],
      peer: { id: toAppId, ...peer.values } as VariableContext['peer'],
    };
    terms = secretTerms(variables);
    // A remove: step that failed with `allow_failure` did not block, but what it should have undone may still be
    // there: report it, unless it ran against the app that is leaving (being uninstalled) anyway.
    const missed: string[] = [];
    const ran = await runSetup(fromManifest, `connect:${toAppId}`, {
      appId: fromAppId,
      containers: setupContainers(fromManifest, fromMeta),
      variables,
      peer: { appId: toAppId, container: peer.container, port: peer.port },
      remove: options.remove,
      onAllowedFailure: removing
        ? (failure) => { if (failure.appId !== options.leaving && !missed.includes(failure.appId)) missed.push(failure.appId); }
        : undefined,
      transport: deps.transport,
      deadlineMs: options.deadlineMs,
    });
    if (missed.length > 0) {
      console.warn(`[wire] Unwired ${fromAppId} → ${toAppId}, but remove steps against ${missed.join(', ')} failed`);
      return { ran, error: `Remove steps of ${fromAppId} → ${toAppId} failed against ${missed.join(', ')}` };
    }
    if (ran) console.log(`[wire] ${options.remove ? 'Unwired' : 'Wired'} ${fromAppId} → ${toAppId}`);
    return { ran };
  } catch (err) {
    const failure = failureOf(err, terms);
    console.error(`[wire] Failed to ${action} ${fromAppId} → ${toAppId}: ${failure.step ? `${failure.step}: ` : ''}${failure.reason}`);
    return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, ...failure };
  }
}
