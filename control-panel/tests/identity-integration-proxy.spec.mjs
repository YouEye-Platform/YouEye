import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const cpRoot = process.env.CP_ROOT || join(import.meta.dirname, '..');

function read(path) {
  return readFileSync(join(cpRoot, path), 'utf8');
}

test('the YouEye AI update loads its image before it touches the running container, and keeps the old one until accepted', () => {
  const updater = read('src/lib/apps/lxd-updater.ts');
  const staged = updater.indexOf('await stagePointerImage(selected)');
  assert.ok(staged > 0);
  assert.ok(staged < updater.indexOf('await replacePointerRuntime('));
  assert.ok(updater.indexOf('await deployPointerContainer(staged, false)') < updater.indexOf('await configurePointerService()'));
  assert.ok(updater.indexOf('await configurePointerService()') < updater.indexOf('await savePointerReleaseState({ schema'));
});
