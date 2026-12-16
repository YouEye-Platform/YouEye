/**
 * An install with AI Settings on that YouEye AI cannot serve fails with the reason in plain words and its own code,
 * wherever it is asked (route, job's turn, engine), never as the generic "Installation failed".
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installErrorCode, sensitivitySafeInstallError } from '../src/lib/market/install-tracker';
import { ManagedAIRefusalError, MANAGED_AI_REFUSALS, MANAGED_AI_RESTORE_REFUSALS, isManagedAIRefusal } from '../src/lib/market/managed-ai-refusal';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();

test('the install stream and the tracker show the refusal\'s own words and code', () => {
  const refusal = new ManagedAIRefusalError('ai-no-model');
  assert.equal(sensitivitySafeInstallError(refusal), 'YouEye AI has no model yet: add a provider in Settings → AI, or install with AI off');
  assert.equal(installErrorCode(refusal), 'ai-no-model');
  // Wrapped by the install's own failure, as the engine's rollback does.
  const wrapped = new Error('Installation failed', { cause: new ManagedAIRefusalError('ai-group-unavailable') });
  assert.equal(sensitivitySafeInstallError(wrapped), MANAGED_AI_REFUSALS['ai-group-unavailable']);
  assert.equal(installErrorCode(wrapped), 'ai-group-unavailable');
  // Any other error keeps the generic words: a provider's text never reaches the screen.
  assert.notEqual(sensitivitySafeInstallError(new Error('provider said: key sk-123 is invalid')), 'provider said: key sk-123 is invalid');
  assert.equal(isManagedAIRefusal(Object.assign(new Error('x'), { name: 'ManagedAIRefusalError', code: 'made-up' })), false);
});

test('the engine\'s own AI check refuses with those words: no default group or no model is "no model yet", a picked group gone is its own', () => {
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const check = engine.slice(engine.indexOf('async function preflightManagedAISelection('), engine.indexOf('export async function assertManagedAISelectable('));
  assert.match(check, /if \(!selected\) throw new ManagedAIRefusalError\(picked \? 'ai-group-unavailable' : 'ai-no-model'\);/);
  assert.match(check, /enabledModelCount === 0\) throw new ManagedAIRefusalError\('ai-no-model'\);/);
  assert.doesNotMatch(check, /throw new Error\('The selected AI model group/);
});

test('an app restore refused by the AI check says so in a restore\'s words: nothing to pick, nothing installed', () => {
  for (const code of ['ai-no-model', 'ai-group-unavailable'] as const) {
    const refusal = new ManagedAIRefusalError(code, 'restore');
    assert.equal(refusal.code, code);
    assert.equal(isManagedAIRefusal(refusal), true);
    assert.equal(refusal.message, MANAGED_AI_RESTORE_REFUSALS[code]);
    assert.doesNotMatch(refusal.message, /pick another|install with AI off/);
    assert.match(refusal.message, /restore/);
  }
  const preflight = readFileSync(path.join(root, 'src/lib/backup/app-restore-preflight.ts'), 'utf8');
  const check = preflight.slice(preflight.indexOf('export async function assertManifestRestorable('));
  assert.match(check, /if \(isManagedAIRefusal\(error\)\) throw new ManagedAIRefusalError\(error\.code, 'restore'\);/);
});
