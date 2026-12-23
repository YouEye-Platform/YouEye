/**
 * Settings → Backups: a recovery point read back from the drive says so on a line of its own, not as one more
 * middle-dot part with a capitalised label in the middle of the point's description.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
const source = readFileSync(join(root, 'src/components/settings-shell/backup-client.tsx'), 'utf8');

test('a point found on the drive adds no middle-dot part to its description', () => {
  assert.doesNotMatch(source, /·\s*\$\{listText\("found(Short)?"\)\}/, 'no " · Found on the drive" inside the description');
});

test('a point found on the drive says so on a line of its own', () => {
  assert.match(source, /backup\.foundOnDrive && <div className="[^"]*text-xs[^"]*">\{listText\("found"\)\}<\/div>/);
});
