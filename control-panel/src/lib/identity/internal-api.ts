import { timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { identityDatabasePurpose, identityProcess } from './database';

/**
 * YouEye ID's internal API: how the Control Panel reaches YouEye ID's data without a login on its database
 * (docs/youeye-id.md). Each operation is one named function of YouEye ID's own code (`identityOperation`):
 *
 * - in YouEye ID (youeye-id) it runs where it is called;
 * - in the Control Panel it is a POST to `/internal/v1/<name>` with the arguments as JSON, answered with the result or
 *   the error (its name, message, code and details, so callers tell a refusal from a failure as before). Only inside
 *   `withIdentityDatabase` (the schema step, backups and restores, which hold the owner login) does it run here.
 *
 * The request carries the token Spine made (the Control Panel's data folder; a copy in youeye-id) and must come from
 * youeye-control's address. Caddy's routes never forward `/internal/`, and apps'
 * doorways come from other addresses. There is no operation that runs SQL it is given, and none that hands out a
 * signing secret: what must be signed is signed in YouEye ID.
 */

export const INTERNAL_API_PREFIX = '/internal/v1/';
/** The token in the Control Panel's data folder (spine/internal/identityplace ServiceTokenPath). */
export const CONTROL_SERVICE_TOKEN_PATH = '/var/lib/youeye/config/identity-service-token';
/** Its copy in youeye-id, and youeye-control's address there (spine/internal/identityhost). */
export const IDENTITY_SERVICE_TOKEN_PATH = '/etc/youeye-id/service-token';
export const IDENTITY_CONTROL_ADDRESS_PATH = '/etc/youeye-id/control-address';
/**
 * youeye-api's own token in youeye-id and youeye-api's address (spine/internal/apihost): with them youeye-api may call
 * only API_OPERATIONS, never the Control Panel's.
 */
export const IDENTITY_API_TOKEN_PATH = '/etc/youeye-id/api-token';
export const IDENTITY_API_ADDRESS_PATH = '/etc/youeye-id/api-address';
/**
 * What youeye-api may ask: who stands behind a credential, one activity line, the box's addresses, the apps it may use
 * and what it may read of the person's timeline entries (lib/identity/agent-timeline.ts).
 */
export const API_OPERATIONS: ReadonlySet<string> = new Set([
  'agents.check', 'agents.record', 'agents.site', 'agents.apps', 'agents.timeline', 'agents.timelineForget',
]);

const NAME = /^[a-z][A-Za-z]*\.[a-z][A-Za-z]*$/;
const MAX_BODY = 4 << 20;
const TIMEOUT_MS = 60_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Operation = (...args: any[]) => Promise<unknown>;
const registryKey = Symbol.for('youeye.identity-operations');
const state = globalThis as typeof globalThis & { [registryKey]?: Map<string, Operation> };
const registry = state[registryKey] ??= new Map();

/** YouEye ID is not answering: callers answer 503 or try again later (lib/identity/unavailable.ts). */
export class IdentityUnavailableError extends Error {
  constructor(detail?: string) {
    super('YouEye ID is not answering');
    this.name = 'IdentityUnavailableError';
    if (detail) this.cause = detail;
  }
}

/**
 * YouEye ID answered that it has no operation of this name: an older YouEye ID beside a newer Control Panel (the two are
 * replaced one after the other in a System update). An answer, not YouEye ID being away; a caller with an older way
 * takes it.
 */
export class IdentityOperationMissingError extends Error {
  constructor(operation: string) {
    super(`YouEye ID has no operation ${operation}`);
    this.name = 'IdentityOperationMissingError';
  }
}

/** Whether `error`, or an error it wraps (`cause`), is YouEye ID not answering. */
export function isIdentityUnavailable(error: unknown): boolean {
  for (let at = error, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth++) {
    if (at.name === 'IdentityUnavailableError') return true;
  }
  return false;
}

// Since when this process's calls have gone unanswered (null: the last one was answered). A refusal is an answer.
const answerKey = Symbol.for('youeye.identity-unanswered-since');
const answers = globalThis as typeof globalThis & { [answerKey]?: number | null };

/** When YouEye ID stopped answering this process's calls, or null while it answers (and before the first call). */
export function identityUnansweredSince(): number | null {
  return answers[answerKey] ?? null;
}

function noteAnswer(answered: boolean, now = Date.now()): void {
  if (answered) answers[answerKey] = null;
  else answers[answerKey] ??= now;
}

/** Whether an operation runs in this process: in YouEye ID, or in the Control Panel holding the owner login. */
export function operationsRunHere(): boolean {
  return identityProcess() !== 'control-panel' || identityDatabasePurpose() !== null;
}

/** Names `body` as an operation of the internal API; the function returned runs it here or asks YouEye ID. */
export function identityOperation<F extends Operation>(name: string, body: F): F {
  if (!NAME.test(name)) throw new Error(`Bad identity operation name: ${name}`);
  registry.set(name, body);
  return (async (...args: unknown[]) => operationsRunHere() ? body(...args) : callIdentity(name, args)) as F;
}

/** The registered operation, for the route that serves the API. */
export function identityOperationBody(name: string): Operation | undefined {
  return NAME.test(name) ? registry.get(name) : undefined;
}

/** Every registered name (the spec that checks each one answers only with the token). */
export function identityOperationNames(): string[] {
  return [...registry.keys()].sort();
}

/** The error as it travels: its name, message, and a refusal's code and details. */
export interface WireError { name: string; message: string; code?: string; details?: Record<string, unknown> }

export function errorToWire(error: unknown): WireError {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
  const { code, details } = error as Error & { code?: unknown; details?: unknown };
  return {
    name: error.name || 'Error',
    message: error.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(details && typeof details === 'object' ? { details: details as Record<string, unknown> } : {}),
  };
}

export function errorFromWire(wire: WireError): Error {
  const error = new Error(String(wire.message ?? 'YouEye ID refused the request'));
  error.name = typeof wire.name === 'string' ? wire.name : 'Error';
  if (typeof wire.code === 'string') Object.assign(error, { code: wire.code });
  if (wire.details && typeof wire.details === 'object') Object.assign(error, { details: wire.details });
  return error;
}

async function readSmallFile(path: string): Promise<string> {
  const file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096) throw new Error(`${path} is not a small file`);
    return (await file.readFile('utf8')).trim();
  } finally {
    await file.close();
  }
}

