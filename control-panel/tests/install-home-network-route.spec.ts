// An install's home network step: the app's container gets `lan0` and restarts; the DHCP client on `lan0` then takes
// the default route, and the Control Panel's health check to the app's eth0 address has no way back. The install holds
// the app, so the route guard's own repair waits for the hold to end: Home Assistant's install failed its health check
// and rolled back. The route is repaired between the restart and the health wait, through the same helper as an
// update's starts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

function fixture(options: { guardFails?: boolean } = {}) {
  const events: string[] = [];
  const warnings: string[] = [];
  // The container's default route: eth0 before the restart, lan0 after it until the guard repairs it.
  let defaultVia = 'eth0';
  const repair = loadSource('lib/incus/default-route-repair.ts', (name: string) => {
    assert.equal(name, './default-route-watch');
    return {
      defaultRouteGuard: async () => ({
        repairAfterOperationStart: async (container: string, reason: string) => {
          if (options.guardFails) throw new Error('Incus answered nothing');
          events.push(`route:${container}:${reason}`);
          defaultVia = 'eth0';
          return 'repaired';
        },
      }),
    };
  }, { console: { ...console, warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')) } });
  const join = loadSource('lib/market/home-network-join.ts', (name: string) => {
    if (name === './app-devices') return {
      joinHomeNetworkDevice: async (container: string, lan: { hwaddr: string }) => { events.push(`join:${container}:${lan.hwaddr}`); },
    };
    if (name === '../infrastructure/oci-deployer') return {
      restartContainerAndWait: async (container: string, timeout: number) => {
        events.push(`restart:${container}:${timeout}`);
        defaultVia = 'lan0';
      },
    };
    if (name === '../incus/default-route-repair') return repair;
    if (name === './health') return {
      // The Control Panel reaches the app's eth0 address only while the default route is on eth0.
      waitForHealthCheck: async (container: string, check: { path?: string }, port: number) => {
        events.push(`health:${container}:${port}${check.path ?? ''}`);
        return defaultVia === 'eth0';
      },
    };
    return {};
  });
  return { join: join.joinHomeNetworkAndWait, events, warnings };
}

const lan = { parent: { kind: 'wired', name: 'enp1s0' }, hwaddr: '10:66:6a:aa:bb:cc' };
const homeAssistant = { healthCheck: { type: 'http', path: '/manifest.json' }, port: 8123 };

test('install: the home network restart is followed by the route repair, then the health wait', async () => {
  const f = fixture();
  assert.equal(await f.join('app-home-assistant', lan, homeAssistant), true);
  assert.deepEqual(f.events, [
    'join:app-home-assistant:10:66:6a:aa:bb:cc',
    'restart:app-home-assistant:120',
    'route:app-home-assistant:app install joined the home network',
    'health:app-home-assistant:8123/manifest.json',
  ]);
});

test('install: an app without the home network never joins, restarts or repairs a route', async () => {
  const f = fixture();
  assert.equal(await f.join('app-memos', undefined, { healthCheck: { type: 'http', path: '/' }, port: 5230 }), false);
  assert.deepEqual(f.events, []);
});

test('install: a route repair that fails is logged and the health check decides', async () => {
  const f = fixture({ guardFails: true });
  await assert.rejects(f.join('app-home-assistant', lan, homeAssistant),
    /Health check failed for app-home-assistant after it joined the home network/);
  assert.deepEqual(f.events, ['join:app-home-assistant:10:66:6a:aa:bb:cc', 'restart:app-home-assistant:120',
    'health:app-home-assistant:8123/manifest.json']);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /\[default-route\] default route check of app-home-assistant failed \(app install joined the home network\): Incus answered nothing/);
});

test('install: a primary container with a database health check or none skips the wait after the repair', async () => {
  for (const primary of [{ healthCheck: { type: 'postgres', user: 'app' } }, {}, undefined]) {
    const f = fixture();
    await f.join('app-home-assistant', lan, primary);
    assert.deepEqual(f.events.map((event) => event.split(':')[0]), ['join', 'restart', 'route']);
  }
});

test('the install engine runs the home network step through the shared join', async () => {
  const { readFileSync } = await import('node:fs');
  const engine = readFileSync(new URL('../src/lib/market/engine.ts', import.meta.url), 'utf8');
  assert.match(engine, /await joinHomeNetworkAndWait\(primaryContainerName, devicePlan\.lan, primarySpec\);/);
  assert.doesNotMatch(engine, /joinHomeNetworkDevice\(/);
});
