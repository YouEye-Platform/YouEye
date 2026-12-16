// Every change the Control Panel asks of Incus is waited for (lib/incus/operations.ts waitForIncusOperation): a start,
// a stop, a create or a delete Incus answers with an operation that is still running, and code that goes on at once
// races it (a restart that reports done while the container is still stopping, a delete that fails later unseen).
// A PATCH of an instance's or a volume's configuration is answered when it is done, so its answer is checked for an
// error or waited for. This test reads the source: a new call that does neither fails here.
// Run: node --import tsx --test tests/incus-operations-awaited.spec.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');

function sources(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sources(full, found);
    else if (/\.tsx?$/.test(name) && !/\.d\.ts$/.test(name)) found.push(full);
  }
  return found;
}

// A write to Incus through any of the request functions the code uses (`incusRequest<T>(` with type arguments too).
const CALL = /\b(incusRequest|incReq|deps\.incus|providerIncusRequest|incus|request|use\.request)\s*(?:<[^()]{0,200}?>)?\(\s*(['"`])(PUT|PATCH|POST|DELETE)\2\s*,\s*([^,]+?)\s*[,)]/gs;
// Paths of instances and storage (also a variable that holds one).
const PATH = /\/1\.0\/(instances|storage-pools)|^(path|url|route|url\(name\))$/;
const WAITER = '(?:waitForIncusOperation|(?:\\w+\\.)?wait|waitFor|settle|complete|change)';

/** Calls that need neither, each with why. Keep it short. */
const ALLOWED: Array<{ file: string; method: string; why: string }> = [
  { file: 'src/lib/incus/server.ts', method: 'POST',
    why: 'the exec: execCommand follows its operation itself (its websockets, then waitForIncusOperation on response.operation)' },
];

function unawaited(): string[] {
  const found: string[] = [];
  for (const file of sources(path.join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    const relative = path.relative(root, file);
    for (const match of text.matchAll(CALL)) {
      const target = match[4].replace(/\s+/g, ' ');
      if (!PATH.test(target)) continue;
      const method = match[3];
      if (ALLOWED.some((allowed) => allowed.file === relative && allowed.method === method)) continue;
      const before = text.slice(Math.max(0, match.index! - 200), match.index);
      const after = text.slice(match.index);
      if (new RegExp(`${WAITER}\\(\\s*await\\s+(?:\\w+\\.)*$`).test(before)) continue;
      const bound = /(?:const|let|var)?\s*(\w+)\s*=\s*await\s+(?:\w+\.)*$/.exec(before);
      if (bound) {
        const name = bound[1];
        if (new RegExp(`${WAITER}\\(\\s*${name}(?:\\.operation)?\\b`).test(after)) continue;
        // A PATCH is done when answered: an error check is enough.
        if (method === 'PATCH' && new RegExp(`\\b${name}\\.(type\\s*===\\s*'error'|error\\b)|assertIncusSuccess\\(\\s*${name}\\b`).test(after.slice(0, 1500))) continue;
      }
      const line = text.slice(0, match.index).split('\n').length;
      found.push(`${relative}:${line} ${method} ${target.slice(0, 70)}`);
    }
  }
  return found;
}

test('every Incus write on an instance or storage is waited for, or checked when Incus answers it done', () => {
  assert.deepEqual(unawaited(), []);
});

test('there is one operation wait: no module follows /wait?timeout= itself', () => {
  const own = sources(path.join(root, 'src'))
    .filter((file) => !file.endsWith(path.join('lib', 'incus', 'operations.ts')))
    .filter((file) => /\/wait\?timeout=/.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file));
  assert.deepEqual(own, []);
});
