import { combinedPinProblem } from './app-format/oci';
import { updateDigest } from './update-workspace';
import { parseOCIImage } from '@/lib/incus/snapshot';

const accepts = [
  'application/vnd.oci.image.index.v1+json', 'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json', 'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/**
 * A registry read retried on network errors, 429 and 5xx (three tries, 2 s and 5 s apart): one dropped DNS lookup must
 * not refuse an update. 4xx answers are final.
 */
function retrying(request: typeof fetch, delays = [2_000, 5_000]): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= delays.length;
      try {
        const timeout = { ...init, signal: AbortSignal.timeout(30_000) };
        const response = await request(input, timeout);
        if (last || (response.status !== 429 && response.status < 500)) return response;
      } catch (error) {
        if (last) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }) as typeof fetch;
}

/**
 * Registries whose tokens another host gives (host → token host): Docker Hub's own, and LinuxServer's address, which
 * serves ghcr.io's images under its name. Any other registry gives its tokens itself.
 */
const TOKEN_HOSTS: ReadonlyMap<string, string> = new Map([
  ['docker.io', 'auth.docker.io'],
  ['lscr.io', 'ghcr.io'],
]);

/** A public registry repository: its reads authenticate once (a pull-only token kept in memory) and are retried. */
function openRegistry(image: string, fetchImpl: typeof fetch, retryDelays?: number[]) {
  const request = retrying(fetchImpl, retryDelays);
  const problem = combinedPinProblem(image);
  if (problem) throw new Error(problem);
  const parsed = parseOCIImage(image);
  const origin = new URL(parsed.server);
  if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('OCI update source must use credential-free HTTPS');
  const registry = origin.hostname === 'docker.io' ? 'https://registry-1.docker.io' : origin.origin;
  const split = parsed.alias.includes('@') ? parsed.alias.lastIndexOf('@') : parsed.alias.lastIndexOf(':');
  let repository = split < 0 ? parsed.alias : parsed.alias.slice(0, split);
  const reference = split < 0 ? 'latest' : parsed.alias.slice(split + 1);
  if (origin.hostname === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(repository) || repository.split('/').some(p => p === '..')
    || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/.test(reference)) throw new Error('Invalid OCI artifact reference');
  const headers: Record<string, string> = {};
  /** A registry read with the repository's token; a 401 is answered once with a fresh pull-only token. */
  async function get(path: string, accept: string, redirect: RequestRedirect = 'error'): Promise<Response> {
    const url = `${registry}/v2/${repository}/${path}`;
    let response = await request(url, { headers: { ...headers, Accept: accept }, redirect });
    if (response.status !== 401 || headers.Authorization) return response;
    const challenge = response.headers.get('www-authenticate') ?? '';
    const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
    const service = /service="([^"]+)"/.exec(challenge)?.[1];
    if (!realm || !service) throw new Error('OCI artifact authentication is unsupported');
    const tokenURL = new URL(realm);
    // Registry challenges cannot redirect token traffic to a foreign owner.
    const tokenHost = TOKEN_HOSTS.get(origin.host);
    if (tokenURL.protocol !== 'https:' || tokenURL.username || tokenURL.password
      || tokenURL.origin !== (tokenHost ? `https://${tokenHost}` : registry)) throw new Error('OCI token authority does not match registry');
    tokenURL.searchParams.set('service', service);
    tokenURL.searchParams.set('scope', `repository:${repository}:pull`);
    const tokenResponse = await request(tokenURL, { redirect: 'error' });
    if (!tokenResponse.ok) throw new Error('OCI public artifact authentication failed');
    const token = await tokenResponse.json() as { token?: string; access_token?: string };
    if (!(token.token ?? token.access_token)) throw new Error('OCI public artifact authentication failed');
    headers.Authorization = `Bearer ${token.token ?? token.access_token}`;
    response = await request(url, { headers: { ...headers, Accept: accept }, redirect });
    return response;
  }
  /** A manifest (index or image) by tag or digest: its bytes, checked against the digest asked for and the one claimed. */
  async function manifest(ref: string): Promise<{ body: Buffer; digest: string }> {
    const response = await get(`manifests/${encodeURIComponent(ref)}`, accepts);
    if (!response.ok || !response.body) throw new Error('OCI update artifact could not be resolved');
    const body = await readLimited(response, 4 * 1024 * 1024, 'OCI artifact manifest is too large');
    const digest = updateDigest(body);
    const claimed = response.headers.get('docker-content-digest');
    if ((claimed && claimed !== `sha256:${digest}`) || (ref.startsWith('sha256:') && ref !== `sha256:${digest}`)) {
      throw new Error('OCI artifact digest does not match source');
    }
    return { body, digest };
  }
  /**
   * A blob by digest. Registries answer with a redirect to their storage; it is followed by hand, without the token,
   * to HTTPS only, and the content must match the digest.
   */
  async function blob(digest: string, limit: number): Promise<Buffer> {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('OCI blob digest is invalid');
    let response = await get(`blobs/${digest}`, '*/*', 'manual');
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      const target = location ? new URL(location, registry) : null;
      if (!target || target.protocol !== 'https:' || target.username || target.password) throw new Error('OCI blob redirect is not HTTPS');
      response = await request(target, { redirect: 'error' });
    }
    if (!response.ok || !response.body) throw new Error('OCI image configuration could not be read');
    const body = await readLimited(response, limit, 'OCI image configuration is too large');
    if (`sha256:${updateDigest(body)}` !== digest) throw new Error('OCI image configuration digest does not match');
    return body;
  }
  return { origin, repository, reference, manifest, blob };
}

