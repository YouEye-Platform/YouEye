import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { PasswordSignInUnavailable } from '../src/components/auth/password-sign-in-unavailable';
import {
  getAuthModeForRequest, isLocalSetupHost, isPasswordSignInHost, isPasswordSignInRequest, passwordSignInRefusal,
  passwordSignInRefused, secureCookieFor,
} from '../src/lib/auth/mode';
import { PEER_HEADER, PEER_HEADER_FLAG } from '../src/lib/auth/peer';
import { isMdnsSetupName, isReservedSetupDomain } from '../src/lib/auth/setup-names';

test('local setup hosts: IPv4 literals and exactly the Avahi names youeye(-N).local, any port but 3000', () => {
  const table: Array<[string, boolean]> = [
    ['192.168.1.50', true],
    ['192.168.1.50:443', true],
    ['192.168.1.50:80', true],
    ['10.0.0.2:8443', true],
    ['youeye.local', true],
    ['YouEye.local', true],
    ['youeye-2.local', true],
    ['youeye-2.local:80', true],
    ['YOUEYE-12.LOCAL', true],
    ['youeye-1234.local', true],
    ['youeye-12345.local', false],
    ['youeye-.local', false],
    ['foo.local', false],
    ['mybox.local', false],
    ['youeyes.local', false],
    ['my-youeye.local', false],
    ['192.168.1.50:3000', false],
    ['youeye.local:3000', false],
    ['a.b.local', false],
    ['.local', false],
    ['-bad.local', false],
    ['youeye.local.', false],
    ['localhost', false],
    ['localhost:3000', false],
    ['sandy-spring.ui.bingo', false],
    ['id.sandy-spring.ui.bingo', false],
    ['example.com:443', false],
    ['192.168.1.50.nip.io', false],
    ['192.168.1', false],
    ['[fe80::1]', false],
    ['192.168.1.50, evil.example', false],
    ['', false],
  ];
  for (const [host, expected] of table) assert.equal(isLocalSetupHost(host), expected, host);
});

test('password sign-in stays on the setup surface and loopback recovery', () => {
  assert.equal(isPasswordSignInHost('youeye.local'), true);
  assert.equal(isPasswordSignInHost('localhost:3000'), true);
  assert.equal(isPasswordSignInHost('127.0.0.1:3000'), true);
  assert.equal(isPasswordSignInHost('control.sandy-spring.ui.bingo'), false);
});

