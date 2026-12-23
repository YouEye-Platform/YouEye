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
 * names, read from that app's own secret store. A connection that carries a person's key gets that person's own key
 * for the peer as `${peer.api_key}` instead (`peerKeyUse`): the entry says `key: person`, or the peer has no `api_key:`
 * and takes a person's key. The person is the one who made the connection (`Bridge.person`); their key comes from
 * their vault, made on first need (`lib/vault/keys.ts`). A peer that refuses it (401 or 403 to a `target: peer`
 * step) gets one new key and one more run; refused again, or none to be had, the run fails with `needsKey`.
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
import type { AppManifest, InstallMetadata, SetupFile, VariableContext, WantSpec } from './types';
import { personKeyAuthOf, PersonKeyError } from '@/lib/vault/keys';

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
  /** The person who made the from→to connection (`Bridge.person`), when one did. */
  connectionPerson?(fromAppId: string, toAppId: string): Promise<string | undefined>;
  /**
   * The person's own key for an app (`personKeyFor`): made on first need unless `make` is false; `by` is the consumer's
   * name, shown on the person's Keys and access page. Throws `PersonKeyError` when there is none.
   */
  personKey?(appId: string, personId: string, by: string, options: { make: boolean }): Promise<{ key: string }>;
  /** The app refused a key from the person's vault (`personKeyRefused`). */
  personKeyRefused?(appId: string, personId: string, key: string): Promise<'ignored' | 'works' | 'remade' | 'add_key'>;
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
  async connectionPerson(fromAppId, toAppId) {
    return (await loadBridges()).find((bridge) => bridge.from === fromAppId && bridge.to === toAppId)?.person;
  },
  async personKey(appId, personId, by, options) {
    const { personKeyFor } = await import('@/lib/vault/keys');
    return personKeyFor(appId, personId, by, options);
  },
  async personKeyRefused(appId, personId, key) {
    const { personKeyRefused } = await import('@/lib/vault/keys');
    return personKeyRefused(appId, personId, key);
  },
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
  /**
   * With `error`: the connection's person has no working key for this app (its id), which the file needed: once they
   * add or make one, the file runs again.
   */
  needsKey?: string;
}

/** `${peer.api_key}` in a step (as JSON). */
const PEER_KEY = /\$\{\s*peer\.api_key\s*\}/;

/**
 * Whether a connect file gets a person's own key for the peer as `${peer.api_key}`: `person` when the entry says
 * `key: person`; `fallback` when the peer has no key of its own (`api_key:`) but takes a person's (`api.auth`), which
 * is then the only key there is (without one the variable is unset, as before); null when the file (its `remove:`
 * steps for a removal) does not use `${peer.api_key}`, or the peer's own key is the one.
 */
export function peerKeyUse(
  want: Pick<WantSpec, 'key'>, peer: Pick<AppManifest, 'apiKey' | 'api'>, file: Pick<SetupFile, 'steps' | 'remove'>, remove = false,
): 'person' | 'fallback' | null {
  const steps = remove ? file.remove ?? [] : file.steps;
  if (!PEER_KEY.test(JSON.stringify(steps))) return null;
  if (want.key === 'person') return 'person';
  return !peer.apiKey && personKeyAuthOf(peer.api) ? 'fallback' : null;
}

/**
 * Whether the from→to connection's connect file sends its person's own key for the peer (`peerKeyUse` on its
 * `steps:`): the connections a new, replaced or removed key of that person changes (`rewireAfterKey`). False when an
 * app's manifest cannot be read or the connection has no connect file.
 */
export async function connectionCarriesPersonKey(
  fromAppId: string, toAppId: string, deps: Pick<WiringDeps, 'readManifest'> = defaultDeps,
): Promise<boolean> {
  try {
    const [fromManifest, toManifest] = await Promise.all([deps.readManifest(fromAppId), deps.readManifest(toAppId)]);
    const entry = networkConnectEntry(fromManifest.wants.filter((w) => w.appId), toAppId, [])
      ?? networkConnectEntry(fromManifest.wants, toAppId, toManifest.provides);
    const file = entry ? connectFile(fromManifest, entry.want, entry.purpose) : null;
    return !!entry && !!file && peerKeyUse(entry.want, toManifest, file) !== null;
  } catch {
    return false;
  }
}

