/**
 * Caddy's on-demand certificate permission, answered (`tls-permission.ts`): 200 for the box's own names, 403 for any
 * other. Caddy asks `GET /api/setup/config?domain=<name>` over the container network (`http://<control-ip>:3000`),
 * without a session; a box a 0.6.21 development build set up may still ask `/api/internal/tls-permission` until the
 * start-up code writes the permission back. Neither answers it for a request that came through one of Caddy's routes
 * (`cameThroughProxy`): there `/api/setup/config` is the public config, `/api/internal/tls-permission` a 404.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { incusRequest } from '@/lib/incus/server';
import { settingsService } from '@/lib/settings';
import { cameThroughProxy, normalizeAddress, PEER_HEADER_FLAG } from '@/lib/auth/peer';
import { LOOPBACK_ADDRESSES, mayIssueCertificateFor, networkStateAddresses, type BoxNames } from './tls-permission';

const ADDRESSES_TTL_MS = 60_000;
/** A literal no cached address knows may be the host's new address: look again, at most this often. */
const ADDRESSES_MISS_REFRESH_MS = 10_000;
let hostAddresses: { addresses: Set<string>; at: number } | null = null;
let loading: Promise<Set<string>> | null = null;

async function readHostAddresses(): Promise<Set<string>> {
  const addresses = new Set<string>();
  const list = await incusRequest<string[]>('GET', '/1.0/networks', undefined, { timeout: 5_000 }).catch(() => null);
  const names = Array.isArray(list?.metadata) ? list.metadata.map((url) => String(url).split('/').pop() || '') : [];
  await Promise.all(names.filter(Boolean).map(async (name) => {
    const state = await incusRequest('GET', `/1.0/networks/${encodeURIComponent(name)}/state`, undefined, { timeout: 5_000 })
      .catch(() => null);
    for (const address of networkStateAddresses(state?.metadata)) addresses.add(address);
  }));
  return addresses;
}

async function boxAddresses(asked: string | null, now = Date.now()): Promise<Set<string>> {
  const fixed = [...LOOPBACK_ADDRESSES, normalizeAddress(process.env.HOST_IP)].filter((a): a is string => !!a);
  const cached = hostAddresses;
  const known = cached && asked !== null && cached.addresses.has(asked);
  const fresh = cached && now - cached.at < ADDRESSES_TTL_MS && (known || asked === null || now - cached.at < ADDRESSES_MISS_REFRESH_MS);
  if (!fresh) {
    loading ??= readHostAddresses().finally(() => { loading = null; });
    const read = await loading;
    // An Incus that could not answer keeps the last good list (and HOST_IP and loopback always count).
    if (read.size > 0 || !cached) hostAddresses = { addresses: read, at: Date.now() };
  }
  return new Set([...fixed, ...(hostAddresses?.addresses ?? [])]);
}

/**
 * Whether a `GET /api/setup/config` is Caddy's permission ask: it names the `domain`, and the launcher did not see it
 * come through one of Caddy's routes. A server without the launcher can't tell, and answers the decision: the
 * config's 200 would allow any name.
 */
export function isTlsPermissionAsk(request: NextRequest): boolean {
  if (!request.nextUrl.searchParams.has('domain')) return false;
  return process.env[PEER_HEADER_FLAG] !== '1' || !cameThroughProxy(request.headers);
}

export async function answerTlsPermission(request: NextRequest): Promise<NextResponse> {
  const name = request.nextUrl.searchParams.get('domain');
  let domain = '';
  try {
    const raw = await settingsService.getRaw();
    domain = typeof raw.domain === 'string' ? raw.domain : '';
  } catch {
    // Settings unreadable: the domain is unknown, the box's addresses and its setup name still count.
  }
  const literal = normalizeAddress(name?.replace(/^\[(.*)\]$/, '$1'));
  const box: BoxNames = { domain, addresses: await boxAddresses(literal) };
  const allowed = mayIssueCertificateFor(name, box);
  return NextResponse.json({ allowed }, { status: allowed ? 200 : 403, headers: { 'Cache-Control': 'no-store' } });
}
