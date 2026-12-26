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
  let timers = [];
  let nextTimer = 1;
  const cleared = new Set();
  const password = { value: 'fixture-only', focus() {} };
  const document = {
    addEventListener() {}, body: { dataset: {} }, activeElement: null,
    getElementById(id) { return id === 'wifi-password' ? password : null; },
  };
  const context = {
    window: { addEventListener() {} },
    document,
    AbortController, setInterval: () => 0, clearInterval() {},
    clearTimeout: (id) => cleared.add(id),
    setTimeout: (run, pause) => { timers.push({ run, pause, id: nextTimer }); return nextTimer++; },
    fetch: async (path, request) => {
      const body = await respond(path, request.body && JSON.parse(request.body));
      const refused = Boolean(body && body.error);
      return { ok: !refused, status: refused ? 422 : 200, json: async () => body || {} };
    },
  };
  runInNewContext(source.slice(0, source.indexOf('  // A reload (or a restarted kiosk)')) + `
    render = () => {};
    globalThis.kiosk = { ui, next, back, refresh, wifi, choices, order, openOptions, openOption, openReview, openWiFi, chooseNetwork, useOffered, optionValue, withoutWiFi, anotherWiFi, networkSummary, choosing, watchPorts, firstStart };
  })();`, context);
  const page = context.kiosk;
  page.ui.server = { phase: 'choose', wifi: true, adapters, disks: [], default_disk: '/dev/test' };
  page.ui.choices.disk = '/dev/test';
  page.password = password;
  page.document = document;
  page.waiting = () => timers.filter((timer) => !cleared.has(timer.id)).map((timer) => timer.pause);
  page.runTimers = () => {
    const due = timers.filter((timer) => !cleared.has(timer.id));
    timers = [];
    return Promise.all(due.map((timer) => timer.run()));
  };
  return page;
}
const networks = { state: 'ready', text: '', networks: [{ ssid: 'First', security: 'WPA2', signal: -40 }, { ssid: 'Second', security: 'WPA3', signal: -70 }] };
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('with a cable nothing is asked about the network', async () => {
  const actions = [];
  const page = kiosk((path, body) => { actions.push(body && body.action); }, CABLE);
  page.ui.screen = 'disk';
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.deepEqual([...page.order()], ['welcome', 'disk', 'review', 'erase']);
  assert.deepEqual(actions.filter(Boolean), []);
  assert.equal(page.networkSummary(page.choices()), 'Network cable');
});

test('without a radio nothing is asked either', async () => {
  const page = kiosk(() => {});
  page.ui.server.wifi = false;
  page.ui.screen = 'disk';
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.networkSummary(page.choices()), 'Network cable (not plugged in yet)');
});

test('without a cable the Wi-Fi page follows the drive, and a join goes on', async () => {
  const joined = [];
  const page = kiosk((path, body) => {
    if (path !== '/api/wifi') return {};
    if (body.action === 'join') joined.push(body.credentials.ssid);
    return body.action === 'scan' ? networks : {};
  });
  page.password.value = '';
  page.ui.screen = 'disk';
  await page.next();
  await settle();
  assert.equal(page.ui.screen, 'wifi');
  assert.equal(page.wifi.ssid, 'First');
  assert.deepEqual([...page.order()], ['welcome', 'disk', 'wifi', 'review', 'erase']);
  page.password.value = 'fixture-only';
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.deepEqual(joined, ['First']);
  assert.equal(page.password.value, '');
  assert.equal(page.choices().wifi_ssid, 'First');
  assert.equal(page.choices().wifi_security, 'WPA2');
  // Back shows the joined network; Continue keeps it without joining again.
  page.back();
  assert.equal(page.ui.screen, 'wifi');
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.deepEqual(joined, ['First']);
});

