import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appConnect, connectPageUrl, dashboardAddress, opensConnectPage, safeHttpsLink } from '../src/lib/apps/connect';

// Apps with no page for people (a voice server, a smart-home broker, a game server) open a "How to connect" page on
// the dashboard: the addresses people type into their program, and where the sign-in comes from.

const uiRoot = process.env.UI_ROOT || join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(uiRoot, path), 'utf8');

const voice = {
  noWebAddress: true,
  howToConnect: 'Install a voice client and add a server.',
  connect: {
    boxAddress: '192.0.2.10',
    hostname: 'voice.example.test',
    ports: [
      { name: 'voice', protocol: 'both', port: 64738, description: 'Voice chat' },
      { name: 'admin', protocol: 'tcp', port: 6502 },
    ],
  },
};

test('the connect data: open ports by number, the box address, the name and the app\'s own words', () => {
  assert.deepEqual(appConnect(voice), {
    noWebPage: true,
    webAddress: null,
    hostname: 'voice.example.test',
    boxAddress: '192.0.2.10',
    ports: [
      { name: 'admin', protocol: 'tcp', port: 6502 },
      { name: 'voice', protocol: 'both', port: 64738, description: 'Voice chat' },
    ],
    howToConnect: 'Install a voice client and add a server.',
    remoteAccess: null,
  });
  assert.equal(opensConnectPage(voice), true);
});

test('an app whose address answers but has no page shows its https address; a web app with ports keeps its page', () => {
  const sync = { webPage: false, connect: { boxAddress: '192.0.2.10', hostname: 'sync.example.test', ports: [] } };
  assert.equal(appConnect(sync)?.webAddress, 'https://sync.example.test');
  assert.equal(opensConnectPage(sync), true);
  const broker = { connect: { boxAddress: '192.0.2.10', hostname: 'z2m.example.test', ports: [{ name: 'mqtt', protocol: 'tcp', port: 1883 }] } };
  assert.equal(appConnect(broker)?.noWebPage, false);
  assert.equal(opensConnectPage(broker), false);
  assert.equal(appConnect({ name: 'Notes' }), null);
  assert.equal(appConnect(null), null);
});

test('bad connect data is dropped, never shown: protocols, port numbers, names and addresses', () => {
  const parsed = appConnect({
    noWebAddress: true,
    connect: {
      boxAddress: '192.0.2.10; rm -rf',
      hostname: 'not a name',
      ports: [
        { name: 'ok', protocol: 'udp', port: 27015 },
        { name: 'bad-protocol', protocol: 'sctp', port: 1 },
        { name: 'bad-port', protocol: 'tcp', port: 70000 },
        { name: 'float', protocol: 'tcp', port: 1.5 },
        { protocol: 'tcp', port: 2000 },
        'junk',
      ],
    },
  });
  assert.deepEqual(parsed?.ports, [{ name: 'ok', protocol: 'udp', port: 27015 }]);
  assert.equal(parsed?.boxAddress, null);
  assert.equal(parsed?.hostname, null);
  // No web address and no ports open yet: the page still opens and says so.
  assert.deepEqual(appConnect({ noWebAddress: true })?.ports, []);
});

test('the page address is on the dashboard and escapes the app id', () => {
  assert.equal(connectPageUrl('mumble'), '/connect/mumble');
  assert.equal(connectPageUrl('a b', 'https://example.test'), 'https://example.test/connect/a%20b');
});

