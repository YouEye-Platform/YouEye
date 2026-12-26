import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { appNICDhcpStopScript } from '../src/lib/incus/app-network-caddy-nic';

// A System update stops the apps from Spine, which ends the DHCP clients the Control Panel started for app connections
// with a script of its own (`coreNICDhcpStopScript`). A client the two describe differently keeps its container
// running until the stop's time limit.
test("Spine ends the app connections' DHCP clients with the Control Panel's own script", () => {
  const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
  const source = readFileSync(join(root, '../spine/internal/systemupdate/core_checkpoint_dhcp.go'), 'utf8');
  const script = /const coreNICDhcpStopScript = `([^`]+)`/.exec(source)?.[1];
  assert.ok(script, 'Spine has no coreNICDhcpStopScript');
  const names = ['eth-0123456789a', 'eth-ba9876543210'.slice(0, 15)];
  assert.equal(script.replace('__NICS__', names.join(' ')), appNICDhcpStopScript(names, { anyInterface: true }));
  assert.match(source, /regexp\.MustCompile\(`\^eth-\[0-9a-f\]\{11\}\$`\)/);
});