test('Continue without Wi-Fi puts the ports back and goes on', async () => {
  const actions = [];
  const page = kiosk((path, body) => { if (path === '/api/wifi') actions.push(body.action); return {}; });
  page.ui.screen = 'wifi';
  page.ui.wifiStep = true;
  await page.withoutWiFi();
  assert.deepEqual(actions, ['ethernet']);
  assert.equal(page.ui.screen, 'review');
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
    page.openOption('software');
    const pending = page.next();
    if (change === 'channel') page.ui.choices.channel = 'beta';
    else page.back();
    delayed.resolve({});
    await pending;
    assert.equal(page.ui.screen, change === 'channel' ? 'software' : 'options');
    assert.equal(page.ui.busy, false);
  }
});

const REFUSED = { state: 'refused', text: 'This ISO is newer.', channel: 'beta' };

test('a refused release turns Install off, and the offered channel turns it on', async () => {
  const asked = [];
  const page = kiosk((path, body) => {
    if (path === '/api/release') asked.push(body.channel);
    return path === '/api/release' && body.channel === 'stable' ? REFUSED : {};
  }, CABLE);
  page.ui.screen = 'disk';
  await page.next();
  await settle();
  assert.equal(page.ui.release.text, 'This ISO is newer.');
  await page.next();
  assert.equal(page.ui.screen, 'review');
  page.useOffered();
  assert.equal(page.choices().channel, 'beta');
  await settle();
  assert.deepEqual(asked, ['stable', 'beta']);
  await page.next();
  assert.equal(page.ui.screen, 'erase');
});

test('without an answer Install goes on, and a late refusal leaves the erase page', async () => {
  const delayed = Promise.withResolvers();
  const page = kiosk((path) => (path === '/api/release' ? delayed.promise : {}), CABLE);
  page.ui.screen = 'disk';
  await page.next();
  await page.next();
  assert.equal(page.ui.screen, 'erase');
  delayed.resolve(REFUSED);
  await settle();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.ui.release.state, 'refused');
});

test('an installation the server refuses for its release returns to the review', async () => {
  const page = kiosk((path) => {
    if (path === '/api/release') return new Promise(() => {});
    return path === '/api/install' ? { error: REFUSED.text, release: REFUSED } : {};
  }, CABLE);
  page.openReview();
  await page.next();
  await page.next();
  assert.equal(page.ui.screen, 'review');
  assert.equal(page.ui.release.channel, 'beta');
  assert.equal(page.ui.busy, false);
});

test('the answer for an earlier channel is dropped, and one question is asked at a time', async () => {
  const delayed = Promise.withResolvers();
  const asked = [];
  const page = kiosk((path, body) => {
    if (path !== '/api/release') return {};
    asked.push(body.channel);
    return body.channel === 'stable' ? delayed.promise : {};
  }, CABLE);
  page.openReview();
  page.openOptions();
  page.back();
  assert.deepEqual(asked, ['stable']);
  page.openOptions();
  page.openOption('software');
  page.ui.choices.channel = 'beta';
  await page.next();
  assert.equal(page.ui.screen, 'options');
  assert.deepEqual(asked, ['stable', 'beta']);
  delayed.resolve(REFUSED);
  await settle();
  assert.equal(page.ui.release.state, '');
});

test('a refusal that is known is shown at once when its channel is chosen again', async () => {
  let answer = REFUSED;
  const page = kiosk((path) => (path === '/api/release' ? answer : {}), CABLE);
  page.openReview();
  await settle();
  answer = {};
  page.useOffered();
  await settle();
  assert.equal(page.ui.release.state, '');
  answer = new Promise(() => {});
  page.ui.choices.channel = 'stable';
  page.openReview();
  assert.equal(page.ui.release.state, 'refused');
});

