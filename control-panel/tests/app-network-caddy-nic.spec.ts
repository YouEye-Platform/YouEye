import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appEndedScript,
  appNICDhcpStopScript,
  appNICInterfaces,
  stopConnectionDhcpClients,
  caddyAppNICActivationScript,
  caddyAppNICIsActive,
  caddyAppNICReleaseScript,
  planCaddyAppNIC,
  CADDY_APP_ACL,
  CADDY_APP_ACL_INGRESS,
} from '../src/lib/incus/app-network-caddy-nic';

test('two app IDs sharing an 11-character prefix attach distinct bounded interfaces', () => {
  const first = planCaddyAppNIC('canvas-credential-fixture', 'yeapp1', {});
  const second = planCaddyAppNIC('canvas-credential-restore-fixture', 'yeapp2', {
    [first.deviceName]: first.device,
  });
  assert.notEqual(first.device.name, second.device.name);
  assert.equal(second.device.network, 'yeapp2');
  assert.match(second.device.name, /^eth-[a-f0-9]{11}$/);
  assert.equal(second.device.name.length, 15);
  assert.equal(planCaddyAppNIC('a'.repeat(63), 'yeapp3', {}).device.name.length, 15);
});

test('Caddy app NICs admit only HTTP and HTTPS from the app network', () => {
  const { device } = planCaddyAppNIC('app-one', 'yeapp1', {});
  assert.equal(device['security.acls'], CADDY_APP_ACL);
  assert.equal(device['security.acls.default.ingress.action'], 'reject');
  assert.equal(device['security.acls.default.egress.action'], 'allow');
  assert.deepEqual(CADDY_APP_ACL_INGRESS.map(rule => [rule.action, rule.protocol, rule.destination_port, rule.source]),
    [['allow', 'tcp', '80,443', undefined]]);
});

test('a current attachment is deterministic and retained', () => {
  const plan = planCaddyAppNIC('app-one', 'yeapp1', {});
  assert.equal('ipv4.address' in plan.device, false, 'no fixed address unless the app asks for it');
  assert.deepEqual(planCaddyAppNIC('app-one', 'yeapp1', { [plan.deviceName]: plan.device }, undefined, '10.76.0.62').device,
    { ...plan.device, 'ipv4.address': '10.76.0.62' });
  assert.deepEqual(planCaddyAppNIC('app-one', 'yeapp1', { [plan.deviceName]: plan.device }), plan);
});

test('foreign bridges, device types and unknown interface names are rejected', () => {
  for (const device of [
    { type: 'nic', network: 'yeapp99', name: 'eth-app-one' },
    { type: 'proxy', network: 'yeapp1', name: 'eth-app-one' },
    { type: 'nic', network: 'yeapp1', name: 'unexpected' },
  ]) assert.throws(() => planCaddyAppNIC('app-one', 'yeapp1', { 'net-app-one': device }), /does not match/);
});

test('a conflicting interface is rejected without overwriting another device', () => {
  const planned = planCaddyAppNIC('app-one', 'yeapp1', {});
  const devices = { foreign: { ...planned.device, network: 'yeapp99' } };
  const original = structuredClone(devices);
  assert.throws(() => planCaddyAppNIC('app-one', 'yeapp1', devices), /already in use/);
  assert.deepEqual(devices, original);
  assert.throws(() => planCaddyAppNIC('../bad', 'yeapp1', {}), /Invalid/);
});

