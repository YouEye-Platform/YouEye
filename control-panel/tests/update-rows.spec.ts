import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hasUpdateButton, hasUpdateRow } from '../src/components/settings-shell/update-rows';

test('an update keeps its row in Settings until it has ended, also once its new version is recorded', () => {
  assert.equal(hasUpdateRow({ updateAvailable: true }), true);
  assert.equal(hasUpdateRow({}), false);
  assert.equal(hasUpdateRow({ pending: true }), true);
  // Recorded, and only waiting until the app answers: this page's own request, or one the queue shows.
  for (const facts of [{ updateAvailable: false, status: { status: 'rebuilding' } }, { updateAvailable: false, running: true }]) {
    assert.equal(hasUpdateRow(facts), true);
    assert.equal(hasUpdateButton(facts), true, 'its button says it is updating');
  }
  // Ended: the row goes, except to say the app is still starting, with nothing to click.
  for (const status of ['idle', 'completed', 'failed']) assert.equal(hasUpdateRow({ status: { status } }), false);
  const still = { updateAvailable: false, status: { status: 'completed', stillStarting: 'Paperless is updated and still starting.' } };
  assert.equal(hasUpdateRow(still), true);
  assert.equal(hasUpdateButton(still), false);
  assert.equal(hasUpdateButton({ ...still, updateAvailable: true }), true, 'a newer version came meanwhile');
});

test('Settings asks these rules for each row, with the queue\'s running update', () => {
  const settings = readFileSync(new URL('../src/components/settings-shell/apps-client.tsx', import.meta.url), 'utf8');
  assert.match(settings, /const updates = apps\.filter\(\(app\) => hasUpdateRow\(rowFacts\(app\)\)\);/);
  assert.match(settings, /running: activeJobOf\(queue\.jobs, app\.id, \["update"\]\)\?\.state === "running"/);
  assert.match(settings, /\{hasUpdateButton\(rowFacts\(app\)\) && <Button/);
});
