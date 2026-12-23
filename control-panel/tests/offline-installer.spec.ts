import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { cachedReleaseBytes, releaseCacheFetch } from '../src/lib/releases/cache';
import { offlineChannelEntry, offlineImageFingerprint, offlineImageKey, readOfflineBundle } from '../src/lib/releases/offline';
import { channelProductEntry } from '../src/lib/releases/channel-index';
import { MarketFetchError, type MarketFetchDeps } from '../src/lib/market/market-fetch';
import { openMarketSessionOrOffline } from '../src/lib/market/market-offline';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const CADDY = `docker.io/library/caddy@sha256:${'c'.repeat(64)}`;
const POINTER = { repository: 'https://github.com/YouEye-Platform/YouEye', tag: 'pointer-v1.2.0', version: '1.2.0', document: 'product-release.json', sha256: 'a'.repeat(64) };

/** An offline installer's folder as Spine leaves it on the data disk: objects by their full digest. */
async function offlineFolder(objects: Record<string, Buffer>, bundle: Record<string, unknown> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'offline-'));
  await mkdir(path.join(dir, 'release-cache', 'objects'), { recursive: true });
  const index: Record<string, { sha256: string; bytes: number }> = {};
  for (const [url, bytes] of Object.entries(objects)) {
    index[url] = { sha256: sha(bytes), bytes: bytes.length };
    await writeFile(path.join(dir, 'release-cache', 'objects', sha(bytes)), bytes, { mode: 0o400 });
  }
  await writeFile(path.join(dir, 'release-cache', 'index.json'), JSON.stringify({ schema: 'youeye.release-cache.v1', objects: index }), { mode: 0o400 });
  await writeFile(path.join(dir, 'bundle.json'), JSON.stringify({
    schema: 'youeye.offline-bundle.v1', repository: POINTER.repository, channel: 'stable', pointer: POINTER,
    market: { address: 'https://market.example.org/' }, ...bundle,
  }), { mode: 0o400 });
  return dir;
}

