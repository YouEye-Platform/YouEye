/**
 * The Settings, Market and onboarding screens are served on the box's main address, where Caddy sends the Control
 * Panel only the paths its managed routes list (`/settings/*`, `/market/*`, `/onboarding` and the support route's
 * `/api/…` paths, for requests those pages make). Any other `/api/…` request falls through to the dashboard and
 * answers its 404, so a screen that calls a path missing from the list breaks only on the main address (the USB
 * picker's `/api/system/usb` did). This spec collects every `/api/…` path the browser code of those screens names
 * and fails when one would not reach the Control Panel.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { reconcileManagedRoutes } from '../src/lib/caddy/client';
import type { CaddyConfig, CaddyRoute } from '../src/lib/caddy/types';

const ROOT = process.env.CONTROL_PANEL_ROOT || path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');
const DOMAIN = 'box.example';
/** The pages served under the managed routes, and the Referer their requests carry. */
const SURFACES = ['settings', 'market', 'onboarding'];

async function managedRoutes(): Promise<CaddyRoute[]> {
  let config: CaddyConfig = {};
  await reconcileManagedRoutes(DOMAIN, {
    ready: async () => {},
    resolve: async (_name, port) => `10.0.0.2:${port}`,
    read: async () => structuredClone(config),
    write: async (value) => { config = structuredClone(value); },
    verify: async () => {},
    pointerDeployed: async () => false,
  }, { pointer: false });
  return Object.values(config.apps?.http?.servers ?? {}).flatMap((server) => server.routes ?? []);
}

/** Caddy's path matcher for the forms these routes use: exact, or a prefix ending in `*`. */
function pathMatches(pattern: string, requestPath: string): boolean {
  const star = pattern.indexOf('*');
  assert.ok(star === -1 || star === pattern.length - 1, `unsupported path pattern ${pattern}`);
  return star === -1 ? requestPath === pattern : requestPath.startsWith(pattern.slice(0, -1));
}

function globMatches(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(value);
}

/** The managed route that would send this request to the Control Panel, if any. */
function routeFor(routes: CaddyRoute[], requestPath: string, referer: string): CaddyRoute | undefined {
  return routes.find((route) => (route.match ?? []).some((match) => {
    const m = match as { host?: string[]; path?: string[]; header?: Record<string, string[]> };
    if (m.host && !m.host.includes(DOMAIN)) return false;
    if (!m.path?.some((pattern) => pathMatches(pattern, requestPath))) return false;
    return Object.entries(m.header ?? {}).every(([name, values]) =>
      name === 'Referer' && values.some((value) => globMatches(value, referer)));
  }) && route.handle?.some((handler) => handler.handler === 'reverse_proxy'
    && handler.upstreams?.some((upstream: { dial?: string }) => upstream.dial === '10.0.0.2:3000')));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      // Route handlers run on the server; `/settings/api/*` is reached through `/settings/*` anyway.
      if (name !== 'api') walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function resolveImport(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(from), specifier);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** A static import or re-export that TypeScript erases: `import type`, or only `type` names in the braces. */
function typeOnly(clause: string): boolean {
  if (/^\s*type\s/.test(clause)) return true;
  const braces = clause.match(/^\s*\{([^}]*)\}\s*$/);
  if (!braces) return false;
  const names = braces[1].split(',').map((name) => name.trim()).filter(Boolean);
  return names.length > 0 && names.every((name) => name.startsWith('type '));
}

