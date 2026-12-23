/**
 * Settings' screens call the Control Panel under /settings/api/…, which has its own route files (most of them
 * re-export the /api/… route). A path a screen names with no route file of its own answers the dashboard's 404, or
 * a 405 from a neighbouring [id] route ("requests" taken for an agent's id), and the screen breaks only on a box.
 * This spec collects every /settings/api/… path the source names and fails when one has no route file.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.env.CONTROL_PANEL_ROOT || path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');
const API = path.join(SRC, 'app', 'settings', 'api');
const HOLE = '\u0000';
/** Paths the code names only to add a path to them (`${authBase}/login`, the ui-settings proxy's base). */
const BASES = new Set(['/settings/api/auth', '/settings/api/ui-settings', '/settings/api/ai']);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

/** The /settings/api/… paths a file names in string or template literals; ${…} parts become a hole. */
function namedPaths(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/(["'`])(\/settings\/api\/(?:[^"'`\\$]|\$\{[^{}]*\})*)\1/g)) {
    out.push(match[2].replace(/\$\{[^}]*\}/g, HOLE).split('?')[0]);
  }
  return out;
}

/** A route file's own text and that of the route it re-exports. */
function routeText(file: string): string {
  const text = readFileSync(file, 'utf8');
  const from = /from '@\/(app\/[^']+)'/.exec(text);
  const target = from ? path.join(SRC, `${from[1]}.ts`) : '';
  return target && existsSync(target) ? text + readFileSync(target, 'utf8') : text;
}

function dynamicFolder(dir: string, pattern: RegExp): string | undefined {
  return existsSync(dir) ? readdirSync(dir).find((name) => pattern.test(name)) : undefined;
}

/**
 * Whether a path reaches a route file. A literal segment must be a folder of that name, a catch-all ([...path]) takes
 * the rest, and a dynamic folder ([action]) takes a literal segment only when its route names that value (as
 * core-update's [action] does 'check'; agents' [id] never names 'requests'). A path that ends at a folder without
 * a route is refused, unless it is one of the bases the code adds a path to (BASES).
 */
function reachesRoute(apiPath: string): boolean {
  let dir = API;
  const segments = apiPath.slice('/settings/api/'.length).split('/').filter(Boolean);
  for (const segment of segments) {
    const catchAll = dynamicFolder(dir, /^\[\[?\.\.\..+\]\]?$/);
    if (catchAll && !existsSync(path.join(dir, segment.split(HOLE)[0] || HOLE))) return true;
    const literal = segment.split(HOLE)[0];
    if (literal && existsSync(path.join(dir, literal))) {
      dir = path.join(dir, literal);
      // A hole glued to a segment ("agents${path}", "all-activity${query}"): the literal part is the last we know,
      // and what the hole adds may be a catch-all's.
      if (segment.includes(HOLE)) return existsSync(path.join(dir, 'route.ts')) || Boolean(dynamicFolder(dir, /^\[\[?\.\.\..+\]\]?$/));
      continue;
    }
    const dynamic = dynamicFolder(dir, /^\[[^.].*\]$/);
    if (!dynamic) return false;
    const file = path.join(dir, dynamic, 'route.ts');
    if (literal && !(existsSync(file) && new RegExp(`['"]${literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(routeText(file)))) return false;
    dir = path.join(dir, dynamic);
  }
  return existsSync(path.join(dir, 'route.ts')) || BASES.has(apiPath);
}

test('every /settings/api path the source names has a route file of its own', () => {
  const missing: string[] = [];
  let checked = 0;
  for (const file of walk(SRC)) {
    for (const apiPath of namedPaths(readFileSync(file, 'utf8'))) {
      checked++;
      if (apiPath.includes('*')) continue; // a comment's /settings/api/*
      if (!reachesRoute(apiPath)) missing.push(`${path.relative(ROOT, file)}: ${apiPath.replaceAll(HOLE, '${…}')}`);
    }
  }
  assert.ok(checked > 20, `only ${checked} paths found; the pattern no longer reads the source`);
  assert.deepEqual(missing, []);
});

test('the agent request and activity paths Settings calls are among them', () => {
  for (const apiPath of ['/settings/api/agents/requests', `/settings/api/agents/requests/${HOLE}`, `/settings/api/agents/all-activity${HOLE}`]) {
    assert.ok(reachesRoute(apiPath), apiPath);
  }
  for (const folder of ['agents/requests', 'agents/requests/[id]', 'agents/all-activity']) {
    assert.ok(existsSync(path.join(API, folder, 'route.ts')), `${folder} has its own route file`);
  }
  // What broke: agents' [id] route took "requests" for an agent's id and answered 405.
  assert.equal(reachesRoute('/settings/api/agents/no-such-list'), false);
});

test('every path Settings gives agentRequest (under /settings/api/agents) has a route file', () => {
  // agentRequest(`/${grant.id}/timeline`, …) adds /settings/api/agents itself: the literal-path test above cannot see it.
  const missing: string[] = [];
  let checked = 0;
  for (const file of walk(path.join(SRC, 'components'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/agentRequest(?:<[^>]*>)?\(\s*(["'`])((?:[^"'`\\$]|\$\{[^{}]*\})*)\1/g)) {
      checked++;
      const apiPath = `/settings/api/agents${match[2].replace(/\$\{[^}]*\}/g, HOLE)}`;
      if (!reachesRoute(apiPath)) missing.push(`${path.relative(ROOT, file)}: ${match[2]}`);
    }
  }
  assert.ok(checked >= 4, `only ${checked} agentRequest paths found`);
  assert.deepEqual(missing, []);
  assert.ok(reachesRoute(`/settings/api/agents/${HOLE}/timeline`), 'Settings\' Allow and Stop of timeline entries');
});
