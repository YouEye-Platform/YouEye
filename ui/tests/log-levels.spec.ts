import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatLine, who } from '../src/lib/log-levels';

const repoRoot = process.env.UI_ROOT || join(import.meta.dirname, '..');

test('the dashboard console lines carry journal priorities under systemd and cut errors', () => {
  const err = Object.assign(new Error('connect failed\n at stack'), { code: 'ECONNREFUSED' });
  assert.equal(formatLine('error', ['[startup]', err], true), '<3>[startup] Error: connect failed (ECONNREFUSED)');
  assert.equal(formatLine('warn', ['a\nb'], true), '<4>a\n<4>b');
  assert.equal(formatLine('error', ['plain'], false), 'plain');
  assert.match(readFileSync(join(repoRoot, 'src/instrumentation.ts'), 'utf8'), /installConsoleLevels\(\);/);
});

test('the dashboard names a person in its log lines by a hash, never the username', () => {
  const token = who('Carol');
  assert.match(token, /^user:[0-9a-f]{8}$/);
  assert.equal(who(' carol '), token);
  assert.notEqual(who('dave'), token);
  assert.equal(who(''), 'nobody');
  assert.equal(who(null), 'nobody');
  for (const route of ['src/app/api/auth/callback/route.ts', 'src/app/api/auth/logout/route.ts']) {
    const source = readFileSync(join(repoRoot, route), 'utf8');
    assert.doesNotMatch(source, /console\.\w+\(.*\$\{(session\.)?username\}/, route);
    assert.match(source, /console\.log\(`[^`]*\$\{who\((session\.)?username\)\}/, route);
  }
});
