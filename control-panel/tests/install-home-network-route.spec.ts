// An install's home network step: the app's container gets `lan0` and restarts; the DHCP client on `lan0` then takes
// the default route, and the Control Panel's health check to the app's eth0 address has no way back. The install holds
// the app, so the route guard's own repair waits for the hold to end: Home Assistant's install failed its health check
// and rolled back. The restart helper repairs the route between the restart and the health wait, as every start does.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

function fixture() {
  const events: string[] = [];
  // The container's default route: eth0 before the restart, lan0 after it until the guard repairs it.
  let defaultVia = 'eth0';
  const join = loadSource('lib/market/home-network-join.ts', (name: string) => {
    if (name === './app-devices') return {
      joinHomeNetworkDevice: async (container: string, lan: { hwaddr: string }) => { events.push(`join:${container}:${lan.hwaddr}`); },
    };
    if (name === '../infrastructure/oci-deployer') return {
      // The shared restart helper repairs the route right after its start (tests/start-route-repair.spec.ts).
      restartContainerAndWait: async (container: string, timeout: number, options: { reason?: string } = {}) => {
        events.push(`restart:${container}:${timeout}`);
        defaultVia = 'lan0';
        events.push(`route:${container}:${options.reason}`);
        defaultVia = 'eth0';
      },
    };
    if (name === './health') return {
      // The Control Panel reaches the app's eth0 address only while the default route is on eth0.
      waitForHealthCheck: async (container: string, check: { path?: string }, port: number) => {
        events.push(`health:${container}:${port}${check.path ?? ''}`);
        return defaultVia === 'eth0';
      },
    };
    return {};
  });
  return { join: join.joinHomeNetworkAndWait, events };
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
