import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as deployError from '../src/lib/infrastructure/deploy-error';
import ts from 'typescript';

// A Market native app in a system container runs the Node.js its own package carries, where it is (no NodeSource).
// (YouEye's own parts run in OCI containers from their images: pointer-oci-runtime.spec.ts.)
const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const RUNTIME_SHA = 'b'.repeat(64);
const ARTIFACT_SHA = 'a'.repeat(64);
const FLAG = '--network-family-autoselection-attempt-timeout=2000';
const RUNTIME_MANIFEST = JSON.stringify({ schema: 'youeye.node-runtime.v1', version: '26.15.1', binarySHA256: RUNTIME_SHA }, null, 2);

function load(file: string, mocks: Record<string, any>, extra = ''): any {
  const exports: any = {};
  const code = ts.transpileModule(readFileSync(path.join(root, file), 'utf8') + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, console, Buffer, encodeURIComponent, require: (id: string) => mocks[id] ?? (id === 'crypto' ? crypto : id === './deploy-error' ? deployError : {}) });
  return exports;
}

type Answer = { exitCode: number; stdout: string; stderr: string };

/**
 * The deployer and node-unit against a container whose answers are scripted: `manifest` is the package's runtime
 * manifest (null: none), `check` the runtime check's answer, `answers` any other command's by prefix.
 */
function deployer(options: { manifest?: string | null; check?: Answer; answers?: [string, Answer][] } = {}) {
  const manifest = options.manifest === undefined ? RUNTIME_MANIFEST : options.manifest;
  const commands: string[] = [];
  const uploads: { path: string; body: string }[] = [];
  const execShell = async (_container: string, command: string): Promise<Answer> => {
    commands.push(command);
    for (const [prefix, answer] of options.answers ?? []) if (command.includes(prefix)) return answer;
    if (command.startsWith('cat ') && command.includes('.youeye-runtime/manifest.json')) {
      return manifest === null ? { exitCode: 1, stdout: '', stderr: 'No such file' } : { exitCode: 0, stdout: manifest, stderr: '' };
    }
    if (options.check && command.includes('carries no Node.js runtime')) return options.check;
    if (command.startsWith('cat ')) return { exitCode: 0, stdout: ARTIFACT_SHA, stderr: '' };
    return { exitCode: 0, stdout: 'v26.15.1', stderr: '' };
  };
  const incusUploadFile = async (_container: string, file: string, body: Buffer) => {
    commands.push(`upload ${file}`);
    uploads.push({ path: file, body: body.toString() });
  };
  const server = { incusRequest: async () => ({ type: 'sync' }), execShell, incusUploadFile, incusUploadLocalFile: async () => {} };
  const nodeUnit = load('src/lib/infrastructure/node-unit.ts', { '../incus/server': server });
  const api = load('src/lib/infrastructure/lxd-deployer.ts', {
    '../incus/server': server,
    '@/lib/market/native-artifact': { verifyStagedMarketNativeArtifact: async () => {} },
    './node-unit': nodeUnit,
    '@/lib/market/instance-ownership': { assertInstanceName: () => {} },
  }, '\nexports.installNodeAndApp = installNodeAndApp;');
  return { api, nodeUnit, commands, uploads };
}

const appRelease = { tag: 'v1', version: '1.0.0', url: '', artifactSHA256: ARTIFACT_SHA };
const artifact = { containerName: 'app-example', path: '/staged/app.tar', tag: 'v1', version: '1.0.0', sourceRepo: 'https://example.test/app.tar',
  artifactName: 'standalone.tar', artifactSHA256: ARTIFACT_SHA, artifactBytes: 1, verification: { status: 'manifest' } };
/** A native app's spec as the engine builds it: no Node.js line, whatever the manifest's `source.node`. */
const native = { name: 'example', displayName: 'Example', containerName: 'app-example', image: 'youeye-debian',
  appDir: '/opt/app', port: 3000 };

function unitOf(commands: string[], service: string): string | null {
  const write = commands.find(c => c.includes(`/etc/systemd/system/${service}.service`));
  return write ? Buffer.from(/echo '([^']+)'/.exec(write)![1], 'base64').toString() : null;
}

