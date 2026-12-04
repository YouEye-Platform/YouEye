import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// The UI runs the Node runtime its own bundle carries; native apps keep the NodeSource line their manifest names.
const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const RUNTIME_SHA = 'b'.repeat(64);
const ARTIFACT_SHA = 'a'.repeat(64);

function load(file: string, mocks: Record<string, any>, extra = ''): any {
  const exports: any = {};
  const code = ts.transpileModule(readFileSync(path.join(root, file), 'utf8') + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, console, Buffer, encodeURIComponent, require: (id: string) => mocks[id] ?? (id === 'crypto' ? crypto : {}) });
  return exports;
}

function deployer(manifest: string | null = JSON.stringify({ schema: 'youeye.node-runtime.v1', version: '24.22.3', binarySHA256: RUNTIME_SHA }, null, 2)) {
  const commands: string[] = [];
  const execShell = async (_container: string, command: string) => {
    commands.push(command);
    if (command.startsWith('cat ') && command.includes('.youeye-runtime/manifest.json')) {
      return manifest === null ? { exitCode: 1, stdout: '', stderr: 'No such file' } : { exitCode: 0, stdout: manifest, stderr: '' };
    }
    if (command.startsWith('cat ')) return { exitCode: 0, stdout: ARTIFACT_SHA, stderr: '' };
    return { exitCode: 0, stdout: 'v24.22.3', stderr: '' };
  };
  const api = load('src/lib/infrastructure/lxd-deployer.ts', {
    '../incus/server': { incusRequest: async () => ({ type: 'sync' }), execShell, incusUploadFile: async () => {}, incusUploadLocalFile: async () => {} },
    '../releases/cache': { cachedReleaseBytes: async () => null },
    '../releases/core-release': {
      selectedCoreRole: () => ({ manifestSHA256: 'c'.repeat(64), member: { artifact: { sha256: ARTIFACT_SHA, size_bytes: 1 } } }),
    },
    '@/lib/releases/artifact': { releaseArtifactVerificationShell: () => '', releaseDownloadShell: () => 'true', verifyReleaseArtifactBuffer: () => {} },
    './node-unit': nodeUnit,
  }, '\nexports.installNodeAndApp = installNodeAndApp;');
  const manifests = load('src/lib/infrastructure/manifests.ts', { './system-images': { SYSTEM_IMAGES: {} } });
  return { api, manifests, commands };
}

const nodeUnit = load('src/lib/infrastructure/node-unit.ts', {});

const release = { tag: 'v1', version: '1.0.0', url: 'https://example.test/ui.tar', artifactSHA256: ARTIFACT_SHA, sizeBytes: 1 };

test('the UI installs no NodeSource Node and copies its bundled runtime once, after the unpack, checked', async () => {
  const { api, manifests, commands } = deployer();
  await api.installNodeAndApp(manifests.uiContainerSpec(), release);
  assert.ok(!commands.some(c => c.includes('deb.nodesource.com') || c.includes('install -y nodejs')), commands.join('\n'));
  const copies = commands.filter(c => c.includes('/usr/bin/.node.youeye-new'));
  assert.equal(copies.length, 1);
  assert.match(copies[0], /install -m 0755 '\/opt\/youeye-ui\/\.youeye-runtime\/node' \/usr\/bin\/\.node\.youeye-new/);
  assert.ok(copies[0].includes(`'${RUNTIME_SHA}'`), 'the copy is checked against the manifest sha256');
  const unpack = commands.findIndex(c => c.includes('tar -xf /tmp/app.tar'));
  const unit = commands.findIndex(c => c.includes('/etc/systemd/system/youeye-ui.service'));
  const copy = commands.indexOf(copies[0]);
  assert.ok(unpack >= 0 && unpack < copy && copy < unit, 'the copy runs after the unpack and before the unit starts');
});

test('a UI bundle without a valid runtime manifest is refused before its unit is written', async () => {
  for (const manifest of [null, '{"schema":"youeye.node-runtime.v1"}', 'not json']) {
    const { api, manifests, commands } = deployer(manifest);
    await assert.rejects(api.installNodeAndApp(manifests.uiContainerSpec(), release), /Node runtime/);
    assert.ok(!commands.some(c => c.includes('/etc/systemd/system/')), 'no unit for a refused runtime');
  }
});