test('a loopback Host signs in with a password only over loopback', () => {
  const saved = { flag: process.env[PEER_HEADER_FLAG], env: process.env.NODE_ENV };
  const ask = (host: string, peer?: string) =>
    isPasswordSignInRequest(new Headers({ host, ...(peer === undefined ? {} : { [PEER_HEADER]: peer }) }));
  try {
    process.env[PEER_HEADER_FLAG] = '1';
    // The raw-port recovery path: curl inside youeye-control, Spine's port3000 device (host loopback).
    assert.equal(ask('127.0.0.1:3000', '127.0.0.1'), true);
    assert.equal(ask('localhost:3000', '::1'), true);
    assert.equal(ask('localhost', '::ffff:127.0.0.1'), true);
    assert.equal(ask('[::1]:3000', '::1'), true);
    // The same Host through Caddy (its address on incusbr0), from an app straight to :3000, or with no peer.
    assert.equal(ask('localhost', '10.23.221.13'), false);
    assert.equal(ask('localhost:3000', '10.76.0.5'), false);
    assert.equal(ask('127.0.0.1:3000', '10.76.0.5'), false);
    assert.equal(ask('[::1]', '10.23.221.13'), false);
    assert.equal(ask('LOCALHOST:443', '192.168.10.50'), false);
    assert.equal(ask('localhost'), false);
    assert.equal(ask('localhost', ''), false);
    // The setup surface keeps its password sign-in whoever the peer is (the proxy keeps it to onboarding).
    assert.equal(ask('192.168.1.50', '10.23.221.13'), true);
    assert.equal(ask('youeye.local', '10.23.221.13'), true);
    // Named hosts never.
    assert.equal(ask('control.sandy-spring.ui.bingo', '127.0.0.1'), false);
    // Without the launcher a production server has no peer to trust; `next dev` does.
    delete process.env[PEER_HEADER_FLAG];
    (process.env as Record<string, string>).NODE_ENV = 'production';
    assert.equal(ask('localhost:3000', '127.0.0.1'), false);
    (process.env as Record<string, string>).NODE_ENV = 'development';
    assert.equal(ask('localhost:3000'), true);
  } finally {
    if (saved.flag === undefined) delete process.env[PEER_HEADER_FLAG]; else process.env[PEER_HEADER_FLAG] = saved.flag;
    if (saved.env === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else (process.env as Record<string, string>).NODE_ENV = saved.env;
  }
});

test('the proxy refuses password sign-in for a loopback Host that came through Caddy', async () => {
  const saved = process.env[PEER_HEADER_FLAG];
  process.env[PEER_HEADER_FLAG] = '1';
  try {
    const { NextRequest } = await import('next/server');
    const { proxy } = await import('../src/proxy.ts?loopback-sign-in');
    const login = (peer: string) => proxy(new NextRequest('https://localhost/api/auth/login', {
      method: 'POST', headers: { host: 'localhost', [PEER_HEADER]: peer, 'content-type': 'application/json' }, body: '{}',
    }));
    const viaCaddy = await login('10.23.221.13');
    assert.equal(viaCaddy.status, 403);
    const local = await login('127.0.0.1');
    assert.notEqual(local.status, 403);
    assert.equal(local.headers.get('x-middleware-next'), '1');
  } finally {
    if (saved === undefined) delete process.env[PEER_HEADER_FLAG]; else process.env[PEER_HEADER_FLAG] = saved;
  }
});

test('the sign-in mode follows the request, not the Host alone; a loopback Host through Caddy gets no refused form', async () => {
  const env = process.env as Record<string, string | undefined>;
  const saved = { flag: env[PEER_HEADER_FLAG], url: env.IDENTITY_URL, secret: env.IDENTITY_CLIENT_SECRET };
  const headers = (host: string, peer: string) => new Headers({ host, [PEER_HEADER]: peer });
  env[PEER_HEADER_FLAG] = '1';
  try {
    // YouEye ID set up (after setup).
    env.IDENTITY_URL = 'https://id.box.example.test';
    env.IDENTITY_CLIENT_SECRET = 'test-secret';
    assert.equal(getAuthModeForRequest(headers('localhost:3000', '127.0.0.1')), 'pam', 'raw-port recovery inside the box');
    assert.equal(getAuthModeForRequest(headers('localhost', '10.23.221.13')), 'sso', 'a loopback Host through Caddy: YouEye ID');
    assert.equal(getAuthModeForRequest(headers('localhost:8443', '10.23.221.13')), 'sso', 'an SSH tunnel to :443');
    assert.equal(getAuthModeForRequest(headers('control.box.example.test', '10.23.221.13')), 'sso');
    assert.equal(getAuthModeForRequest(headers('192.168.1.50', '10.23.221.13')), 'pam', 'the setup surface');
    for (const [host, peer] of [['localhost:3000', '127.0.0.1'], ['localhost', '10.23.221.13'], ['control.box.example.test', '10.23.221.13'], ['192.168.1.50', '10.23.221.13']]) {
      assert.equal(passwordSignInRefused(headers(host, peer)), false, `${host} from ${peer}: no refused form once YouEye ID is set up`);
    }
    // The proxy sends a signed-out page request with a loopback Host through Caddy to YouEye ID, not to a refused form.
    const { NextRequest } = await import('next/server');
    const { proxy } = await import('../src/proxy.ts?loopback-mode');
    const page = await proxy(new NextRequest('https://localhost/settings/system', { headers: { host: 'localhost', [PEER_HEADER]: '10.23.221.13' } }));
    assert.match(page.headers.get('location') || '', /\/settings\/api\/auth\/sso\?redirect=/);
    // Before YouEye ID: the password form, which only the setup surface and loopback over loopback may use.
    delete env.IDENTITY_CLIENT_SECRET;
    assert.equal(getAuthModeForRequest(headers('localhost', '10.23.221.13')), 'pam');
    assert.equal(passwordSignInRefused(headers('localhost', '10.23.221.13')), true, 'a loopback Host through Caddy: told where to go');
    assert.equal(passwordSignInRefused(headers('[::1]:8443', '10.23.221.13')), true);
    assert.equal(passwordSignInRefused(headers('control.box.example.test', '10.23.221.13')), true);
    assert.equal(passwordSignInRefused(headers('localhost:3000', '127.0.0.1')), false, 'raw-port recovery keeps its form');
    assert.equal(passwordSignInRefused(headers('youeye.local', '10.23.221.13')), false, 'the setup surface keeps its form');
    // The notice's reason: a loopback Host, or a named one.
    assert.equal(passwordSignInRefusal(headers('localhost', '10.23.221.13')), 'loopback');
    assert.equal(passwordSignInRefusal(headers('[::1]:8443', '10.23.221.13')), 'loopback');
    assert.equal(passwordSignInRefusal(headers('control.box.example.test', '10.23.221.13')), 'named-host');
    assert.equal(passwordSignInRefusal(headers('localhost:3000', '127.0.0.1')), null);
    assert.equal(passwordSignInRefusal(headers('youeye.local', '10.23.221.13')), null);
  } finally {
    for (const [key, value] of [[PEER_HEADER_FLAG, saved.flag], ['IDENTITY_URL', saved.url], ['IDENTITY_CLIENT_SECRET', saved.secret]] as const) {
      if (value === undefined) delete env[key]; else env[key] = value;
    }
  }
});

test('both sign-in pages show where to sign in instead of a password form the proxy refuses', () => {
  const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
  for (const path of ['src/app/login/page.tsx', 'src/app/settings/login/page.tsx']) {
    const page = readFileSync(join(root, path), 'utf8');
    assert.match(page, /getAuthModeForRequest\(headerStore\) === 'sso'/, path);
    const refused = page.indexOf('if (refusal) return <PasswordSignInUnavailable reason={refusal} />;');
    assert.ok(page.includes('const refusal = passwordSignInRefusal(headerStore);'), path);
    assert.ok(refused > 0 && refused < page.indexOf('<LoginForm'), `${path}: the notice before the form`);
    assert.doesNotMatch(page, /getAuthModeForHost/, path);
  }
});

// The notice names localhost only for a loopback Host; a named Host (control.<domain>) before YouEye ID is set
// up hears that it waits for YouEye ID. In every catalogue.
for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
  test(`the sign-in notice fits its reason (${locale})`, () => {
    const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
    const messages = JSON.parse(readFileSync(join(root, `messages/${locale}.json`), 'utf8'));
    const render = (reason: 'loopback' | 'named-host') => renderToStaticMarkup(createElement(NextIntlClientProvider, {
      locale, messages, timeZone: 'UTC',
    }, createElement(PasswordSignInUnavailable, { reason })));
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/'/g, '&#x27;').replace(/</g, '&lt;');
    const { unavailableHere, unavailableBeforeYouEyeId, unavailableTitle } = messages.login;
    const loopback = render('loopback');
    const named = render('named-host');
    assert.ok(loopback.includes(escape(unavailableTitle)) && named.includes(escape(unavailableTitle)));
    assert.ok(loopback.includes(escape(unavailableHere)), loopback);
    assert.ok(named.includes(escape(unavailableBeforeYouEyeId)), named);
    assert.ok(!named.includes('localhost'), `${locale}: the named-Host notice names no localhost`);
    assert.ok(loopback.includes('localhost') && named.includes('youeye.local') && named.includes('YouEye ID'));
    assert.doesNotMatch(loopback + named, /MISSING_MESSAGE|login\./);
  });
}