test('a native install fetches no Node.js: its unit starts the package\'s own runtime, checked after the unpack', async () => {
  const d = deployer();
  await d.api.installNodeAndApp(native, appRelease, artifact);
  assert.ok(!d.commands.some(c => c.includes('deb.nodesource.com') || c.includes('nodesource') || c.includes('apt-get install -y nodejs')),
    d.commands.join('\n'));
  assert.ok(!d.commands.some(c => c.includes('/usr/bin/node')), 'nothing is copied to /usr/bin/node');
  const unpack = d.commands.findIndex(c => c.includes('tar -xf /tmp/app.tar'));
  const manifest = d.commands.findIndex(c => c === "cat '/opt/app/.youeye-runtime/manifest.json'");
  const check = d.commands.findIndex(c => c.includes('carries no Node.js runtime'));
  const unit = d.commands.findIndex(c => c.includes('/etc/systemd/system/app-example.service'));
  assert.ok(unpack >= 0 && unpack < manifest && manifest < check && check < unit, d.commands.join('\n'));
  assert.ok(d.commands[check].includes(`'${RUNTIME_SHA}'`), 'the runtime is checked against its manifest');
  const written = unitOf(d.commands, 'app-example')!;
  assert.match(written, new RegExp(`^ExecStart=/opt/app/\\.youeye-runtime/node ${FLAG} /opt/app/server\\.js$`, 'm'));
  assert.equal(written.match(/^ExecStart=/gm)!.length, 1);
  // The flag is not left to NODE_OPTIONS, which the app's own environment file could replace.
  assert.doesNotMatch(written, /NODE_OPTIONS/);
});

test('a native package with a wrong, missing or unknown runtime is refused, and no unit is written', async () => {
  const cases: [Parameters<typeof deployer>[0], RegExp][] = [
    [{ manifest: null }, /The Node\.js runtime of app-example is refused: this app package carries no Node\.js runtime/],
    [{ manifest: JSON.stringify({ schema: 'youeye.node-runtime.v2', binarySHA256: RUNTIME_SHA }) }, /refused: .*not youeye\.node-runtime\.v1/],
    [{ manifest: '{"schema":"youeye.node-runtime.v1"}' }, /refused: .*no valid binarySHA256/],
    [{ manifest: 'not json' }, /refused: .*not JSON/],
    [{ check: { exitCode: 1, stdout: `ERROR: the bundled Node runtime has sha256 ${'0'.repeat(64)}, its manifest says ${RUNTIME_SHA}\n`, stderr: '' } },
      /refused: the bundled Node runtime has sha256 0{64}, its manifest says b{64}/],
    [{ check: { exitCode: 1, stdout: 'ERROR: this app package carries no Node.js runtime\n', stderr: '' } },
      /refused: this app package carries no Node\.js runtime/],
  ];
  for (const [options, message] of cases) {
    const d = deployer(options);
    await assert.rejects(d.api.installNodeAndApp(native, appRelease, artifact), message);
    assert.ok(!d.commands.some(c => c.includes('/etc/systemd/system/')), `no unit for a refused runtime: ${message}`);
  }
});

