import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { forgetDashboardTimezone, giveDashboardTimezone } from '../src/lib/ui/timezone';

test('the dashboard is given a zone once; Repair forgets it so it is given again', async () => {
  forgetDashboardTimezone();
  const pushed: string[] = [];
  const push = async (zone: string) => { pushed.push(zone); };
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push), true);
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push), true);
  assert.deepEqual(pushed, ['Europe/Berlin']);
  forgetDashboardTimezone();
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push), true);
  assert.equal(await giveDashboardTimezone('Australia/Melbourne', push), true);
  assert.deepEqual(pushed, ['Europe/Berlin', 'Europe/Berlin', 'Australia/Melbourne']);
});

test('a failed hand-over never throws, is said once per zone, and is tried again', async () => {
  forgetDashboardTimezone();
  const logs: string[] = [];
  let fails = true;
  const pushed: string[] = [];
  const push = async (zone: string) => { if (fails) throw new Error('the dashboard answered 503'); pushed.push(zone); };
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push, line => logs.push(line)), false);
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push, line => logs.push(line)), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /not given Europe\/Berlin yet .*503/);
  fails = false;
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push, line => logs.push(line)), true);
  assert.deepEqual(pushed, ['Europe/Berlin']);
});

test('Repair gives the dashboard the zone apps get, after its UI step and before YouEye AI, without failing on it', () => {
  const deployer = readFileSync(new URL('../src/lib/infrastructure/deployer.ts', import.meta.url), 'utf8');
  const reconcile = deployer.slice(deployer.indexOf('export async function reconcileInfrastructure'));
  const ui = reconcile.indexOf("failReconcile(5, 'YouEye UI reconciliation failed'");
  const zone = reconcile.indexOf('await giveDashboardTimezone(await readPlatformTimezone());');
  const pointer = reconcile.indexOf('// ─── Step 6: Pointer AI service');
  assert.ok(ui > 0 && zone > ui && pointer > zone);
  assert.match(reconcile.slice(ui, zone), /forgetDashboardTimezone\(\);/);
});

test('the bridge call names the dashboard route and the token header', () => {
  const source = readFileSync(new URL('../src/lib/ui/timezone.ts', import.meta.url), 'utf8');
  assert.match(source, /\/api\/ui-bridge\/timezone/);
  assert.match(source, /'X-UI-Bridge-Token': token/);
  assert.match(source, /method: 'PUT'/);
});

test('a full restore makes the next tick give the dashboard the zone again, even the same one', async () => {
  const restore = readFileSync(new URL('../src/lib/backup/full-restore.ts', import.meta.url), 'utf8');
  const step = restore.slice(restore.indexOf("await runStep('restore-databases'"));
  const databases = step.indexOf('await replacePlatformDatabase(dbName, dump);');
  const forget = step.indexOf('} finally {\n        forgetDashboardTimezone();');
  const next = step.indexOf("await runStep('restore-retained-apps'");
  // In a finally around the dumps: also a failure after the dashboard's database was replaced forgets the zone.
  assert.ok(databases > 0 && forget > databases && next > forget);

  forgetDashboardTimezone();
  const pushed: string[] = [];
  const push = async (zone: string) => { pushed.push(zone); };
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push), true);
  forgetDashboardTimezone(); // what the restore step does once youeye_ui is back
  assert.equal(await giveDashboardTimezone('Europe/Berlin', push), true);
  assert.deepEqual(pushed, ['Europe/Berlin', 'Europe/Berlin']);
});
