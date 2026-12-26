/**
 * A market refresh survives one network hiccup: a failed name lookup, a reset connection or a TLS handshake that broke
 * off is tried again after 1 s, then 3 s. A certificate that does not match is never tried again.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MARKET_POINTER_FILE } from '../src/lib/market/market-format';
import {
  MARKET_RETRY_DELAYS_MS, MarketFetchError, openMarketSession, type MarketGet,
} from '../src/lib/market/market-fetch';
import { transientConnectionError } from '../src/lib/releases/transient-error';
import { MarketRefreshError, refreshMarket, resetMarketStoreMemory } from '../src/lib/market/market-store';
import { customMarketSource } from '../src/lib/market/source';
import { UrlAppError, pinnedHttpsRequest } from '../src/lib/market/url-app';
import { buildFixtureMarket, fakeMarketHosts } from './fixtures/market';

const ADDRESS = 'https://markets.example.org/friend/';
const custom = customMarketSource(ADDRESS, { id: 'custom-1', name: 'Friend', accepted_at: '2026-11-18T10:00:00.000Z' });
const market = () => buildFixtureMarket({ sequence: 1795000000, commit: 'aaaa1111', apps: [{ id: 'alpha' }, { id: 'beta' }] });

function withStore(work: () => Promise<void>) {
  return async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'youeye-market-retry-'));
    const previous = process.env.YOUEYE_MARKET_STATE_DIR;
    process.env.YOUEYE_MARKET_STATE_DIR = directory;
    resetMarketStoreMemory();
    try { await work(); }
    finally {
      if (previous === undefined) delete process.env.YOUEYE_MARKET_STATE_DIR; else process.env.YOUEYE_MARKET_STATE_DIR = previous;
      resetMarketStoreMemory();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

/** What the real transport rejects with when the connection broke off (`code` of Node's own error). */
const brokenOff = (code: string) => new UrlAppError('market.json could not be fetched', [], { cause: Object.assign(new Error('socket'), { code }) });

test('the retry waits are 1 s, then 3 s', () => {
  assert.deepEqual([...MARKET_RETRY_DELAYS_MS], [1_000, 3_000]);
});

test('a refresh whose first name lookup fails tries again and is accepted', withStore(async () => {
  const built = market();
  const hosts = fakeMarketHosts({ [ADDRESS]: built.files });
  const waits: number[] = [];
  let lookups = 0;
  const accepted = await refreshMarket(custom, { deps: {
    ...hosts.deps,
    resolve: async (host) => { lookups++; if (lookups === 1) throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }); return hosts.deps.resolve!(host); },
    sleep: async (ms) => { waits.push(ms); },
  } });
  assert.equal(accepted.pointer.sequence, 1795000000);
  assert.equal(lookups, 2);
  assert.deepEqual(waits, [1_000]);
}));

test('a lookup that keeps failing gives up after the third try, with the usual message', async () => {
  const waits: number[] = [];
  let lookups = 0;
  await assert.rejects(openMarketSession(ADDRESS, {
    resolve: async () => { lookups++; throw new Error('getaddrinfo ENOTFOUND'); },
    get: async () => { throw new Error('not reached'); },
    sleep: async (ms) => { waits.push(ms); },
  }), (error: unknown) => error instanceof MarketFetchError && /Could not resolve markets\.example\.org/.test(error.message));
  assert.equal(lookups, 3);
  assert.deepEqual(waits, [1_000, 3_000]);
});

test('an address the policy refuses is never looked up again', async () => {
  let lookups = 0;
  await assert.rejects(openMarketSession(ADDRESS, {
    resolve: async () => { lookups++; return ['10.0.0.5']; },
    get: async () => { throw new Error('not reached'); },
    sleep: async () => { throw new Error('no wait for a refusal'); },
  }), /must be on a public server/);
  assert.equal(lookups, 1);
});

test('a refresh whose index connection is reset, and a bundle whose TLS handshake breaks off, is accepted on the next try', withStore(async () => {
  const built = market();
  const hosts = fakeMarketHosts({ [ADDRESS]: built.files });
  const failOnce = new Map<string, string>([[built.indexPath, 'ECONNRESET'], [Object.values(built.bundlePaths)[0], 'ERR_SSL_TLSV1_UNRECOGNIZED_NAME']]);
  const waits: number[] = [];
  const get: MarketGet = async (url, pinned, request) => {
    const file = url.toString().slice(ADDRESS.length);
    const code = failOnce.get(file);
    if (code) { failOnce.delete(file); throw brokenOff(code); }
    return hosts.deps.get!(url, pinned, request);
  };
  const accepted = await refreshMarket(custom, { deps: { ...hosts.deps, get, sleep: async (ms) => { waits.push(ms); } } });
  assert.deepEqual([...accepted.bundles.keys()].sort(), ['alpha', 'beta']);
  assert.deepEqual(waits, [1_000, 1_000], 'each file has its own tries');
}));

