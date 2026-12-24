import { randomBytes } from 'crypto';
import { constants } from 'fs';
import { chmod, mkdir, open, rename, rm } from 'fs/promises';
import { join } from 'path';
import { getSystemStaticIP } from '@/lib/incus/static-ips';
import { DRIVE_CONTAINER, DRIVE_CONTROL_PORT, DRIVE_STATE_DIR, DRIVE_TOKEN_FILE } from './constants';

/**
 * Drive's own API (api/internal/drive control.go), which only the Control Panel reaches (Drive's network rules), with
 * the token it keeps beside Drive's config.
 */

export interface DriveDevice {
  id: string;
  name: string;
  /** The user name the device signs in with (username~number). */
  login: string;
  createdAt: string;
  lastUsedAt?: string;
}

export class DriveUnavailableError extends Error {
  constructor(message = 'Drive is not running yet. Try again in a minute') { super(message); this.name = 'DriveUnavailableError'; }
}

export class DriveRefusedError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); this.name = 'DriveRefusedError'; }
}

/** Write a file atomically with mode 0600 (the folder must exist). */
export async function writePrivateFile(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Read a file in Drive's state folder, which Drive itself can write to: never through a link (a Drive that was broken
 * into could point one at another of the box's secrets), only a plain file, at most 1 MiB.
 */
export async function readPrivateFile(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw Object.assign(new Error(`${file} is not a plain file`), { code: 'EINVAL' });
    if (info.size > 1024 * 1024) throw Object.assign(new Error(`${file} is too large`), { code: 'EFBIG' });
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/** The token Drive checks on every call; made on first use. */
export async function driveToken(dir = DRIVE_STATE_DIR): Promise<string> {
  const file = join(dir, DRIVE_TOKEN_FILE);
  try {
    const token = (await readPrivateFile(file)).trim();
    if (token.length >= 32) return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const token = randomBytes(32).toString('hex');
  await writePrivateFile(file, `${token}\n`);
  return token;
}

async function driveRequest<T>(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
  const address = await getSystemStaticIP(DRIVE_CONTAINER);
  if (!address) throw new DriveUnavailableError();
  const token = await driveToken();
  let response: Response;
  try {
    response = await fetch(`http://${address}:${DRIVE_CONTROL_PORT}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
  } catch {
    throw new DriveUnavailableError();
  }
  const text = await response.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const { error, code } = (data && typeof data === 'object' ? data : {}) as { error?: unknown; code?: unknown };
    throw new DriveRefusedError(typeof error === 'string' ? error : `Drive answered ${response.status}`, response.status,
      typeof code === 'string' ? code : undefined);
  }
  return data as T;
}

const PERSON = /^[a-z0-9][a-z0-9-]{0,54}$/;
const DEVICE = /^[A-Za-z0-9_-]{1,64}$/;

function personPath(person: string): string {
  if (!PERSON.test(person)) throw new Error('Invalid person id');
  return `/internal/v1/people/${person}/devices`;
}

export interface DriveStatus { smbd: boolean; time_machine?: boolean; time_machine_people?: string[]; people: number; shared: number; devices: number }

export function driveStatus(): Promise<DriveStatus> {
  return driveRequest('GET', '/internal/v1/status', undefined, 5_000);
}

/** Drive reads its config and token again (and ends the connections of people who lost a folder). */
export function reloadDrive(): Promise<DriveStatus> {
  return driveRequest('POST', '/internal/v1/reload', undefined, 30_000);
}

/** A person's device passwords, and the name of the SMB share they connect to (the box's). */
export async function listDriveDevices(person: string): Promise<{ devices: DriveDevice[]; share: string }> {
  const answer = await driveRequest<{ devices?: DriveDevice[]; share?: string }>('GET', personPath(person));
  return { devices: answer.devices ?? [], share: answer.share || 'home' };
}

/** A new device password: answered once with the password itself. */
export function addDriveDevice(person: string, name: string): Promise<{ device: DriveDevice; password: string }> {
  return driveRequest('POST', personPath(person), { name });
}

/** Revoke one device password, or all of the person's (no device). */
export async function revokeDriveDevice(person: string, device?: string): Promise<number> {
  if (device !== undefined && !DEVICE.test(device)) throw new DriveRefusedError('No such device password', 404, 'no_such_password');
  const path = device === undefined ? personPath(person) : `${personPath(person)}/${device}`;
  return (await driveRequest<{ removed: number }>('DELETE', path)).removed ?? 0;
}
