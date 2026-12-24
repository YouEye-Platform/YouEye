import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

// Run the kiosk navigation functions with controlled HTTP completions.
// No rendering or disk operations are needed.
const source = readFileSync(new URL('../web/installer.js', import.meta.url), 'utf8');
const NO_CABLE = [{ name: 'eno1', mac: '02:00:00:00:00:01', cable: false }];
const CABLE = [{ name: 'eno1', mac: '02:00:00:00:00:01', cable: true }];

function kiosk(respond, adapters = NO_CABLE) {
  const timers = [];
  const password = { value: 'fixture-only', focus() {} };
  const context = {
    window: { addEventListener() {} },
    document: {
      addEventListener() {}, body: { dataset: {} }, activeElement: password,
      getElementById(id) { return id === 'wifi-password' ? password : null; },
    },
    AbortController, setInterval: () => 0, clearInterval() {}, clearTimeout() {},
    setTimeout: (run) => timers.push(run),
    fetch: async (path, request) => {
      const body = await respond(path, request.body && JSON.parse(request.body));
      return { ok: true, json: async () => body || {} };
    },
  };
  runInNewContext(source.slice(0, source.indexOf('  // A reload (or a restarted kiosk)')) + `
    render = () => {};
    globalThis.kiosk = { ui, next, back, refresh, wifi, choices, order, openAdvanced, withoutWiFi, networkSummary, askRelease, choosing, watchPorts, firstStart };
  })();`, context);
  const page = context.kiosk;
  page.ui.server = { phase: 'choose', wifi: true, adapters, disks: [], default_disk: '/dev/test' };
  page.ui.choices.disk = '/dev/test';
  page.password = password;
  page.runTimers = () => Promise.all(timers.splice(0).map((run) => run()));
  return page;
}
const networks = { state: 'ready', networks: [{ ssid: 'First', security: 'WPA2', signal: -40 }, { ssid: 'Second', security: 'WPA3', signal: -70 }] };
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('with a cable nothing is asked about the network', async () => {
  const actions = [];
  const page = kiosk((path, body) => { actions.push(body && body.action); }, CABLE);
  page.ui.screen = 'disk';
  await page.next();
  assert.equal(page.ui.screen, 'software');
  assert.ok(!page.order().includes('wifi'));
  assert.deepEqual(actions.filter(Boolean), []);
  assert.equal(page.networkSummary(page.choices()), 'Network cable');
});

test('without a radio nothing is asked either', async () => {
  const page = kiosk(() => {});
  page.ui.server.wifi = false;
  page.ui.screen = 'disk';
  await page.next();
  assert.equal(page.ui.screen, 'software');
  assert.equal(page.networkSummary(page.choices()), 'Network cable (not plugged in yet)');
});

test('without a cable the Wi-Fi page follows the drive, and a join goes on', async () => {
  const joined = [];
  const page = kiosk((path, body) => {
    if (path !== '/api/wifi') return {};
    if (body.action === 'join') joined.push(body.credentials.ssid);
    return body.action === 'scan' ? networks : {};
  });
  page.ui.screen = 'disk';
  await page.next();
  await settle();
  assert.equal(page.ui.screen, 'wifi');
  assert.equal(page.wifi.ssid, 'First');
  await page.next();
  assert.equal(page.ui.screen, 'software');
  assert.deepEqual(joined, ['First']);
  assert.equal(page.password.value, '');
  assert.equal(page.choices().wifi_ssid, 'First');
  assert.equal(page.choices().wifi_security, 'WPA2');
  // Back shows the joined network; Continue keeps it without joining again.
  page.back();
  assert.equal(page.ui.screen, 'wifi');
  await page.next();
  assert.equal(page.ui.screen, 'software');
  assert.deepEqual(joined, ['First']);
});

test('Continue without Wi-Fi puts the ports back and goes on', async () => {
  const actions = [];
  const page = kiosk((path, body) => { if (path === '/api/wifi') actions.push(body.action); return {}; });
  page.ui.screen = 'wifi';
  page.ui.wifiStep = true;
  await page.withoutWiFi();
  assert.deepEqual(actions, ['ethernet']);
  assert.equal(page.ui.screen, 'software');
  assert.equal(page.choices().network, 'dhcp');
  assert.equal(page.networkSummary(page.choices()), "Set up later on the box's screen");
});

test('Stop during a join stays on the page, and the late answer changes nothing', async () => {
  const delayed = Promise.withResolvers();
  const page = kiosk((path, body) => {
    if (path === '/api/wifi' && body.action === 'join') return delayed.promise;
    return body && body.action === 'scan' ? networks : {};
  });
  page.ui.screen = 'wifi';
  page.ui.wifiStep = true;
  page.wifi.ssid = 'First';
  page.wifi.security = 'WPA2';
  const pending = page.next();
  page.back();
  delayed.resolve({});
  await pending;
  await settle();
  assert.equal(page.ui.screen, 'wifi');
  assert.equal(page.wifi.joined, null);
  assert.equal(page.wifi.phase, '');
  assert.equal(page.choices().network, 'dhcp');
  page.back();
  assert.equal(page.ui.screen, 'disk');
});