test('a native Node app still installs its NodeSource line; Pointer installs no Node at all', async () => {
  const native = { name: 'example', displayName: 'Example', containerName: 'app-example', image: 'debian/12',
    imageServer: 'https://images.linuxcontainers.org', imageProtocol: 'simplestreams', nodeVersion: '22.x', appDir: '/opt/app', port: 3000 };
  let d = deployer();
  await d.api.installNodeAndApp(native, { ...release, url: 'https://example.test/app.tar' });
  assert.ok(d.commands.some(c => c === 'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -'));
  assert.ok(d.commands.includes('apt-get install -y nodejs'));
  assert.ok(!d.commands.some(c => c.includes('.youeye-runtime')), 'native apps get no bundled-runtime copy');

  d = deployer();
  await d.api.installNodeAndApp(d.manifests.pointerContainerSpec(), { ...release, url: 'https://example.test/pointer.tar' });
  assert.ok(!d.commands.some(c => c.includes('nodesource') || c.includes('nodejs') || c.includes('.youeye-runtime')), d.commands.join('\n'));
});

test('a Node app unit raises the per-address connect attempt to 2 s on its command line; Bun is unchanged', async () => {
  const native = { name: 'example', displayName: 'Example', containerName: 'app-example', image: 'debian/12',
    imageServer: 'https://images.linuxcontainers.org', imageProtocol: 'simplestreams', nodeVersion: '22.x', appDir: '/opt/app', port: 3000 };
  const d = deployer();
  await d.api.installNodeAndApp(native, { ...release, url: 'https://example.test/app.tar' });
  const write = d.commands.find(c => c.includes('/etc/systemd/system/app-example.service'));
  assert.ok(write, d.commands.join('\n'));
  const unit = Buffer.from(/echo '([^']+)'/.exec(write)![1], 'base64').toString();
  assert.match(unit, /^ExecStart=\/usr\/bin\/node --network-family-autoselection-attempt-timeout=2000 \/opt\/app\/server\.js$/m);
  // The flag is not left to NODE_OPTIONS, which the app's own environment file could replace.
  assert.doesNotMatch(unit, /NODE_OPTIONS/);
  assert.equal(nodeUnit.appExecStart({ runtime: 'bun', appDir: '/opt/app', entryFile: 'index.js' }), '/opt/app/bun /opt/app/index.js');
});

test('an app update adds the connect flag to a Node unit written before it, once; a Bun unit is left alone', () => {
  const old = '[Service]\nWorkingDirectory=/opt/app\nExecStart=/usr/bin/node /opt/app/server.js\nEnvironmentFile=-/etc/app-x.env\n';
  const raised = nodeUnit.withNodeConnectFlag(old);
  assert.equal(raised, old.replace('ExecStart=/usr/bin/node ', 'ExecStart=/usr/bin/node --network-family-autoselection-attempt-timeout=2000 '));
  assert.equal(nodeUnit.withNodeConnectFlag(raised), null);
  assert.equal(nodeUnit.withNodeConnectFlag('[Service]\nExecStart=/opt/app/bun /opt/app/index.js\n'), null);
});

test('the bundled-runtime shell copies only bytes with the manifest sha256', () => {
  const { api } = deployer();
  assert.throws(() => api.bundledNodeShell('/opt/youeye-ui', 'nope'), /64 hex/);
  assert.equal(api.bundledNodeSHA256(JSON.stringify({ schema: 'youeye.node-runtime.v1', binarySHA256: RUNTIME_SHA })), RUNTIME_SHA);
  assert.throws(() => api.bundledNodeSHA256(JSON.stringify({ schema: 'youeye.node-runtime.v2', binarySHA256: RUNTIME_SHA })), /v1/);

  // Run the script against a scratch tree, with /usr/bin rewritten to it.
  const dir = mkdtempSync(path.join(tmpdir(), 'bundled-node-'));
  mkdirSync(path.join(dir, 'app/.youeye-runtime'), { recursive: true });
  mkdirSync(path.join(dir, 'bin'));
  const body = '#!/bin/sh\necho v24.22.3\n';
  writeFileSync(path.join(dir, 'app/.youeye-runtime/node'), body);
  chmodSync(path.join(dir, 'app/.youeye-runtime/node'), 0o755);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const run = (want: string) => execFileSync('sh', ['-c',
    api.bundledNodeShell(path.join(dir, 'app'), want).replaceAll('/usr/bin/', `${path.join(dir, 'bin')}/`)], { encoding: 'utf8' });
  assert.equal(run(sha).trim(), 'v24.22.3');
  assert.equal(readFileSync(path.join(dir, 'bin/node'), 'utf8'), body);
  writeFileSync(path.join(dir, 'bin/node'), 'old');
  assert.throws(() => run('0'.repeat(64)), /its manifest says/);
  assert.equal(readFileSync(path.join(dir, 'bin/node'), 'utf8'), 'old', 'a refused runtime leaves /usr/bin/node as it was');
});
