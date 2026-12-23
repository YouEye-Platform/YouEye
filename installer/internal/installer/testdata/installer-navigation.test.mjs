import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

// Run the kiosk navigation functions with controlled HTTP completions.
// No rendering or disk operations are needed.
const source = readFileSync(new URL('../web/installer.js', import.meta.url), 'utf8');
function kiosk(respond) {
  const context = {
    window: { addEventListener() {} },
    document: { addEventListener() {}, body: { dataset: {} }, getElementById(id) { return id === "wifi-password" ? {value: "fixture-only"} : null; } },
    AbortController, setInterval, clearInterval, setTimeout,
    fetch: async (path, request) => {
      const body = await respond(path, request.body && JSON.parse(request.body));
      return { ok: true, json: async () => body };
    },
  };
  runInNewContext(source.slice(0, source.indexOf('  // A reload (or a restarted kiosk)')) + `
    render = () => {};
    el = (tag, attrs, ...children) => ({ tag, attrs, children });
    textField = (id, label, value, placeholder, edit) => ({ id, edit });
    globalThis.kiosk = { ui, next, back, refresh, wifi, wifiFields, choices };
  })();`, context);
  return context.kiosk;
}

test('Back invalidates an outstanding check, even after switching to Ethernet', async () => {
  const delayed = Promise.withResolvers();
  const page = kiosk(path => path === '/api/check' ? delayed.promise : {});
  page.ui.screen = 'software';
  page.ui.choices.network = 'wifi';
  const pending = page.next();
  page.back();
  delayed.resolve({});
  await pending;
  assert.equal(page.ui.screen, 'network');
  assert.equal(page.ui.choices.network, 'dhcp');
});

test('a delayed release result cannot approve another channel', async () => {
  const delayed = Promise.withResolvers();
  const checking = Promise.withResolvers();
  const page = kiosk((path, body) => {
    if (body.action === 'check') {
      checking.resolve();
      return delayed.promise;
    }
    return {};
  });
  page.ui.screen = 'software';
  page.ui.choices.network = 'wifi';
  const pending = page.next();
  await checking.promise;
  page.ui.choices.channel = 'beta';
  delayed.resolve({});
  await pending;
  assert.equal(page.ui.screen, 'software');
  assert.equal(page.ui.busy, false);
});

test('reloading a choosing kiosk resets the old Wi-Fi session before offering DHCP', async () => {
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
  const page = kiosk(path => {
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

for (const variant of ['visible', 'hidden', 'security', 'rescan']) {
  test('a delayed network check cannot advance after a ' + variant + ' edit', async () => {
    const delayed = Promise.withResolvers();
    const checking = Promise.withResolvers();
    const joined = [];
    const page = kiosk((path, body) => {
      if (path === '/api/check') {
        checking.resolve();
        return delayed.promise;
      }
      if (body.action === 'join') joined.push(body.credentials.ssid);
      if (body.action === 'scan') return { state: 'ready', networks: page.wifi.networks };
      return {};
    });
    page.ui.screen = 'network';
    page.ui.choices.network = 'wifi';
    page.wifi.ssid = 'First';
    page.wifi.security = variant === 'hidden' ? '' : 'WPA2';
    page.wifi.networks = [{ssid: 'First', security: 'WPA2'}, {ssid: 'Second', security: 'WPA3'}, {ssid: 'First', security: 'WPA3'}];
    const [actions, fields] = page.wifiFields();
    const pending = page.next();
    await checking.promise;
    if (variant === 'hidden') fields.children.find(n => n.id === 'wifi-name').edit('Second');
    else if (variant === 'rescan') await actions.children.find(n => n.attrs.text === 'Rescan').attrs.onclick();
    else fields.children.find(n => n.tag === 'select').attrs.onchange({target: {value: variant === 'visible' ? '1' : '2'}});
    delayed.resolve({});
    await pending;
    assert.equal(page.ui.screen, 'network');
    assert.equal(page.ui.busy, false);
    assert.deepEqual(joined, ['First']);
    await page.next();
    assert.equal(page.ui.screen, 'software');
    assert.deepEqual(joined, ['First', variant === 'visible' || variant === 'hidden' ? 'Second' : 'First']);
    assert.equal(page.choices().wifi_ssid, joined[1]);
    assert.equal(page.choices().wifi_security, page.wifi.security);
  });
}
