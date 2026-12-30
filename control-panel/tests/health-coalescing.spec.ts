import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

test('health route bundles share cold/warm observations and recover after expiry', async () => {
  let now = 1_000_000;
  let reads = 0;
  let unavailable = false;
  let identityAsks = 0;
  const pointerAsks: string[] = [];
  const shared = {};
  const source = ts.transpileModule(readFileSync('src/lib/health/service.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const load = () => {
    const exports: any = {};
    runInNewContext(source, { exports, globalThis: shared, Buffer, setTimeout, AbortSignal,
      // YouEye AI is asked over its management port; its image has no shell to run curl in.
      async fetch(url: string) {
        pointerAsks.push(url);
        if (unavailable) throw new Error('connection refused');
        return new Response('{"status":"ready","build":{"version":"1.2.3"}}', { status: 200 });
      },
      Date: class extends Date { static now() { return now; } },
      require(id: string) {
        if (id === '@/lib/incus/server') return {
          // One read of each instance with its state; nothing is run or pulled inside a container.
          async getInstanceWithState() {
            reads++;
            if (unavailable) throw new Error('provider disconnected');
            return { type: 'sync', metadata: { last_used_at: new Date(now - 600_000).toISOString(),
              state: { status: 'Running', cpu: { usage: now * 10 }, memory: { usage: 1024 } } } };
          },
        };
        if (id === 'node:os') return { cpus: () => [{}, {}, {}, {}] };
        if (id === '@/lib/incus/container-ip') return { async getContainerIP() { return '10.0.0.14'; } };
        if (id === '@/lib/health/dns-probe') return { async dnsAnswers() { return true; } };
        if (id === '@/lib/apps/pihole-api') return { async getPiholeVersion() { return '6.0'; } };
        if (id === '@/lib/spine/client') return { spineClient: {
          async health() { return { status: 'ok' }; }, async version() { return { version: 'test' }; },
        } };
        if (id === '@/lib/postgres/platform') return { async platformCommand() { return '17'; } };
        if (id === '@/lib/caddy/client') return { async adminAnswers() { return true; } };
        if (id === '@/lib/releases/installed-release') return { selectedRelease: () => null };
        if (id === '@/lib/pointer/client') return { POINTER_MANAGEMENT_BASE: 'http://youeye-pointer.youeye:4001' };
        if (id === '@/lib/pointer/release-metadata') return { async installedPointerVersion() { return null; } };
        if (id === '@/lib/identity/ping') return { async identityAnswersWithin() { identityAsks++; return !unavailable; } };
        throw new Error(id);
      },
    });
    return exports;
  };
  const route = load(), monitor = load();
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    (index % 2 ? route : monitor).getAllServicesHealth()));
  assert.equal(reads, 4, 'one collection across concurrent callers and separately loaded bundles');
  assert.ok(results.every(value => value === results[0]));
  await monitor.getAllServicesHealth();
  assert.equal(reads, 4);
  now += 15_001; unavailable = true;
  const failed = await route.getAllServicesHealth();
  assert.equal(reads, 8);
  assert.equal(failed.find((service: any) => service.slug === 'postgres').status, 'unknown');
  assert.equal(failed.find((service: { slug: string; status: string }) => service.slug === 'id')?.status, 'error', 'YouEye ID not answering');
  assert.equal(identityAsks, 2, 'YouEye ID is asked once per collection');
  now += 15_001; unavailable = false;
  const recovered = await monitor.getAllServicesHealth();
  assert.equal(reads, 12);
  assert.equal(recovered.find((service: any) => service.slug === 'postgres').status, 'running');
  assert.equal(recovered.find((service: { slug: string; status: string }) => service.slug === 'id')?.status, 'running');
  const pointer = recovered.find((service: { slug: string }) => service.slug === 'pointer');
  assert.equal(pointer?.status, 'running', 'YouEye AI ready over HTTP');
  assert.equal(pointer?.version, '1.2.3');
  assert.ok(pointerAsks.length > 0 && pointerAsks.every(url => url === 'http://youeye-pointer.youeye:4001/readyz'));
});