// Fake busybox `ip` and `udhcpc` that keep one interface's state in files, so
// the real activation script runs end to end without a container.
const FAKE_IP = `#!/bin/sh
echo "ip $*" >> "$STATE/log"
case "$*" in
  "link show "*) [ -f "$STATE/link" ] ;;
  "link set "*" up") touch "$STATE/up" ;;
  "-4 addr show dev "*) [ -f "$STATE/addr" ] && echo "    inet $(cat "$STATE/addr") scope global" ; true ;;
  "-4 addr flush dev "*) rm -f "$STATE/addr" ;;
  "addr add "*) echo "$3" > "$STATE/addr" ;;
esac
`;
const FAKE_UDHCPC = `#!/bin/sh
echo "udhcpc $*" >> "$STATE/log"
while [ $# -gt 0 ]; do case "$1" in -i) IF=$2; shift ;; -s) HOOK=$2; shift ;; -p) PIDF=$2; shift ;; esac; shift; done
[ -f "$STATE/no-lease" ] && exit 1
echo 999999 > "$PIDF"
interface=$IF ip=10.76.0.30 mask=27 "$HOOK" bound
`;

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'caddy-nic-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  execFileSync('mkdir', ['-p', bin, state]);
  for (const [name, body] of [['ip', FAKE_IP], ['udhcpc', FAKE_UDHCPC]] as const) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  const run = (script: string) => {
    try {
      execFileSync('sh', ['-c', script], { env: { PATH: `${bin}:/usr/bin:/bin`, STATE: state } });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };
  const log = () => existsSync(path.join(state, 'log')) ? readFileSync(path.join(state, 'log'), 'utf8') : '';
  return { dir, state, run, log, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a stale DHCP pid file never kills a process that is not our udhcpc for that interface', async () => {
  const box = sandbox();
  const { spawn } = await import('node:child_process');
  const ifName = planCaddyAppNIC('actual-budget', 'yeapp1', {}).device.name;
  const pidFile = path.join(box.dir, `youeye-udhcpc-${ifName}.pid`);
  // After a restart the old number belongs to one of the app's own processes.
  const app = spawn('sleep', ['30']);
  // Our client for this interface (a stand-in whose command line is udhcpc's).
  const ours = spawn('sh', ['-c', 'sleep 30; :', 'udhcpc', '-i', ifName, '-s', 'x'], { argv0: 'udhcpc' });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    writeFileSync(pidFile, `${app.pid}\n`);
    assert.equal(box.run(caddyAppNICReleaseScript(ifName, box.dir)), 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(alive(app.pid!), 'the app\'s process is left alone');
    assert.ok(!existsSync(pidFile));
    const cmdline = readFileSync(`/proc/${ours.pid}/cmdline`, 'utf8').split('\0').join(' ');
    assert.ok(cmdline.includes(`udhcpc -i ${ifName} `), cmdline);
    {
      writeFileSync(pidFile, `${ours.pid}\n`);
      assert.equal(box.run(caddyAppNICReleaseScript(ifName, box.dir)), 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(ours.signalCode, 'SIGTERM', 'our client is stopped');
    }
  } finally {
    app.kill(); ours.kill(); box.cleanup();
  }
});

test('a hot-plugged Caddy NIC is brought up with a DHCP address that only touches the interface', () => {
  const box = sandbox();
  try {
    writeFileSync(path.join(box.state, 'link'), '');
    const ifName = planCaddyAppNIC('actual-budget', 'yeapp1', {}).device.name;
    assert.equal(box.run(caddyAppNICActivationScript(ifName, box.dir)), 0);
    assert.ok(existsSync(path.join(box.state, 'up')));
    assert.equal(readFileSync(path.join(box.state, 'addr'), 'utf8').trim(), '10.76.0.30/27');
    const log = box.log();
    assert.match(log, new RegExp(`udhcpc -i ${ifName} -s .*youeye-app-nic\\.udhcpc -p .*youeye-udhcpc-${ifName}\\.pid -R -n`));
    assert.doesNotMatch(log, /route|resolv/);
    assert.ok(existsSync(path.join(box.dir, `youeye-udhcpc-${ifName}.pid`)));

    // Idempotent: a second run sets the link up but starts no second client.
    const before = box.log().split('udhcpc -i').length;
    assert.equal(box.run(caddyAppNICActivationScript(ifName, box.dir)), 0);
    assert.equal(box.log().split('udhcpc -i').length, before);

    // Removal stops the client and forgets its pid file.
    assert.equal(box.run(caddyAppNICReleaseScript(ifName, box.dir)), 0);
    assert.ok(!existsSync(path.join(box.dir, `youeye-udhcpc-${ifName}.pid`)));
  } finally {
    box.cleanup();
  }
});

test('a NIC with a fixed address is up only with that address', () => {
  const box = sandbox();
  try {
    writeFileSync(path.join(box.state, 'link'), '');
    const ifName = planCaddyAppNIC('actual-budget', 'yeapp1', {}).device.name;
    // The bridge answers 10.76.0.30: fine for that one, a failure for one it only begins like.
    assert.equal(box.run(caddyAppNICActivationScript(ifName, box.dir, '10.76.0.3')), 7);
    assert.equal(box.run(caddyAppNICActivationScript(ifName, box.dir, '10.76.0.30')), 0);
    const before = box.log().split('udhcpc -i').length;
    assert.equal(box.run(caddyAppNICActivationScript(ifName, box.dir, '10.76.0.30')), 0);
    assert.equal(box.log().split('udhcpc -i').length, before, 'left alone once it is right');
    for (const bad of ["10.76.0.30'; reboot", '', '10.76.0']) {
      assert.throws(() => caddyAppNICActivationScript(ifName, box.dir, bad), /Invalid Caddy app address/);
    }
  } finally {
    box.cleanup();
  }
});

test('activation fails loudly when no lease is obtained', () => {
  const box = sandbox();
  try {
    writeFileSync(path.join(box.state, 'link'), '');
    writeFileSync(path.join(box.state, 'no-lease'), '');
    assert.equal(box.run(caddyAppNICActivationScript('eth-0123456789a', box.dir)), 6);
    assert.ok(!existsSync(path.join(box.state, 'addr')));
  } finally {
    box.cleanup();
  }
});

test('activation scripts accept only planned interface names', () => {
  for (const bad of ['eth0; reboot', "eth-x'y", 'eth-' + 'a'.repeat(12), '']) {
    assert.throws(() => caddyAppNICActivationScript(bad), /Invalid/);
    assert.throws(() => caddyAppNICReleaseScript(bad), /Invalid/);
  }
});

test('Caddy NIC state needs the link up and an IPv4 address', () => {
  const up = { status: 'Running', network: { 'eth-a': { state: 'up', addresses: [{ family: 'inet', address: '10.76.0.30' }] } } };
  assert.equal(caddyAppNICIsActive(up, 'eth-a'), true);
  assert.equal(caddyAppNICIsActive(up, 'eth-b'), false);
  assert.equal(caddyAppNICIsActive({ network: { 'eth-a': { state: 'down', addresses: [] } } }, 'eth-a'), false);
  assert.equal(caddyAppNICIsActive({ network: { 'eth-a': { state: 'up', addresses: [{ family: 'inet6', address: 'fe80::1' }] } } }, 'eth-a'), false);
  assert.equal(caddyAppNICIsActive({ network: null }, 'eth-a'), false);
  // With a fixed address: that one, and no other beside it.
  assert.equal(caddyAppNICIsActive(up, 'eth-a', '10.76.0.30'), true);
  assert.equal(caddyAppNICIsActive(up, 'eth-a', '10.76.0.3'), false);
  up.network['eth-a'].addresses.push({ family: 'inet', address: '10.76.0.31' });
  assert.equal(caddyAppNICIsActive(up, 'eth-a', '10.76.0.30'), false);
});

test('attaching Caddy activates the NIC and removing it stops the DHCP client first', async () => {
  const source = await readFile(path.join(process.cwd(), 'src/lib/incus/app-network.ts'), 'utf8');
  const add = source.slice(source.indexOf('async function addCaddyToProvedAppNetwork'), source.indexOf('async function readCaddyState'));
  assert.ok(add.indexOf('Read back Caddy NICs') < add.indexOf('await activateCaddyAppNIC(ifName, bridgeName, address)'));
  const activate = source.slice(source.indexOf('async function activateCaddyAppNIC'), source.indexOf('export async function removeCaddyFromAppNetwork'));
  assert.match(activate, /state\.status !== 'Running' \|\| caddyAppNICIsActive\(state, ifName, address\)\) return/);
  assert.match(activate, /readOnlyAudit\.getStore\(\)\) throw/);
  const remove = source.slice(source.indexOf('export async function removeCaddyFromAppNetwork'), source.indexOf('// ─── Proxy Device Management'));
  assert.ok(remove.indexOf('caddyAppNICReleaseScript(ifName)') < remove.indexOf('applyInstanceDeviceMergePatch('));
});