test('a delayed check cannot approve another channel, and Back ends it', async () => {
  for (const change of ['channel', 'back']) {
    const delayed = Promise.withResolvers();
    const page = kiosk((path) => (path === '/api/check' ? delayed.promise : {}), CABLE);
    page.ui.screen = 'software';
    const pending = page.next();
    if (change === 'channel') page.ui.choices.channel = 'beta';
    else page.back();
    delayed.resolve({});
    await pending;
    assert.equal(page.ui.screen, change === 'channel' ? 'software' : 'disk');
    assert.equal(page.ui.busy, false);
  }
});

test('a refused release stops the Software page and the review', async () => {
  const page = kiosk((path) => (path === '/api/release' ? { state: 'refused', text: 'Too old.' } : {}), CABLE);
  page.ui.screen = 'software';
  page.askRelease(0);
  await page.runTimers();
  assert.equal(page.ui.error, 'Too old.');
  await page.next();
  assert.equal(page.ui.screen, 'software');
  page.ui.screen = 'review';
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.ui.error, 'Too old.');
});

test('an answer for an earlier channel is dropped', async () => {
  const delayed = Promise.withResolvers();
  const page = kiosk((path, body) => (path === '/api/release' && body.channel === 'stable' ? delayed.promise : {}), CABLE);
  page.ui.screen = 'software';
  page.askRelease(0);
  const first = page.runTimers();
  page.ui.choices.channel = 'beta';
  page.askRelease(0);
  await page.runTimers();
  delayed.resolve({ state: 'refused', text: 'Too old.' });
  await first;
  assert.equal(page.ui.release.state, undefined);
  assert.equal(page.ui.error, '');
});

test('the advanced settings are kept by Save and dropped by Back', async () => {
  const sent = [];
  const page = kiosk((path, body) => { sent.push([path, body]); return {}; }, CABLE);
  page.ui.screen = 'review';
  page.openAdvanced();
  assert.equal(page.ui.screen, 'advanced');
  Object.assign(page.ui.draft, { network: 'static', address: '192.0.2.10/24', gateway: '192.0.2.1', dns: '192.0.2.53', adapter_mac: CABLE[0].mac });
  page.back();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.choices().network, 'dhcp');
  page.openAdvanced();
  Object.assign(page.ui.draft, { network: 'static', address: '192.0.2.10/24', gateway: '192.0.2.1', dns: '192.0.2.53', adapter_mac: CABLE[0].mac });
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.equal(sent.at(-1)[0], '/api/check');
  assert.equal(sent.at(-1)[1].address, '192.0.2.10/24');
  assert.equal(page.networkSummary(page.choices()), 'Fixed address 192.0.2.10/24');
  assert.equal(page.choices().adapter_mac, CABLE[0].mac);
});

test('Wi-Fi from the advanced settings returns to the review, and a cable leaves it again', async () => {
  const actions = [];
  const page = kiosk((path, body) => {
    if (path === '/api/wifi') actions.push(body.action);
    return body && body.action === 'scan' ? networks : {};
  }, CABLE);
  page.ui.screen = 'review';
  page.openAdvanced();
  page.ui.draft.network = 'wifi';
  await page.next();
  await settle();
  assert.equal(page.ui.screen, 'wifi');
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.networkSummary(page.choices()), 'Wi-Fi (First)');
  page.openAdvanced();
  page.ui.draft.network = 'dhcp';
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.wifi.joined, null);
  assert.equal(page.choices().network, 'dhcp');
  assert.deepEqual(actions, ['scan', 'join', 'ethernet']);
});

test('Wi-Fi opened with a cable in takes the keys, and the ports are still watched', async () => {
  let asked = 0;
  const page = kiosk((path) => { if (path === '/api/network') asked += 1; return { adapters: CABLE }; }, CABLE);
  page.ui.screen = 'wifi';
  page.ui.wifiFrom = 'review';
  assert.ok(!page.order().includes('wifi'));
  assert.ok(page.choosing());
  await page.watchPorts();
  await page.runTimers();
  assert.equal(asked, 2);
});

test('reloading a choosing kiosk leaves the old Wi-Fi first', async () => {
  const actions = [];
  const page = kiosk((path, body) => {
    if (path === '/api/state') return { phase: 'choose', wifi: true, default_disk: '/dev/test', adapters: [] };
    actions.push(body.action);
    return {};
  });
  await page.refresh();
  assert.deepEqual(actions, ['ethernet']);
  assert.equal(page.ui.screen, 'welcome');
  assert.equal(page.ui.choices.network, 'dhcp');
});

test('a failed reset on reload requires a successful retry', async () => {
  let fail = true;
  const page = kiosk((path) => {
    if (path === '/api/state') return { phase: 'choose', wifi: true, default_disk: '/dev/test', adapters: [] };
    if (fail) throw new Error('reset failed');
    return {};
  });
  await page.refresh();
  assert.equal(page.ui.screen, 'resetFailed');
  fail = false;
  page.ui.screen = 'loading';
  await page.refresh();
  assert.equal(page.ui.screen, 'welcome');
  assert.equal(page.ui.choices.network, 'dhcp');
});

test('the last page speaks of a download only when there is one', () => {
  const page = kiosk(() => {});
  assert.equal(page.firstStart(), 'The first start downloads the rest of YouEye and says on its screen when it is ready.');
  page.ui.server.offline = { release: 'YouEye 0.12', text: '' };
  assert.equal(page.firstStart(), 'The first start sets YouEye up and says on its screen when it is ready.');
});
