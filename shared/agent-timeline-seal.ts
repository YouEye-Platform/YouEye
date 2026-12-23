/**
 * Timeline entries for AI agents (docs/youeye-id.md, "Timeline entries for agents"): the keys that let an agent read a
 * person's timeline without the box being able to read it alone. Server side only (node:crypto); used by YouEye ID and
 * the dashboard.
 *
 * - A seal key is an X25519 key pair made for one sign-in of an agent (a token family) or one personal key. Its public
 *   half is kept in clear; its private half is kept only sealed under the agent's own secret (`sealUnder`: the code,
 *   then each refresh token, or the personal key) and travels in the agent's access tokens.
 * - The dashboard wraps the person's PIN-derived timeline key to a seal key's public half (`wrapToSealKey`, ECIES:
 *   X25519, HKDF-SHA-256, AES-256-GCM), bound to the person and the seal key; only a request that brings the private half
 *   unwraps it (`unwrapWithSealKey`).
 */
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, type KeyObject,
} from 'node:crypto';

/** DER prefixes of an X25519 key's PKCS#8 and SPKI forms; the 32 raw bytes follow. */
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
const RAW_KEY = /^[A-Za-z0-9_-]{43}$/;
const SEAL_INFO = 'youeye agent seal v1';
const WRAP_INFO = 'youeye timeline agent key v1';

export interface SealKey {
  /** Names the key: the first 128 bits of its public half's SHA-256, base64url. */
  id: string;
  /** The public half, 32 raw bytes, base64url. */
  publicKey: string;
  /** The private half, 32 raw bytes, base64url. Never stored in clear. */
  privateKey: string;
}

/** What a code, a refresh token or a personal key's grant keeps of its seal key. */
export interface StoredSealKey {
  id: string;
  publicKey: string;
  /** The private half sealed under the agent's secret (`sealUnder`). */
  sealed: string;
}

function raw(value: string): Buffer | null {
  if (typeof value !== 'string' || !RAW_KEY.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === 32 ? bytes : null;
}

function publicObject(publicKey: string): KeyObject | null {
  const bytes = raw(publicKey);
  if (!bytes) return null;
  try { return createPublicKey({ key: Buffer.concat([SPKI_X25519, bytes]), format: 'der', type: 'spki' }); } catch { return null; }
}

function privateObject(privateKey: string): KeyObject | null {
  const bytes = raw(privateKey);
  if (!bytes) return null;
  try { return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, bytes]), format: 'der', type: 'pkcs8' }); } catch { return null; }
}

function rawPublic(key: KeyObject): string {
  return key.export({ format: 'der', type: 'spki' }).subarray(SPKI_X25519.length).toString('base64url');
}

/** A seal key's id from its public half. */
export function sealKeyId(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest().subarray(0, 16).toString('base64url');
}

/** A new seal key. */
export function newSealKey(): SealKey {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const pub = rawPublic(publicKey);
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_X25519.length).toString('base64url');
  return { id: sealKeyId(pub), publicKey: pub, privateKey: priv };
}

/** The seal key a private half belongs to, or null when it is not one. */
export function sealKeyFromPrivate(privateKey: string): SealKey | null {
  const key = privateObject(privateKey);
  if (!key) return null;
  const pub = rawPublic(createPublicKey(key));
  return { id: sealKeyId(pub), publicKey: pub, privateKey };
}

/** Whether `value` is a seal key's public half. */
export function isSealPublicKey(value: unknown): value is string {
  return typeof value === 'string' && publicObject(value) !== null;
}

function secretKey(secret: string, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), info, 32));
}

/** `data` sealed under an agent's secret (a code, a refresh token, a personal key: 256 random bits each). */
export function sealUnder(secret: string, data: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(secret, SEAL_INFO), nonce);
  const body = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url');
}

/** What `sealUnder(secret, …)` sealed, or null (another secret, or damaged). */
export function unsealUnder(secret: string, sealed: string): string | null {
  if (typeof secret !== 'string' || typeof sealed !== 'string' || sealed.length > 512) return null;
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length < 12 + 16) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', secretKey(secret, SEAL_INFO), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** A seal key as a code, a refresh token or a key's grant keeps it: its private half sealed under `secret`. */
export function storeSealKey(key: SealKey, secret: string): StoredSealKey {
  return { id: key.id, publicKey: key.publicKey, sealed: sealUnder(secret, key.privateKey) };
}

