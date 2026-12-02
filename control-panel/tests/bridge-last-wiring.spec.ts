/**
 * The connection record's optional `lastWiring` (how its connect file last went) is v1-compatible. A record
 * without it reads as before; a stored value this release cannot show is dropped on read, never a reason to refuse
 * the whole store (every connection would stop working).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './fixtures/market-world';

function store(records: unknown[]) {
  const file = JSON.stringify(records);
  return load('src/lib/bridges/store.ts', {
    'fs/promises': {
      lstat: async (p: string) => ({ isDirectory: () => !p.endsWith('.json'), isFile: () => p.endsWith('.json') }),
      chmod: async () => {}, mkdir: async () => {}, readFile: async () => file,
    },
    fs: { existsSync: () => true },
    './atomic-json-store': { writeJsonAtomically: async () => {} },
    '../incus/app-network-ipam': { withAppNetworkOperationLock: async (_l: string, _o: string, work: () => Promise<unknown>) => work() },
  });
}

const record = (extra: Record<string, unknown> = {}) => ({
  id: 'radarr-to-prowlarr', from: 'radarr', to: 'prowlarr', direction: 'one-way', approved: true, active: true,
  envMappings: [], approvedBy: 'bundle', approvedAt: '2026-12-01T00:00:00Z', ...extra,
});

test('lastWiring is kept when valid, absent on older records, and dropped (not fatal) when unreadable', async () => {
  const failed = { state: 'failed', at: '2026-12-02T10:00:00.000Z', startedAt: '2026-12-02T09:59:40.000Z', step: 'connect-prowlarr step 2 (http)', reason: 'API Key is invalid' };
  const [kept] = await store([record({ lastWiring: failed })]).loadBridges();
  assert.deepEqual({ ...kept.lastWiring }, failed);
  const [older] = await store([record()]).loadBridges();
  assert.equal(older.lastWiring, undefined);
  for (const bad of [{ state: 'maybe', at: 'x' }, { state: 'ok' }, 'failed', { state: 'failed', at: 'x', reason: 7 }, { state: 'ok', at: 'x', reason: 'r'.repeat(5000) }, { state: 'ok', at: 'x', startedAt: 7 }, { state: 'ok', at: 'x', startedAt: 's'.repeat(65) }]) {
    const [read] = await store([record({ lastWiring: bad })]).loadBridges();
    assert.equal(read.id, 'radarr-to-prowlarr', 'the record still loads');
    assert.equal('lastWiring' in read, false, `dropped: ${JSON.stringify(bad).slice(0, 40)}`);
  }
});
