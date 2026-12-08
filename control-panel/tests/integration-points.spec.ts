/**
 * The features apps can adopt: every field is one the app format reads, every `since` is released by this checkout at
 * the latest and matches the field's FIELDS_SINCE row, and the script prints JSON.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { z } from 'zod';
import { INTEGRATION_POINTS } from '../src/lib/market/app-format/integration-points';
import { AppSchema } from '../src/lib/market/app-format/schema';
import { FIELDS_SINCE, FIRST_FORMAT_VERSION, compareVersions } from '../src/lib/market/app-format/since';

const ROOT = path.join(import.meta.dirname, '..');
const VERSION = readFileSync(path.join(ROOT, '..', 'VERSION'), 'utf8').trim();

type Def = { type: string; innerType?: z.ZodType; in?: z.ZodType; element?: z.ZodType; shape?: Record<string, z.ZodType>; options?: z.ZodType[] };
const defOf = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** The schemas a dotted path (`provides[].page`) reaches in `schema`: optional, default, pipe and union are looked through. */
function reach(schema: z.ZodType, parts: string[]): z.ZodType[] {
  const def = defOf(schema);
  if (['optional', 'nullable', 'default', 'prefault', 'readonly', 'catch'].includes(def.type) && def.innerType) return reach(def.innerType, parts);
  if (def.type === 'pipe' && def.in) return reach(def.in, parts);
  if (def.type === 'union' && def.options) return def.options.flatMap((option) => reach(option, parts));
  if (parts.length === 0) return [schema];
  const [head, ...rest] = parts;
  if (def.type !== 'object' || !def.shape) return [];
  const list = head.endsWith('[]');
  const child = def.shape[list ? head.slice(0, -2) : head];
  if (!child) return [];
  if (!list) return reach(child, rest);
  const unwrapped = (schema: z.ZodType): z.ZodType[] => {
    const d = defOf(schema);
    if (['optional', 'nullable', 'default'].includes(d.type) && d.innerType) return unwrapped(d.innerType);
    if (d.type === 'pipe' && d.in) return unwrapped(d.in);
    return d.type === 'array' && d.element ? [d.element] : [];
  };
  return unwrapped(child).flatMap((element) => reach(element, rest));
}

test('every feature names fields the app format reads', () => {
  assert.ok(reach(AppSchema, ['provides[]', 'page']).length > 0, 'the walker finds a nested field');
  assert.deepEqual(reach(AppSchema, ['provides[]', 'nonsense']), []);
  const ids = new Set<string>();
  for (const point of INTEGRATION_POINTS) {
    assert.match(point.id, /^[a-z][a-z0-9-]*$/);
    assert.ok(!ids.has(point.id), `${point.id} is listed once`);
    ids.add(point.id);
    assert.ok(point.title && point.fields.length > 0, `${point.id} has a title and fields`);
    for (const field of point.fields) {
      const [pathPart] = field.split('=');
      assert.ok(reach(AppSchema, pathPart.split('.')).length > 0, `${point.id}: ${pathPart} is in the app format`);
    }
  }
});

test('every since is at most this release, and the newest FIELDS_SINCE row of its fields', () => {
  for (const point of INTEGRATION_POINTS) {
    assert.match(point.since, /^\d+\.\d+\.\d+$/);
    assert.ok(compareVersions(point.since, VERSION) <= 0, `${point.id} since ${point.since} is released by ${VERSION}`);
    const rows = point.fields.map((field) => {
      const [field_, value] = field.split('=');
      return FIELDS_SINCE.find((row) => row.document === 'app' && row.field === field_ && row.value === value)?.since;
    });
    const newest = rows.reduce<string>((best, since) => (since && compareVersions(since, best) > 0 ? since : best), FIRST_FORMAT_VERSION);
    assert.equal(point.since, newest, `${point.id} since matches its fields' rows`);
  }
});

test('the script prints the list as JSON, with the checkout\'s version', () => {
  const out = execFileSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'scripts', 'integration-points.ts')], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, YOUEYE_ROOT: path.join(ROOT, '..') },
  });
  const printed = JSON.parse(out);
  assert.equal(printed.version, VERSION);
  assert.deepEqual(printed.points, INTEGRATION_POINTS);
});
