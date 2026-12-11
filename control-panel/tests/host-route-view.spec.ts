import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { HOST_ROUTE_VIEW } from '../src/lib/incus/app-network';

// Spine creates youeye-control with the host route view (`ControlSpec` in spine/internal/corepart/parts.go); the
// Control Panel refuses one that differs from HOST_ROUTE_VIEW, and every app network with it. A view without
// `readonly` failed app-network reconcile on every fresh install of the OCI line.
test("Spine's host route view is exactly the one the Control Panel accepts", () => {
  const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
  const parts = readFileSync(join(root, '../spine/internal/corepart/parts.go'), 'utf8');
  const line = parts.split('\n').find((text) => text.trimStart().startsWith('"youeye-host-ipv4-routes":'));
  assert.ok(line, 'ControlSpec has no youeye-host-ipv4-routes device');
  const body = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'));
  const device = Object.fromEntries([...body.matchAll(/"([^"]+)":\s*"([^"]*)"/g)].map((match) => [match[1], match[2]]));
  assert.deepEqual(device, { ...HOST_ROUTE_VIEW });
});
