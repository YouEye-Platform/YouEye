/**
 * Server-side Incus Client
 * 
 * This module provides direct Unix socket communication with Incus daemon.
 * Used by API routes to proxy requests from the browser client.
 */

import { Socket } from 'net';
import { connect as tlsConnect, type TLSSocket } from 'tls';
import { createReadStream, readFileSync } from 'fs';
import { stat } from 'fs/promises';
import { posix } from 'path';
import { createIncusTransport } from './http-transport';
import { stopConnectionDhcpClients } from './app-network-caddy-nic';

// ─── Incus transport ────────────────────────────────────────
// Default: Unix socket (forwarded into this container by the incus-socket proxy
// device). If INCUS_HTTPS_URL is set, connect to the Incus HTTPS API directly
// with a client certificate instead — this removes the userspace forkproxy that
// copies every API byte and can grow without a useful bound.
// Backward-compatible: with no HTTPS env set, behaviour is identical.
function incusEndpoint(): { tls: true; host: string; port: number } | { tls: false; socketPath: string } {
  const httpsUrl = process.env.INCUS_HTTPS_URL;
  if (httpsUrl) {
    const cleaned = httpsUrl.replace(/^https?:\/\//, '');
    const [host, portStr] = cleaned.split(':');
    return { tls: true, host, port: parseInt(portStr || '8443', 10) };
  }
  return { tls: false, socketPath: process.env.INCUS_SOCKET || '/var/lib/incus/unix.socket' };
}

let cachedCert: Buffer | undefined;
let cachedKey: Buffer | undefined;
function clientCreds(): { cert?: Buffer; key?: Buffer } {
  if (!cachedCert && process.env.INCUS_CLIENT_CERT) cachedCert = readFileSync(process.env.INCUS_CLIENT_CERT);
  if (!cachedKey && process.env.INCUS_CLIENT_KEY) cachedKey = readFileSync(process.env.INCUS_CLIENT_KEY);
  return { cert: cachedCert, key: cachedKey };
}

/** Open a connection to Incus (Unix socket or HTTPS) and invoke onReady once connected. */
function openIncus(onReady: () => void, socketPathOverride?: string): Socket | TLSSocket {
  const ep = incusEndpoint();
  if (ep.tls) {
    const { cert, key } = clientCreds();
    // rejectUnauthorized:false — the endpoint is the local incusd over the core
    // bridge; authentication is via the trusted client cert, not server CN.
    return tlsConnect({ host: ep.host, port: ep.port, cert, key, rejectUnauthorized: false }, onReady);
  }
  const s = new Socket();
  s.connect(socketPathOverride || ep.socketPath, onReady);
  return s;
}

/** A raw connection to Incus (its Unix socket, or HTTPS with the client certificate), for streams such as events. */
export function openIncusConnection(onReady: () => void): Socket | TLSSocket {
  return openIncus(onReady);
}

interface IncusResponse<T = unknown> {
  type: 'sync' | 'async' | 'error';
  status: string;
  status_code: number;
  operation: string;
  error_code: number;
  error: string;
  metadata: T;
}

/**
 * Parse chunked transfer encoding body
 * Chunks are formatted as: <size in hex>\r\n<chunk data>\r\n
 * Ends with: 0\r\n\r\n
 */
function parseChunkedBuffer(body: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < body.length) {
    const sizeEnd = body.indexOf('\r\n', offset);
    if (sizeEnd === -1) break;
    const chunkSize = parseInt(body.subarray(offset, sizeEnd).toString('ascii').split(';', 1)[0], 16);
    if (!Number.isFinite(chunkSize)) break;
    if (chunkSize === 0) break;
    const chunkStart = sizeEnd + 2;
    const chunkEnd = chunkStart + chunkSize;
    if (chunkEnd > body.length) break;
    chunks.push(body.subarray(chunkStart, chunkEnd));
    offset = chunkEnd + 2;
  }
  return Buffer.concat(chunks);
}

