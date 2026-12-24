import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freezeUpdateOCIImage } from '../src/lib/market/update-oci';

const manifest = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [] });
const sha = createHash('sha256').update(manifest).digest('hex');
const response = () => new Response(manifest, { headers: { 'Docker-Content-Digest': `sha256:${sha}` } });

test('a tag is frozen to verified content and rebuild uses its exact digest', async () => {
  let requested = '';
  const result = await freezeUpdateOCIImage('docker.io/library/alpine:3.21', (async (url: string) => {
    requested = String(url); return response();
  }) as typeof fetch);
  assert.match(requested, /registry-1\.docker\.io\/v2\/library\/alpine\/manifests\/3.21$/);
  assert.deepEqual(result, { image: `docker.io/library/alpine@sha256:${sha}`, sha256: sha });
});
test('a mismatching source digest or requested digest fails before rebuild', async () => {
  await assert.rejects(freezeUpdateOCIImage('docker.io/library/alpine:3.21', (async () =>
    new Response(manifest, { headers: { 'Docker-Content-Digest': `sha256:${'0'.repeat(64)}` } })) as typeof fetch), /digest/);
  await assert.rejects(freezeUpdateOCIImage(`docker.io/library/alpine@sha256:${'0'.repeat(64)}`,
    (async () => response()) as typeof fetch), /digest/);
});
test('a registry cannot send bearer authentication to a foreign token authority', async () => {
  let calls = 0;
  await assert.rejects(freezeUpdateOCIImage('example.test/app:1', (async () => {
    calls++;
    return new Response(null, { status: 401, headers: {
      'www-authenticate': 'Bearer realm="https://foreign.test/token",service="registry"',
    } });
  }) as typeof fetch), /authority/);
  assert.equal(calls, 1);
});
test('public docker authentication stays in memory and uses pull-only scope', async () => {
  const calls: Array<{ url: string; authorization?: string }> = [];
  const result = await freezeUpdateOCIImage('docker.io/library/alpine:3.21', (async (url, options) => {
    const text = String(url);
    calls.push({ url: text, authorization: (options?.headers as Record<string, string>)?.Authorization });
    if (calls.length === 1) return new Response(null, { status: 401, headers: {
      'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"',
    } });
    if (calls.length === 2) return Response.json({ token: 'ephemeral-test-token' });
    return response();
  }) as typeof fetch);
  assert.equal(new URL(calls[1].url).searchParams.get('scope'), 'repository:library/alpine:pull');
  assert.equal(calls[2].authorization, 'Bearer ephemeral-test-token');
  assert.equal(JSON.stringify(result).includes('ephemeral'), false);
});
test("LinuxServer's address takes its token from ghcr.io, and the token goes only to the address asked", async () => {
  const calls: Array<{ url: URL; authorization?: string }> = [];
  const registry = (realm: string) => (async (url, options) => {
    const at = new URL(String(url));
    const authorization = (options?.headers as Record<string, string>)?.Authorization;
    calls.push({ url: at, authorization });
    if (at.pathname === '/token') return Response.json({ token: 'ephemeral-test-token' });
    return authorization ? response() : new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="ghcr.io"` } });
  }) as typeof fetch;
  const result = await freezeUpdateOCIImage('lscr.io/linuxserver/webtop:latest', registry('https://ghcr.io/token'));
  assert.deepEqual(result, { image: `lscr.io/linuxserver/webtop@sha256:${sha}`, sha256: sha });
  assert.deepEqual(calls.map(({ url, authorization }) => [url.host, authorization]),
    [['lscr.io', undefined], ['ghcr.io', undefined], ['lscr.io', 'Bearer ephemeral-test-token']]);
  assert.equal(calls[1].url.searchParams.get('scope'), 'repository:linuxserver/webtop:pull');
  // Another token host for it, plain HTTP or another port, and ghcr.io for a registry that is not LinuxServer's.
  for (const [image, realm] of [
    ['lscr.io/linuxserver/webtop:latest', 'https://foreign.test/token'],
    ['lscr.io/linuxserver/webtop:latest', 'https://lscr.io/token'],
    ['lscr.io/linuxserver/webtop:latest', 'http://ghcr.io/token'],
    ['lscr.io/linuxserver/webtop:latest', 'https://ghcr.io:8443/token'],
    ['lscr.io/linuxserver/webtop:latest', 'https://someone@ghcr.io/token'],
    ['example.test/app:1', 'https://ghcr.io/token'],
    ['docker.io/library/alpine:3.21', 'https://ghcr.io/token'],
  ]) {
    calls.length = 0;
    await assert.rejects(freezeUpdateOCIImage(image, registry(realm)), /authority/, `${image} ${realm}`);
    assert.equal(calls.length, 1, 'nothing is asked of the other host');
  }
});
test('oversized and failed artifact reads are rejected without using mutable tags', async () => {
  await assert.rejects(freezeUpdateOCIImage('docker.io/library/alpine:3.21',
    (async () => new Response('x'.repeat(4 * 1024 * 1024 + 1))) as typeof fetch), /too large/);
  await assert.rejects(freezeUpdateOCIImage('docker.io/library/alpine:3.21',
    (async () => new Response(null, { status: 404 })) as typeof fetch), /could not be resolved/);
});

test('a dropped lookup or a registry 5xx is retried; a 4xx is final', async () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const body = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [] });
  let calls = 0;
  const flaky = (async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return new Response(null, { status: 503 });
    return new Response(body, { status: 200, headers: { 'docker-content-digest': digest } });
  }) as typeof fetch;
  await freezeUpdateOCIImage('example.test/app:1', flaky, [1, 1]).catch(() => undefined);
  assert.equal(calls, 3);
  let final = 0;
  await assert.rejects(freezeUpdateOCIImage('example.test/app:1',
    (async () => { final++; return new Response(null, { status: 404 }); }) as typeof fetch, [1, 1]), /could not be resolved/);
  assert.equal(final, 1);
});