test('a native app whose manifest names Node 22 still installs, on the runtime its package carries', async () => {
  // The manifest format keeps `source.node` (older boxes install that NodeSource line); this Control Panel reads it
  // for nothing.
  const { loadApp } = await import('../src/lib/market/app-format/compile');
  const yaml = readFileSync(path.join(root, 'tests/fixtures/native-apps/notes.yaml'), 'utf8');
  assert.match(yaml, /source: \{node: '24'\}/);
  const notes = loadApp({ manifest: yaml.replace("source: {node: '24'}", "source: {node: '22'}"), setups: {} });
  assert.equal(notes.containers[0].source.node, '22');
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const lxdSpec = engine.slice(engine.indexOf('const lxdSpec = {'), engine.indexOf('};', engine.indexOf('const lxdSpec = {')));
  assert.doesNotMatch(lxdSpec, /nodeVersion|\$\{source\.node/);
  const d = deployer();
  d.api.assertMarketNativeSpec(native);
  await d.api.installNodeAndApp(native, appRelease, artifact);
  assert.match(unitOf(d.commands, 'app-example')!, /^ExecStart=\/opt\/app\/\.youeye-runtime\/node /m);
});

test('a Node app unit starts the package\'s runtime with the connect flag; Bun is unchanged', () => {
  const { nodeUnit } = deployer();
  assert.equal(nodeUnit.appExecStart({ runtime: 'bun', appDir: '/opt/app', entryFile: 'index.js' }), '/opt/app/bun /opt/app/index.js');
  assert.equal(nodeUnit.appExecStart({ appDir: '/opt/app' }), `/opt/app/.youeye-runtime/node ${FLAG} /opt/app/server.js`);
});

test('a native app\'s container needs no apt on the box\'s base for curl and the CA bundle: checked, apt only without them', async () => {
  const d = deployer();
  await d.api.installNodeAndApp(native, appRelease, artifact);
  const check = d.commands.find(c => c.includes('command -v curl'));
  assert.equal(check, 'command -v curl >/dev/null && test -s /etc/ssl/certs/ca-certificates.crt'
    + ' || { apt-get update && apt-get install -y curl ca-certificates; }');
  assert.ok(!d.commands.some(c => c.includes('pamtester')), d.commands.join('\n'));
  assert.ok(!d.commands.some(c => c !== check && c.includes('apt-get')), 'no other apt in a container on the base');
  // The check runs as written: with curl and the bundle it does nothing more.
  const bin = mkdtempSync(path.join(tmpdir(), 'prerequisites-'));
  writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\n');
  writeFileSync(path.join(bin, 'apt-get'), '#!/bin/sh\necho "apt-get $*" >> "$APT_LOG"\n');
  chmodSync(path.join(bin, 'curl'), 0o755); chmodSync(path.join(bin, 'apt-get'), 0o755);
  const aptLog = path.join(bin, 'apt.log');
  const run = (script: string) => execFileSync('/bin/sh', ['-c', script], { env: { PATH: `${bin}:/usr/bin:/bin`, APT_LOG: aptLog } });
  run(check!.replace('/etc/ssl/certs/ca-certificates.crt', path.join(bin, 'curl')));
  assert.throws(() => readFileSync(aptLog));
  // Without the bundle: apt installs both.
  run(check!.replace('/etc/ssl/certs/ca-certificates.crt', path.join(bin, 'missing.crt')));
  assert.equal(readFileSync(aptLog, 'utf8'), 'apt-get update\napt-get install -y curl ca-certificates\n');
  // A container where they can be neither found nor installed stops the install.
  const failed = deployer({ answers: [[check!, { exitCode: 100, stdout: '', stderr: 'E: Unable to locate package curl\n' }]] });
  await assert.rejects(failed.api.installNodeAndApp(native, appRelease, artifact),
    /app-example has no curl or CA certificates and they could not be installed: E: Unable to locate package curl/);
});

test('the bundled-runtime check of a native app passes only bytes with the manifest sha256', () => {
  const { nodeUnit } = deployer();
  assert.throws(() => nodeUnit.bundledNodeCheckShell('/opt/app', 'nope'), /64 hex/);
  assert.equal(nodeUnit.bundledNodeSHA256(JSON.stringify({ schema: 'youeye.node-runtime.v1', binarySHA256: RUNTIME_SHA })), RUNTIME_SHA);
  assert.throws(() => nodeUnit.bundledNodeSHA256(JSON.stringify({ schema: 'youeye.node-runtime.v2', binarySHA256: RUNTIME_SHA })), /v1/);

  // Run the scripts against a scratch tree, with /usr/bin rewritten to it.
  const dir = mkdtempSync(path.join(tmpdir(), 'bundled-node-'));
  mkdirSync(path.join(dir, 'app/.youeye-runtime'), { recursive: true });
  mkdirSync(path.join(dir, 'bin'));
  const runtime = path.join(dir, 'app/.youeye-runtime/node');
  const body = '#!/bin/sh\necho v26.15.1\n';
  writeFileSync(runtime, body);
  chmodSync(runtime, 0o755);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const sh = (script: string) => execFileSync('sh', ['-c', script.replaceAll('/usr/bin/', `${path.join(dir, 'bin')}/`)], { encoding: 'utf8' });
  const failure = (script: string) => {
    try { sh(script); return ''; } catch (error) { return String((error as { stdout?: string }).stdout ?? ''); }
  };
  // The native check runs the runtime where it is and copies nothing.
  writeFileSync(path.join(dir, 'bin/node'), 'old');
  assert.equal(sh(nodeUnit.bundledNodeCheckShell(path.join(dir, 'app'), sha)).trim(), 'v26.15.1');
  assert.equal(readFileSync(path.join(dir, 'bin/node'), 'utf8'), 'old');
  assert.match(failure(nodeUnit.bundledNodeCheckShell(path.join(dir, 'app'), '0'.repeat(64))), /ERROR: the bundled Node runtime has sha256 [0-9a-f]{64}, its manifest says 0{64}/);
  // No runtime, a link in its place, or a file that cannot run: the package carries none.
  const empty = path.join(dir, 'empty');
  mkdirSync(path.join(empty, '.youeye-runtime'), { recursive: true });
  assert.match(failure(nodeUnit.bundledNodeCheckShell(empty, sha)), /ERROR: this app package carries no Node\.js runtime/);
  symlinkSync(runtime, path.join(empty, '.youeye-runtime/node'));
  assert.match(failure(nodeUnit.bundledNodeCheckShell(empty, sha)), /ERROR: this app package carries no Node\.js runtime/);
  const plain = path.join(dir, 'plain');
  mkdirSync(path.join(plain, '.youeye-runtime'), { recursive: true });
  writeFileSync(path.join(plain, '.youeye-runtime/node'), body);
  assert.match(failure(nodeUnit.bundledNodeCheckShell(plain, sha)), /ERROR: this app package carries no Node\.js runtime/);
});

// ─── An app update moves an installed native app onto its package's runtime ─────────────

const OLD_UNITS = [
  // Before 0.6.22, and from 0.6.22 on (the connect flag): both on NodeSource's /usr/bin/node.
  '[Unit]\nDescription=Notes\n\n[Service]\nType=simple\nWorkingDirectory=/opt/app\nExecStart=/usr/bin/node /opt/app/server.js\nEnvironmentFile=-/etc/app-notes.env\nRestart=always\n',
  `[Unit]\nDescription=Notes\n\n[Service]\nType=simple\nWorkingDirectory=/opt/app\nExecStart=/usr/bin/node ${FLAG} /opt/app/server.js\nEnvironmentFile=-/etc/app-notes.env\nRestart=always\n`,
];

test('an old native unit, with or without the connect flag, ends on the package\'s runtime, once', () => {
  const { nodeUnit } = deployer();
  for (const old of OLD_UNITS) {
    const switched: string = nodeUnit.withBundledNodeExecStart(old, '/opt/app');
    assert.equal(switched, old.replace(/^ExecStart=.*$/m, `ExecStart=/opt/app/.youeye-runtime/node ${FLAG} /opt/app/server.js`));
    assert.equal(nodeUnit.withBundledNodeExecStart(switched, '/opt/app'), null, 'a switched unit is not changed again');
  }
  // A unit YouEye did not write (no ExecStart, or two) is refused, not guessed at.
  assert.throws(() => nodeUnit.withBundledNodeExecStart('[Service]\nType=simple\n', '/opt/app'), /exactly one ExecStart/);
  assert.throws(() => nodeUnit.withBundledNodeExecStart(`${OLD_UNITS[0]}ExecStart=/bin/true\n`, '/opt/app'), /exactly one ExecStart/);
});

test('an app update checks the new package\'s runtime, then switches the unit, then removes NodeSource\'s Node.js', async () => {
  for (const old of OLD_UNITS) {
    const d = deployer();
    await d.nodeUnit.moveNativeUnitToBundledNode('app-notes', '/opt/app', 'app-notes', old);
    const check = d.commands.findIndex(c => c.includes('carries no Node.js runtime'));
    const upload = d.commands.indexOf('upload /etc/systemd/system/app-notes.service.youeye-new');
    const move = d.commands.findIndex(c => c.startsWith('mv -f -- ') && c.includes('app-notes.service'));
    const removal = d.commands.findIndex(c => c.includes('dpkg --purge nodejs'));
    assert.ok(check >= 0 && check < upload && upload < move && move < removal, d.commands.join('\n'));
    assert.equal(d.uploads.length, 1);
    assert.match(d.uploads[0].body, new RegExp(`^ExecStart=/opt/app/\\.youeye-runtime/node ${FLAG} /opt/app/server\\.js$`, 'm'));
  }
  // A unit already on the runtime is not written again; NodeSource is still looked for.
  const again = deployer();
  await again.nodeUnit.moveNativeUnitToBundledNode('app-notes', '/opt/app', 'app-notes',
    again.nodeUnit.withBundledNodeExecStart(OLD_UNITS[1], '/opt/app'));
  assert.equal(again.uploads.length, 0);
  assert.ok(again.commands.some(c => c.includes('dpkg --purge nodejs')));
});

test('a refused runtime fails the update before the unit changes or NodeSource goes', async () => {
  for (const options of [
    { manifest: null },
    { manifest: JSON.stringify({ schema: 'youeye.node-runtime.v2', binarySHA256: RUNTIME_SHA }) },
    { check: { exitCode: 1, stdout: `ERROR: the bundled Node runtime has sha256 ${'0'.repeat(64)}, its manifest says ${RUNTIME_SHA}\n`, stderr: '' } },
  ]) {
    const d = deployer(options);
    await assert.rejects(d.nodeUnit.moveNativeUnitToBundledNode('app-notes', '/opt/app', 'app-notes', OLD_UNITS[1]),
      /The Node\.js runtime of app-notes is refused/);
    assert.equal(d.uploads.length, 0, 'the unit is not touched');
    assert.ok(!d.commands.some(c => c.startsWith('mv ') || c.includes('dpkg')), d.commands.join('\n'));
  }
  // A unit that cannot be moved into place fails the update too, before NodeSource goes.
  const stuck = deployer({ answers: [['mv -f -- ', { exitCode: 1, stdout: '', stderr: 'read-only' }]] });
  await assert.rejects(stuck.nodeUnit.moveNativeUnitToBundledNode('app-notes', '/opt/app', 'app-notes', OLD_UNITS[0]),
    /could not be brought up to date/);
  assert.ok(!stuck.commands.some(c => c.includes('dpkg')));
  // NodeSource that cannot be removed stays, and the update goes on: the app no longer runs it.
  const kept = deployer({ answers: [['dpkg --purge nodejs', { exitCode: 1, stdout: '', stderr: 'dpkg: error: lock' }]] });
  await kept.nodeUnit.moveNativeUnitToBundledNode('app-notes', '/opt/app', 'app-notes', OLD_UNITS[0]);
  assert.equal(kept.uploads.length, 1);
});

test('the updater switches a native app after its new package is extracted, and no longer adds the flag to /usr/bin/node', () => {
  const updater = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  const body = updater.slice(updater.indexOf('async function updateLXDContainer('), updater.indexOf('// ─── Main Update Function'));
  const extract = body.indexOf("tar -xf /tmp/update.tar");
  const move = body.indexOf('await moveNativeUnitToBundledNode(containerName, resolvedDir, serviceName, unit.stdout)');
  assert.ok(extract > 0 && move > extract, 'the move runs after the extraction');
  assert.doesNotMatch(updater, /withNodeConnectFlag|ExecStart=\/usr\/bin\/node/);
});

test('NodeSource\'s Node.js is removed as written: its package, source, key, pins and a carried /usr/bin/node', () => {
  const { nodeUnit } = deployer();
  const run = (state: { version?: string; owned?: boolean; pins?: Record<string, string>; node?: boolean }) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nodesource-removal-'));
    const bin = path.join(dir, 'tools');
    mkdirSync(bin);
    const files = ['etc/apt/sources.list.d/nodesource.sources', 'etc/apt/sources.list.d/nodesource.list', 'etc/apt/sources.list.d/debian.sources',
      'etc/apt/keyrings/nodesource.gpg', 'usr/share/keyrings/nodesource.gpg', 'var/lib/apt/lists/deb.nodesource.com_node_24.x_dists_nodistro_InRelease',
      'var/lib/apt/lists/deb.debian.org_debian_dists_trixie_InRelease'];
    for (const file of files) { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), 'x'); }
    mkdirSync(path.join(dir, 'etc/apt/preferences.d'), { recursive: true });
    for (const [name, text] of Object.entries(state.pins ?? {})) writeFileSync(path.join(dir, 'etc/apt/preferences.d', name), text);
    mkdirSync(path.join(dir, 'usr/bin'), { recursive: true });
    if (state.node) writeFileSync(path.join(dir, 'usr/bin/node'), 'node');
    const log = path.join(dir, 'log');
    const tool = (name: string, body: string) => { writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(bin, name), 0o755); };
    tool('dpkg-query', '[ -n "$VERSION" ] || exit 1; printf %s "$VERSION"');
    tool('dpkg', `if [ "$1" = -S ]; then [ -n "$OWNED" ]; exit $?; fi; echo "dpkg $*" >> "${log}"; rm -f "${dir}/usr/bin/node"`);
    const script = (nodeUnit.NODESOURCE_REMOVAL_SHELL as string)
      .replaceAll(' /etc/', ` ${dir}/etc/`).replaceAll(' /usr/', ` ${dir}/usr/`).replaceAll(' /var/', ` ${dir}/var/`)
      .replaceAll('in /etc/', `in ${dir}/etc/`);
    execFileSync('/bin/sh', ['-c', script], { env: { PATH: `${bin}:/usr/bin:/bin`, VERSION: state.version ?? '', OWNED: state.owned ? '1' : '' } });
    const has = (file: string) => existsSync(path.join(dir, file));
    return { has, log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  };
  // A box installed before 0.7: NodeSource's package, its source, key and pin.
  const nodesource = run({ version: '24.23.0-1nodesource1', owned: true, node: true,
    pins: { nodejs: 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n', nsolid: 'Package: nsolid\nPin: origin deb.nodesource.com\n', other: 'Package: x\n' } });
  assert.equal(nodesource.log, 'dpkg --purge nodejs\n');
  for (const file of ['etc/apt/sources.list.d/nodesource.sources', 'etc/apt/sources.list.d/nodesource.list', 'etc/apt/keyrings/nodesource.gpg',
    'usr/share/keyrings/nodesource.gpg', 'var/lib/apt/lists/deb.nodesource.com_node_24.x_dists_nodistro_InRelease',
    'etc/apt/preferences.d/nodejs', 'etc/apt/preferences.d/nsolid', 'usr/bin/node']) assert.ok(!nodesource.has(file), file);
  for (const file of ['etc/apt/sources.list.d/debian.sources', 'var/lib/apt/lists/deb.debian.org_debian_dists_trixie_InRelease',
    'etc/apt/preferences.d/other']) assert.ok(nodesource.has(file), file);
  // A runtime moved onto a new base: the file carried without its package goes; there is no package to purge.
  const carried = run({ node: true });
  assert.equal(carried.log, '');
  assert.ok(!carried.has('usr/bin/node'));
  // Debian's own nodejs, and a pin that is not NodeSource's, are left alone.
  const debian = run({ version: '20.19.2+dfsg-1', owned: true, node: true, pins: { nodejs: 'Package: nodejs\nPin: release a=trixie\n' } });
  assert.equal(debian.log, '');
  assert.ok(debian.has('usr/bin/node') && debian.has('etc/apt/preferences.d/nodejs'));
  // Nothing there: nothing to do, and no failure.
  assert.equal(run({}).log, '');
});

test('the credential probe of a native app runs the package\'s own Node.js, and NodeSource\'s only when there is none', async () => {
  const calls: string[][] = [];
  const probe = load('src/lib/apps/service-credential-probe.ts', {
    '../incus/server': { execCommand: async (_name: string, argv: string[]) => { calls.push(argv); return { exitCode: 0, stdout: '', stderr: '' }; } },
    '../market/engine-helpers': { getContainerName: (appId: string) => `app-${appId}` },
  });
  await probe.probeNativeAppCredential('notes', {
    containers: [{ name: 'main', type: 'lxd', environment: {
      YOUEYE_APP_TOKEN: '${youeye.app_token}', YOUEYE_APP_ID: '${app.id}', YOUEYE_GATEWAY: '${youeye.gateway_url}' } }],
  });
  assert.equal(calls.length, 1);
  const argv = [...calls[0]];
  assert.deepEqual(argv.slice(0, 2), ['sh', '-c']);
  assert.match(argv[2], /\/opt\/app\/\.youeye-runtime\/node/);
  // The script passes every argument on, to the package's runtime or, without one, to `node` on PATH.
  const dir = mkdtempSync(path.join(tmpdir(), 'credential-probe-'));
  writeFileSync(path.join(dir, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(path.join(dir, 'node'), 0o755);
  const out = execFileSync('/bin/sh', ['-c', argv[2].replace('/opt/app/.youeye-runtime/node', path.join(dir, 'none')), ...argv.slice(3)],
    { env: { PATH: `${dir}:/usr/bin:/bin` } }).toString();
  assert.deepEqual(out.trimEnd().split('\n'), argv.slice(4));
  const own = execFileSync('/bin/sh', ['-c', argv[2].replace('/opt/app/.youeye-runtime/node', path.join(dir, 'node')), ...argv.slice(3)],
    { env: { PATH: '/usr/bin:/bin' } }).toString();
  assert.deepEqual(own.trimEnd().split('\n'), argv.slice(4));
});
