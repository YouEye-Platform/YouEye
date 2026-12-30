/**
 * "Apps wait for …" (lib/incus/app-network.ts notePlatformContainers): one warning per YouEye part that apps have waited
 * for longer than 5 minutes. It closes once the part is back, whatever other app was busy in that pass.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

const nodeRequire = createRequire(import.meta.url);
const DASHBOARD = 'market.app-network-part.youeye-ui';
const MINUTE = 60_000;

function health(t: test.TestContext) {
  const registry = globalThis as { __youeyePlatformPartsAwaited?: unknown };
  delete registry.__youeyePlatformPartsAwaited;
  t.after(() => { delete registry.__youeyePlatformPartsAwaited; });
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const open = new Map<string, string>();
  const network = loadSource('lib/incus/app-network.ts', (name) => name === '@/lib/health/issues' ? {
    observeIssue: async (issue: { id: string; body: string }) => { open.set(issue.id, issue.body); },
    resolveIssue: async (id: string) => { open.delete(id); },
  } : name.startsWith('node:') || ['crypto', 'path', 'fs', 'fs/promises', 'net'].includes(name) ? nodeRequire(name) : {});
  return {
    open,
    /** One pass: the apps that waited for the dashboard, and those it could not look at; then `minutes` go by. */
    async pass(waiting: string[], skipped: string[], minutes = 0) {
      await network.notePlatformContainers(new Map(waiting.length ? [['youeye-ui', waiting]] : []), skipped);
      t.mock.timers.setTime(Date.now() + minutes * MINUTE);
    },
  };
}

test('the part is back while an app that never waited for it is busy: the warning closes, and the next short absence starts at zero', async (t) => {
  const box = health(t);
  await box.pass(['notes'], [], 6);
  await box.pass(['notes'], [], 1);
  assert.match(box.open.get(DASHBOARD)!, /notes/);
  await box.pass([], ['memos'], 1);
  assert.equal(box.open.has(DASHBOARD), false);
  await box.pass(['notes'], ['memos'], 4);
  await box.pass(['notes'], ['memos']);
  assert.equal(box.open.has(DASHBOARD), false, 'gone for 4 minutes this time');
});

test('a busy app that did wait for the part keeps its warning until it can be looked at', async (t) => {
  const box = health(t);
  await box.pass(['notes', 'wiki'], [], 6);
  await box.pass(['notes', 'wiki'], [], 1);
  // Notes no longer waits; the wiki is being updated.
  await box.pass([], ['wiki'], 1);
  assert.ok(box.open.has(DASHBOARD));
  await box.pass([], ['wiki', 'memos'], 1);
  assert.ok(box.open.has(DASHBOARD), 'it is still the wiki');
  await box.pass([], ['memos'], 1);
  assert.equal(box.open.has(DASHBOARD), false);
});

test('an app that waited, then was busy while another still waited, is not forgotten', async (t) => {
  const box = health(t);
  await box.pass(['notes', 'wiki'], [], 6);
  await box.pass(['notes'], ['wiki'], 1);
  await box.pass([], ['wiki'], 1);
  assert.ok(box.open.has(DASHBOARD));
});

test('after a start of the Control Panel who waited is unknown: a part that is back closes a warning left open', async (t) => {
  const box = health(t);
  box.open.set(DASHBOARD, 'from before the start');
  await box.pass([], ['wiki']);
  assert.equal(box.open.has(DASHBOARD), false);
});