function parseChunkedBody(body: string): string {
  return parseChunkedBuffer(Buffer.from(body, 'utf8')).toString('utf8');
}


/**
 * Make a raw GET request to Incus API via Unix socket (returns non-JSON body as string)
 * Used for downloading log files from exec operations.
 */
interface IncusRawResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

async function incusRawRequest(
  method: string,
  path: string,
  options: { data?: Buffer; headers?: string[]; timeout?: number } = {},
): Promise<IncusRawResponse> {
  const socketPath = process.env.INCUS_SOCKET || '/var/lib/incus/unix.socket';

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const data = options.data ?? Buffer.alloc(0);
    const socket = openIncus(() => {
      const headers = [
        `${method} ${path} HTTP/1.1`,
        'Host: localhost',
        ...(options.headers ?? []),
        `Content-Length: ${data.length}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      socket.write(headers);
      if (data.length > 0) socket.write(data);
    }, socketPath);

    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks);
      const separator = Buffer.from('\r\n\r\n');
      const bodyStart = raw.indexOf(separator);
      if (bodyStart === -1) {
        reject(new Error('Incus response is missing headers'));
        return;
      }
      const headerLines = raw.subarray(0, bodyStart).toString('ascii').split('\r\n');
      const statusCode = Number(headerLines[0]?.split(' ')[1] ?? 0);
      const headers = Object.fromEntries(headerLines.slice(1).flatMap((line) => {
        const separatorIndex = line.indexOf(':');
        return separatorIndex < 0 ? [] : [[line.slice(0, separatorIndex).toLowerCase(), line.slice(separatorIndex + 1).trim()]];
      }));
      const rawBody = raw.subarray(bodyStart + separator.length);
      const body = headers['transfer-encoding']?.toLowerCase() === 'chunked' ? parseChunkedBuffer(rawBody) : rawBody;
      resolve({ statusCode, headers, body });
    });

    socket.on('error', (error) => reject(new Error(`Socket error: ${error.message}`)));
    socket.setTimeout(options.timeout ?? 10_000);
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('Socket timeout'));
    });
  });
}

/** The bytes of the first part of a `multipart/form-data` body, once the boundary after it has arrived; else null. */
export function firstMultipartPart(body: Buffer, boundary: string): { name: string; data: Buffer } | null {
  const open = Buffer.from(`--${boundary}\r\n`);
  if (body.length < open.length) return null;
  if (!body.subarray(0, open.length).equals(open)) throw new Error('The Incus image export is not in the expected form');
  const headersEnd = body.indexOf('\r\n\r\n', open.length);
  if (headersEnd === -1) return null;
  const headers = body.subarray(open.length, headersEnd).toString('latin1');
  const end = body.indexOf(`\r\n--${boundary}`, headersEnd + 4);
  if (end === -1) return null;
  return { name: /name="([^"]*)"/.exec(headers)?.[1] ?? '', data: body.subarray(headersEnd + 4, end) };
}

/**
 * The metadata file of a split Incus image (`metadata.yaml`, and an OCI image's `config.json`), as Incus exports it:
 * the first part of the export, read without the rootfs that follows it (the connection is closed once it is in).
 * Refused for a unified image or a metadata file over `maxBytes`.
 */
export async function incusImageMetadataFile(fingerprint: string, maxBytes = 8 * 1024 * 1024): Promise<Buffer> {
  if (!/^[a-f0-9]{12,64}$/.test(fingerprint)) throw new Error('Invalid image fingerprint');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let done = false;
    const finish = (error: Error | null, data?: Buffer) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error); else resolve(data!);
    };
    const socket = openIncus(() => {
      socket.write([`GET /1.0/images/${fingerprint}/export HTTP/1.1`, 'Host: localhost', 'Connection: close', '', ''].join('\r\n'));
    });
    const look = (ended: boolean) => {
      const raw = Buffer.concat(chunks);
      const bodyStart = raw.indexOf('\r\n\r\n');
      if (bodyStart === -1) {
        if (ended || raw.length > 64 * 1024) finish(new Error('Incus response is missing headers'));
        return;
      }
      const head = raw.subarray(0, bodyStart).toString('latin1');
      const status = Number(head.split('\r\n')[0]?.split(' ')[1] ?? 0);
      const rawBody = raw.subarray(bodyStart + 4);
      const body = /\r\ntransfer-encoding:\s*chunked/i.test(head) ? parseChunkedBuffer(rawBody) : rawBody;
      if (status !== 200) {
        if (!ended) return;
        let message = `status ${status}`;
        try { message = (JSON.parse(body.toString('utf8')) as Partial<IncusResponse>).error || message; } catch { /* not JSON */ }
        finish(new Error(`Image ${fingerprint.slice(0, 12)} could not be read: ${message}`));
        return;
      }
      const boundary = /\r\ncontent-type:\s*multipart\/form-data;\s*boundary="?([^"\r\n;]+)"?/i.exec(head)?.[1];
      if (!boundary) {
        finish(new Error(`Image ${fingerprint.slice(0, 12)} is not a split image`));
        return;
      }
      try {
        const part = firstMultipartPart(body, boundary);
        if (part) {
          if (part.name !== 'metadata') throw new Error(`Image ${fingerprint.slice(0, 12)} has no metadata part first`);
          finish(null, Buffer.from(part.data));
        } else if (ended || body.length > maxBytes) {
          finish(new Error(`The metadata of image ${fingerprint.slice(0, 12)} could not be read`));
        }
      } catch (error) {
        finish(error as Error);
      }
    };
    socket.on('data', (chunk) => {
      chunks.push(Buffer.from(chunk));
      received += chunk.length;
      if (received > maxBytes + 64 * 1024) { look(true); return; }
      look(false);
    });
    socket.on('end', () => look(true));
    socket.on('error', (error) => finish(new Error(`Socket error: ${error.message}`)));
    socket.setTimeout(30_000);
    socket.on('timeout', () => finish(new Error('Socket timeout')));
  });
}

async function incusRawGetBuffer(path: string): Promise<Buffer> {
  return (await incusRawRequest('GET', path)).body;
}

async function incusRawGet(path: string): Promise<string> {
  return (await incusRawGetBuffer(path)).toString('utf8');
}

async function incusDownloadRawFile(path: string, errorMessage: string): Promise<Buffer> {
  const body = await incusRawGetBuffer(path);
  const text = body.toString('utf8');
  if (text.trimStart().startsWith('{')) {
    try {
      const response = JSON.parse(text) as Partial<IncusResponse>;
      if (response.type === 'error' || response.error) throw new Error(errorMessage);
    } catch (error) {
      if (error instanceof Error && error.message === errorMessage) throw error;
    }
  }
  return body;
}

/** Read a text file through the Incus instance files API without creating exec output. */
export async function incusDownloadFile(instanceName: string, remotePath: string): Promise<Buffer> {
  return incusDownloadRawFile(
    `/1.0/instances/${encodeURIComponent(instanceName)}/files?path=${encodeURIComponent(remotePath)}`,
    'Incus file download failed',
  );
}

function incusInstanceFilePath(instanceName: string, remotePath: string): string {
  return `/1.0/instances/${encodeURIComponent(instanceName)}/files?path=${encodeURIComponent(remotePath)}`;
}

/** The exact type of one path in an instance (a symlink is reported as one, not followed); null when absent. */
export async function incusInspectInstanceFile(
  instanceName: string,
  remotePath: string,
): Promise<'file' | 'directory' | 'symlink' | null> {
  const response = await incusRawRequest('HEAD', incusInstanceFilePath(instanceName, remotePath));
  if (response.statusCode === 404) return null;
  if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('Incus file inspection failed');
  const type = response.headers['x-incus-type'];
  if (type !== 'file' && type !== 'directory' && type !== 'symlink') throw new Error('Incus file metadata is invalid');
  return type;
}

/** Delete one path in an instance (a symlink itself, never its target). */
export async function incusDeleteInstanceFile(instanceName: string, remotePath: string): Promise<void> {
  const response = await incusRawRequest('DELETE', incusInstanceFilePath(instanceName, remotePath));
  if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('Incus file deletion failed');
}

function incusVolumeFilePath(pool: string, volume: string, remotePath: string): string {
  return `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(volume)}/files?path=${encodeURIComponent(remotePath)}`;
}

/** Read a file directly from a custom filesystem volume. */
export async function incusDownloadVolumeFile(
  pool: string,
  volume: string,
  remotePath: string,
): Promise<Buffer> {
  return incusDownloadRawFile(
    incusVolumeFilePath(pool, volume, remotePath),
    'Incus volume file download failed',
  );
}

export interface IncusVolumeFileInfo {
  type: 'file' | 'directory' | 'symlink';
  mode: string;
}

/** Inspect exact file type and mode directly on a custom filesystem volume. */
export async function incusInspectVolumeFile(
  pool: string,
  volume: string,
  remotePath: string,
): Promise<IncusVolumeFileInfo | null> {
  const response = await incusRawRequest('HEAD', incusVolumeFilePath(pool, volume, remotePath));
  if (response.statusCode === 404) return null;
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error('Incus volume file inspection failed');
  }
  const type = response.headers['x-incus-type'];
  const mode = response.headers['x-incus-mode'];
  if ((type !== 'file' && type !== 'directory' && type !== 'symlink') || !/^0[0-7]{3,4}$/.test(mode ?? '')) {
    throw new Error('Incus volume file metadata is invalid');
  }
  return { type, mode };
}

/** Create one directory on a custom filesystem volume. Parents must exist. */
export async function incusCreateVolumeDirectory(
  pool: string,
  volume: string,
  remotePath: string,
  mode: string,
): Promise<void> {
  const response = await incusRawRequest('POST', incusVolumeFilePath(pool, volume, remotePath), {
    headers: [
      'Content-Type: application/octet-stream',
      'X-Incus-type: directory',
      `X-Incus-mode: ${mode}`,
      'X-Incus-write: overwrite',
    ],
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error('Incus volume directory creation failed');
  }
}

/**
 * Make a request to Incus API via Unix socket
 */
// Next may load this module in several route bundles. Share the bounded pool
// within the process, just as the platform database transport does.
const transportKey = Symbol.for('youeye.incus-http');
const transportState = globalThis as typeof globalThis & { [transportKey]?: ReturnType<typeof createIncusTransport> };
const transport = transportState[transportKey] ??= createIncusTransport(() => {
  const endpoint = incusEndpoint();
  return endpoint.tls ? { ...endpoint, ...clientCreds() } : endpoint;
});

export async function incusRequest<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  options?: { timeout?: number; deadlineMs?: number }
): Promise<IncusResponse<T>> {
  const changed = instanceChangedBy(method, path, body);
  if (changed === undefined) return transport.request<IncusResponse<T>>(method, path, body, options);
  // Forget the exec PATH before and after: an exec that read the old instance meanwhile must not keep it.
  forgetExecPath(changed ?? undefined);
  try {
    return await transport.request<IncusResponse<T>>(method, path, body, options);
  } finally {
    forgetExecPath(changed ?? undefined);
  }
}

/**
 * Upload raw file bytes into a container via the Incus files API.
 * Used when Control Panel must stage artifacts without giving the target
 * container outbound internet access.
 */
/** A local file streamed as an upload body, so large files are never held in memory. */
type UploadSource = Buffer | { file: string; size: number };

/** An upload Incus refused, with its status (404: the path, or a folder on it, does not exist). */
class IncusUploadError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function incusUploadRawFile(
  path: string,
  data: UploadSource,
  options?: { timeout?: number; mode?: string; type?: 'directory' }
): Promise<void> {
  const socketPath = process.env.INCUS_SOCKET || '/var/lib/incus/unix.socket';

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];

    const socket = openIncus(() => {
      const headers = [
        `POST ${path} HTTP/1.1`,
        'Host: localhost',
        'Content-Type: application/octet-stream',
        ...(options?.mode ? [`X-Incus-mode: ${options.mode}`] : []),
        ...(options?.type ? [`X-Incus-type: ${options.type}`] : []),
        'X-Incus-write: overwrite',
        `Content-Length: ${Buffer.isBuffer(data) ? data.length : data.size}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      socket.write(headers);
      if (Buffer.isBuffer(data)) {
        socket.write(data);
      } else {
        // Keep the socket open for the response after the body is sent.
        const body = createReadStream(data.file);
        body.on('error', (error) => {
          socket.destroy();
          reject(new Error(`Upload source error: ${error.message}`));
        });
        body.pipe(socket, { end: false });
      }
    }, socketPath);

    socket.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    socket.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString();
        const bodyStart = raw.indexOf('\r\n\r\n');
        const headerSection = bodyStart === -1 ? '' : raw.substring(0, bodyStart).toLowerCase();
        let body = bodyStart === -1 ? raw : raw.substring(bodyStart + 4);
        if (headerSection.includes('transfer-encoding: chunked')) {
          body = parseChunkedBody(body);
        }
        const response = JSON.parse(body) as IncusResponse;
        if (response.type === 'error' || response.error) {
          reject(new IncusUploadError(response.error || `Incus upload failed with status ${response.status}`, response.error_code));
          return;
        }
        resolve();
      } catch (error) {
        reject(new Error(`Failed to parse Incus upload response: ${error}`));
      }
    });

    socket.on('error', (error) => {
      reject(new Error(`Socket error: ${error.message}`));
    });

    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('Socket timeout'));
    });

    socket.setTimeout(options?.timeout ?? 300_000);
  });
}

