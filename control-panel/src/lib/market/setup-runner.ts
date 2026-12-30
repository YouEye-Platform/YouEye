/**
 * Setup runner: runs an app's `youeye.setup.v1` files (docs/app-manifest.md, "Setup files").
 *
 * Steps run in order: `wait`, `http`, `file`, `exec`, `restart`, `sleep`. The rules the runner
 * enforces (not only the parser):
 * - An `http` URL is always built here as `http://<container address>:<port><path>` for one of
 *   this app's own containers, or the connected app's primary container (`target: peer`, only in
 *   the `connect:<app>` file of the approved connection). Paths are relative; redirects are never
 *   followed; responses are size- and time-limited.
 * - `exec`, `file` and `restart` act on this app's own containers only; `exec` takes argv, never
 *   a shell string.
 * - Saved values, `set` keys, `for_each` items and `${…}` lookups live in null-prototype objects;
 *   `__proto__`, `constructor` and `prototype` are refused anywhere in a key path.
 */

import { isIP } from 'node:net';
import { Agent, interceptors } from 'undici';
import { stringify as stringifyYAML } from 'yaml';
import { isAbsolutePath, isRelativeHttpPath } from './app-format/schema';
import { isPersonPurpose, variableReferences } from './app-format/variables';
import { describeErrorChainForLog } from './install-tracker';
import { secretTerms, SetupHttpFailure, SetupOutputError, setupOutputTail, SetupStepError } from './setup-output';
import { withIntendedRestart } from '../apps/intended-restarts';
import type { KeepSpec, SetupStep } from './app-format/schema';
import type { AppManifest, SetupFile, VariableContext } from './types';

export { SetupStepError } from './setup-output';

/** What a setup file is for: `sso`, `install`, `url-change`, `gpu`, `api-user`, `notify`, `notify-user` or `connect:<app>`/`connect-type:<type>`. */
export type SetupPurpose = 'sso' | 'install' | 'url-change' | 'gpu' | 'api-user' | 'notify' | 'notify-user' | `connect:${string}` | `connect-type:${string}`;

/** What a run's `keep:` steps got back (`SetupRunContext.onKept`): app secrets and the person's vault values, by name. */
export interface SetupKept {
  secret: Record<string, string>;
  vault: Record<string, string>;
}

// ─── Limits ───────────────────────────────────────────────

export const SETUP_LIMITS = {
  /** A whole setup file run (`steps:` or `remove:`), every step and `for_each` item included. */
  fileMs: 20 * 60_000,
  /** Largest HTTP response body the runner reads. */
  responseBytes: 4 * 1024 * 1024,
  /** Default HTTP request time, from connect to last byte. */
  requestMs: 30_000,
  /** Default `exec` timeout (a step may set `timeout:`). */
  execMs: 60_000,
  /** Default `wait` timeout (a step may set `timeout:`). */
  waitMs: 120_000,
  /** Time between `wait` probes. */
  waitIntervalMs: 2_000,
  /** Most items a `for_each` step acts on. */
  forEachItems: 500,
  /** Deepest saved or generated structure. */
  depth: 64,
} as const;

// ─── Transport ────────────────────────────────────────────

export interface SetupHttpRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
}

export interface SetupHttpResponse {
  status: number;
  body: string;
}

/** How the runner reaches containers. Production uses Incus (`setup-transport.ts`); tests fake it. */
export interface SetupTransport {
  /**
   * The IPv4 address of a runtime container on app `network`'s bridge (on `iface` when given, else
   * `eth0`). Never trust what the container reports: production uses `appContainerAddress`.
   */
  address(container: string, network: string, iface?: string): Promise<string>;
  /** One HTTP request. Must never follow a redirect and must enforce `maxBytes` and `timeoutMs`. */
  fetch(url: string, request: SetupHttpRequest): Promise<SetupHttpResponse>;
  /** Run argv in a container (no shell). */
  exec(container: string, argv: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Write a file into a container (parents created). `mode` is four octal digits. */
  writeFile(container: string, path: string, data: Buffer, mode: string): Promise<void>;
  restart(container: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** The clock the file deadline is measured with (default `Date.now`). */
  now?(): number;
}

class SetupTransportError extends Error {
  constructor(readonly kind: 'timeout' | 'too-large' | 'incomplete', message: string, readonly statusCode?: number) {
    super(message);
  }
}

// The abort timer below bounds headers and body together, including for steps longer than five minutes.
const setupHttpAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0 }).compose(
  interceptors.decompress({ skipErrorResponses: false, maxSize: SETUP_LIMITS.responseBytes }),
);

