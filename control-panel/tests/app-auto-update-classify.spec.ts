/**
 * How an automatic app update ended (`lib/market/auto-update/classify.ts`): busy, installed, held, skipped (failed
 * before the apply phase, nothing changed) or failed (after it: rolled back, or waiting for recovery).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAutomaticUpdate } from '../src/lib/market/auto-update/classify';

const operation = (overrides: Record<string, unknown> = {}) => ({ committed: false, rolledBack: false, pending: false, recoveryRequired: false, ...overrides });

test('a busy app or update queue is busy, not a failure', () => {
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, busy: true }), { kind: 'busy' });
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'operation_in_progress' } }), { kind: 'busy' });
  // The app queue stopped (the Control Panel's start gave up): nothing tried, no skipped night counted against the app.
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, thrownCode: 'queue_stopped' }), { kind: 'busy' });
});

test('a committed operation or a successful result is installed; no change is unchanged', () => {
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: true, previousVersion: '1', newVersion: '2' }, operation: operation({ committed: true }) }),
    { kind: 'installed', from: '1', to: '2' });
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: true, unchanged: true } }), { kind: 'unchanged' });
  // The shared folders the app started using go with it (into the history entry).
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: true, previousVersion: '1', newVersion: '2', addedSharedFolders: ['media'] },
    operation: operation({ committed: true }) }), { kind: 'installed', from: '1', to: '2', addedSharedFolders: ['media'] });
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: true, previousVersion: '1', newVersion: '2', addedSharedFolders: [] } }),
    { kind: 'installed', from: '1', to: '2' });
});

test('an update that needs the owner is held', () => {
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, thrownCode: 'input-required' }), { kind: 'held', code: 'input-required' });
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'setup-changed' } }), { kind: 'held', code: 'setup-changed' });
});

test('a failure before the apply phase is skipped (not started), with its code', () => {
  assert.deepEqual(classifyAutomaticUpdate({
    result: { success: false, errorCode: 'insufficient-recovery-capacity' },
    operation: operation({ rolledBack: true, errorCode: 'insufficient-recovery-capacity' }), reachedApply: false,
  }), { kind: 'not-started', code: 'insufficient-recovery-capacity' });
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true }), { kind: 'not-started', code: 'update-error' });
});

test('a failure after the apply phase is rolled back, or waits for recovery', () => {
  assert.deepEqual(classifyAutomaticUpdate({
    result: { success: false, errorCode: 'health-check-failed' }, operation: operation({ rolledBack: true }), reachedApply: true,
  }), { kind: 'rolled-back', code: 'health-check-failed' });
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, operation: operation({ recoveryRequired: true, pending: true }), reachedApply: true }),
    { kind: 'recovery-required', code: 'recovery-required' });
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, operation: operation({ pending: true }), reachedApply: false }),
    { kind: 'recovery-required', code: 'recovery-required' });
});

test('an update the owner made while this one waited is not this one\'s: it finds the app up to date', () => {
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: true, unchanged: true }, operation: operation({ committed: true }) }), { kind: 'unchanged' });
});

test('a version that changes how the app is reached waits for the owner; another version on offer by then is not started', () => {
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'web-page-changed' } }), { kind: 'held', code: 'web-page-changed' });
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'version-changed' } }), { kind: 'not-started', code: 'version-changed' });
});

test('an update that changed nothing and whose app is started again in the background is not started; one that applied still waits for recovery', () => {
  const recovering = operation({ pending: true, recovering: true });
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'writer-stop-timeout' }, operation: recovering, reachedApply: false }),
    { kind: 'not-started', code: 'writer-stop-timeout' });
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, operation: recovering, reachedApply: true }), { kind: 'recovery-required', code: 'recovery-required' });
});