function instanceFilePath(instanceName: string, remotePath: string): string {
  return `/1.0/instances/${encodeURIComponent(instanceName)}/files?path=${encodeURIComponent(remotePath)}`;
}

/**
 * Upload into an instance. With `createDirs`, the folders on the way are made when they are missing: Incus has no
 * header for that (`incus file push -p` makes them itself) and answers 404, and it makes one folder per request, so
 * each one is made from the top down (an existing folder is left as it is) and the upload is tried again.
 */
async function uploadIntoInstance(
  instanceName: string,
  remotePath: string,
  data: UploadSource,
  options?: { timeout?: number; mode?: string; createDirs?: boolean },
): Promise<void> {
  const { createDirs, ...upload } = options ?? {};
  try {
    return await incusUploadRawFile(instanceFilePath(instanceName, remotePath), data, upload);
  } catch (error) {
    if (!createDirs || !(error instanceof IncusUploadError) || error.status !== 404) throw error;
  }
  let folder = '';
  for (const part of posix.dirname(posix.normalize(remotePath)).split('/').filter(Boolean)) {
    folder += `/${part}`;
    await incusUploadRawFile(instanceFilePath(instanceName, folder), Buffer.alloc(0), { timeout: upload.timeout, type: 'directory' });
  }
  return incusUploadRawFile(instanceFilePath(instanceName, remotePath), data, upload);
}

