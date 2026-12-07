import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { YOUEYE_SYMBOL_DATA_URL, YOUEYE_SYMBOL_SVG } from '../src/lib/youeye-symbol';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();

// Onboarding runs on the dashboard's own address, where /icons/ is the dashboard's: a file there 404ed and the
// first-run frame showed a broken image above the steps. The symbol travels in the page instead.
test('the first-run frame carries the YouEye symbol instead of loading it from /icons/', () => {
  const frame = readFileSync(path.join(root, 'src/components/first-run/first-run.tsx'), 'utf8');
  assert.doesNotMatch(frame, /src="\/icons\//);
  assert.match(frame, /className="first-run-brand" src=\{YOUEYE_SYMBOL_DATA_URL\}/);
  assert.equal(decodeURIComponent(YOUEYE_SYMBOL_DATA_URL.replace(/^data:image\/svg\+xml;charset=utf-8,/, '')), YOUEYE_SYMBOL_SVG);
  assert.equal(YOUEYE_SYMBOL_SVG, readFileSync(path.join(root, 'public/icons/youeye-symbol.svg'), 'utf8'));
});
