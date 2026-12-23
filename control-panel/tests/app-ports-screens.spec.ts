/**
 * Host ports on the screens: the install dialog's Ports section (a taken fixed port asks for another number before
 * Install), the app's Ports section, Settings → Network and the routes behind them. The dialog's rules are pure
 * (`port-choices.ts`); the rest is checked in the source, as the other dialog specs do, and the messages in every
 * language.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { holderOf, installPortChoices, installPortProblem, installPortsReady, typedPort } from '../src/lib/market/port-choices';
import type { BoxOpenPorts } from '../src/lib/market/app-ports';
import type { MarketApp } from '../src/lib/market/types';

const root = process.env.CONTROL_PANEL_ROOT || path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

const box: BoxOpenPorts = {
  boxAddress: '192.0.2.10',
  apps: [
    { appId: 'mosquitto', name: 'Mosquitto', hostname: 'mosquitto.example.test', ports: [{ name: 'mqtt', protocol: 'tcp', host: 1883, containerPort: 1883 }] },
    { appId: 'game', name: 'Game', hostname: null, ports: [{ name: 'game', protocol: 'udp', host: 27015, containerPort: 27015 }] },
  ],
};
const app = (ports: NonNullable<MarketApp['ports']>) => ({ id: 'z2m', name: 'Zigbee2MQTT', ports });
const mqtt = { name: 'mqtt', container: 'main', protocol: 'tcp' as const, containerPort: 1883, host: 1883 };

test('a port another app holds is found by number and protocol, never the app itself', () => {
  assert.deepEqual(holderOf(box, 1883, 'tcp'), { appId: 'mosquitto', name: 'Mosquitto' });
  assert.deepEqual(holderOf(box, 1883, 'both'), { appId: 'mosquitto', name: 'Mosquitto' });
  assert.equal(holderOf(box, 1883, 'udp'), null);
  assert.equal(holderOf(box, 1883, 'tcp', 'mosquitto'), null);
  assert.equal(holderOf(null, 1883, 'tcp'), null);
});

test('the dialog: a taken fixed port blocks Install until another free number or closed; a flexible one does not', () => {
  const fixed = app([mqtt]);
  assert.deepEqual(installPortProblem(fixed, mqtt, undefined, box), { kind: 'taken', holder: 'Mosquitto' });
  assert.equal(installPortsReady(fixed, {}, box), false);
  assert.equal(installPortsReady(fixed, { mqtt: '1884' }, box), true);
  assert.equal(installPortsReady(fixed, { mqtt: 'closed' }, box), true);
  assert.deepEqual(installPortProblem(fixed, mqtt, '80', box), { kind: 'invalid' });
  assert.deepEqual(installPortProblem(fixed, mqtt, '5432', box), { kind: 'invalid' });
  assert.deepEqual(installPortProblem(fixed, mqtt, 'abc', box), { kind: 'invalid' });
  assert.deepEqual(installPortProblem(fixed, mqtt, '', box), { kind: 'invalid' });
  assert.deepEqual(installPortProblem(fixed, mqtt, '27015', { ...box, apps: [{ ...box.apps[1], ports: [{ ...box.apps[1].ports[0], protocol: 'both' }] }] }),
    { kind: 'typed-taken', holder: 'Game' });
  assert.equal(installPortsReady(app([{ ...mqtt, flexible: true }]), {}, box), true);
  // Free ports need nothing; an app without ports is always ready.
  assert.equal(installPortsReady(app([{ ...mqtt, host: 2883 }]), {}, box), true);
  assert.equal(installPortsReady({ id: 'x' }, {}, box), true);
});

test('the dialog sends only what differs from the manifest', () => {
  assert.equal(installPortChoices({}), undefined);
  assert.deepEqual(installPortChoices({ mqtt: '1884', ws: 'closed', bad: '80', empty: '' }), { mqtt: 1884, ws: 'closed' });
  assert.equal(typedPort(' 2000 '), 2000);
  assert.equal(typedPort('1023'), null);
  assert.equal(typedPort('1.5'), null);
});

test('the install dialog: a Ports section with the plain line, no access section without a web page, the choices sent', () => {
  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /const boxPorts = useBoxPorts\(appPorts\.length > 0\);/);
  assert.match(dialog, /\(appPorts\.length > 0 && \(boxPorts\.loading \|\| !installPortsReady\(app, portChoices, boxPorts\.box\)\)\) \|\|/);
  assert.match(dialog, /ports: installPortChoices\(portChoices\)/);
  assert.match(dialog, /\{!app\.noWebAddress && <section aria-labelledby="install-access"/);
  assert.match(dialog, /marketStore\("ports\.intro", \{ app: app\.name \}\)/);
  assert.match(dialog, /marketStore\("ports\.noWebPage", \{ app: app\.name \}\)/);
  const screens = read('src/components/market/app-ports.tsx');
  // A taken fixed port names its holder and asks for another number; a flexible one says it moves.
  assert.match(screens, /t\('ports\.taken', \{ port: port\.host, holder: defaultHolder\.name \}\)\} \{t\('ports\.takenChoose'\)\}/);
  assert.match(screens, /t\('ports\.takenMoves'/);
});

test('the app\'s Ports section and Settings → Network', () => {
  const screens = read('src/components/market/app-ports.tsx');
  const apps = read('src/components/settings-shell/apps-client.tsx');
  assert.match(apps, /\{isAdmin && isUserApp && <AppPorts appId=\{appId\} appName=\{title\} again=\{again\("connections"\)\} \/>\}/);
  assert.match(apps, /\{isAdmin && isUserApp && !unifiedApp\?\.noWebAddress && \(\n\s+<AppSection id="access"/);
  assert.match(screens, /\/api\/apps\/\$\{encodeURIComponent\(appId\)\}\/ports/);
  assert.match(screens, /\{ action: 'open', name: port\.name \} : \{ action: 'close', name: port\.name \}/);
  assert.match(screens, /\{ action: 'add', container: draft\.container \|\| containers\[0\], protocol: draft\.protocol,/);
  // The last port of an app with no web page: nobody can connect once it is closed.
  assert.match(screens, /const lastOne = status\.noWebAddress && port\.open && openCount === 1;/);
  assert.match(screens, /t\('ports\.lastOne', \{ app: appName \}\)/);
  assert.match(screens, /if \(payload\.code === 'port-taken' && payload\.holder\) return t\('ports\.taken', \{ port, holder: payload\.holder\.name \}\);/);
  assert.match(read('src/components/settings-shell/network-client.tsx'), /<OpenPorts \/>/);
  assert.match(screens, /href=\{`\/settings\/apps\/\$\{encodeURIComponent\(app\.appId\)\}#ports`\}/);
});

test('the routes: administrators only, same-origin changes, refusals with their status and holder', () => {
  const route = read('src/app/api/apps/[name]/ports/route.ts');
  assert.match(route, /if \(!session\.isAdmin\) return NextResponse\.json\(\{ error: 'Admin access required' \}, \{ status: 403 \}\);/);
  assert.match(route, /export async function PUT[\s\S]*verifyCSRFToken\(request\.headers\.get\('X-CSRF-Token'\) \?\? ''\)[\s\S]*status: 403/);
  assert.match(route, /withUserOperationLockWait\(\(\) => withAppLifecycle\(name, \(\) => changeAppPorts\(name, change\)\)\)/);
  assert.match(route, /\.\.\.\(error\.holder \? \{ holder: error\.holder \} : \{\}\) \}, \{ status: error\.status \}/);
  const list = read('src/app/api/market/ports/route.ts');
  assert.match(list, /if \(!session\.isAdmin\) return NextResponse\.json\(\{ error: 'Admin access required' \}, \{ status: 403 \}\);/);
  // The listing and the URL preview carry the declared ports.
  assert.match(read('src/lib/market/catalog.ts'), /\{ ports: manifest\.containers\.flatMap\(\(container\) =>/);
  assert.match(read('src/app/api/market/add/preview/route.ts'), /ports: declaredPorts\(manifest\)\.map/);
});

test('every language has the ports messages with the same placeholders', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(',');
  const english = JSON.parse(read('messages/en.json')).marketStore.ports as Record<string, string>;
  assert.equal(english.intro, "Devices in your home connect to these ports and sign in with {app}'s own login; YouEye sign-in does not cover them.");
  assert.equal(english.taken, 'Port {port} is used by {holder}.');
  for (const locale of ['de', 'es', 'fr', 'ru']) {
    const messages = JSON.parse(read(`messages/${locale}.json`)).marketStore.ports as Record<string, string>;
    assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort(), locale);
    for (const key of Object.keys(english)) assert.equal(placeholders(messages[key]), placeholders(english[key]), `${locale}.${key}`);
  }
});