function request(host: string, proto?: string, url = `https://${host}/`) {
  const headers = new Headers({ host });
  if (proto) headers.set('x-forwarded-proto', proto);
  return { headers, url };
}

test('cookie Secure follows the scheme on setup hosts and is always on for named hosts', () => {
  const previous = process.env.SECURE_COOKIES;
  process.env.SECURE_COOKIES = 'true';
  try {
    assert.equal(secureCookieFor(request('youeye.local', 'http')), false);
    assert.equal(secureCookieFor(request('192.168.1.50', 'http')), false);
    assert.equal(secureCookieFor(request('youeye.local', 'https')), true);
    assert.equal(secureCookieFor(request('192.168.1.50', 'https')), true);
    assert.equal(secureCookieFor(request('youeye.local')), true, 'no proxy header: the request URL is https');
    // Named hosts keep Secure even if a header claims HTTP.
    assert.equal(secureCookieFor(request('sandy-spring.ui.bingo', 'http')), true);
    assert.equal(secureCookieFor(request('id.sandy-spring.ui.bingo', 'http', 'http://id.sandy-spring.ui.bingo/')), true);
    // Raw port 3000 is not the setup surface; loopback recovery follows its own scheme.
    assert.equal(secureCookieFor(request('192.168.1.50:3000', 'http')), true);
    assert.equal(secureCookieFor(request('localhost:3000', undefined, 'http://localhost:3000/')), false);
    assert.equal(secureCookieFor(null), true);
    process.env.SECURE_COOKIES = 'false';
    assert.equal(secureCookieFor(request('sandy-spring.ui.bingo', 'https')), false);
  } finally {
    if (previous === undefined) delete process.env.SECURE_COOKIES;
    else process.env.SECURE_COOKIES = previous;
  }
});

