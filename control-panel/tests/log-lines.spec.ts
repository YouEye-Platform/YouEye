import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { addr, apiFailure, bodyExcerpt, errorText, formatLine, safeUrl, who } from '../src/lib/log';

// The Control Panel's log lines have journal levels, name nobody in clear and keep errors short.
// Run: CONTROL_PANEL_ROOT="$PWD" pnpm exec node --import tsx --test tests/log-lines.spec.ts
const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(repoRoot, p), 'utf8');

test('who() and addr() name a person and a client by a stable salted hash, never in clear', () => {
  assert.match(who('anna.miller'), /^user:[0-9a-f]{8}$/);
  assert.equal(who('Anna.Miller'), who('anna.miller'));
  assert.notEqual(who('anna'), who('ben'));
  assert.equal(who(''), 'nobody');
  assert.match(addr('192.168.1.23'), /^private:[0-9a-f]{8}$/);
  assert.match(addr('::ffff:10.0.0.4'), /^private:[0-9a-f]{8}$/);
  assert.match(addr('203.0.113.7'), /^public:[0-9a-f]{8}$/);
  assert.match(addr('fd00::5'), /^private:/);
  assert.equal(addr('127.0.0.1'), 'loopback');
  assert.equal(addr(undefined), 'an unknown address');
  // The hashes are random-salted hex, so digits such as "192" may turn up in them by chance: the test looks for the
  // clear values themselves (an address with its dots, a name), which hex never holds.
  const line = `${addr('192.168.1.23')} ${who('anna.miller')}`;
  assert.match(line, /^private:[0-9a-f]{8} user:[0-9a-f]{8}$/);
  assert.doesNotMatch(line, /192\.168|anna|miller/i);
});

test('errors and bodies are cut to a message and a code', () => {
  const err = Object.assign(new TypeError('fetch failed\n    at secret stack'), { cause: { code: 'ECONNREFUSED' } });
  assert.equal(errorText(err), 'TypeError: fetch failed (ECONNREFUSED)');
  assert.equal(errorText({ message: 'nope', code: 409, body: '<html>secret</html>' }), 'nope (409)');
  assert.equal(bodyExcerpt('first line\nsecond'), 'first line');
  assert.equal(bodyExcerpt('x'.repeat(300)).length, 201);
  assert.equal(safeUrl('https://alice:hunter2@git.example/m.git?token=abc#x'), 'https://git.example/m.git');
});

test('console lines get journal priorities under systemd only, on every line, and long lines are cut', () => {
  assert.equal(formatLine('error', ['[Market] failed:', new Error('boom')], true), '<3>[Market] failed: Error: boom');
  assert.equal(formatLine('warn', ['a\nb'], true), '<4>a\n<4>b');
  assert.equal(formatLine('info', ['plain'], true), 'plain');
  assert.equal(formatLine('error', ['plain'], false), 'plain');
  assert.match(formatLine('info', ['y'.repeat(5000)], false), /\[…2952 characters cut\]$/);
  const instrumentation = read('src/instrumentation.ts');
  assert.ok(instrumentation.indexOf('installConsoleLevels()') > instrumentation.indexOf('phase-production-build'));
  assert.ok(instrumentation.indexOf('installConsoleLevels()') < instrumentation.indexOf('deferCoreStartup(register)'));
});

test('an API failure answers with a request id and logs the cause under it', async () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    const res = apiFailure('Test', 'It failed', new Error('disk full'), 503);
    const body = await res.json() as { error: string; request_id: string };
    assert.equal(res.status, 503);
    assert.equal(body.error, 'It failed');
    assert.match(body.request_id, /^[0-9a-f]{12}$/);
    assert.equal(res.headers.get('x-request-id'), body.request_id);
    assert.deepEqual(lines, [`[Test] It failed: Error: disk full rid=${body.request_id}`]);
  } finally {
    console.error = original;
  }
  assert.match(read('src/lib/market/install-tracker.ts'), /console\.error\(`\[Market\] \$\{operation\} failed: \$\{describeErrorChainForLog\(error\)\} rid=\$\{rid\}`\)/);
  assert.match(read('src/app/api/market/install/route.ts'), /request_id: rid/);
});

test('no log line writes a username, a client address or a source URL in clear', () => {
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-n', '-E', String.raw`console\.(log|warn|error|info|debug)\(.*(\$\{(session\.username|auth\.session\.username|username|user\.username|clientIp|source\.url)\})`, '--', 'src'], { cwd: repoRoot, encoding: 'utf8' });
  } catch (e) {
    if ((e as { status?: number }).status !== 1) throw e; // 1: nothing matched
  }
  assert.equal(out, '');
  // The sign-in lines name the client by addr() (a DNS record's target, a LAN address of the box, may stay).
  assert.match(read('src/app/api/auth/login/route.ts'), /from \$\{addr\(ip\)\}/);
  assert.doesNotMatch(read('src/app/api/auth/login/route.ts'), /console\.\w+\(.*\$\{ip/);
});