test('each page of the advanced options is kept by Save and dropped by Back', async () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample';
  const changes = {
    software: [(ui) => { ui.customSource = true; ui.choices.repository = 'https://forge.example/owner/YouEye'; ui.choices.channel = 'dev'; }, 'Dev · Repository URL'],
    ssh: [(ui) => { ui.sshPaste = true; ui.choices.ssh_key = key; }, `Public key ${key.slice(0, 32)}…`],
    console: [(ui) => { ui.rootPassword = true; ui.passwordSSH = true; }, 'Set, also for SSH on the local network'],
    network: [(ui) => Object.assign(ui.draft, { network: 'static', address: '192.0.2.10/24', gateway: '192.0.2.1', dns: '192.0.2.53', adapter_mac: CABLE[0].mac }), 'Fixed address 192.0.2.10/24'],
  };
  for (const [screen, [change, value]] of Object.entries(changes)) {
    const page = kiosk((path, body) => (path === '/api/console'
      ? { console: { summary: body.root_password ? 'Set, also for SSH on the local network' : 'Not set', root_password: body.root_password } } : {}), CABLE);
    page.ui.rootPasswordSummary = 'Not set';
    page.openReview();
    page.openOptions();
    const before = JSON.stringify([page.choices(), page.optionValue(screen), page.ui.rootPassword]);
    page.openOption(screen);
    assert.equal(page.ui.screen, screen);
    assert.ok(page.choosing());
    change(page.ui);
    page.back();
    assert.equal(page.ui.screen, 'options');
    assert.equal(JSON.stringify([page.choices(), page.optionValue(screen), page.ui.rootPassword]), before);
    page.openOption(screen);
    change(page.ui);
    await page.next();
    assert.equal(page.ui.screen, 'options', page.ui.error);
    assert.equal(page.optionValue(screen), value);
    assert.notEqual(JSON.stringify([page.choices(), page.optionValue(screen), page.ui.rootPassword]), before);
    page.back();
    assert.equal(page.ui.screen, 'review');
  }
});

test('Wi-Fi from the network page returns to the options, and a cable leaves it again', async () => {
  const actions = [];
  const page = kiosk((path, body) => {
    if (path === '/api/wifi') actions.push(body.action);
    return body && body.action === 'scan' ? networks : {};
  }, CABLE);
  page.password.value = '';
  page.openOption('network');
  page.ui.draft.network = 'wifi';
  await page.next();
  await settle();
  assert.equal(page.ui.screen, 'wifi');
  page.back();
  assert.equal(page.ui.screen, 'network');
  assert.equal(page.ui.draft.network, 'wifi');
  await page.next();
  await settle();
  page.password.value = 'fixture-only';
  await page.next();
  assert.equal(page.ui.screen, 'options');
  assert.equal(page.networkSummary(page.choices()), 'Wi-Fi (First)');
  page.openOption('network');
  page.ui.draft.network = 'dhcp';
  await page.next();
  assert.equal(page.ui.screen, 'options');
  assert.equal(page.wifi.joined, null);
  assert.equal(page.choices().network, 'dhcp');
  assert.deepEqual(actions, ['scan', 'scan', 'join', 'ethernet']);
});

test('the networks refresh by themselves, under the same choice', async () => {
  let air = { state: 'no-networks', text: 'None yet.', networks: [] };
  const chosen = [];
  const page = kiosk((path, body) => {
    if (body && body.action === 'scan') chosen.push(body.chosen);
    return body && body.action === 'scan' ? air : {};
  });
  page.password.value = '';
  page.openWiFi('disk');
  await settle();
  assert.equal(page.wifi.text, 'None yet.');
  assert.equal(page.wifi.ssid, '');
  assert.deepEqual(page.waiting(), [10000]);
  air = networks;
  await page.runTimers();
  assert.equal(page.wifi.ssid, 'First');
  page.chooseNetwork(networks.networks[1], false);
  air = { ...networks, networks: [{ ssid: 'New', security: 'WPA2', signal: -20 }, ...networks.networks] };
  await page.runTimers();
  assert.equal(page.wifi.ssid, 'Second');
  assert.equal(page.wifi.networks.length, 3);
  // A look that began before this choice drops it: the row stays with its signal, and what the look found is still said.
  air = { state: 'scan-failed', text: 'Did not work.', networks: [networks.networks[0]] };
  await page.runTimers();
  assert.equal(page.wifi.networks.map((network) => network.ssid).join(), 'First,Second');
  assert.equal(page.wifi.text, 'Did not work.');
  assert.deepEqual(page.waiting(), [10000]);
  await page.runTimers();
  assert.deepEqual(chosen.map((network) => network && [network.ssid, network.signal]), [undefined, undefined, ['Second', -70], ['Second', -70], ['Second', -70]]);
  // A hidden name is never replaced by a network.
  page.chooseNetwork(null, true);
  air = networks;
  await page.runTimers();
  assert.equal(page.wifi.hidden, true);
  assert.equal(page.wifi.ssid, '');
});