export async function incusUploadFile(
  instanceName: string,
  remotePath: string,
  data: Buffer,
  options?: { timeout?: number; mode?: string; createDirs?: boolean }
): Promise<void> {
  return uploadIntoInstance(instanceName, remotePath, data, options);
}

/** Upload a local file into an instance, streaming it (memory use does not grow with its size). */
export async function incusUploadLocalFile(
  instanceName: string,
  remotePath: string,
  localPath: string,
  options?: { timeout?: number; mode?: string; createDirs?: boolean }
): Promise<void> {
  const info = await stat(localPath);
  if (!info.isFile()) throw new Error('Upload source is not a regular file');
  return uploadIntoInstance(instanceName, remotePath, { file: localPath, size: info.size }, options);
}

/** Write raw bytes directly into a custom filesystem volume. */
export async function incusUploadVolumeFile(
  pool: string,
  volume: string,
  remotePath: string,
  data: Buffer,
  options?: { timeout?: number; mode?: string }
): Promise<void> {
  return incusUploadRawFile(
    incusVolumeFilePath(pool, volume, remotePath),
    data,
    options,
  );
}

/**
 * Get server information
 */
export async function getServerInfo() {
  return incusRequest('GET', '/1.0');
}

/**
 * List all instances
 */
export async function listInstances() {
  return incusRequest<string[]>('GET', '/1.0/instances');
}