// A process whose command line (/proc/<pid>/cmdline) reads `title`, as a DHCP client's would. `stubborn` ignores SIGTERM.
async function standIn(title: string, stubborn = false) {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', `process.title = ${JSON.stringify(title)};${stubborn ? " process.on('SIGTERM', () => {});" : ''} setInterval(() => {}, 1000); // ${'x'.repeat(title.length)}`], { stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  while (!readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').startsWith(title.split(' ')[0])) {
    if (Date.now() > deadline) throw new Error('stand-in did not set its title');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const exited = new Promise<string | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
  return { child, exited, running: () => child.exitCode === null && child.signalCode === null };
}

test('before a stop, every DHCP client of the app NICs ends: udhcpc with our hook, dhclient, and nothing else', async () => {
  const box = sandbox();
  const hook = path.join(box.dir, 'youeye-app-nic.udhcpc');
  const [a, b, gone] = ['seerr-to-jellyfin', 'seerr-to-sonarr', 'removed-peer'].map(id => planCaddyAppNIC(id, 'yeapp1', {}).device.name);
  const ours = await standIn(`udhcpc -i ${a} -s ${hook} -p ${box.dir}/youeye-udhcpc-${a}.pid -R -n -t 5 -T 2`);
  // Left behind by a NIC that was removed since: still ours (our hook), so it goes too.
  const orphan = await standIn(`udhcpc -i ${gone} -s ${hook} -p ${box.dir}/youeye-udhcpc-${gone}.pid -R -n -t 5 -T 2`);
  const dhclient = await standIn(`/sbin/dhclient ${b}`);
  const orphanDhclient = await standIn(`dhclient ${gone}`);
  // Not ours: the app's own DHCP client with its own script, and app processes that only name one.
  const foreign = await standIn(`udhcpc -i ${a} -s /usr/share/udhcpc/default.script`);
  const app = await standIn(`seerr --listen ${a} -s ${hook}`);
  const appNamingDhclient = await standIn(`seerr dhclient ${b} --watch`);
  writeFileSync(path.join(box.dir, `youeye-udhcpc-${a}.pid`), `${ours.child.pid}\n`);
  try {
    const output = execFileSync('sh', ['-c', appNICDhcpStopScript([a, b], { anyInterface: true, runDir: box.dir })], { encoding: 'utf8' });
    assert.equal(output.trim(), 'stopped 4');
    assert.equal(await ours.exited, 'SIGTERM', 'SIGTERM: udhcpc -R releases its lease');
    assert.equal(await orphan.exited, 'SIGTERM');
    assert.equal(await dhclient.exited, 'SIGTERM');
    assert.equal(await orphanDhclient.exited, 'SIGTERM');
    assert.ok(foreign.running() && app.running() && appNamingDhclient.running(), 'nothing else is touched');
    assert.ok(!existsSync(path.join(box.dir, `youeye-udhcpc-${a}.pid`)));
  } finally {
    for (const stand of [ours, orphan, dhclient, orphanDhclient, foreign, app, appNamingDhclient]) stand.child.kill('SIGKILL');
    box.cleanup();
  }
});