let controlToken: string | null = null;
async function tokenForCalls(): Promise<string> {
  if (!controlToken) {
    const token = await readSmallFile(CONTROL_SERVICE_TOKEN_PATH).catch(() => '');
    if (!/^[0-9a-f]{64}$/.test(token)) throw new IdentityUnavailableError('the service token is missing');
    controlToken = token;
  }
  return controlToken;
}

type Fetch = typeof fetch;
let fetcher: Fetch = (...args) => fetch(...args);
let originOf: () => Promise<string> = async () => (await import('./location')).identityInternalOrigin();
/** Tests replace the transport. */
export function setIdentityTransport(transport: { fetch?: Fetch; origin?: () => Promise<string>; token?: string | null }): void {
  if (transport.fetch) fetcher = transport.fetch;
  if (transport.origin) originOf = transport.origin;
  if (transport.token !== undefined) controlToken = transport.token;
}

async function callIdentity(name: string, args: unknown[]): Promise<unknown> {
  try {
    const result = await askIdentity(name, args);
    noteAnswer(true);
    return result;
  } catch (error) {
    noteAnswer(!isIdentityUnavailable(error));
    throw error;
  }
}

/**
 * The call's arguments as JSON. JSON has no `undefined`: in a list it becomes `null`, which skips a parameter's default
 * (`issuedAt = now` would sign `iat: null`). So the places of `undefined` travel beside the list and are put back.
 */
export function wireArguments(args: unknown[]): string {
  const undefinedAt = args.flatMap((value, index) => value === undefined ? [index] : []);
  return JSON.stringify(undefinedAt.length ? { args, undefinedAt } : { args });
}

/** The arguments of a call as the caller gave them, `undefined` back in its places; null when the body is not a call. */
export function argumentsFromWire(raw: string): unknown[] | null {
  let parsed: { args?: unknown; undefinedAt?: unknown };
  try { parsed = JSON.parse(raw) as typeof parsed; } catch { return null; }
  const { args, undefinedAt = [] } = parsed ?? {};
  if (!Array.isArray(args) || !Array.isArray(undefinedAt)) return null;
  for (const index of undefinedAt) {
    if (!Number.isInteger(index) || index < 0 || index >= args.length || args[index] !== null) return null;
    args[index] = undefined;
  }
  return args;
}