/** The modules a file brings into the bundle (static imports and re-exports that are not type-only, `import()`). */
function imports(file: string, source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(/\b(?:import|export)\s+([^;'"]*?)\s*from\s*["']([^"']+)["']/g)) {
    if (!typeOnly(match[1])) specifiers.push(match[2]);
  }
  for (const match of source.matchAll(/\bimport\s*(?:\(\s*)?["']([^"']+)["']/g)) specifiers.push(match[1]);
  return specifiers.map((specifier) => resolveImport(file, specifier)).filter((resolved): resolved is string => resolved !== null);
}

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

/** A module that only runs on the server (Node built-ins, `server-only`, `next/headers`): never in a browser bundle. */
function serverOnly(source: string): boolean {
  for (const match of source.matchAll(/\b(?:from|import|require\()\s*\(?\s*["']([^"']+)["']/g)) {
    const name = match[1];
    if (name.startsWith('node:') || builtinModules.includes(name) || name === 'server-only' || name === 'next/headers') return true;
  }
  return false;
}

/**
 * Every file bundled for the browser from the surface's pages: the `"use client"` modules reachable from the
 * pages and layouts, and everything they import, short of server-only modules (a client module that imports one
 * for a type or a pure helper gets nothing of it that runs).
 */
function browserFiles(surface: string): Set<string> {
  const read = (file: string) => readFileSync(file, 'utf8');
  const isClient = (source: string) => /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(source);
  const seen = new Set<string>();
  const client = new Set<string>();
  const queue = walk(path.join(SRC, 'app', surface)).map((file) => ({ file, inClient: false }));
  while (queue.length > 0) {
    const { file, inClient: parentClient } = queue.shift()!;
    const source = read(file);
    const inClient = parentClient || isClient(source);
    if (inClient && serverOnly(source)) continue;
    const key = `${inClient}:${file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (inClient) client.add(file);
    for (const next of imports(file, source)) queue.push({ file: next, inClient });
  }
  return client;
}

/**
 * The `/api/…` paths a file's code requests: a literal first argument of `fetch(`, a fetch wrapper
 * (`authenticatedFetch(`, …) or `new EventSource(`, with each `${…}` as one segment and the query left off.
 */
function apiPaths(source: string): string[] {
  const out = new Set<string>();
  const call = /\b(?:\w*[fF]etch\w*(?:<[^>()]*>)?|EventSource)\s*\(\s*["'`](\/api\/(?:[^"'`\s$]|\$\{[^}]*\})*)/g;
  for (const match of withoutComments(source).matchAll(call)) {
    out.add(match[1].replace(/([^/])\$\{[^}]*\}/g, '$1/x').replace(/\$\{[^}]*\}/g, 'x').replace(/[?#].*$/, ''));
  }
  return [...out];
}

test('every /api path the Settings, Market and onboarding screens call reaches the Control Panel on the main address', async () => {
  const routes = await managedRoutes();
  const missing: string[] = [];
  let checked = 0;
  for (const surface of SURFACES) {
    const referer = `https://${DOMAIN}/${surface}/page`;
    for (const file of browserFiles(surface)) {
      for (const apiPath of apiPaths(readFileSync(file, 'utf8'))) {
        checked++;
        if (!routeFor(routes, apiPath, referer)) missing.push(`${apiPath} (${path.relative(ROOT, file)}, from /${surface})`);
      }
    }
  }
  assert.ok(checked > 50, `the scan found only ${checked} paths; it no longer sees the screens' code`);
  assert.deepEqual([...new Set(missing)].sort(), [], 'add these to control-settings-support-route in src/lib/caddy/client.ts');
});

test('the USB picker reads the box devices on the main address, and the dashboard keeps its own /api paths', async () => {
  const routes = await managedRoutes();
  const support = routes.find((route) => route['@id'] === 'control-settings-support-route');
  for (const surface of SURFACES) {
    assert.equal(routeFor(routes, '/api/system/usb', `https://${DOMAIN}/${surface}/apps/zigbee2mqtt`), support);
  }
  // From the dashboard's own pages the same paths stay the dashboard's.
  assert.equal(routeFor(routes, '/api/system/usb', `https://${DOMAIN}/`), undefined);
  assert.equal(routeFor(routes, '/api/apps/x/devices', `https://${DOMAIN}/apps`), undefined);
  // The scan sees the picker's request.
  const picker = path.join(SRC, 'components/market/app-devices.tsx');
  assert.ok(browserFiles('settings').has(picker) && browserFiles('market').has(picker));
  assert.ok(apiPaths(readFileSync(picker, 'utf8')).includes('/api/system/usb'));
});