/**
 * Get instance details
 */
export async function getInstance(name: string) {
  return incusRequest('GET', `/1.0/instances/${encodeURIComponent(name)}`);
}

/**
 * Get instance state
 */
export async function getInstanceState(name: string) {
  return incusRequest('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
}

/**
 * Update instance state (start, stop, restart). Before a clean stop or restart, the DHCP clients of the instance's
 * hot-plugged NICs are ended (Caddy's app NICs): they would hold the stop up (`stopConnectionDhcpClients`).
 */
export async function updateInstanceState(
  name: string,
  action: 'start' | 'stop' | 'restart' | 'freeze' | 'unfreeze',
  force = false
) {
  if (!force && (action === 'stop' || action === 'restart')) {
    await stopConnectionDhcpClients(name, { incusRequest, execShell });
  }
  return incusRequest('PUT', `/1.0/instances/${encodeURIComponent(name)}/state`, {
    action,
    force,
    timeout: 30,
  });
}

/**
 * Create a new instance
 */
export async function createInstance(
  name: string,
  image: string,
  config?: Record<string, string>,
  devices?: Record<string, Record<string, string>>
) {
  return incusRequest('POST', '/1.0/instances', {
    name,
    source: {
      type: 'image',
      alias: image,
    },
    config,
    devices,
  });
}

/**
 * Delete an instance
 */
export async function deleteInstance(name: string) {
  return incusRequest('DELETE', `/1.0/instances/${encodeURIComponent(name)}`);
}

/** Delete recorded exec output files (best effort: a failure is logged and the daily Spine sweep removes them). */
export async function deleteExecOutput(paths: Array<string | undefined>): Promise<void> {
  for (const path of paths) {
    if (!path || !/^\/1\.0\/instances\/[^/]+\/logs\/exec-output\/[A-Za-z0-9_.-]+$/.test(path)) continue;
    try {
      const result = await incusRequest('DELETE', path);
      if (result.type === 'error') console.warn(`[incus] Exec output ${path} was not deleted: ${result.error ?? 'error'}`);
    } catch (error) {
      console.warn(`[incus] Exec output ${path} was not deleted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Execute a command inside a container
 * Uses the exec endpoint with record-output for synchronous execution
 */
export async function execCommand(
  containerName: string,
  command: string[],
  options?: {
    environment?: Record<string, string>;
    timeout?: number;
    workingDir?: string;
    /** The uid and gid the command runs as (default 0, root), e.g. an image's `User`. */
    user?: number;
    group?: number;
  }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  // Create the exec request with record-output for synchronous mode
  const execRequest = {
    command,
    environment: options?.environment || {},
    'wait-for-websocket': false,
    interactive: false,
    'record-output': true,
    'cwd': options?.workingDir || '/',
    ...(options?.user !== undefined ? { user: options.user } : {}),
    ...(options?.group !== undefined ? { group: options.group } : {}),
  };
  
  interface ExecOperationMeta {
    status: string;
    status_code: number;
    metadata?: {
      return?: number;
      output?: {
        '1'?: string;
        '2'?: string;
      };
    };
  }
  
  const response = await incusRequest<ExecOperationMeta>(
    'POST', 
    `/1.0/instances/${encodeURIComponent(containerName)}/exec`, 
    execRequest
  );

  if (response.type === 'error') {
    const reason = response.error?.trim() || response.status?.trim() || 'Incus rejected the exec request';
    throw new Error(`Incus exec request failed for ${containerName}: ${reason}`);
  }
  
  // If async operation, wait for it to complete
  if (response.type === 'async' && response.operation) {
    const timeout = options?.timeout || 30000;
    const startTime = Date.now();
    
    while (Date.now() - startTime < timeout) {
      // Use Incus server-side wait with 30s chunks to avoid socket timeouts
      const remainingMs = timeout - (Date.now() - startTime);
      const waitSec = Math.min(30, Math.ceil(remainingMs / 1000));
      
      let opResponse;
      try {
        opResponse = await incusRequest<ExecOperationMeta>(
          'GET', 
          `${response.operation}/wait?timeout=${waitSec}`,
          undefined,
          { timeout: (waitSec + 10) * 1000 }
        );
      } catch {
        // Socket timeout or network error — retry if we still have time
        if (Date.now() - startTime >= timeout) break;
        await new Promise(resolve => setTimeout(resolve, 500));
        continue;
      }

      if (opResponse.type === 'error') {
        const reason = opResponse.error?.trim() || opResponse.status?.trim() || 'Incus rejected the exec wait request';
        throw new Error(`Incus exec wait failed for ${containerName}: ${reason}`);
      }
      
      if (opResponse.metadata) {
        const meta = opResponse.metadata;
        if (meta.status === 'Success' || meta.status === 'Failure') {
          // The output fields hold paths of the recorded output files, not content. Read them, then delete them:
          // Incus keeps them for ever otherwise (about 1.2 GB a day on a 36-app box, across reboots), and they can
          // hold secrets. A result that can't be read is an error, never an empty success.
          const stdoutPath = meta.metadata?.output?.['1'];
          const stderrPath = meta.metadata?.output?.['2'];
          try {
            const stdout = stdoutPath ? await incusRawGet(stdoutPath) : '';
            const stderr = stderrPath ? await incusRawGet(stderrPath) : '';
            const exitCode = meta.metadata?.return;
            if (typeof exitCode !== 'number') throw new Error(`Incus exec in ${containerName} reported no exit code`);
            return { exitCode, stdout, stderr };
          } catch (error) {
            if (error instanceof Error && error.message.startsWith('Incus exec in')) throw error;
            throw new Error(`Incus exec output could not be read for ${containerName}`, { cause: error });
          } finally {
            await deleteExecOutput([stdoutPath, stderrPath]);
          }
        }
      }
      
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    
    throw new Error('Exec operation timed out');
  }
  
  // Synchronous response
  if (response.metadata) {
    const exitCode = response.metadata.metadata?.return;
    if (typeof exitCode !== 'number') throw new Error(`Incus exec in ${containerName} reported no exit code`);
    return {
      exitCode,
      stdout: response.metadata.metadata?.output?.['1'] || '',
      stderr: response.metadata.metadata?.output?.['2'] || '',
    };
  }
  
  throw new Error(`Incus exec response for ${containerName} did not contain operation metadata`);
}

/** The directories a POSIX image keeps its tools in, searched after the image's own PATH. */
export const STANDARD_EXEC_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** How long an instance's exec PATH is kept. */
export const EXEC_PATH_TTL_MS = 60_000;

type ExecPathEntry = { at: number; path: Promise<string | null> };
// On `globalThis`: the instrumentation hook and the routes are separate bundles of this module in one process, and a
// rebuild in one must drop what the other keeps.
const EXEC_PATH_CACHE = Symbol.for('youeye.incus-exec-path-cache');
function execPathCache(): Map<string, ExecPathEntry> {
  const holder = globalThis as unknown as Record<symbol, Map<string, ExecPathEntry> | undefined>;
  return holder[EXEC_PATH_CACHE] ??= new Map();
}

/** Drop the kept exec PATH of `instanceName`, or of every instance. */
export function forgetExecPath(instanceName?: string): void {
  if (instanceName === undefined) execPathCache().clear();
  else execPathCache().delete(instanceName);
}

/**
 * The instance whose config or identity an Incus request changes, for the exec PATH kept per instance: a create
 * (`POST /1.0/instances`, the name in the body), a delete, an update (`PUT`/`PATCH`), a rename (`POST` on the
 * instance) or a rebuild. `null`: an instance, but which is not known (drop them all). `undefined`: none (an exec, a
 * file, a state change, any read).
 */
export function instanceChangedBy(method: string, path: string, body?: unknown): string | null | undefined {
  const [route] = path.split('?');
  if (method === 'POST' && route === '/1.0/instances') {
    const name = (body as { name?: unknown } | undefined)?.name;
    return typeof name === 'string' && name ? name : null;
  }
  const match = /^\/1\.0\/instances\/([^/]+)(\/rebuild)?$/.exec(route);
  if (!match) return undefined;
  if (!match[2] && !['DELETE', 'PUT', 'PATCH', 'POST'].includes(method)) return undefined;
  if (match[2] && method !== 'POST') return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

async function readExecPath(containerName: string): Promise<string | null> {
  try {
    const response = await getInstance(containerName);
    const config = (response.metadata as { expanded_config?: Record<string, string> } | undefined)?.expanded_config;
    if (!config) return null;
    const own = (config['environment.PATH'] ?? '').split(':').filter(Boolean);
    return [...own, ...STANDARD_EXEC_PATH.split(':').filter((directory) => !own.includes(directory))].join(':');
  } catch {
    return null;
  }
}

/**
 * The PATH for an exec in `containerName`: the instance's own (`environment.PATH`, an OCI image's from its config),
 * then the standard directories. Incus looks the command up through the exec's PATH, so a bare `sh` is found where
 * the image keeps it (a Nix image has no /bin/sh) and in /bin when the image's PATH lacks it. The image's
 * own directories stay first. When the instance can't be read, the standard directories alone (the exec then
 * reports the real error).
 *
 * Each instance's answer is kept for 60 s: every exec read the instance first, the 30-try readiness loop
 * and the health monitor included. A create, delete, update, rename or rebuild of the instance through
 * `incusRequest` drops it; a failed read is not kept.
 */
export async function imageExecPath(containerName: string, now: () => number = Date.now): Promise<string> {
  const cache = execPathCache();
  let entry = cache.get(containerName);
  if (!entry || now() - entry.at >= EXEC_PATH_TTL_MS) {
    const fresh: ExecPathEntry = { at: now(), path: readExecPath(containerName) };
    entry = fresh;
    cache.set(containerName, fresh);
    void fresh.path.then((path) => { if (path === null && cache.get(containerName) === fresh) cache.delete(containerName); });
  }
  return (await entry.path) ?? STANDARD_EXEC_PATH;
}

/**
 * Run `command` in the container with the image's PATH followed by the standard directories (`imageExecPath`), so
 * a tool is found whether the image's PATH has /bin or not. A PATH the caller passes is used as it is.
 */
export async function execInImagePath(
  containerName: string,
  command: string[],
  options?: { environment?: Record<string, string>; timeout?: number; workingDir?: string; user?: number; group?: number }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const environment = options?.environment?.PATH
    ? options.environment
    : { ...options?.environment, PATH: await imageExecPath(containerName) };
  return execCommand(containerName, command, { ...options, environment });
}

/**
 * Execute a simple shell command inside a container. `sh` and every command in the script are looked up through the
 * image's PATH and then the standard directories (`execInImagePath`): an image whose PATH lacks /bin still has its
 * shell, and an image that keeps `sh` outside /bin (Nix) too. Only an image with no `sh` at all answers 127, which
 * the exec-ready probe reports as shell-less.
 */
export async function execShell(
  containerName: string,
  shellCommand: string,
  options?: {
    environment?: Record<string, string>;
    timeout?: number;
    workingDir?: string;
  }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return execInImagePath(containerName, ['sh', '-c', shellCommand], options);
}
