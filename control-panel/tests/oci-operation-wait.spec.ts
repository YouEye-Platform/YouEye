import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');

// The wait itself (terminal states, ≤30 s chunks, the bound) is tested in incus-operations.spec.ts.
test('large OCI imports wait up to thirty minutes, through the one operation wait', () => {
  const source = readFileSync(path.join(root, 'src/lib/infrastructure/oci-deployer.ts'), 'utf8');
  assert.match(source, /waitForIncusOperation\(result, 1800, 'Operation'\)/);
  assert.doesNotMatch(source, /\/wait\?timeout=/);
});
