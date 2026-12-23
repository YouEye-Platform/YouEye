/**
 * The home network and USB screens: the install dialog's "Home network and devices" section and the same controls in the app's
 * settings. What the dialog sends is a pure rule (`homeNetworkInstallChoice`); the rest is checked in the source, as
 * the other dialog specs do, and the messages in every language.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { homeNetworkInstallChoice, usbChoices, type HostUsbDevice } from '../src/lib/market/usb-choices';

const root = process.env.CONTROL_PANEL_ROOT || path.resolve(__dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

test('the install dialog sends the switch only when it can be on, and leaves it to the server when the box is unknown', () => {
  const choice = (options: Partial<Parameters<typeof homeNetworkInstallChoice>[0]>) =>
    homeNetworkInstallChoice({ asks: true, refused: false, kind: 'wired', on: true, ...options });
  assert.deepEqual(choice({ asks: false }), {});
  // On by default on a wired box, off when the owner turns it off.
  assert.deepEqual(choice({}), { joinHomeNetwork: true });
  assert.deepEqual(choice({ on: false }), { joinHomeNetwork: false });
  // Never for an app only the YouEye sign-in protects, nor on Wi-Fi or without a cable.
  assert.deepEqual(choice({ refused: true }), { joinHomeNetwork: false });
  assert.deepEqual(choice({ kind: 'wireless' }), { joinHomeNetwork: false });
  assert.deepEqual(choice({ kind: 'none' }), { joinHomeNetwork: false });
  // The box could not be asked: the server's default decides (on, with a note when it is not wired).
  assert.deepEqual(choice({ kind: null }), {});
  assert.deepEqual(choice({ kind: null, on: false }), { joinHomeNetwork: false });
});

test('the USB picker lists the devices the app expects first, and every serial port of a two-port device', () => {
  const devices: HostUsbDevice[] = [
    { id: '1-1', vendorId: '0403', productId: '6015', product: 'Printer bridge', serialPorts: ['usb-Bridge-if00-port0'] },
    { id: '1-2', vendorId: '10c4', productId: 'ea60', manufacturer: 'Example', product: 'Zigbee dongle', serialPorts: ['usb-Zb-if00-port0'] },
    { id: '1-3', vendorId: '1a86', productId: '55d4', product: 'Dual', serialPorts: ['usb-Dual-if00', 'usb-Dual-if02'] },
  ];
  const choices = usbChoices({ kind: 'serial', match: [{ vendorid: '10c4' }] }, devices);
  assert.equal(choices[0].value, 'serial:usb-Zb-if00-port0');
  assert.equal(choices[0].matches, true);
  assert.equal(choices[0].label, 'Example Zigbee dongle (10c4:ea60)');
  assert.deepEqual(choices.filter((choice) => choice.label.startsWith('Dual')).map((choice) => choice.label),
    ['Dual (1a86:55d4), if00', 'Dual (1a86:55d4), if02']);
  assert.ok(choices.slice(1).every((choice) => !choice.matches));
  // No list in the manifest: every device fits.
  assert.ok(usbChoices({ kind: 'raw' }, devices).every((choice) => choice.matches));
});

test('the install dialog shows the section only for apps that ask, and sends both choices', () => {
  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /const wantsDevices = Boolean\(app\.lan\) \|\| usbSlotsOfApp\.length > 0 \|\| Boolean\(app\.gpu\);/);
  assert.match(dialog, /useHostDevices\(Boolean\(app\.lan\) \|\| usbSlotsOfApp\.length > 0\)/);
  assert.match(dialog, /\{\(wantsDevices \|\| app\.lanAccess\) && \(\s*<section aria-labelledby="install-devices"/);
  assert.match(dialog, /\.\.\.homeNetworkFields\(\),/);
  assert.match(dialog, /usb: Object\.fromEntries\(Object\.entries\(usbPicks\)\.filter\(\(\[, value\]\) => value !== NO_DEVICE\)\)/);
  // A USB device can be picked later: the empty choice says so.
  assert.match(dialog, /noneLabel=\{marketStore\('devices\.usbPickLater'\)\}/);
});

test('the install dialog: "Can reach devices on your home network" on for apps that ask, in the advanced options for the others', () => {
  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /useState\(\(\) => Boolean\(app\.lanAccess\)\)/);
  assert.match(dialog, /useState<'all_users' \| 'owner'>\(\(\) => defaultAccessMode\(app, Boolean\(app\.youeyeSignIn\)\)\)/);
  assert.match(dialog, /\{app\.lanAccess && row\('lan-access', marketStore\('devices\.lanAccess'\),\n\s+lanAccessHint\(\{ app: app\.name, asks: true, reason: app\.lanAccess\.reason \}\), lanAccess, setLanAccess\)\}/);
  assert.match(dialog, /\{!app\.lanAccess && row\('lan-access', marketStore\('devices\.lanAccess'\),\n\s+lanAccessHint\(\{ app: app\.name, asks: false \}\), lanAccess, setLanAccess\)\}/);
  assert.match(dialog, /internetChoice && row\('internet', marketStore\('devices\.internet'\)/);
  assert.match(dialog, /allowInternet,\n\s+lanAccess,\n/);
  assert.doesNotMatch(dialog, /LAN Access|m605a35f5d0ad/);
});

test('the app settings: the home network reach switch for every app, "On your home network" for one that joined it', () => {
  const settings = read('src/components/market/app-devices.tsx');
  assert.match(settings, /\/api\/apps\/\$\{encodeURIComponent\(appId\)\}\/network/);
  assert.match(settings, /body: JSON\.stringify\(\{ lanAccess \}\)/);
  assert.match(settings, /\{network\.joined \? t\('devices\.lanAccessOnHome'\) : t\('devices\.lanAccess'\)\}/);
  assert.match(settings, /\{!network\.joined && \(\n\s+<Switch/);
  assert.match(settings, /old: !network\.recorded && network\.lanAccess/);
  // The route: admins, CSRF, the app held while it changes.
  const route = read('src/app/api/apps/[name]/network/route.ts');
  assert.match(route, /if \(!session\.isAdmin\) return NextResponse\.json\(\{ error: 'Admin access required' \}, \{ status: 403 \}\);/);
  assert.match(route, /verifyCSRFToken/);
  assert.match(route, /withUserOperationLockWait\(\(\) => withAppLifecycle\(name, \(\) =>\n\s+changeAppLanAccess\(name/);
});

test('the app settings show the switch with its address, the pickers and a missing device', () => {
  const settings = read('src/components/market/app-devices.tsx');
  const apps = read('src/components/settings-shell/apps-client.tsx');
  assert.match(apps, /\{isAdmin && isUserApp && <AppDevices appId=\{appId\} appName=\{title\} again=\{again\("connections"\)\} off=\{isTurnedOff\(unifiedApp\)\} \/>\}/);
  assert.match(settings, /\/api\/apps\/\$\{encodeURIComponent\(appId\)\}\/devices/);
  assert.match(settings, /change\(\{ joinHomeNetwork: enabled \}\)/);
  assert.match(settings, /change\(\{ usb: \{ \[slot\.name\]: value === NO_DEVICE \? null : value \} \}\)/);
  assert.match(settings, /devices\.lanAddress/);
  assert.match(settings, /devices\.usbMissing/);
  // Joining or leaving restarts the app: the hint says so before the owner flips it.
  assert.match(settings, /devices\.joinHomeRestart/);
  // Locked for a gate-only app, and on a box without a cable unless it is already on (it can still be turned off).
  assert.match(settings, /disabled=\{pending \|\| lan\.refused \|\| \(!lan\.enabled && lan\.homeNetwork\.kind !== 'wired'\)\}/);
});

test('every language has the same messages with the same placeholders', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(',');
  const english = JSON.parse(read('messages/en.json')).marketStore.devices as Record<string, string>;
  assert.equal(english.usbHint, 'Plug in your device; you can pick it later.');
  assert.equal(english.joinHome, 'Join your home network');
  for (const locale of ['de', 'es', 'fr', 'ru']) {
    const messages = JSON.parse(read(`messages/${locale}.json`)).marketStore.devices as Record<string, string>;
    assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort(), locale);
    for (const [key, text] of Object.entries(english)) {
      assert.equal(placeholders(messages[key]), placeholders(text), `${locale} ${key}`);
      assert.notEqual(messages[key], text, `${locale} ${key} is not translated`);
    }
  }
});

test("home network refusals reach the screens as codes, shown in the owner's language, never Spine's text", async () => {
  const { DeviceSettingsError, changeAppDevices } = await import('../src/lib/market/app-device-settings');
  const { planAppDevices } = await import('../src/lib/market/app-devices');
  const { installErrorCode, sensitivitySafeInstallError } = await import('../src/lib/market/install-tracker');
  const spine = { kind: 'wireless' as const, detail: 'Spine English detail' };
  const app = {
    metadata: { id: 'home-assistant', name: 'Home Assistant' }, lan: { reason: 'Finds devices.', discovery: [] },
    credentials: [{ label: 'Admin', username: 'admin', passwordSecret: 'admin_password' }], containers: [],
  } as never;
  for (const [parent, code] of [[spine, 'home-network-wireless'], [{ kind: 'none' as const, detail: 'Spine none' }, 'home-network-none'],
    [{ kind: 'unknown' as const, detail: 'Spine unknown' }, 'home-network-unknown']] as const) {
    // The install's refusal of an explicit switch: a code the install page shows; the CP's own English for the CLI.
    const refused = await planAppDevices(app, { joinHomeNetwork: true }, { restoring: false, lanParent: async () => parent })
      .then(() => assert.fail('expected a refusal'), (error: unknown) => error);
    assert.equal(installErrorCode(refused), code);
    assert.equal(installErrorCode(new Error('wrapped', { cause: refused })), code);
    assert.doesNotMatch(sensitivitySafeInstallError(refused), /Spine/);
    assert.match(sensitivitySafeInstallError(refused), /network/);
    // A restore that cannot join warns in the CP's words too.
    const restored = await planAppDevices(app, { joinHomeNetwork: true, restoredLanHwaddr: '10:66:6a:00:00:01' },
      { restoring: true, lanParent: async () => parent });
    assert.doesNotMatch(restored.warnings.join(' '), /Spine/);
  }
  assert.equal(installErrorCode(new Error('anything else')), undefined);

  // The settings: DeviceSettingsError carries the code; the route answers it; the screens map it.
  const meta = { appId: 'home-assistant', sourceId: 'official', lifecycleState: 'active',
    containers: [{ name: 'app', containerName: 'home-assistant', type: 'oci', primary: true }] };
  const deps = {
    readMetadata: async () => meta, readManifest: async () => app, lanParent: async () => spine,
  } as never;
  const error = await changeAppDevices('home-assistant', { joinHomeNetwork: true }, deps).then(() => null, (failure: unknown) => failure);
  assert.ok(error instanceof DeviceSettingsError);
  assert.equal(error.code, 'home-network-wireless');
  assert.doesNotMatch(error.message, /Spine/);
  assert.match(read('src/app/api/apps/[name]/devices/route.ts'), /\{ error: error\.message, \.\.\.\(error\.code \? \{ code: error\.code \} : \{\}\) \}/);
  const screens = read('src/components/market/app-devices.tsx');
  assert.match(screens, /code === 'home-network-wireless'\) return t\('devices\.joinHomeWifi'\)/);
  assert.match(screens, /code === 'home-network-none'\) return t\('devices\.joinHomeNoNetwork'\)/);
  assert.match(screens, /code === 'home-network-refused'\) return t\('devices\.joinHomeRefused', \{ app \}\)/);
  assert.match(screens, /code === 'home-network-unknown'\) return t\('devices\.joinHomeUnknown'\)/);
  assert.match(screens, /options\.kind === 'unknown'\) return t\('devices\.joinHomeUnknown'\)/);
  // The install dialog leaves an unknown network to the install, which reads it again (as while it is loading).
  assert.match(read('src/components/market/install-dialog.tsx'), /const homeNetworkKind = hostDevices\.homeNetwork === 'unknown' \? null : hostDevices\.homeNetwork;/);
  assert.match(screens, /throw new Error\(homeNetworkError\(payload\.code, appName\) \?\? /);
  assert.match(read('src/app/market/[appId]/page.tsx'), /homeNetworkError\(event\.code, app\.name\)/);
  assert.match(read('src/components/market/install-from-url-dialog.tsx'), /homeNetworkError\(event\.code, preview\?\.name \?\? ''\)/);
  // Both install routes run their install as a job of the app queue (install-jobs.ts), whose error event keeps the code.
  const jobs = read('src/lib/market/install-jobs.ts');
  assert.match(jobs, /const code = installErrorCode\(err\);\s*const event = errorEvent\(errorMsg, code\);/);
  assert.match(jobs, /\.\.\.\(code \? \{ code \} : \{\}\)/);
  for (const route of ['src/app/api/market/install/route.ts', 'src/app/api/market/install-url/route.ts']) {
    assert.match(read(route), /followInstallJob\(/);
  }
});

test('a box that could not tell its network is "unknown", never "no cable"', async () => {
  const { readLanParent, homeNetworkUnavailable } = await import('../src/lib/market/home-network');
  const unknown = { kind: 'unknown', detail: 'The box could not tell which network it is on; try again in a moment.' };
  // Spine restarting (a core update), a socket error, a wired answer with no usable interface, an odd answer.
  assert.deepEqual(await readLanParent(async () => { throw new Error('ECONNREFUSED'); }), unknown);
  assert.deepEqual(await readLanParent(async () => ({ kind: 'wired', interface: 'x; rm -rf /' })), unknown);
  assert.deepEqual(await readLanParent(async () => ({ kind: 'wired' })), unknown);
  assert.deepEqual(await readLanParent(async () => ({ kind: 'unknown', detail: 'Spine words' })), unknown);
  assert.deepEqual(await readLanParent(async () => null), unknown);
  // Spine's own "none" (no default route through a network card) stays "no cable".
  assert.equal((await readLanParent(async () => ({ kind: 'none', detail: 'The box has no default route.' }))).kind, 'none');
  assert.equal(homeNetworkUnavailable({ kind: 'unknown' }).code, 'home-network-unknown');
  assert.equal(homeNetworkUnavailable({ kind: 'none' }).code, 'home-network-none');
  assert.match(homeNetworkUnavailable({ kind: 'unknown' }).message, /try again in a moment/);
});

test('the GPU: the install row (on where the box has one, locked off where it has none) and the switch in the app settings', async () => {
  const { gpuInstallChoice, gpuLabel, gpuLowMemory } = await import('../src/components/market/app-gpu');
  const intel = { vendor: 'intel' as const, product: 'UHD Graphics 620' };
  assert.deepEqual(gpuInstallChoice({ asks: true, gpu: intel, on: true }), { fields: { gpu: true }, locked: false, checked: true, blocked: false });
  assert.deepEqual(gpuInstallChoice({ asks: true, gpu: intel, on: false }), { fields: { gpu: false }, locked: false, checked: false, blocked: false });
  assert.deepEqual(gpuInstallChoice({ asks: true, required: true, gpu: intel, on: false }), { fields: { gpu: true }, locked: true, checked: true, blocked: false });
  // No GPU: off and locked, nothing sent (the app uses the processor); an app that needs one cannot be installed.
  assert.deepEqual(gpuInstallChoice({ asks: true, gpu: null, on: true }), { fields: {}, locked: true, checked: false, blocked: false });
  assert.equal(gpuInstallChoice({ asks: true, required: true, gpu: null, on: true }).blocked, true);
  // Not known: the install decides by itself.
  assert.deepEqual(gpuInstallChoice({ asks: true, gpu: undefined, on: true }).fields, {});
  assert.deepEqual(gpuInstallChoice({ asks: false, gpu: intel, on: true }).fields, {});
  assert.equal(gpuLabel(intel), 'Intel UHD Graphics 620');
  assert.equal(gpuLabel({ vendor: 'amd', product: 'Advanced Micro Devices, Inc. [AMD/ATI]' }), 'Advanced Micro Devices, Inc. [AMD/ATI]');
  assert.equal(gpuLabel({ vendor: 'amd' }), 'AMD');
  // A box with less memory than the machine learning needs on the GPU: the line says it stays on the processor.
  const memory = { use: ['compute' as const], mib: 6144 };
  assert.deepEqual(gpuLowMemory(memory, 3796), memory);
  assert.equal(gpuLowMemory(memory, 8192), undefined);
  assert.equal(gpuLowMemory(memory, null), undefined, 'memory not known: nothing said');
  assert.equal(gpuLowMemory(undefined, 3796), undefined);

  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /lowMemory: gpuLowMemory\(app\.gpu\.memory, hostGpu\.memoryMiB\)/);
  assert.match(dialog, /\.\.\.gpuChoice\.fields,/);
  assert.match(dialog, /hostGpu\.loading \|\| gpuChoice\.blocked \|\|/, 'Install waits for the GPU and is off for a required one on a box without');
  assert.match(dialog, /row\('gpu', marketStore\('gpu\.title'\)/);
  const settings = read('src/components/market/app-devices.tsx');
  assert.match(settings, /<AppGpuRow status=\{gpu\.status\}/);
  const row = read('src/components/market/app-gpu.tsx');
  assert.match(row, /method: 'PATCH', headers: \{ 'Content-Type': 'application\/json' \}, body: JSON\.stringify\(\{ on \}\)/);
  assert.match(row, /const locked = pending \|\| !status\.host \|\| \(status\.required && status\.on\);/);
});