/**
 * A step of `file` that sends the person's key to the peer (`target: peer`, `${peer.api_key}`) failed with 401 or
 * 403: the peer may have refused the key (the vault's `personKeyRefused` tells a refused key from a missing right).
 */
function peerRefused(error: unknown, file: Pick<SetupFile, 'steps' | 'remove'>, remove: boolean): boolean {
  if (!(error instanceof SetupStepError)) return false;
  const status = error.httpFailure?.statusCode;
  if (status !== 401 && status !== 403) return false;
  const step = (remove ? file.remove ?? [] : file.steps)[error.step - 1];
  return !!step && 'http' in step && step.http.target === 'peer' && PEER_KEY.test(JSON.stringify(step));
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
  /** A `fallback` key that could not be had: the file ran without it, so a failure says that first. */
  let missingKey: { reason: string; addKey: boolean } | undefined;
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
    const peerManifest = toManifest;
    const peerName = peerManifest.metadata.name || toAppId;
    const fromName = fromManifest.metadata.name || fromAppId;
    // A person's own key for the peer, when the file gets one (`peerKeyUse`).
    const keyUse = peerKeyUse(want, toManifest, file, removing);
    const person = keyUse ? await deps.connectionPerson?.(fromAppId, toAppId) : undefined;
    /** Why the person's key could not be had, and whether adding one would help (`needsKey`). */
    let keyProblem: { reason: string; addKey: boolean } | undefined;
    let personKey: string | undefined;
    const fetchKey = async () => {
      personKey = undefined;
      keyProblem = undefined;
      if (!keyUse) return;
      if (!person || !deps.personKey) {
        keyProblem = { reason: `nobody signed in made this connection, so it has no person's key for ${peerName}: `
          + 'sign in with YouEye, then add your key for it in Settings → Apps → Connections, or connect it again', addKey: true };
        return;
      }
      try {
        personKey = (await deps.personKey(toAppId, person, fromName, { make: !removing })).key;
      } catch (error) {
        // A removal and a `fallback` file run without the key whatever kept it (YouEye ID or the vault not answering);
        // a `key: person` file stops on such an error, as on any other.
        if (!(error instanceof PersonKeyError) && keyUse === 'person' && !removing) throw error;
        if (!(error instanceof PersonKeyError)) {
          // Only logged: an error's text (a vault file that does not parse) could quote the key.
          console.warn(`[wire] The person's ${toAppId} key for ${fromAppId} → ${toAppId} could not be read: ${describeErrorChainForLog(error)}`);
        }
        // A person with no keys any more (removed or turned off): whoever manages the connection adds their own key
        // for it and takes it over (`addConnectionKey`), or connects it again.
        keyProblem = error instanceof PersonKeyError && error.code === 'no_person'
          ? { reason: 'the person who made this connection has no app keys any more (removed or turned off): add your own '
            + `${peerName} key for it in Settings → Apps → Connections to make it yours, or disconnect it and connect it again`, addKey: true }
          : error instanceof PersonKeyError
          ? { reason: `${error.message}${error.code === 'add_key' ? `. Add your ${peerName} key in Settings → Keys and access` : ''}`, addKey: error.code === 'add_key' }
          : { reason: `the person's ${peerName} key could not be read (YouEye ID or the key store did not answer)`, addKey: false };
      }
    };
    await fetchKey();
    if (keyUse === 'fallback' && !removing) missingKey = keyProblem;
    // `key: person` needs the key: without one the file does not run (a removal still runs, and only what uses it fails).
    if (keyUse === 'person' && keyProblem && !removing) {
      const error = `Could not wire ${fromAppId} → ${toAppId}`;
      console.error(`[wire] Failed to wire ${fromAppId} → ${toAppId}: ${keyProblem.reason}`);
      return { ran: false, error, reason: keyProblem.reason, ...(keyProblem.addKey ? { needsKey: toAppId } : {}) };
    }
    // A remove: step that failed with `allow_failure` did not block, but what it should have undone may still be
    // there: report it, unless it ran against the app that is leaving (being uninstalled) anyway.
    const missed: string[] = [];
    const run = async () => {
      const peerKey = personKey ?? (keyUse === 'person' ? undefined : peer.values.api_key);
      // The peer's own key is not the person's: never handed on for `key: person`.
      const peerOwn = { ...peer.values };
      delete peerOwn.api_key;
      const variables: Partial<VariableContext> = {
        app: consumerAppValues(fromAppId, fromManifest, fromMeta),
        secret: await readSecrets(deps, fromManifest, fromAppId),
        self: self.values as VariableContext['self'],
        peer: { ...peerValues(toAppId, want, peerManifest, toMeta), ...peerOwn, ...(peerKey ? { api_key: peerKey } : {}) },
      };
      terms = secretTerms(variables);
      return runSetup(fromManifest, purpose, {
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
    };
    let ran: boolean;
    try {
      ran = await run();
    } catch (error) {
      // The peer refused the person's key: YouEye makes them a new one once (a key they pasted is not), then one more run.
      if (!personKey || !person || removing || !peerRefused(error, file, removing) || !deps.personKeyRefused) throw error;
      const refused = personKey;
      const next = await deps.personKeyRefused(toAppId, person, refused);
      // The key works on the app's check path: the step failed for something else (a right the person lacks there).
      if (next === 'works') throw error;
      if (next === 'add_key') throw new PersonKeyRefusedError(peerName, error);
      // A new key ('remade'), or one made or added meanwhile ('ignored': another run or the person replaced it).
      await fetchKey();
      if (!personKey || personKey === refused) throw new PersonKeyRefusedError(peerName, error);
      console.warn(`[wire] ${toAppId} refused the person's key of ${fromAppId} → ${toAppId}; running again with a new one`);
      try {
        ran = await run();
      } catch (again) {
        if (peerRefused(again, file, removing)
          && await deps.personKeyRefused(toAppId, person, personKey).catch(() => 'add_key' as const) !== 'works') {
          throw new PersonKeyRefusedError(peerName, again);
        }
        throw again;
      }
    }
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
    if (err instanceof PersonKeyRefusedError) {
      const failure = failureOf(err.cause, terms);
      const reason = `${err.message}: add a working one in Settings → Keys and access (${failure.reason})`;
      console.error(`[wire] Failed to ${action} ${fromAppId} → ${toAppId}: ${failure.step ? `${failure.step}: ` : ''}${reason}`);
      return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, ...failure, reason, needsKey: toAppId };
    }
    const failure = failureOf(err, terms);
    // The file ran without the person's key it would have used (`fallback`): that is the likely cause, said first.
    if (missingKey) {
      failure.reason = `${missingKey.reason} (${failure.reason})`;
      console.error(`[wire] Failed to ${action} ${fromAppId} → ${toAppId}: ${failure.step ? `${failure.step}: ` : ''}${failure.reason}`);
      return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, ...failure, ...(missingKey.addKey ? { needsKey: toAppId } : {}) };
    }
    console.error(`[wire] Failed to ${action} ${fromAppId} → ${toAppId}: ${failure.step ? `${failure.step}: ` : ''}${failure.reason}`);
    return { ran: false, error: `Could not ${action} ${fromAppId} → ${toAppId}`, ...failure };
  }
}

/** The peer refused the person's key, and no new one could be had (or the new one was refused too). */
class PersonKeyRefusedError extends Error {
  constructor(peerName: string, readonly cause: unknown) {
    super(`${peerName} refused the key of the person who made this connection`);
    this.name = 'PersonKeyRefusedError';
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