test('a removed connection ends only its own NIC\'s client; one that ignores SIGTERM is killed after 5 s', async () => {
  const box = sandbox();
  const hook = path.join(box.dir, 'youeye-app-nic.udhcpc');
  const [a, b] = ['sonarr-to-prowlarr', 'sonarr-to-qbittorrent'].map(id => planCaddyAppNIC(id, 'yeapp1', {}).device.name);
  const stubborn = await standIn(`udhcpc -i ${a} -s ${hook} -R`, true);
  const other = await standIn(`udhcpc -i ${b} -s ${hook} -R`);
  try {
    const started = Date.now();
    const output = execFileSync('sh', ['-c', appNICDhcpStopScript([a], { runDir: box.dir })], { encoding: 'utf8' });
    assert.equal(output.trim(), 'stopped 1');
    assert.equal(await stubborn.exited, 'SIGKILL');
    assert.ok(Date.now() - started >= 4000, 'it had its time to release the lease');
    assert.ok(other.running(), 'the other connection keeps its client');
  } finally {
    stubborn.child.kill('SIGKILL'); other.child.kill('SIGKILL');
    box.cleanup();
  }
});

test('with no client running the stop script says so and succeeds; it accepts only planned interface names', () => {
  const box = sandbox();
  try {
    const output = execFileSync('sh', ['-c', appNICDhcpStopScript(['eth-0123456789a'], { anyInterface: true, runDir: box.dir })], { encoding: 'utf8' });
    assert.equal(output.trim(), 'stopped 0');
  } finally {
    box.cleanup();
  }
  for (const bad of ['eth0; reboot', "eth-x'y", '']) assert.throws(() => appNICDhcpStopScript([bad]), /Invalid/);
});