test('the networks refresh again after a Wi-Fi could not be left', async () => {
  for (const leave of ['withoutWiFi', 'anotherWiFi']) {
    let looks = 0;
    const page = kiosk((path, body) => {
      if (body && body.action === 'ethernet') return { error: 'The ports did not come back.' };
      if (body && body.action === 'scan') looks += 1;
      return networks;
    });
    page.password.value = '';
    page.wifi.joined = { ssid: 'First', security: 'WPA2' };
    page.ui.choices.network = 'wifi';
    page.openWiFi('disk');
    await settle();
    assert.equal(looks, 0);
    await page[leave]();
    await settle();
    assert.equal(page.ui.screen, 'wifi');
    assert.equal(page.ui.error, 'The ports did not come back.');
    assert.equal(looks, 1);
    assert.deepEqual(page.waiting(), [10000]);
  }
});

test('Back waits while Save leaves the Wi-Fi, so no other page is disturbed', async () => {
  const reset = Promise.withResolvers();
  const page = kiosk((path, body) => (body && body.action === 'ethernet' ? reset.promise : {}), CABLE);
  page.wifi.joined = { ssid: 'First', security: 'WPA2' };
  page.ui.choices.network = 'wifi';
  page.openOptions();
  page.openOption('network');
  page.ui.draft.network = 'dhcp';
  const saved = page.next();
  await settle();
  assert.equal(page.wifi.phase, 'resetting');
  page.back();
  assert.equal(page.ui.screen, 'network');
  reset.resolve({});
  await saved;
  assert.equal(page.ui.screen, 'options');
  assert.equal(page.choices().network, 'dhcp');
});

test('pages without the network leave a fixed address to the review', async () => {
  const checked = [];
  const page = kiosk((path, body) => { if (path === '/api/check') checked.push([page.ui.screen, body.network, body.address]); }, CABLE);
  Object.assign(page.ui.choices, { network: 'static', address: '192.0.2.10/24', gateway: '192.0.2.1', dns: '192.0.2.53' });
  page.ui.screen = 'disk';
  await page.next();
  assert.equal(page.ui.screen, 'review');
  await page.next();
  assert.deepEqual(checked, [['disk', 'dhcp', ''], ['review', 'static', '192.0.2.10/24']]);
});

test('no look while a password is typed, during a join, or after the page', async () => {
  let looks = 0;
  const join = Promise.withResolvers();
  const page = kiosk((path, body) => {
    if (body && body.action === 'scan') looks += 1;
    if (body && body.action === 'join') return join.promise;
    return body && body.action === 'scan' ? networks : {};
  });
  page.password.value = '';
  page.openWiFi('disk');
  await settle();
  assert.equal(looks, 1);
  page.document.activeElement = page.password;
  for (let round = 0; round < 10; round += 1) {
    page.password.value += 'x';
    if (round === 5) page.document.activeElement = null;
    await page.runTimers();
    assert.deepEqual(page.waiting(), [1000]);
  }
  assert.equal(looks, 1);
  assert.equal(page.password.value, 'xxxxxxxxxx');
  const pending = page.next();
  assert.equal(page.password.value, '');
  await page.runTimers();
  assert.equal(looks, 1);
  join.resolve({ error: 'Check the password.' });
  await pending;
  assert.equal(page.ui.error, 'Check the password.');
  await page.runTimers();
  assert.equal(looks, 2);
  page.back();
  assert.equal(page.ui.screen, 'disk');
  assert.deepEqual(page.waiting(), []);
});

test('Wi-Fi opened with a cable in takes the keys, and the ports are still watched', async () => {
  let asked = 0;
  const page = kiosk((path) => { if (path === '/api/network') asked += 1; return { adapters: CABLE }; }, CABLE);
  page.ui.screen = 'wifi';
  page.ui.wifiFrom = 'network';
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