/** A single HTTP request, with a deadline and a body size cap. */
export async function cappedFetch(url: string, request: SetupHttpRequest): Promise<SetupHttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  const tooLarge = (status: number) => new SetupTransportError('too-large', `response is larger than ${request.maxBytes} bytes`, status);
  let statusCode: number | undefined;
  try {
    const target = new URL(url);
    target.hash = '';
    const headers = new Headers(request.headers);
    if (!headers.has('accept')) headers.set('accept', '*/*');
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate');
    if (request.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'text/plain;charset=UTF-8');
    // The Fetch API can resend on HTTP 421. Only the runner decides when to retry a setup request.
    const response = await setupHttpAgent.request({
      origin: target.origin,
      path: target.href.slice(target.origin.length),
      method: request.method,
      headers: Object.fromEntries(headers),
      body: request.body,
      idempotent: false,
      signal: controller.signal,
    });
    statusCode = response.statusCode;
    const declared = Number(response.headers['content-length'] ?? '0');
    if (declared > request.maxBytes) {
      response.body.destroy();
      throw tooLarge(statusCode);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > request.maxBytes) throw tooLarge(statusCode);
      chunks.push(chunk);
    }
    return { status: statusCode, body: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    // Undici reports an abort while reading the body as a stream error.
    if (controller.signal.aborted) throw new SetupTransportError('timeout', 'request timed out', statusCode);
    if (statusCode !== undefined && !(error instanceof SetupTransportError)) {
      if (requestErrorCode(error) === 'UND_ERR_RES_EXCEEDED_MAX_SIZE') throw tooLarge(statusCode);
      throw new SetupTransportError('incomplete', 'the response did not finish', statusCode);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultTransport(): Promise<SetupTransport> {
  const { incusSetupTransport } = await import('./setup-transport');
  return incusSetupTransport;
}

// ─── Context ──────────────────────────────────────────────

export interface SetupPeer {
  /** The connected app; must equal the `<app>` of a `connect:<app>` file (a `connect-type:` file runs for any provider). */
  appId: string;
  /** The connected app's primary runtime container. */
  container: string;
  /** Its web page's port, or for an app with no web page the port of what it provides; absent: it serves none. */
  port?: number;
}

export interface SetupRunContext {
  appId: string;
  /** Runtime container name per logical container (`main`, sidecar names). */
  containers: Record<string, string>;
  /** Resolved values for the setup file's `${…}` variables (`peer`/`self` in connect files). */
  variables: Partial<VariableContext>;
  /**
   * Connect files of an approved connection (`connect:<app>`, `connect-type:<type>`): the connected app (for `target:
   * peer`). A link's file has none: it runs inside the consumer only.
   */
  peer?: SetupPeer;
  /** Run the file's `remove:` steps instead of `steps:` (e.g. turning SSO off). */
  remove?: boolean;
  /**
   * The file to run, when it is not the one file of its purpose: a connect file is the one its `connects` entry names
   * (`connectFile`), as two entries may each have a file of the same purpose. Its `for:` must equal `purpose`.
   */
  file?: SetupFile;
  onProgress?: (message: string) => void;
  /**
   * Each step that failed but has `allow_failure` (the run goes on): its number, kind, the app it ran against
   * (the connected app for `target: peer`, else this app) and the error message.
   */
  onAllowedFailure?: (failure: SetupAllowedFailure) => void;
  /** Defaults to the Incus transport. */
  transport?: SetupTransport;
  /**
   * A shorter limit for the whole file than `SETUP_LIMITS.fileMs` (its `wait:` steps included), for a run that holds
   * locks other operations wait for: the periodic re-wire.
   */
  deadlineMs?: number;
  /**
   * Ends the run before its next step (`SetupAbortedError`; never skipped by `allow_failure`): a connection's wiring
   * that waits for an app while the owner disconnects it. Only what changes nothing is cut short under way: a `wait:`
   * poll and its pause, a GET or HEAD request, a `sleep:` and an address lookup. A command, a request that writes (any
   * other method), a file write and a restart under way finish first, each within its own limit: the run ends only
   * once nothing it started can still change the app, so what follows (a Disconnect's `remove:` steps) sees all it did.
   */
  signal?: AbortSignal;
  /**
   * What the run's `keep:` steps got back, once every step has succeeded (a failed run keeps nothing). Without it a
   * kept secret is written to the app's secret store here, and a run that kept vault values fails: only a person's
   * run (`for: api-user`, `lib/vault/`) has an entry to keep them in.
   */
  onKept?: (kept: SetupKept) => Promise<void>;
  /**
   * Containers known to be stopped when the run starts (a `remove:` run for a connection of an app that is off): a
   * `wait:` on one fails at once instead of polling an app that cannot answer for its whole timeout (minutes, during
   * which a Disconnect holds the app).
   */
  stopped?: readonly string[];
}

export interface SetupAllowedFailure {
  step: number;
  kind: string;
  appId: string;
  message: string;
  /** The redacted tail of what the step printed, when it printed something. */
  output?: string;
}

/** A step that ends with less than this left was cut at the file's deadline: timers end a little early by the clock. */
const DEADLINE_MARGIN_MS = 25;

/** The setup file ran past `SETUP_LIMITS.fileMs`; never skipped by `allow_failure`. */
export class SetupDeadlineError extends Error {
  constructor(limitMs: number = SETUP_LIMITS.fileMs) {
    super(limitMs >= 60_000 && limitMs % 60_000 === 0
      ? `the setup file ran longer than ${limitMs / 60_000} minutes`
      : `the setup file ran longer than ${Math.ceil(limitMs / 1000)} seconds`);
    this.name = 'SetupDeadlineError';
  }
}

/** The run was cancelled (`SetupRunContext.signal`); never skipped by `allow_failure`, never wrapped in a step error. */
export class SetupAbortedError extends Error {
  constructor() {
    super('the setup file was cancelled');
    this.name = 'SetupAbortedError';
  }
}

/** The app's setup file for `purpose`, if it has one. */
export function setupFor(manifest: Pick<AppManifest, 'setups'>, purpose: SetupPurpose): SetupFile | undefined {
  return manifest.setups.find((setup) => setup.for === purpose);
}

export interface InstallSetupStep {
  purpose: 'install' | 'sso';
  file: SetupFile;
  /** False: the file is listed (it is a step of the install) but not run. */
  run: boolean;
  /** False: a failure is logged and reported, and the install goes on. */
  mustSucceed: boolean;
  /** Not run by the install: the restore runs it once the app's own database is back (`ssoAfterDatabase`). */
  afterDatabase?: boolean;
}

/**
 * The setup files of an install, in order, and how each is treated.
 *
 * `install` makes the app's first-run state inside the app's own data: its first account, default settings. It runs
 * once in the life of that data. When the data came back (a restore from a backup, or a reinstall over the data a
 * keep-data uninstall left) the file is not run: what it would make exists, and an app refuses to make its first
 * account twice (Memos answers 403), which failed every restore of such an app and its rollback.
 *
 * `sso` writes the YouEye ID client into the app. Every install makes a new client with a new secret, so the file
 * runs whenever sign-in is on (its steps are idempotent by rule). With data that came back it must not undo the
 * restore: it signs in with the generated admin password, which the owner may have changed since. A failure is
 * then logged and reported, the app keeps its data, and sign-in is applied again from the app's settings.
 */
export function installSetupPlan(
  manifest: Pick<AppManifest, 'setups'>,
  options: { ssoEnabled: boolean; dataCameBack: boolean; ssoAfterDatabase?: boolean },
): InstallSetupStep[] {
  const plan: InstallSetupStep[] = [];
  const install = setupFor(manifest, 'install');
  if (install) plan.push({ purpose: 'install', file: install, run: !options.dataCameBack, mustSucceed: true });
  const sso = options.ssoEnabled ? setupFor(manifest, 'sso') : undefined;
  const afterDatabase = Boolean(options.dataCameBack && options.ssoAfterDatabase);
  if (sso) plan.push({ purpose: 'sso', file: sso, run: !afterDatabase, mustSucceed: !options.dataCameBack,
    ...(afterDatabase ? { afterDatabase } : {}) });
  return plan;
}

/** Longest value `keep:` takes (an API key or its id, never a document). */
export const MAX_KEPT_LENGTH = 4096;

// ─── Safe data ────────────────────────────────────────────

type Data = Record<string, unknown>;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeKey(key: string, where: string): void {
  if (FORBIDDEN_KEYS.has(key)) throw new Error(`${where}: the key "${key}" is not allowed`);
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isObject(value: unknown): value is Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A deep copy into null-prototype objects; refuses forbidden keys at any depth. */
export function safeClone(value: unknown, where: string, depth = 0): unknown {
  if (depth > SETUP_LIMITS.depth) throw new Error(`${where}: nested too deeply`);
  if (Array.isArray(value)) return value.map((item) => safeClone(item, where, depth + 1));
  if (isObject(value)) {
    const copy: Data = Object.create(null);
    for (const key of Object.keys(value)) {
      assertSafeKey(key, where);
      copy[key] = safeClone(value[key], where, depth + 1);
    }
    return copy;
  }
  return value;
}

/** Walk own properties only; refuses forbidden segments. `undefined` when absent. */
export function safeLookup(root: unknown, segments: readonly string[], where: string): unknown {
  let current = root;
  for (const segment of segments) {
    assertSafeKey(segment, where);
    if (current === null || typeof current !== 'object' || !hasOwn(current, segment)) return undefined;
    current = (current as Data)[segment];
  }
  return current;
}

/** Set a dotted key path, creating null-prototype objects; refuses forbidden segments. */
export function safeSet(root: Data, path: string, value: unknown, where: string): void {
  const segments = path.split('.');
  segments.forEach((segment) => assertSafeKey(segment, where));
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    if (!hasOwn(current, segment) || current[segment] === undefined || current[segment] === null) {
      current[segment] = Object.create(null);
    }
    const next = current[segment];
    if (!isObject(next)) throw new Error(`${where}: "${path}" crosses a value that is not an object`);
    current = next;
  }
  current[segments[segments.length - 1]] = value;
}

/** `$` → []; `data.items[0].id` → ['data', 'items', '0', 'id']. */
function responseSegments(path: string): string[] {
  if (path === '$') return [];
  return path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
}

// ─── Variables ────────────────────────────────────────────

const VARIABLE = () => /\$\{([^}]*)\}/g;

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/**
 * Replace `${name}` from `scope`. Strict mode throws on an unknown or non-scalar value; lenient
 * mode (conditions) turns it into ''. A forbidden key segment always throws.
 */
export function interpolate(template: string, scope: Data, lenient = false): string {
  return template.replace(VARIABLE(), (match, raw: string) => {
    const name = raw.trim();
    const value = scalar(safeLookup(scope, name.split('.'), `variable ${match}`));
    if (value === undefined) {
      if (lenient) return '';
      throw new Error(`unresolved variable ${match}`);
    }
    return value;
  });
}

function interpolateDeep(value: unknown, scope: Data, where: string, depth = 0): unknown {
  if (depth > SETUP_LIMITS.depth) throw new Error(`${where}: nested too deeply`);
  if (typeof value === 'string') return interpolate(value, scope);
  if (Array.isArray(value)) return value.map((item) => interpolateDeep(item, scope, where, depth + 1));
  if (isObject(value)) {
    const copy: Data = Object.create(null);
    for (const key of Object.keys(value)) {
      assertSafeKey(key, where);
      copy[key] = interpolateDeep(value[key], scope, where, depth + 1);
    }
    return copy;
  }
  return value;
}

type Condition = { equals?: [string, string]; not_equals?: [string, string]; empty?: string; not_empty?: string };

function conditionHolds(condition: Condition, scope: Data): boolean {
  const value = (text: string) => interpolate(text, scope, true);
  if (condition.equals) return value(condition.equals[0]) === value(condition.equals[1]);
  if (condition.not_equals) return value(condition.not_equals[0]) !== value(condition.not_equals[1]);
  if (condition.empty !== undefined) return value(condition.empty) === '';
  if (condition.not_empty !== undefined) return value(condition.not_empty) !== '';
  throw new Error('a condition has one of equals, not_equals, empty or not_empty');
}

// ─── Serialisers ──────────────────────────────────────────

function iniValue(value: unknown, where: string): string {
  const text = scalar(value);
  if (text === undefined || /[\r\n]/.test(text)) throw new Error(`${where}: INI values are single-line strings, numbers or booleans`);
  return text;
}

function iniKey(key: string, where: string): string {
  if (!/^[^\s=[\]\r\n;#][^=[\]\r\n]*$/.test(key)) throw new Error(`${where}: "${key}" is not a valid INI key`);
  return key;
}

function serializeINI(value: Data, where: string): string {
  const lines: string[] = [];
  const sections: [string, Data][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (isObject(item)) sections.push([key, item]);
    else lines.push(`${iniKey(key, where)}=${iniValue(item, where)}`);
  }
  for (const [name, entries] of sections) {
    if (lines.length) lines.push('');
    lines.push(`[${iniKey(name, where)}]`);
    for (const [key, item] of Object.entries(entries)) lines.push(`${iniKey(key, where)}=${iniValue(item, where)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Null-prototype data → plain objects for serialisers (keys were already checked). */
function plain(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// ─── Runner ───────────────────────────────────────────────

type HttpStep = Extract<SetupStep, { http: unknown }>['http'];
/** `network`: the app whose network the container's address must lie in. */
type Endpoint = { container: string; network: string; port: number; label: string };

/**
 * What a command printed on stdout, for `save:`: the whole output (trimmed) as JSON when it is a JSON object, array or
 * string, else its last non-empty line (a tool that logs before its answer) as JSON when it is, else as text, trimmed.
 * Never stderr.
 */
export function commandOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (text === '') return undefined;
  // Only an object, an array or a quoted string: a key of digits (or `12e45`) stays the text, never a rounded number.
  const json = (candidate: string) => {
    if (!/^[[{"]/.test(candidate)) return undefined;
    try {
      return { value: JSON.parse(candidate) as unknown };
    } catch {
      return undefined;
    }
  };
  const last = text.split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? '';
  return (json(text) ?? json(last) ?? { value: last }).value;
}

function stepKind(step: SetupStep): string {
  return Object.keys(step)[0];
}

function pathForMessage(path: string): string {
  return path.split(/[?#]/, 1)[0];
}

function requestErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  // Node fetch reports connection errors in the cause, rather than in its own message.
  return (error.cause as NodeJS.ErrnoException | undefined)?.code ?? (error as NodeJS.ErrnoException).code;
}

class Run {
  private readonly vars: Data = Object.create(null);
  /** Values `keep:` took, by where they go; written by the caller once the whole run has succeeded. */
  readonly kept: SetupKept = { secret: Object.create(null), vault: Object.create(null) };
  /** Checked container addresses for this run (cleared by `restart`). */
  private readonly addresses = new Map<string, string>();
  private readonly base: Data = Object.create(null);
  /** `${vars.<name>}` a `keep` step keeps: secret before they are kept too (redacted in what a step printed). */
  private readonly keptVars = new Set<string>();
  private readonly deadline: number;
  private readonly limitMs: number;

  constructor(
    private readonly manifest: Pick<AppManifest, 'setups' | 'containers'>,
    private readonly file: SetupFile,
    private readonly purpose: SetupPurpose,
    private readonly context: SetupRunContext,
    private readonly io: SetupTransport,
  ) {
    for (const [key, value] of Object.entries(context.variables)) {
      if (key === 'vars' || key === 'item') continue;
      assertSafeKey(key, 'variables');
      this.base[key] = value;
    }
    // A kept value is in `${secret.<name>}` and `${vault.<name>}` for the steps after it: copies, never the caller's.
    this.base.secret = Object.assign(Object.create(null), isObject(this.base.secret) ? this.base.secret : {});
    if (isPersonPurpose(file.for)) this.base.vault = Object.assign(Object.create(null), isObject(this.base.vault) ? this.base.vault : {});
    this.base.vars = this.vars;
    for (const step of file.steps) {
      if (!('keep' in step)) continue;
      for (const name of variableReferences(step.keep.value)) if (name.startsWith('vars.')) this.keptVars.add(name.split('.')[1]);
    }
    this.limitMs = Math.min(SETUP_LIMITS.fileMs, Math.max(1, context.deadlineMs ?? SETUP_LIMITS.fileMs));
    this.deadline = this.now() + this.limitMs;
  }

  // ── Time ──

  private now(): number {
    return this.io.now ? this.io.now() : Date.now();
  }

  /** Time left before the file deadline; throws once it has passed, or once the run was cancelled. */
  private remaining(): number {
    if (this.context.signal?.aborted) throw new SetupAbortedError();
    const left = this.deadline - this.now();
    if (left <= 0) throw new SetupDeadlineError(this.limitMs);
    return left;
  }

  /**
   * `work`, or `SetupAbortedError` as soon as the run is cancelled. What `work` does goes on (bounded by its own
   * limit) and is not waited for: only for work that changes nothing (see `SetupRunContext.signal`).
   */
  private cut<T>(work: Promise<T>): Promise<T> {
    const signal = this.context.signal;
    if (!signal) return work;
    if (signal.aborted) {
      work.catch(() => undefined);
      return Promise.reject(new SetupAbortedError());
    }
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(new SetupAbortedError());
      signal.addEventListener('abort', abort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  private scope(item?: unknown): Data {
    const scope: Data = Object.create(null);
    Object.assign(scope, this.base);
    if (item !== undefined) scope.item = item;
    return scope;
  }

  // ── Containers ──

  private ownContainer(logical = 'main'): string {
    if (!hasOwn(this.context.containers, logical)) throw new Error(`"${logical}" is not a container of ${this.context.appId}`);
    return this.context.containers[logical];
  }

  private ownEndpoint(logical = 'main'): Endpoint {
    const container = this.ownContainer(logical);
    const port = this.manifest.containers.find((spec) => spec.name === logical)?.port;
    if (!port) throw new Error(`container "${logical}" has no port`);
    return { container, network: this.context.appId, port, label: logical };
  }

  private peerEndpoint(step: { container?: string }): Endpoint {
    const peer = this.context.peer;
    // `connect:<app>` names its peer; `connect-type:<type>` runs once per provider, the one the run is for.
    const connected = this.purpose.startsWith('connect:') ? this.purpose.slice('connect:'.length) : undefined;
    const byType = this.purpose.startsWith('connect-type:');
    if ((!connected && !byType) || this.file.for !== this.purpose) throw new Error('target: peer is only allowed in a connect file');
    if (!peer || (connected !== undefined && peer.appId !== connected)) {
      throw new Error(`target: peer needs the approved connection${connected ? ` to ${connected}` : ''}`);
    }
    if (step.container) throw new Error('target: peer always uses the connected app\'s primary container');
    if (!peer.port) throw new Error(`${peer.appId} has no port to call`);
    return { container: peer.container, network: peer.appId, port: peer.port, label: `peer ${peer.appId}` };
  }

  private endpoint(step: { container?: string; target?: 'peer' }): Endpoint {
    return step.target === 'peer' ? this.peerEndpoint(step) : this.ownEndpoint(step.container);
  }

  // ── HTTP ──

  /** The only place a setup URL is built. */
  private async url(endpoint: Endpoint, path: string, template: string, method: string, deadline: number): Promise<string> {
    if (!isRelativeHttpPath(path)) throw new Error(`"${pathForMessage(template)}" is not a path on the app`);
    const key = `${endpoint.network}/${endpoint.container}`;
    let address = this.addresses.get(key);
    if (!address) {
      const timeoutMs = Math.min(deadline - this.now(), this.remaining());
      const target = `${method} ${pathForMessage(template)}`;
      if (timeoutMs <= 0) throw new SetupHttpFailure(method, `${target}: the step ran out of time before the request`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new SetupHttpFailure(method, `${target}: finding the app address timed out`)), timeoutMs);
        });
        address = await this.cut(Promise.race([timeout, this.io.address(endpoint.container, endpoint.network)]));
      } finally {
        clearTimeout(timer);
      }
    }
    const family = isIP(address);
    if (!family) throw new Error(`no IP address for ${endpoint.label}`);
    const origin = `http://${family === 6 ? `[${address}]` : address}:${endpoint.port}`;
    const url = new URL(`${origin}${path}`);
    if (url.origin !== new URL(origin).origin) throw new Error('setup URL left the container');
    this.addresses.set(key, address);
    return url.toString();
  }

  /** `template`: the path as the file wrote it, for messages (the substituted one may hold secrets). */
  private async send(
    endpoint: Endpoint, method: string, path: string, template: string, headers: Record<string, string>,
    body?: string, deadline = this.now() + SETUP_LIMITS.requestMs,
  ): Promise<SetupHttpResponse> {
    const url = await this.url(endpoint, path, template, method, deadline);
    const requestName = `${method} ${pathForMessage(template)}`;
    const until = Math.min(deadline, this.deadline);
    const refused = () => new SetupHttpFailure(method, `${requestName}: the connection was refused`);
    const cancelRead = method === 'GET' || method === 'HEAD';
    const firstTimeout = Math.min(until - this.now(), this.remaining());
    if (firstTimeout <= 0) throw new SetupHttpFailure(method, `${requestName}: the step ran out of time before the request`);
    let timeoutMs = firstTimeout;
    for (;;) {
      try {
        const request = this.io.fetch(url, { method, headers, body, timeoutMs, maxBytes: SETUP_LIMITS.responseBytes });
        // A request that may write finishes even when the run is cancelled meanwhile.
        return await (cancelRead ? this.cut(request) : request);
      } catch (error) {
        if (error instanceof SetupAbortedError) throw error;
        if (error instanceof SetupTransportError) {
          const seconds = Math.ceil(timeoutMs / 1000);
          if (error.kind === 'timeout' && error.statusCode === undefined) {
            throw new SetupHttpFailure(method, `no answer from ${requestName} within ${seconds} s`);
          }
          const reason = error.kind === 'timeout' ? `the response did not finish within ${seconds} s` : error.message;
          throw new SetupHttpFailure(method, `${requestName} returned HTTP ${error.statusCode}, but ${reason}`, error.statusCode);
        }
        const code = requestErrorCode(error);
        if (code === 'UND_ERR_CONNECT_TIMEOUT') throw new SetupHttpFailure(method, `${requestName}: the connection timed out`);
        if (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'EPIPE') {
          throw new SetupHttpFailure(method, `${requestName}: the app closed the connection before it answered`);
        }
        if (code !== 'ECONNREFUSED') throw new SetupHttpFailure(method, `${requestName}: the HTTP request failed`);
        // Refusal means the connection never opened. A timeout or a lost connection could follow a completed write.
        const remaining = until - this.now();
        if (remaining <= 0) throw refused();
        await this.cut(this.io.sleep(Math.min(SETUP_LIMITS.waitIntervalMs, remaining)));
        if (this.context.signal?.aborted) throw new SetupAbortedError();
        timeoutMs = until - this.now();
        if (timeoutMs <= 0) throw refused();
      }
    }
  }

  private headers(step: HttpStep, scope: Data): Record<string, string> {
    const headers: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(step.headers ?? {})) {
      const text = interpolate(value, scope);
      if (/[\r\n]/.test(text)) throw new Error(`header ${name} contains a line break`);
      headers[name] = text;
    }
    return headers;
  }

  private body(step: HttpStep, scope: Data, headers: Record<string, string>): string | undefined {
    let value: unknown;
    if (step.form) {
      const form = new URLSearchParams();
      for (const [name, item] of Object.entries(step.form)) form.append(name, interpolate(item, scope));
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
      return form.toString();
    }
    if (step.body_from || step.set) {
      let base: unknown = Object.create(null);
      if (step.body_from) {
        base = safeLookup(this.vars, step.body_from.split('.'), 'body_from');
        if (base === undefined) throw new Error(`body_from: "${step.body_from}" was not saved by an earlier step`);
        base = safeClone(base, 'body_from');
      }
      for (const [key, item] of Object.entries(step.set ?? {})) {
        if (!isObject(base)) throw new Error('set needs an object to merge into');
        safeSet(base, key, interpolateDeep(item, scope, 'set'), 'set');
      }
      value = base;
    } else if (step.body !== undefined) {
      value = interpolateDeep(step.body, scope, 'body');
    } else {
      return undefined;
    }
    if (typeof value === 'string') return value;
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    return JSON.stringify(value);
  }

  private okStatus(step: { ok?: number[] }, status: number): boolean {
    return step.ok ? step.ok.includes(status) : status >= 200 && status < 300;
  }

  /** An unexpected status, with the end of the response's body (redacted) when it has one. */
  private failure(method: string, path: string, status: number, body?: string, scope?: Data): SetupHttpFailure {
    const redirect = status >= 300 && status < 400 ? ' (redirects are not followed)' : '';
    const message = `${method} ${pathForMessage(path)} returned HTTP ${status}${redirect}`;
    const output = body && !redirect ? setupOutputTail({ stdout: body }, this.terms(scope ?? this.scope())) : '';
    return new SetupHttpFailure(method, message, status, output);
  }

  private parseJSON(body: string, where: string): unknown {
    try {
      return JSON.parse(body);
    } catch {
      throw new Error(`${where}: the response is not JSON`);
    }
  }

  private async http(step: HttpStep): Promise<void> {
    const endpoint = this.endpoint(step);
    const method = step.method ?? 'GET';
    const deadline = step.timeout === undefined ? undefined : this.now() + step.timeout * 1000;
    let items: unknown[] = [undefined];
    if (step.for_each) items = await this.listItems(step, endpoint, deadline);
    for (const item of items) {
      this.remaining();
      const scope = this.scope(item);
      if (step.if && !conditionHolds(step.if, scope)) continue;
      const path = interpolate(step.path, scope);
      const headers = this.headers(step, scope);
      const body = method === 'GET' || method === 'HEAD' ? undefined : this.body(step, scope, headers);
      const response = await this.send(endpoint, method, path, step.path, headers, body, deadline);
      if (!this.okStatus(step, response.status)) throw this.failure(method, step.path, response.status, response.body, scope);
      if (step.save) this.save(step.save, this.parseJSON(response.body, 'save'), 'the response');
    }
  }

  /** Every secret value a step could print: the scope's (`secretTerms`) and the saved values a `keep` step keeps. */
  private terms(scope: Data): string[] {
    const saved: Data = Object.create(null);
    for (const name of this.keptVars) if (hasOwn(this.vars, name)) saved[name] = this.vars[name];
    return [...new Set([...secretTerms(scope), ...secretTerms({ secret: saved })])].sort((x, y) => y.length - x.length);
  }

  /**
   * A `keep` step: its value (one line of text), for after the run and for the steps after this one
   * (`${secret.<name>}`, `${vault.<name>}`). Skipped when its `if:` does not hold.
   */
  private keep(keep: KeepSpec): void {
    assertSafeKey(keep.name, 'keep');
    if (keep.into === 'vault' && this.file.for !== 'api-user') throw new Error('keep into: vault is only for a for: api-user file');
    if (keep.into === 'secret' && this.file.for === 'api-user') throw new Error('a for: api-user file never keeps an app secret');
    const scope = this.scope();
    if (keep.if && !conditionHolds(keep.if, scope)) return;
    const text = interpolate(keep.value, scope);
    if (text === '' || text.length > MAX_KEPT_LENGTH || /[\0\r\n]/.test(text)) {
      throw new Error(`keep ${keep.name}: the value is empty, longer than ${MAX_KEPT_LENGTH} characters or has a line break`);
    }
    this.kept[keep.into][keep.name] = text;
    (this.base[keep.into] as Data)[keep.name] = text;
  }

  private save(save: Record<string, string>, json: unknown, from: string): void {
    for (const [name, path] of Object.entries(save)) {
      assertSafeKey(name, 'save');
      const value = path === '$' ? json : safeLookup(json, responseSegments(path), `save ${name}`);
      if (value === undefined) throw new Error(`save ${name}: ${from} has no "${path}"`);
      this.vars[name] = safeClone(value, `save ${name}`);
    }
  }

  private async listItems(step: HttpStep, endpoint: Endpoint, deadline?: number): Promise<unknown[]> {
    const forEach = step.for_each!;
    const scope = this.scope();
    const path = interpolate(forEach.path, scope);
    const response = await this.send(endpoint, 'GET', path, forEach.path, this.headers(step, scope), undefined, deadline);
    if (response.status < 200 || response.status >= 300) throw this.failure('GET', forEach.path, response.status, response.body, scope);
    const json = this.parseJSON(response.body, 'for_each');
    const list = forEach.items ? safeLookup(json, responseSegments(forEach.items), 'for_each.items') : json;
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new Error('for_each: the list is not an array');
    const where = Object.entries(forEach.where ?? {}).map(([key, expected]) => {
      const segments = key.split('.');
      segments.forEach((segment) => assertSafeKey(segment, 'for_each.where'));
      const text = typeof expected === 'string' ? interpolate(expected, scope) : scalar(expected);
      if (text === undefined) throw new Error(`for_each.where ${key}: compare with a string, number or boolean`);
      return [segments, text] as const;
    });
    const matches = list.filter((item) => where.every(([segments, expected]) =>
      scalar(safeLookup(item, segments, 'for_each.where')) === expected));
    if (matches.length > SETUP_LIMITS.forEachItems) throw new Error(`for_each: more than ${SETUP_LIMITS.forEachItems} items`);
    return matches.map((item) => safeClone(item, 'for_each item'));
  }

  // ── Other steps ──

  private async wait(step: Extract<SetupStep, { wait: unknown }>['wait']): Promise<void> {
    const endpoint = this.ownEndpoint(step.container);
    if (this.context.stopped?.includes(endpoint.container)) throw new Error(`${endpoint.label} is stopped`);
    const path = interpolate(step.http, this.scope());
    const deadline = Math.min(this.deadline, this.now() + (step.timeout ? step.timeout * 1000 : SETUP_LIMITS.waitMs));
    let last: SetupHttpFailure;
    do {
      this.remaining();
      try {
        const response = await this.send(endpoint, 'GET', path, step.http, {}, undefined,
          Math.min(this.now() + SETUP_LIMITS.requestMs, deadline));
        if (response.status >= 200 && response.status < 300) return;
        last = this.failure('GET', step.http, response.status);
      } catch (error) {
        if (error instanceof SetupAbortedError || error instanceof SetupDeadlineError) throw error;
        if (error instanceof Error && /not a path|not a container|has no port/.test(error.message)) throw error;
        last = error instanceof SetupHttpFailure ? error
          : new SetupHttpFailure('GET', `could not reach GET ${pathForMessage(step.http)}`);
      }
      const remaining = deadline - this.now();
      if (remaining > 0) await this.cut(this.io.sleep(Math.min(SETUP_LIMITS.waitIntervalMs, remaining)));
    } while (this.now() < deadline);
    const limit = this.now() >= this.deadline ? `; ${new SetupDeadlineError(this.limitMs).message}` : '';
    throw new SetupHttpFailure(last.method, `${pathForMessage(step.http)} was not ready in time (${last.reason}${limit})`, last.statusCode);
  }

  private async fileStep(step: Extract<SetupStep, { file: unknown }>['file']): Promise<void> {
    const container = this.ownContainer(step.container);
    const scope = this.scope();
    const path = interpolate(step.path, scope);
    if (!isAbsolutePath(path)) throw new Error(`"${step.path}" is not an absolute path`);
    let content: string;
    if (step.json !== undefined) content = `${JSON.stringify(interpolateDeep(step.json, scope, 'json'), null, 2)}\n`;
    else if (step.yaml !== undefined) content = stringifyYAML(plain(interpolateDeep(step.yaml, scope, 'yaml')));
    else if (step.ini !== undefined) content = serializeINI(interpolateDeep(step.ini, scope, 'ini') as Data, 'ini');
    else content = interpolate(step.text ?? '', scope);
    const mode = (step.mode ?? '0644').replace(/^0?/, '0');
    await this.io.writeFile(container, path, Buffer.from(content, 'utf8'), mode);
  }

  private async exec(step: Extract<SetupStep, { exec: unknown }>['exec']): Promise<void> {
    const container = this.ownContainer(step.container);
    const scope = this.scope();
    const argv = step.run.map((arg) => interpolate(arg, scope));
    if (argv.length === 0 || !argv[0]) throw new Error('exec needs a program');
    // Never cut: a command may write, and a cancelled run ends only once it has (within its timeout).
    const result = await this.io.exec(container, argv, Math.min(step.timeout ? step.timeout * 1000 : SETUP_LIMITS.execMs, this.remaining()));
    // The last lines of its output say why, redacted: they may repeat the secrets the command was given.
    if (result.exitCode !== 0) {
      throw new SetupOutputError(`${step.run[0]} exited with ${result.exitCode}`, setupOutputTail(result, this.terms(scope)));
    }
    if (step.save) {
      const output = commandOutput(result.stdout);
      if (output === undefined) throw new Error(`save: ${step.run[0]} printed nothing`);
      this.save(step.save, output, `what ${step.run[0]} printed`);
    }
  }

  async step(step: SetupStep): Promise<void> {
    if ('wait' in step) return this.wait(step.wait);
    if ('http' in step) return this.http(step.http);
    if ('file' in step) return this.fileStep(step.file);
    if ('exec' in step) return this.exec(step.exec);
    if ('keep' in step) return this.keep(step.keep);
    if ('restart' in step) {
      this.addresses.clear();
      const container = this.ownContainer(step.restart);
      // The app asked for it: not a crash for the prober or the reconciler while it runs (`intended-restarts.ts`).
      return withIntendedRestart(this.context.appId, () => this.io.restart(container));
    }
    if ('sleep' in step) {
      if (step.sleep * 1000 >= this.remaining()) throw new SetupDeadlineError(this.limitMs);
      return this.cut(this.io.sleep(step.sleep * 1000));
    }
    throw new Error('unknown step');
  }

  async run(steps: SetupStep[]): Promise<void> {
    for (const [index, step] of steps.entries()) {
      const kind = stepKind(step);
      this.context.onProgress?.(`${this.file.name}: step ${index + 1}/${steps.length} (${kind})`);
      try {
        this.remaining();
        await this.step(step);
        this.remaining();
      } catch (error) {
        // Cancelled: said as such by the caller, not as this step's failure.
        if (error instanceof SetupAbortedError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const output = error instanceof SetupOutputError && error.output ? error.output : undefined;
        // (A step cut at the file's deadline may end a few milliseconds before it by the clock.)
        const allowFailure = !(error instanceof SetupDeadlineError) && this.deadline - this.now() > DEADLINE_MARGIN_MS
          && (('http' in step && step.http.allow_failure) || ('exec' in step && step.exec.allow_failure));
        // The journal gets the step's output line by line, allowed failures too.
        const printed = output ? `; its output ended with:\n${output.split('\n').map((line) => `  ${line}`).join('\n')}` : '';
        if (allowFailure) {
          const reason = output && error instanceof SetupOutputError ? error.reason : describeErrorChainForLog(error);
          console.warn(`[setup] ${this.context.appId} ${this.file.name} step ${index + 1} (${kind}) failed (allowed): ${reason}${printed}`);
          const againstPeer = 'http' in step && step.http.target === 'peer' && this.context.peer;
          this.context.onAllowedFailure?.({
            step: index + 1, kind, appId: againstPeer ? this.context.peer!.appId : this.context.appId, message,
            ...(output ? { output } : {}),
          });
          continue;
        }
        if (printed) console.error(`[setup] ${this.context.appId} ${this.file.name} step ${index + 1} (${kind}) failed: ${(error as SetupOutputError).reason}${printed}`);
        throw new SetupStepError(this.file.name, index + 1, kind, message, output,
          error instanceof SetupHttpFailure ? error : undefined);
      }
    }
  }
}

/**
 * Run the app's setup file for `purpose` (its `remove:` steps with `context.remove`). An app
 * without such a file, or without `remove:` steps when removing, is a no-op (returns false).
 * A failing step throws `SetupStepError` unless the step has `allow_failure`.
 */
export async function runSetup(
  manifest: Pick<AppManifest, 'setups' | 'containers'>,
  purpose: SetupPurpose,
  context: SetupRunContext,
): Promise<boolean> {
  if (context.file && context.file.for !== purpose) throw new Error(`${context.file.name} is not a ${purpose} file`);
  const file = context.file ?? setupFor(manifest, purpose);
  if (!file) return false;
  const steps = context.remove ? file.remove ?? [] : file.steps;
  if (steps.length === 0) return false;
  const io = context.transport ?? await defaultTransport();
  const run = new Run(manifest, file, purpose, context, io);
  await run.run(steps);
  // A person's run that made no key (its checks did not let any keep step through) failed: the person adds one.
  if (file.for === 'api-user' && !context.remove && !hasOwn(run.kept.vault, 'key')) {
    throw new Error(`${file.name} kept no key for the person`);
  }
  const keptSecrets = Object.keys(run.kept.secret).length > 0;
  const keptVault = Object.keys(run.kept.vault).length > 0;
  if (context.onKept && (keptSecrets || keptVault)) {
    await context.onKept({ secret: { ...run.kept.secret }, vault: { ...run.kept.vault } });
  } else if (keptVault) {
    throw new Error(`${file.name} kept a person's key, but this run is for no person`);
  } else if (keptSecrets) {
    const { writeAppSecret } = await import('@/lib/infrastructure/secrets');
    for (const [name, value] of Object.entries(run.kept.secret)) await writeAppSecret(context.appId, name, value);
  }
  return true;
}