test('an app ended by itself only when Incus\'s init and our own DHCP clients are all that is left', () => {
  const HOOK = '/tmp/youeye-app-nic.udhcpc';
  const NIC = 'eth-0123456789a';
  const client = `udhcpc -i ${NIC} -s ${HOOK} -p /tmp/youeye-udhcpc-${NIC}.pid -R -n -t 5 -T 2`;
  const look = (processes: Array<{ cmd?: string; state?: string; comm?: string }>) => {
    const box = sandbox();
    try {
      const add = (pid: number, cmd: string | undefined, state = 'S', comm = 'x') => {
        mkdirSync(path.join(box.dir, String(pid)));
        writeFileSync(path.join(box.dir, String(pid), 'stat'), `${pid} (${comm}) ${state} 1 1 1 0\n`);
        if (cmd !== undefined) writeFileSync(path.join(box.dir, String(pid), 'cmdline'), cmd.split(' ').map(word => `${word}\0`).join(''));
      };
      add(1, '/sbin/init');
      processes.forEach(({ cmd, state, comm }, index) => add(4_000_100 + index, cmd, state, comm));
      // The look's own shell is there too, under its own number.
      const own = `mkdir '${box.dir}'/$$ && echo "$$ (sh) S 0" > '${box.dir}'/$$/stat && printf 'sh\\0-c\\0' > '${box.dir}'/$$/cmdline\n`;
      return execFileSync('sh', ['-c', own + appEndedScript({ procDir: box.dir })], { encoding: 'utf8' }).trim();
    } finally {
      box.cleanup();
    }
  };
  assert.equal(look([{ cmd: client }]), 'ended');
  assert.equal(look([{ cmd: `/sbin/dhclient ${NIC}` }, { cmd: client }]), 'ended');
  assert.equal(look([{ cmd: client }, { cmd: '', state: 'Z', comm: 'node) (x' }]), 'ended', 'a process that already ended');
  assert.equal(look([{ cmd: client }, { cmd: 'node index.js' }]), '', 'the app is there');
  assert.equal(look([{ cmd: client }, {}]), '', 'a process that can not be read');
  assert.equal(look([{ cmd: client }, { cmd: `udhcpc -i ${NIC} -s /usr/share/udhcpc/default.script` }]), '', 'a DHCP client that is not ours');
  assert.equal(look([]), '', 'none of our clients: something else keeps it running');
});

test('app NIC interfaces: connection and Caddy NICs only', () => {
  const nic = planCaddyAppNIC('jellyfin', 'yeapp1', {});
  assert.deepEqual(appNICInterfaces({
    devices: { [nic.deviceName]: nic.device, root: { type: 'disk', path: '/' } },
    expanded_devices: { eth0: { type: 'nic', network: 'yeapp2', name: 'eth0' }, [nic.deviceName]: nic.device },
  }), [nic.device.name]);
  assert.deepEqual(appNICInterfaces({ devices: { eth0: { type: 'nic', network: 'yeapp2' } } }), []);
  assert.deepEqual(appNICInterfaces({ devices: null }), []);
});

function stopIO(instance: unknown, exec: (script: string) => Promise<{ exitCode: number; stdout: string }> = async () => ({ exitCode: 0, stdout: 'stopped 1\n' })) {
  const calls: string[] = [];
  return {
    calls,
    io: {
      incusRequest: async (method: string, route: string) => {
        calls.push(`${method} ${route}`);
        if (instance instanceof Error) throw instance;
        return instance as { type?: string; metadata?: unknown };
      },
      execShell: async (container: string, script: string, options: { timeout: number }) => {
        calls.push(`exec ${container} ${options.timeout}`);
        calls.push(script);
        return exec(script);
      },
    },
  };
}