test('a file that keeps breaking off fails after three tries; a closed session tries no more', async () => {
  const waits: number[] = [];
  let tries = 0;
  const session = await openMarketSession(ADDRESS, {
    resolve: async () => ['93.184.216.34'],
    get: async () => { tries++; throw brokenOff('ECONNRESET'); },
    sleep: async (ms) => { waits.push(ms); },
  });
  await assert.rejects(session.get(MARKET_POINTER_FILE, 'pointer'), (error: unknown) => error instanceof MarketFetchError && /could not be fetched/.test(error.message));
  assert.equal(tries, 3);
  assert.deepEqual(waits, [1_000, 3_000]);

  tries = 0;
  const closing: { session?: { close(): void } } = {};
  const late = await openMarketSession(ADDRESS, {
    resolve: async () => ['93.184.216.34'],
    get: async () => { tries++; throw brokenOff('ECONNRESET'); },
    // The reader's deadline closes the session while it waits.
    sleep: async () => { closing.session?.close(); },
  });
  closing.session = late;
  await assert.rejects(late.get(MARKET_POINTER_FILE, 'pointer'), MarketFetchError);
  assert.equal(tries, 1);
});

test('timeouts, HTTP answers and size limits are not network hiccups', async () => {
  for (const error of [
    new UrlAppError('market.json: the market did not answer in time'),
    new UrlAppError('market.json is larger than the 65536 bytes allowed'),
    new UrlAppError('market.json could not be fetched', [], { cause: Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }) }),
    new UrlAppError('market.json could not be fetched', [], { cause: Object.assign(new Error('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) }),
    new UrlAppError('market.json could not be fetched', [], { cause: Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' }) }),
  ]) assert.equal(transientConnectionError(error), false, error.message);
  let tries = 0;
  const session = await openMarketSession(ADDRESS, {
    resolve: async () => ['93.184.216.34'],
    get: async () => { tries++; return { status: 503, headers: {}, body: Buffer.from('busy') }; },
    sleep: async () => { throw new Error('no wait for an HTTP answer'); },
  });
  await assert.rejects(session.get(MARKET_POINTER_FILE, 'pointer'), /HTTP 503/);
  assert.equal(tries, 1);
});

// ─── The real transport ───────────────────────────────────

/** `get` over the real pinned HTTPS request, sent to a local server instead of the checked public address. */
function localGet(port: number, connections: { count: number }): MarketGet {
  return (url, pinned, request) => {
    connections.count++;
    const local = new URL(url.toString());
    local.port = String(port);
    return pinnedHttpsRequest(local, { ...pinned, address: '127.0.0.1', family: 4 } as typeof pinned, {
      headers: request.headers, maxBytes: request.maxBytes, timeoutMs: 5_000,
      messages: { tooLarge: 'too large', timeout: 'timeout', failed: `${request.what} could not be fetched` },
    });
  };
}

async function listening(server: Server | ReturnType<typeof createHttpsServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

test('a certificate for another name fails at once, with no second try', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'market-cert-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
      '-subj', '/CN=other.example.net', '-addext', 'subjectAltName=DNS:other.example.net', '-days', '1'], { stdio: 'ignore' });
    const server = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (_req, res) => res.end('{}'));
    const port = await listening(server);
    try {
      const connections = { count: 0 };
      const session = await openMarketSession(ADDRESS, {
        resolve: async () => ['93.184.216.34'],
        get: localGet(port, connections),
        sleep: async () => { throw new Error('no wait for a certificate refusal'); },
      });
      await assert.rejects(session.get(MARKET_POINTER_FILE, 'pointer'), (error: unknown) => error instanceof MarketFetchError && /could not be fetched/.test(error.message));
      assert.equal(connections.count, 1);
      session.close();
      // What the transport hands over keeps the certificate's own reason.
      await assert.rejects(localGet(port, { count: 0 })(new URL(`${ADDRESS}market.json`), { address: '93.184.216.34', family: 4 } as never,
        { headers: {}, maxBytes: 1024, what: 'market.json', kind: 'pointer' }), (error: unknown) => !transientConnectionError(error)
        && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String((error as { cause?: { code?: string } }).cause?.code)));
    } finally { server.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a server that drops the connection during the TLS handshake is tried three times', async () => {
  const server = createTcpServer((socket) => socket.destroy());
  const port = await listening(server);
  try {
    const connections = { count: 0 };
    const waits: number[] = [];
    const session = await openMarketSession(ADDRESS, {
      resolve: async () => ['93.184.216.34'],
      get: localGet(port, connections),
      sleep: async (ms) => { waits.push(ms); },
    });
    await assert.rejects(session.get(MARKET_POINTER_FILE, 'pointer'), MarketFetchError);
    assert.equal(connections.count, 3);
    assert.deepEqual(waits, [1_000, 3_000]);
    session.close();
  } finally { server.close(); }
});

test('a refresh refused for a broken market is not a retry case', withStore(async () => {
  // A bundle that fails its check is the market's answer, not a hiccup: one fetch, refused.
  const built = market();
  const bundle = Object.values(built.bundlePaths)[0];
  const hosts = fakeMarketHosts({ [ADDRESS]: built.files }, { replace: { [`${ADDRESS}${bundle}`]: Buffer.from('{"tampered":true}') } });
  await assert.rejects(refreshMarket(custom, { deps: { ...hosts.deps, sleep: async () => { throw new Error('no wait for a failed check'); } } }),
    (error: unknown) => error instanceof MarketRefreshError && /is not the file its hash names/.test(error.message));
  assert.equal(hosts.requests.filter((r) => r.path === bundle).length, 1);
}));
