import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

// With Node's 250 ms per-address connect attempt, a registry ~300 ms away never connected and every app
// update failed its registry check. The Control Panel raises it at process start, as the UI does.
test('the Control Panel raises the connect attempt timeout before anything else starts, in both modes', async () => {
  const instrumentation = await readFile(path.join(process.cwd(), 'src/instrumentation.ts'), 'utf8');
  const nodeRuntime = instrumentation.indexOf('if (process.env.NEXT_RUNTIME === "nodejs")');
  const raise = instrumentation.indexOf('net.setDefaultAutoSelectFamilyAttemptTimeout(2000)');

  assert.ok(nodeRuntime >= 0, 'register() keeps its Node runtime branch');
  assert.ok(raise > nodeRuntime, 'the timeout is raised inside the Node runtime branch');
  for (const later of ['deferCoreStartup(register)', 'process.env.IDENTITY_SERVICE', '/opt/youeye-control-data/telemetry.json', 'startVersionChecker()']) {
    const at = instrumentation.indexOf(later);
    assert.ok(at > raise, `the timeout is raised before ${later}`);
  }
});
