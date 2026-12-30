/**
 * A fresh box logged "app-update journals could not be inspected; platform reconciliation remains stopped"
 * twice before setup. The Control Panel starts during the first deploy, before PostgreSQL exists; reading the journal
 * succeeded, but closing the damaged-receipt alarm in the health registry (PostgreSQL) threw, and the start stopped
 * before the maintenance loops, the app reconciler and the health monitor.
 */
import { transient } from '../src/lib/market/startup-failure';
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './fixtures/market-world';

function operations(state: { recoveryError?: Error; records?: any[]; damaged?: any[]; resolve: () => Promise<void>;
  boxReady?: boolean }) {
  const observed: string[] = [];
  const mod = load('src/lib/market/update-operations.ts', {
    './startup-failure': { transient },
    './box-ready': { boxReady: async () => state.boxReady ?? true },
    './install-tracker': { logOperationFailure: () => {} },
    './update-admission': {
      appUpdateJournalStore: () => ({ read: () => state.records?.[0],
        scan: () => ({ records: state.records ?? [], damaged: state.damaged ?? [] }), prune: () => false }),
      withAppLifecycle: () => { throw state.recoveryError ?? new Error('no recovery expected'); },
    },
    './update-transaction': { updateChangedNothing: () => false }, './update-provider': {}, '../pointer/release-metadata': {}, './update-release-metadata': {},
    '@/lib/health/issues': {
      resolveIssue: async () => state.resolve(),
      observeIssue: async (issue: { id: string }) => {
        await state.resolve();
        observed.push(issue.id);
      },
    },
  });
  return { reconcile: () => mod.reconcileAppUpdateOperations() as Promise<void>, observed };
}

const noDatabase = async () => { throw new Error('psql: connection to server on socket failed: youeye-postgres does not exist'); };

test('an empty journal is inspected on a box without PostgreSQL yet (before the first deploy finishes)', async () => {
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    await operations({ resolve: noDatabase }).reconcile();
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /health registry can't be read yet.*youeye-postgres does not exist/);
});

test('with the registry up the alarm is closed, and nothing is logged', async () => {
  let resolved = 0;
  await operations({ resolve: async () => { resolved++; } }).reconcile();
  assert.equal(resolved, 1);
});

test('a damaged receipt still fails closed without the registry: its alarm can not be recorded, so the start stops', async () => {
  // Naming an app: the alarm (which refuses that app's updates) must be recorded, so a missing registry fails the start.
  await assert.rejects(operations({ damaged: [{ file: 'wiki_x.json', appId: 'wiki' }], resolve: noDatabase }).reconcile(),
    /youeye-postgres does not exist/);
  // Naming no app: refused whatever the registry does.
  await assert.rejects(operations({ damaged: [{ file: 'x.json' }], resolve: async () => {} }).reconcile(),
    /names no app is damaged/);
});

test('a transport failure during per-app recovery reaches the startup retry loop', async () => {
  const error = new Error('recovery', { cause: Object.assign(new Error('offline'), { name: 'SpineTransportError' }) });
  await assert.rejects(operations({ records: [{ appId: 'wiki', id: 'one' }], recoveryError: error,
    resolve: async () => {} }).reconcile(), e => e === error);
});

test('the same failure on a box that is still starting holds nothing: that update is tried again later', async () => {
  const error = new Error('recovery', { cause: Object.assign(new Error('offline'), { name: 'SpineTransportError' }) });
  const box = operations({ records: [{ appId: 'wiki', id: 'two' }], recoveryError: error, boxReady: false,
    resolve: async () => {} });
  await box.reconcile();
  assert.deepEqual(box.observed, [], 'no alarm yet');
});
