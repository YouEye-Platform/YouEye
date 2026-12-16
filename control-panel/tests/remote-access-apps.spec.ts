// The away-from-home test apps (tests/fixtures/remote-access: Tailscale, NetBird and Pangolin as a small market):
// they build as a market, compile with remote_access:, and their status commands say each state the way YouEye
// reads it (src/lib/market/remote-access.ts parseStatusOutput), run here against stand-ins of the VPN apps' CLIs.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildMarket } from '../scripts/market-build';
import { loadApp } from '../src/lib/market/app-format/compile';
import { parseStatusOutput } from '../src/lib/market/remote-access';
import type { AppManifest } from '../src/lib/market/types';

const controlRoot = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');
const MARKET = path.join(controlRoot, 'tests/fixtures/remote-access');
const APPS = ['tailscale', 'netbird', 'pangolin'] as const;

function manifest(id: (typeof APPS)[number]): AppManifest {
  return loadApp({ manifest: readFileSync(path.join(MARKET, 'apps', id, 'youeye-app.yaml'), 'utf8') });
}

function main(app: AppManifest) {
  const container = app.containers.find((entry) => entry.primary);
  assert.ok(container);
  return container;
}

/** Run an app's status command with a stand-in `cli` that prints `output` and exits with `exitCode`. */
function runStatus(t: TestContext, app: AppManifest, cli: string, output: string, env: Record<string, string>, exitCode = 0) {
  const bin = mkdtempSync(path.join(tmpdir(), 'remote-access-cli-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(path.join(bin, 'out'), output);
  writeFileSync(path.join(bin, cli), `#!/bin/sh\ncat "${path.join(bin, 'out')}"\nexit ${exitCode}\n`);
  chmodSync(path.join(bin, cli), 0o755);
  const argv = app.capabilities?.remote_access?.status;
  assert.ok(argv?.length, `${app.id} has a status command`);
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, ...env }, timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const status = parseStatusOutput(result.stdout, result.status ?? 1);
  return { line: result.stdout.trim(), ...status };
}

test('the three away-from-home apps build as a market', () => {
  const built = buildMarket(MARKET, { commit: '0123abcd', sequence: 1795000000 });
  assert.equal(built.summary.apps, 3);
});

test('each compiles as an away-from-home app with no web page, on the internet, from a pinned image', () => {
  for (const id of APPS) {
    const app = manifest(id);
    const container = main(app);
    assert.ok(app.capabilities?.remote_access, id);
    assert.equal(container.port, undefined, id);
    assert.equal(container.network, 'internet', id);
    assert.match(container.image, /@sha256:[0-9a-f]{64}$/, id);
    assert.ok(container.healthCheck, `${id} has a health command`);
  }
});

test('Tailscale advertises the routes and exit node the switches set, never serves or funnels', () => {
  const app = manifest('tailscale');
  const env = app.env_mapping ?? {};
  assert.equal(app.capabilities?.remote_access?.routes, 'advertised');
  assert.equal(app.capabilities?.remote_access?.exitNode, true);
  assert.equal(env.TS_ROUTES, '${remote_access.routes}');
  assert.equal(env.TS_EXTRA_ARGS, '--login-server=${input.login_server} --advertise-exit-node=${remote_access.exit_node}');
  assert.equal(env.TS_AUTH_ONCE, 'false', 'every start applies every flag (a switch, the control server)');
  assert.equal(env.TS_USERSPACE, 'true');
  assert.equal(env.TS_STATE_DIR, '/var/lib/tailscale');
  assert.ok(!('TS_SERVE_CONFIG' in env), 'a serve config can turn on Funnel');
  assert.match(env.TS_HOSTNAME ?? '', /^\$\{platform\.domain\}$/, 'a site name with spaces is refused by tailscale up');
});

test('NetBird and Pangolin are set up in their dashboards', () => {
  for (const id of ['netbird', 'pangolin'] as const) {
    const app = manifest(id);
    assert.equal(app.capabilities?.remote_access?.routes, 'dashboard', id);
    assert.equal(app.capabilities?.remote_access?.exitNode, undefined, id);
  }
  assert.equal(manifest('netbird').env_mapping?.NB_USE_NETSTACK_MODE, 'true');
  // A refused setup key keeps the daemon (and the app) running, so its page says so instead of a restart loop.
  const netbirdCommand = main(manifest('netbird')).command ?? '';
  assert.match(netbirdCommand, /netbird service run &/);
  assert.match(netbirdCommand, /until netbird up; do sleep 300 & wait \$!; done/);
  assert.equal(manifest('netbird').env_mapping?.YOUEYE_ROUTES, '${remote_access.routes}');
});

const tailscaleJSON = (value: Record<string, unknown>) => `${JSON.stringify(value, null, 2)}\n`;

test('Tailscale status: sign-in, approve, route to approve, connected, starting', (t) => {
  const app = manifest('tailscale');
  const env = { TS_ROUTES: '192.168.1.20/32' };
  const link = 'https://login.tailscale.com/a/abc123';
  let status = runStatus(t, app, 'tailscale', tailscaleJSON({ BackendState: 'NeedsLogin', AuthURL: link, Self: {} }), env);
  assert.equal(status.state, 'sign-in');
  assert.equal(status.url, link);

  status = runStatus(t, app, 'tailscale', tailscaleJSON({ BackendState: 'NeedsLogin', AuthURL: '', Self: {} }), env);
  assert.equal(status.state, 'starting');

  status = runStatus(t, app, 'tailscale', tailscaleJSON({ BackendState: 'NeedsMachineAuth', AuthURL: '' }), env);
  assert.equal(status.state, 'waiting');

  const running = (routes: string[] | null) => tailscaleJSON({
    BackendState: 'Running', AuthURL: '', Self: { ID: 'n1', PrimaryRoutes: routes }, CurrentTailnet: { Name: 'home@example.org', MagicDNSSuffix: 'tail1.ts.net' },
  });
  status = runStatus(t, app, 'tailscale', running(null), env);
  assert.equal(status.state, 'waiting');
  assert.match(status.message ?? '', /Approve the route 192\.168\.1\.20\/32 in the Tailscale admin console/);
  assert.equal(status.account, 'home@example.org');

  status = runStatus(t, app, 'tailscale', running(['192.168.1.20/32']), env);
  assert.deepEqual([status.state, status.account], ['connected', 'home@example.org']);

  // The whole home network on: the /24 must be approved too.
  status = runStatus(t, app, 'tailscale', running(['192.168.1.20/32']), { TS_ROUTES: '192.168.1.0/24' });
  assert.equal(status.state, 'waiting');

  status = runStatus(t, app, 'tailscale', '', env, 1);
  assert.equal(status.state, 'starting', 'tailscaled not up yet');
});

test('Tailscale status: a quote in the tailnet name keeps the line JSON', (t) => {
  const status = runStatus(t, manifest('tailscale'), 'tailscale', tailscaleJSON({
    BackendState: 'Running', Self: { PrimaryRoutes: ['10.0.0.2/32'] }, CurrentTailnet: { Name: 'Bob\'s "home"' },
  }), { TS_ROUTES: '10.0.0.2/32' });
  assert.equal(status.state, 'connected');
  assert.ok(JSON.parse(status.line), status.line);
});

const netbirdStatus = (lines: string[]) => `OS: linux/amd64\nDaemon version: 0.85.1\nCLI version: 0.85.1\n${lines.join('\n')}\n`;

test('NetBird status: refused key, no management, network to add, connected', (t) => {
  const app = manifest('netbird');
  const env = { YOUEYE_ROUTES: '192.168.1.20/32' };
  let status = runStatus(t, app, 'netbird', 'Daemon status: NeedsLogin\n\nRun UP command to log in with SSO (interactive login):\n\n netbird up \n', env);
  assert.equal(status.state, 'error');
  assert.match(status.message ?? '', /new setup key/);

  status = runStatus(t, app, 'netbird', 'Daemon status: SessionExpired\n', env);
  assert.equal(status.state, 'error');

  status = runStatus(t, app, 'netbird', netbirdStatus(['Management: Disconnected, reason: rpc error: code = Unavailable desc = "no route"', 'Networks: -']), env);
  assert.equal(status.state, 'error');
  assert.match(status.message ?? '', /cannot reach its management server: Disconnected, reason: rpc error/);
  assert.ok(JSON.parse(status.line), 'quotes in the reason are dropped');

  status = runStatus(t, app, 'netbird', netbirdStatus(['Management: Connected', 'Signal: Connected', 'Networks: -', 'Peers count: 0/0 Connected']), env);
  assert.equal(status.state, 'waiting');
  assert.match(status.message ?? '', /add a network with the resource 192\.168\.1\.20\/32 and this server as its routing peer/);

  // Another peer's network is not this server's.
  status = runStatus(t, app, 'netbird', netbirdStatus(['Management: Connected', 'Networks: 192.168.1.0/24']), env);
  assert.equal(status.state, 'waiting');

  status = runStatus(t, app, 'netbird', netbirdStatus(['Management: Connected', 'Networks: 0.0.0.0/0, 192.168.1.20/32, ::/0']), env);
  assert.equal(status.state, 'connected');

  status = runStatus(t, app, 'netbird', '', env, 1);
  assert.equal(status.state, 'starting', 'the daemon is not up yet');
});

test('Pangolin status: connected while Newt\'s health file is there', (t) => {
  const argv = manifest('pangolin').capabilities?.remote_access?.status;
  assert.ok(argv);
  const script = argv[2];
  assert.match(script, /\[ -f \/tmp\/healthy \]/);
  // The file's place is set by HEALTH_FILE.
  assert.equal(manifest('pangolin').env_mapping?.HEALTH_FILE, '/tmp/healthy');
  const missing = parseStatusOutput(spawnSync('sh', ['-c', script.replaceAll('/tmp/healthy', '/nonexistent/healthy')], { encoding: 'utf8' }).stdout, 0);
  assert.equal(missing.state, 'starting');
  const dir = mkdtempSync(path.join(tmpdir(), 'remote-access-newt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'healthy'), 'ok');
  const present = parseStatusOutput(spawnSync('sh', ['-c', script.replaceAll('/tmp/healthy', path.join(dir, 'healthy'))], { encoding: 'utf8' }).stdout, 0);
  assert.equal(present.state, 'connected');
});