async function askIdentity(name: string, args: unknown[]): Promise<unknown> {
  const token = await tokenForCalls();
  let origin: string;
  try { origin = await originOf(); } catch (error) { throw new IdentityUnavailableError(String(error)); }
  let response: Response;
  try {
    response = await fetcher(`${origin}${INTERNAL_API_PREFIX}${name}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: wireArguments(args),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new IdentityUnavailableError(String(error));
  }
  let body: { result?: unknown; error?: WireError } | null = null;
  try { body = await response.json(); } catch { body = null; }
  if (response.ok && body && 'result' in body) return body.result;
  if (body?.error && response.status === 422) throw errorFromWire(body.error);
  if (response.status === 404 && body?.error?.message === 'No such operation') throw new IdentityOperationMissingError(name);
  if (response.status === 401 || response.status === 403) {
    controlToken = null; // Spine may have made a new one (a restored data folder): read it again next time.
  }
  throw new IdentityUnavailableError(`${name} answered ${response.status}`);
}

// ─── The serving side (YouEye ID) ────────────────────────────────────────────

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Whether the request may call the API: the Control Panel's token from youeye-control's address ('ok'), or youeye-api's
 * own token from youeye-api's address ('api': API_OPERATIONS only, the route checks the name).
 */
export async function internalCallAllowed(headers: Pick<Headers, 'get'>, env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => Promise<string> = readSmallFile): Promise<'ok' | 'api' | 'unauthorized' | 'forbidden'> {
  const where = identityProcess(env);
  if (where === 'control-panel') return 'forbidden';
  const given = /^Bearer ([0-9a-f]{64})$/.exec(headers.get('authorization') ?? '')?.[1] ?? '';
  if (!given) return 'unauthorized';
  const expected = await read(IDENTITY_SERVICE_TOKEN_PATH).catch(() => '');
  let caller: 'ok' | 'api';
  let addressPath: string;
  if (/^[0-9a-f]{64}$/.test(expected) && sameSecret(given, expected)) {
    caller = 'ok';
    addressPath = IDENTITY_CONTROL_ADDRESS_PATH;
  } else {
    const api = await read(IDENTITY_API_TOKEN_PATH).catch(() => '');
    if (!/^[0-9a-f]{64}$/.test(api) || !sameSecret(given, api)) return 'unauthorized';
    caller = 'api';
    addressPath = IDENTITY_API_ADDRESS_PATH;
  }
  const { PEER_HEADER, PEER_HEADER_FLAG, normalizeAddress } = await import('@/lib/auth/peer');
  if (env[PEER_HEADER_FLAG] !== '1') return env.NODE_ENV === 'production' ? 'forbidden' : caller;
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  if (!peer) return 'forbidden';
  const address = normalizeAddress(await read(addressPath).catch(() => ''));
  return address && peer === address ? caller : 'forbidden';
}

/**
 * Runs one call for the route: 200 {result}, 422 {error} for what the operation refused, 503 {error} when YouEye ID's
 * own database could not run it (the caller treats that as YouEye ID not answering: the box-password sign-in still
 * stands), 404 for no such name.
 */
export async function serveIdentityOperation(name: string, raw: string): Promise<{ status: number; body: unknown }> {
  const body = identityOperationBody(name);
  if (!body) return { status: 404, body: { error: { name: 'Error', message: 'No such operation' } } };
  if (raw.length > MAX_BODY) return { status: 413, body: { error: { name: 'Error', message: 'Too large' } } };
  const args = argumentsFromWire(raw);
  if (!args) return { status: 400, body: { error: { name: 'Error', message: 'Arguments are a list' } } };
  try {
    const result = await body(...args);
    return { status: 200, body: { result: result === undefined ? null : result } };
  } catch (error) {
    const { isPlatformDatabaseUnavailable } = await import('@/lib/postgres/platform-transport');
    if (isPlatformDatabaseUnavailable(error)) {
      return { status: 503, body: { error: { name: 'Error', message: 'YouEye ID cannot reach its database' } } };
    }
    return { status: 422, body: { error: errorToWire(error) } };
  }
}