test('the configured platform domain is never a setup host, even when it is youeye.local', () => {
  const previous = { control: process.env.CONTROL_EXTERNAL_URL, identity: process.env.IDENTITY_URL, ui: process.env.UI_EXTERNAL_URL };
  try {
    delete process.env.UI_EXTERNAL_URL;
    delete process.env.IDENTITY_URL;
    process.env.CONTROL_EXTERNAL_URL = 'https://control.youeye.local';
    assert.equal(isLocalSetupHost('youeye.local'), false);
    assert.equal(isLocalSetupHost('youeye.local:80'), false);
    assert.equal(isLocalSetupHost('youeye-2.local'), true, 'another box name is still the setup surface');
    assert.equal(isLocalSetupHost('192.168.1.50'), true);
    delete process.env.CONTROL_EXTERNAL_URL;
    process.env.IDENTITY_URL = 'https://id.youeye-2.local';
    assert.equal(isLocalSetupHost('youeye-2.local'), false);
    assert.equal(isLocalSetupHost('youeye.local'), true);
  } finally {
    for (const [key, value] of [['CONTROL_EXTERNAL_URL', previous.control], ['IDENTITY_URL', previous.identity], ['UI_EXTERNAL_URL', previous.ui]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('youeye.local and youeye-N.local are refused as a platform domain', () => {
  for (const domain of ['youeye.local', 'YouEye.local', 'youeye.local.', ' youeye-3.local ', 'youeye-9999.local']) {
    assert.equal(isReservedSetupDomain(domain), true, domain);
  }
  for (const domain of ['youeye.home', 'mybox.local', 'box.youeye.local', 'youeye-12345.local', 'youeye.lan']) {
    assert.equal(isReservedSetupDomain(domain), false, domain);
  }
  assert.equal(isMdnsSetupName('youeye.local.'), false, 'a Host never carries the trailing dot');
});

test('setup never defaults to, or accepts, youeye.local as the platform domain', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const page = read('src/app/setup/page.tsx');
  assert.match(page, /useState\('\.home'\)/);
  assert.doesNotMatch(page, /useState\('\.local'\)/);
  const address = read('src/components/setup/SetupServerName.tsx');
  assert.match(address, /const reservedDomain = tlsChoice === 'byo-provider' \? isReservedSetupDomain\(providerDomain\) : isReservedSetupDomain\(ownDomain\)/);
  assert.match(address, /\(tlsChoice === 'youeye-names' \|\| !reservedDomain\)/);
  for (const file of ['src/app/api/setup/run/route.ts', 'src/app/api/setup/reconfigure/route.ts', 'src/app/api/domain/route.ts', 'src/lib/settings/service.ts']) {
    assert.match(read(file), /isReservedSetupDomain\(/, file);
  }
});