async function withEnv<T>(values: Record<string, string>, work: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { return await work(); } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test('release files come from the box cache, then from the offline installer\'s files, then the network', async () => {
  const url = 'https://github.com/example/project/releases/download/v1/image.tar';
  const big = Buffer.alloc(3 * 1024 * 1024, 7);
  const dir = await offlineFolder({ [url]: big });
  try {
    await withEnv({ YOUEYE_RELEASE_CACHE: path.join(dir, 'no-box-cache'), YOUEYE_OFFLINE_DIR: dir }, async () => {
      assert.deepEqual(await cachedReleaseBytes(url), big);
      assert.equal(await cachedReleaseBytes(`${url}.other`), null);
      const response = await releaseCacheFetch(url);
      assert.equal(response.headers.get('X-YouEye-Release-Transport'), 'verified-local-cache');
      assert.equal(response.headers.get('Content-Length'), String(big.length));
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), big);
      // A changed object is never served: the file comes from the network, as on any other box.
      const object = path.join(dir, 'release-cache', 'objects', sha(big));
      await chmod(object, 0o600);
      await writeFile(object, Buffer.alloc(big.length, 8));
      const realFetch = globalThis.fetch;
      const fetched: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => { fetched.push(String(input)); return new Response('from the network'); }) as typeof fetch;
      const warn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(await cachedReleaseBytes(url), null);
        assert.equal(await (await releaseCacheFetch(url)).text(), 'from the network');
        assert.deepEqual(fetched, [url]);
      } finally {
        globalThis.fetch = realFetch;
        console.warn = warn;
      }
      // A folder without its bundle.json (Spine removing it) is never read.
      await rm(path.join(dir, 'bundle.json'));
      await chmod(object, 0o600);
      await writeFile(object, big);
      assert.equal(await cachedReleaseBytes(url), null);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a box without offline files reads nothing offline', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'no-offline-'));
  try {
    await withEnv({ YOUEYE_RELEASE_CACHE: path.join(dir, 'cache'), YOUEYE_OFFLINE_DIR: path.join(dir, 'offline') }, async () => {
      assert.equal(await readOfflineBundle(), null);
      assert.equal(await offlineChannelEntry('pointer'), null);
      assert.equal(await cachedReleaseBytes('https://example.org/a'), null);
      assert.equal(await offlineImageFingerprint(CADDY, { load: async () => assert.fail('nothing to load') }), null);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the platform images load from the offline files by their pinned digest', async () => {
  assert.equal(offlineImageKey(CADDY), `https://docker.io/v2/library/caddy/oci-archive/sha256:${'c'.repeat(64)}`);
  assert.equal(offlineImageKey('caddy:latest'), null);
  const archive = Buffer.from('caddy archive');
  const dir = await offlineFolder({ [offlineImageKey(CADDY)!]: archive });
  try {
    const loads: Array<[string, string]> = [];
    const fingerprint = await offlineImageFingerprint(CADDY, { dir, load: async (file, expect) => { loads.push([file, expect]); return { digest: expect, fingerprint: 'f'.repeat(64) }; } });
    assert.equal(fingerprint, 'f'.repeat(64));
    assert.deepEqual(loads, [[path.join(dir, 'release-cache', 'objects', sha(archive)), `sha256:${'c'.repeat(64)}`]]);
    assert.equal(await offlineImageFingerprint(`docker.io/pihole/pihole@sha256:${'d'.repeat(64)}`, { dir, load: async () => assert.fail('not carried') }), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('YouEye AI comes from the offline files only when the channel index cannot be read', async () => {
  const dir = await offlineFolder({});
  try {
    const stable = async () => ({ repository: POINTER.repository, channel: 'stable' });
    await withEnv({ YOUEYE_OFFLINE_DIR: dir }, async () => {
      assert.deepEqual(await offlineChannelEntry('pointer', stable), POINTER);
      assert.equal(await offlineChannelEntry('youeye', stable), null);
      // Only while the box follows the channel and repository it was packed for.
      assert.equal(await offlineChannelEntry('pointer', async () => ({ repository: POINTER.repository, channel: 'beta' })), null);
      assert.equal(await offlineChannelEntry('pointer', async () => ({ repository: 'https://github.com/someone/fork', channel: 'stable' })), null);
      // A given index is the caller's: its failure is not replaced.
      await assert.rejects(channelProductEntry('pointer', { index: async () => { throw new Error('offline'); } }), /offline/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the official Market falls back to the offline copy only when it gives no answer', async () => {
  const pointer = Buffer.from('{"schema":"youeye.market.v1"}');
  const offline = {
    bundle: async () => ({ market: { address: 'https://market.example.org/' } }),
    file: async (url: string) => (url === 'https://market.example.org/market.json' ? pointer : null),
  };
  const unreachable: MarketFetchDeps = { resolve: async () => { throw new Error('no DNS'); }, sleep: async () => {} };
  const session = await openMarketSessionOrOffline('https://market.example.org', unreachable, {}, true, offline);
  assert.deepEqual(await session.get('market.json', 'pointer'), { status: 'ok', bytes: pointer });
  await assert.rejects(session.get(`h/index/${'b'.repeat(64)}.json`, 'index'), MarketFetchError);
  session.close();

  // Not allowed (a box that holds a copy, another market) or another market's copy: the network's failure stands.
  await assert.rejects(openMarketSessionOrOffline('https://market.example.org', unreachable, {}, false, offline), MarketFetchError);
  await assert.rejects(openMarketSessionOrOffline('https://other.example.org', unreachable, {}, true, offline), MarketFetchError);

  // Reachable but answering: the answer stands.
  const answering: MarketFetchDeps = {
    resolve: async () => ['93.184.216.34'], sleep: async () => {},
    get: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) }),
  };
  const online = await openMarketSessionOrOffline('https://market.example.org', answering, {}, true, offline);
  await assert.rejects(online.get('market.json', 'pointer'), (error: unknown) => error instanceof MarketFetchError && error.status === 404);
  // Resolved, but no connection: the offline copy.
  const noRoute: MarketFetchDeps = { ...answering, get: async () => { throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }); } };
  const cut = await openMarketSessionOrOffline('https://market.example.org', noRoute, {}, true, offline);
  assert.deepEqual(await cut.get('market.json', 'pointer'), { status: 'ok', bytes: pointer });
});
