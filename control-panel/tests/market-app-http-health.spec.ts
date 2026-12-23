import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function fixture(status: number, options: { failConnection?: boolean; realPort?: number } = {}) {
  let now = 0;
  let probes = 0;
  let cancelled = 0;
  class Clock extends Date { static now() { return now; } }
  const exports: any = {};
  const source = ts.transpileModule(readFileSync(join(import.meta.dirname, '../src/lib/market/health.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('require', 'exports', 'fetch', 'setTimeout', 'Date', source)(
    () => ({ getContainerIP: async () => '127.0.0.1' }), exports,
    async (url: string, init: RequestInit) => {
      probes++;
      if (options.realPort !== undefined) return fetch(url, init);
      if (options.failConnection) throw new Error('connection refused');
      return { status, body: { cancel: async () => { cancelled++; } } };
    },
    (resolve: () => void, delay: number) => { now += delay; resolve(); }, Clock,
  );
  return { probe: () => exports.waitForAppHealth('fixture', options.realPort ?? 8080, '/health', 10_000), count: () => probes,
    cancelled: () => cancelled };
}

for (const status of [200, 204, 301, 401, 403]) {
  test(`declared HTTP health accepts ${status}`, async () => {
    const f = fixture(status);
    assert.equal(await f.probe(), true);
    assert.equal(f.count(), 1);
  });
}
for (const status of [199, 400, 404, 405, 429, 500, 503]) {
  test(`declared HTTP health refuses ${status} rather than committing an unavailable endpoint`, async () => {
    const f = fixture(status);
    assert.equal(await f.probe(), false);
    assert.ok(f.count() > 1);
  });
}
test('connection failures cannot pass declared HTTP health', async () => {
  const f = fixture(200, { failConnection: true });
  assert.equal(await f.probe(), false);
  assert.ok(f.count() > 1);
});

test('an app redirect to YouEye ID passes on the first probe', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(302, { Location: 'https://id.box.invalid/sign-in' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const f = fixture(302, { realPort: (server.address() as AddressInfo).port });
    assert.equal(await f.probe(), true);
    assert.equal(f.count(), 1);
  } finally {
    server.close();
  }
});

test('every probe lets go of its response body, whatever the status', async () => {
  for (const status of [200, 404, 503]) {
    const f = fixture(status);
    await f.probe();
    assert.equal(f.cancelled(), f.count(), `status ${status}: one cancelled body per probe`);
  }
});