/** The seal key a stored one holds, opened with the agent's `secret`; null when it does not open or does not match. */
export function openSealKey(stored: unknown, secret: string): SealKey | null {
  if (!stored || typeof stored !== 'object') return null;
  const { id, publicKey, sealed } = stored as Partial<StoredSealKey>;
  if (typeof id !== 'string' || typeof publicKey !== 'string' || typeof sealed !== 'string') return null;
  const privateKey = unsealUnder(secret, sealed);
  const key = privateKey ? sealKeyFromPrivate(privateKey) : null;
  return key && key.id === id && key.publicKey === publicKey ? key : null;
}

/** What binds a wrapped timeline key to one person (their YouEye ID) and one seal key. */
export function timelineWrapContext(identityId: string, keyId: string): string {
  return `${WRAP_INFO}|${identityId}|${keyId}`;
}

/** `secret` (the timeline key, 32 bytes) wrapped to a seal key's public half; base64url. */
export function wrapToSealKey(publicKey: string, secret: Uint8Array, context: string): string {
  const recipient = publicObject(publicKey);
  if (!recipient) throw new Error('Not a seal key');
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralPublic = Buffer.from(rawPublic(ephemeral.publicKey), 'base64url');
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const salt = Buffer.concat([ephemeralPublic, Buffer.from(publicKey, 'base64url')]);
  const key = Buffer.from(hkdfSync('sha256', shared, salt, context, 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([ephemeralPublic, nonce, body, cipher.getAuthTag()]).toString('base64url');
}

/** The secret `wrapToSealKey` wrapped, with the seal key's private half; null when it does not open. */
export function unwrapWithSealKey(privateKey: string, wrapped: string, context: string): Buffer | null {
  const own = privateObject(privateKey);
  if (!own || typeof wrapped !== 'string' || wrapped.length > 512) return null;
  const bytes = Buffer.from(wrapped, 'base64url');
  if (bytes.length < 32 + 12 + 1 + 16) return null;
  const ephemeral = publicObject(bytes.subarray(0, 32).toString('base64url'));
  if (!ephemeral) return null;
  try {
    const shared = diffieHellman({ privateKey: own, publicKey: ephemeral });
    const salt = Buffer.concat([bytes.subarray(0, 32), Buffer.from(rawPublic(createPublicKey(own)), 'base64url')]);
    const key = Buffer.from(hkdfSync('sha256', shared, salt, context, 32));
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(32, 44));
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const parts = [decipher.update(bytes.subarray(44, bytes.length - 16)), decipher.final()];
    // A buffer of its own (Buffer.alloc is never from the shared pool): callers hand `.buffer` to Web Crypto and wipe it.
    const opened = Buffer.alloc(parts[0].length + parts[1].length);
    parts[0].copy(opened);
    parts[1].copy(opened, parts[0].length);
    for (const part of parts) part.fill(0);
    key.fill(0);
    return opened;
  } catch {
    return null;
  }
}

/** The PIN epoch: changes whenever the PIN does (a new salt), and says nothing about the PIN itself. */
export function timelinePinEpoch(salt: string): string {
  return createHash('sha256').update(`youeye timeline pin epoch|${salt}`, 'utf8').digest().subarray(0, 16).toString('base64url');
}

/** The ways a person lets an agent read their timeline entries. */
export const AGENT_TIMELINE_MODES = ['once', 'expires', 'always'] as const;
export type AgentTimelineMode = typeof AGENT_TIMELINE_MODES[number];
/** The lifetimes "expires" offers, in hours: an hour, a day, a week, 30 days. */
export const AGENT_TIMELINE_HOURS: readonly number[] = [1, 24, 24 * 7, 24 * 30];
/** A one-time read not used within this many hours ends unused. */
export const AGENT_TIMELINE_ONCE_HOURS = 24;

/** A choice as the consent page and Settings send it: the mode, and the hours for "expires". Null when not valid. */
export function agentTimelineChoice(mode: unknown, hours: unknown): { mode: AgentTimelineMode; hours: number | null } | null {
  if (mode === 'once' || mode === 'always') return { mode, hours: null };
  const value = typeof hours === 'string' ? Number(hours) : hours;
  if (mode === 'expires' && typeof value === 'number' && AGENT_TIMELINE_HOURS.includes(value)) return { mode, hours: value };
  return null;
}
