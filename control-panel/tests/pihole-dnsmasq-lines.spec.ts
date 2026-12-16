import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { withRealOperations } from './fixtures/update-provider-harness';

const root = process.cwd();

/**
 * pihole-api.ts with Incus and Pi-hole's HTTP API replaced. `ftl` is what FTL serves as `misc.dnsmasq_lines`;
 * `loadAfter` is how many reads pass before FTL shows a `pihole-FTL --config` write (never, when null).
 */
function load(options: { exitCode?: number; loadAfter?: number | null; initial?: string[] } = {}) {
  const source = ts.transpileModule(readFileSync(path.join(root, 'src/lib/apps/pihole-api.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const state = { ftl: options.initial ?? [], pending: null as string[] | null, reads: 0, execs: [] as string[][], patches: 0 };
  const exports: Record<string, unknown> = {};
  const fetch = async (url: string, init: RequestInit = {}) => {
    const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
    if (url.endsWith('/api/auth')) return json({ session: { valid: true, sid: 's', csrf: 'c', validity: 1800 } });
    if (url.includes('/api/config/misc')) {
      // Pi-hole 2026.11.0's answer to an API write of misc.dnsmasq_lines (checked on a box).
      if (init.method === 'PATCH') {
        state.patches += 1;
        return json({ error: { key: 'bad_request', hint: 'misc.dnsmasq_lines', message: 'This config option can only be set in pihole.toml, through an environment variable or using pihole-FTL --config, not via the API' } }, 400);
      }
      state.reads += 1;
      if (state.pending && options.loadAfter !== null && state.reads > (options.loadAfter ?? 0)) {
        state.ftl = state.pending; state.pending = null;
      }
      return json({ config: { misc: { dnsmasq_lines: state.ftl } } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const modules: Record<string, unknown> = {
    '@/lib/incus/container-ip': { getContainerIP: async () => '10.0.0.3' },
    '@/lib/apps/secrets': { getPiholePassword: async () => 'pw' },
    '@/lib/apps/manifest': { PIHOLE_MANIFEST: { containerName: 'youeye-pihole' } },
    '@/lib/incus/server': {
      async execCommand(container: string, command: string[]) {
        assert.equal(container, 'youeye-pihole');
        state.execs.push(command);
        if ((options.exitCode ?? 0) === 0) state.pending = JSON.parse(command[3]);
        return { exitCode: options.exitCode ?? 0, stdout: '', stderr: options.exitCode ? 'Invalid value' : '' };
      },
    },
  };
  let now = 0;
  const clock = { now: () => now };
  runInNewContext(source, {
    exports, fetch, AbortSignal, console: { log() {}, warn() {}, error() {} },
    Date: { now: () => clock.now() }, JSON, Promise, Set,
    setTimeout: (fn: () => void, ms: number) => { now += ms; fn(); },
    require: withRealOperations((id: string) => { if (!(id in modules)) throw new Error(`unexpected module ${id}`); return modules[id]; }),
  });
  return { api: exports as Record<string, (...args: string[]) => Promise<void>>, state };
}

test('DNS lines are written with pihole-FTL --config, never the API Pi-hole refuses them on', async () => {
  const { api, state } = load({ initial: ['address=/old.example/192.0.2.1', 'server=/lan/192.0.2.9'], loadAfter: 2 });
  await api.setDomainDNS('box.example', '192.0.2.10', 'old.example');
  assert.equal(state.patches, 0);
  assert.equal(JSON.stringify(state.execs), JSON.stringify([['pihole-FTL', '--config', 'misc.dnsmasq_lines',
    JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10'])]]));
  // It returns once FTL shows the new lines (it read until it did).
  assert.equal(JSON.stringify(state.ftl), JSON.stringify(['server=/lan/192.0.2.9', 'address=/box.example/192.0.2.10']));
  assert.ok(state.reads >= 3);
});

test('a refused write or one FTL never loads fails, so the caller can say DNS was not set', async () => {
  const refused = load({ exitCode: 5 });
  await assert.rejects(refused.api.setDomainDNS('box.example', '192.0.2.10'), /pihole-FTL --config exited 5: Invalid value/);
  const unloaded = load({ loadAfter: null });
  await assert.rejects(unloaded.api.setDomainDNS('box.example', '192.0.2.10'), /has not loaded them/);
});

test('removing a domain that has no lines writes nothing', async () => {
  const { api, state } = load({ initial: ['server=/lan/192.0.2.9'] });
  await api.removeDomainDNS('box.example');
  assert.equal(state.execs.length, 0);
});