test('the stop helper execs only in a running instance with an app NIC, and never fails the stop', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  const nic = planCaddyAppNIC('jellyfin', 'yeapp1', {});
  const running = { type: 'sync', metadata: { status: 'Running', devices: { [nic.deviceName]: nic.device } } };

  const plain = stopIO({ type: 'sync', metadata: { status: 'Running', devices: { eth0: { type: 'nic', network: 'yeapp2' } } } });
  await stopConnectionDhcpClients('app-seerr', plain.io);
  assert.deepEqual(plain.calls, ['GET /1.0/instances/app-seerr'], 'no NIC: no exec');

  const stopped = stopIO({ type: 'sync', metadata: { ...running.metadata, status: 'Stopped' } });
  await stopConnectionDhcpClients('app-seerr', stopped.io);
  assert.deepEqual(stopped.calls, ['GET /1.0/instances/app-seerr'], 'a stopped instance: no exec');

  const connected = stopIO(running);
  await stopConnectionDhcpClients('app-seerr', connected.io);
  assert.equal(connected.calls[1], 'exec app-seerr 8000');
  assert.match(connected.calls[2], new RegExp(`NICS='${nic.device.name}'; ANY='1'`));

  const only = stopIO(running);
  await stopConnectionDhcpClients('app-seerr', only.io, ['eth-0123456789a']);
  assert.equal(only.calls.length, 1, 'the named NIC is not on the instance: no exec');
  await stopConnectionDhcpClients('app-seerr', only.io, [nic.device.name]);
  assert.match(only.calls[3], new RegExp(`NICS='${nic.device.name}'; ANY=''`));

  // No shell (127), an exec that throws, Incus down, an error answer: the stop goes ahead.
  await stopConnectionDhcpClients('app-garage', stopIO(running, async () => ({ exitCode: 127, stdout: '' })).io);
  await stopConnectionDhcpClients('app-seerr', stopIO(running, async () => { throw new Error('exec failed'); }).io);
  await stopConnectionDhcpClients('app-seerr', stopIO(new Error('socket closed')).io);
  await stopConnectionDhcpClients('app-seerr', stopIO({ type: 'error', error: 'not found' }).io);
  assert.equal(warn.mock.callCount(), 2);
});

test('a removed connection ends its NIC\'s DHCP client before the NIC goes', async () => {
  const source = await readFile(path.join(process.cwd(), 'src/lib/incus/app-network.ts'), 'utf8');
  const revoke = source.slice(source.indexOf('export async function revokeBridgeAccess'));
  assert.ok(revoke.indexOf('stopConnectionDhcpClients(containerName, { incusRequest, execShell }, [devices[deviceName].name ?? connectionInterface(targetAppId)])')
    < revoke.indexOf("incusRequest('PUT', `/1.0/instances/${containerName}`"));
});

test('the other clean stops and restarts end the clients before they ask Incus', async () => {
  const read = (file: string) => readFile(path.join(process.cwd(), file), 'utf8');
  const before = (source: string, from: string, first: string, then: string) => {
    const body = source.slice(source.indexOf(from));
    assert.ok(body.indexOf(first) >= 0 && body.indexOf(then) >= 0, `${from}: ${first} and ${then}`);
    assert.ok(body.indexOf(first) < body.indexOf(then), `${from}: ${first} before ${then}`);
  };
  // A reinstall's retained copy of a running app, and a connection's restart of its consumer.
  before(await read('src/lib/admission/retained-runtime.ts'), "if (source.status !== 'Stopped')",
    'await endConnectionDhcpClients(binding.sourceName)', "action: 'stop'");
  // A connection's restart of its consumer goes through the shared restart, whose clean stop ends them first.
  before(await read('src/lib/bridges/manager.ts'), 'async function restartInstanceExact',
    "await restartContainer(containerName, { timeoutSec: 30, clean: true, reason: 'connection restart' })", "'GET'");
  before(await read('src/lib/incus/snapshot.ts'), 'export async function stopContainer(',
    'await endConnectionDhcpClients(name)', "action: 'stop'");
  // The UI language reaching an app: the reconfigure engine's render and restart (the app values' restart, whose
  // clean stops end them first).
  before(await read('src/lib/language/service.ts'), 'async function defaultLanguageAppDeps', 'applyLanguageToApp', 'write: (app, locale) => applyLanguageToApp(app.appId, locale)');
  before(await read('src/lib/reconfigure/index.ts'), 'export async function applyLanguageToApp', 'await renameRender(', 'await writer.restart(meta, restarting)');
  before(await read('src/lib/market/app-inputs-settings.ts'), 'restart: async (meta, originalRunning)',
    'await stopContainerOrForce(name', 'await startContainer(name)');
  before(await read('src/lib/market/propagation.ts'), 'export async function writeAppEnvironment',
    'await stopContainerOrForce(name', 'await startContainer(name)');
  // Caddy's restart from Health and its repair (both through updateInstanceState): a clean stop or restart only.
  const server = await read('src/lib/incus/server.ts');
  before(server, 'export async function updateInstanceState',
    "if (!force && (action === 'stop' || action === 'restart'))", "await incusRequest('PUT'");
  before(server, 'export async function updateInstanceState',
    'await stopConnectionDhcpClients(name, { incusRequest, execShell })', "await incusRequest('PUT'");
});