test('every app list opens the connect page for such an app: drawer, app header and settings bridge', () => {
  // The drawer and the bridge's two app lists answer through one mapping.
  const mapping = read('src/lib/apps/drawer-json.ts');
  assert.match(mapping, /if \(opensConnectPage\(app\.manifest\)\) return connectPageUrl\(app\.id,/);
  assert.match(mapping, /connect: appConnect\(app\.manifest\),/);
  assert.match(read('src/app/api/v1/apps/drawer/route.ts'), /drawerJson\(data,/);
  assert.match(read('src/app/api/v1/header/config/route.ts'), /if \(opensConnectPage\(a\.manifest\)\) \{\n\s+url = connectPageUrl\(a\.id, `https:\/\/\$\{baseDomain\}`\);/);
  const bridge = read('src/app/api/ui-bridge/settings/[...path]/route.ts');
  assert.match(bridge, /apps: appsData\.apps\.map\(\(a\) => drawerAppJson\(a, \{ host, proto \}\)\)/);
  assert.match(bridge, /drawerJson\(data, \{ host: getPublicHost\(request\), proto: getPublicProto\(request\) \}\)/);
});

test('the page: only for apps the person may use, sign-in details for admins, ask for everyone else', () => {
  const page = read('src/app/connect/[appId]/page.tsx');
  assert.match(page, /if \(!session\) redirect\("\/login"\);/);
  assert.match(page, /const app = data\.apps\.find\(\(candidate\) => candidate\.id === appId\);/);
  assert.match(page, /if \(!app \|\| !connect\) notFound\(\);/);
  assert.match(page, /href=\{`\/settings\/apps\/\$\{encodeURIComponent\(app\.id\)\}#default-sign-in`\}/);
  assert.match(page, /t\("signInAsk"\)/);
  assert.match(read('src/components/apps/copy-address.tsx'), /navigator\.clipboard\.writeText\(value\)/);
});

test('the page\'s words are in every language', () => {
  const english = Object.keys(JSON.parse(read('messages/en.json')).connect).sort();
  assert.ok(english.length >= 20);
  for (const language of ['de', 'es', 'fr', 'ru']) {
    assert.deepEqual(Object.keys(JSON.parse(read(`messages/${language}.json`)).connect).sort(), english, language);
  }
});

test('an away-from-home app: its network, whether it is connected, the home-network switch and a safe link to the app', () => {
  const tailscale = {
    noWebAddress: true,
    connect: { boxAddress: '192.0.2.10', hostname: null, ports: [],
      remoteAccess: { network: 'Tailscale', routes: 'advertised', connected: false, homeNetwork: true, getApp: 'https://tailscale.com/download' } },
  };
  assert.deepEqual(appConnect(tailscale)?.remoteAccess, {
    network: 'Tailscale', connected: false, homeNetwork: true, getApp: 'https://tailscale.com/download',
  });
  assert.equal(opensConnectPage(tailscale), true);
  // Not read yet, an unsafe link, no network name.
  const odd = { noWebAddress: true, connect: { ports: [], remoteAccess: { network: 'NetBird', connected: 'yes', getApp: 'javascript:alert(1)' } } };
  assert.deepEqual(appConnect(odd)?.remoteAccess, { network: 'NetBird', connected: null, homeNetwork: false, getApp: null });
  assert.equal(appConnect({ noWebAddress: true, connect: { ports: [], remoteAccess: { network: '' } } })?.remoteAccess, null);
  assert.equal(safeHttpsLink('https://user:pw@example.test/'), null);
  assert.equal(safeHttpsLink('http://example.test/'), null);
});

test('the dashboard address people open away from home comes from the request, checked', () => {
  assert.equal(dashboardAddress('home.example.test'), 'https://home.example.test');
  assert.equal(dashboardAddress('Home.Example.Test:443'), 'https://home.example.test');
  assert.equal(dashboardAddress('home.example.test:8443, other.test'), 'https://home.example.test:8443');
  assert.equal(dashboardAddress('192.0.2.10'), 'https://192.0.2.10');
  assert.equal(dashboardAddress('evil.test/<script>'), null);
  assert.equal(dashboardAddress(null), null);
});

test('the connect page shows the away-from-home steps for such an app, and asks people without the right to set it up', () => {
  const page = read('src/app/connect/[appId]/page.tsx');
  assert.match(page, /connect\.remoteAccess \? \(\s*<AwayFromHome/);
  assert.match(page, /t\("away\.ask"/);
  assert.match(page, /#away-from-home/);
});

test('All apps names its connection instructions for an app without a web page', () => {
  const launcher = read('src/components/layout/launcher.tsx');
  assert.match(launcher, /const instructions = app\.connect\?\.noWebPage;/);
  assert.match(launcher, /instructions \? connectText\("pageTitle", \{ app: app\.name \}\) : t\("menu\.open"\)/);
});