async function readLimited(response: Response, limit: number, tooLarge: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error(tooLarge);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Resolve the public registry artifact before mutation, then rebuild by digest. */
export async function freezeUpdateOCIImage(image: string, fetchImpl: typeof fetch = fetch, retryDelays?: number[]) {
  const registry = openRegistry(image, fetchImpl, retryDelays);
  const { digest } = await registry.manifest(registry.reference);
  return { image: `${registry.origin.host}/${registry.repository}@sha256:${digest}`, sha256: digest };
}

/** The OCI architecture of this box (the Control Panel runs on the host's architecture). */
export function boxOCIArchitecture(arch: string = process.arch): string {
  if (arch === 'x64') return 'amd64';
  if (arch === 'arm64') return 'arm64';
  throw new Error(`No OCI architecture for ${arch}`);
}

/**
 * What an image's configuration says about the container it runs: its `VOLUME`s and its environment (`Env`); and
 * `compressedBytes`, the sum of its layers' sizes in the registry (what a download of it fetches).
 */
export type OCIImageConfig = { user?: string; volumes: string[]; env: Record<string, string>; compressedBytes: number };

/**
 * An image's configuration for this box's architecture: from an index the linux manifest of that architecture, then
 * its configuration blob, each checked against its digest.
 */
export async function readOCIImageConfig(image: string, options: {
  arch?: string; fetchImpl?: typeof fetch; retryDelays?: number[];
} = {}): Promise<OCIImageConfig> {
  const arch = options.arch ?? boxOCIArchitecture();
  const registry = openRegistry(image, options.fetchImpl ?? fetch, options.retryDelays);
  type Manifest = {
    manifests?: Array<{ digest?: string; platform?: { os?: string; architecture?: string } }>;
    config?: { digest?: string };
    layers?: Array<{ size?: unknown }>;
  };
  let manifest = JSON.parse((await registry.manifest(registry.reference)).body.toString()) as Manifest;
  if (Array.isArray(manifest.manifests)) {
    const entry = manifest.manifests.find(m => m.platform?.os === 'linux' && m.platform?.architecture === arch);
    if (!entry?.digest) throw new Error(`The image has no linux/${arch} variant`);
    manifest = JSON.parse((await registry.manifest(entry.digest)).body.toString()) as Manifest;
  }
  const digest = manifest.config?.digest;
  if (!digest) throw new Error('The image manifest names no configuration');
  const config = JSON.parse((await registry.blob(digest, 1024 * 1024)).toString()) as {
    config?: { User?: unknown; Volumes?: Record<string, unknown> | null; Env?: unknown };
  };
  const env: Record<string, string> = {};
  for (const entry of Array.isArray(config.config?.Env) ? config.config.Env : []) {
    if (typeof entry !== 'string') continue;
    const at = entry.indexOf('=');
    const key = at > 0 ? entry.slice(0, at) : '';
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = entry.slice(at + 1);
  }
  const compressedBytes = (manifest.layers ?? []).reduce((sum, layer) => sum
    + (typeof layer.size === 'number' && Number.isSafeInteger(layer.size) && layer.size > 0 ? layer.size : 0), 0);
  const user = config.config?.User;
  return { ...(typeof user === 'string' && user ? { user } : {}), volumes: Object.keys(config.config?.Volumes ?? {}).sort(), env, compressedBytes };
}

/** The `VOLUME`s an image declares (`readOCIImageConfig`). */
export async function readOCIImageVolumes(image: string, options: Parameters<typeof readOCIImageConfig>[1] = {}): Promise<string[]> {
  return (await readOCIImageConfig(image, options)).volumes;
}
