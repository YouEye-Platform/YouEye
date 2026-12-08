import assert from 'node:assert/strict';
import test from 'node:test';

import {
  appHosts, recordedHosts, removeHostRoutes, routeChanges, routeHost, routeLabelProblem, routeRecords, routeStepNames,
  routeVariables, takenRouteIssueId, updateAppRoutes, writeAppRoute, type RouteUpdateDeps,
} from '../src/lib/market/app-routes';
import type { AppRouteMeta, InstallMetadata } from '../src/lib/market/types';

// An app's other web addresses (manifest `routes:`): one label under the box's domain, each a Caddy route with the
// app's gate and its address held in the app's admission routes.

const gate = { upstreamDial: 'id.youeye:9000', uri: '/forward-auth/caddy', copyHeaders: ['X-YouEye-Username'] };
const docs: AppRouteMeta = { name: 'docs', containerName: 'app-wiki', port: 8081 };
const admin: AppRouteMeta = { name: 'admin', containerName: 'app-wiki-redis', port: 6380 };

function record(changes: Partial<InstallMetadata> = {}): InstallMetadata {
  return { appId: 'wiki', subdomain: 'wiki', domain: 'home.example', containers: [], ...changes } as InstallMetadata;
}

test('a route host is one label under the domain, and a subdomain too long for it is refused', () => {
  assert.equal(routeHost('wiki', 'docs', 'home.example'), 'wiki-docs.home.example');
  assert.equal(routeLabelProblem('wiki', [{ name: 'docs' }]), null);
  assert.equal(routeLabelProblem('a'.repeat(59), undefined), null);
  assert.equal(routeLabelProblem('a'.repeat(58), [{ name: 'docs' }]), null);
  assert.match(routeLabelProblem('a'.repeat(59), [{ name: 'x' }, { name: 'docs' }]) ?? '', /too long.*-docs.*63/);
});

test('the record keeps each route to the instance of its container; hosts follow the record\'s subdomain and domain', () => {
  const manifest = { containers: [{ name: 'redis' }, { name: 'main' }], routes: [
    { name: 'docs', container: 'main', port: 8081 }, { name: 'admin', container: 'redis', port: 6380 }] } as never;
  // Main is `app-wiki-main` beside a sidecar (engine-helpers.ts `getContainerName`).
  assert.deepEqual(routeRecords(manifest, 'wiki'), [{ ...docs, containerName: 'app-wiki-main' }, admin]);
  assert.deepEqual(routeRecords({ containers: [{ name: 'main' }] } as never, 'wiki'), []);
  const meta = record({ routes: [docs, admin] });
  assert.deepEqual(appHosts(meta), ['wiki.home.example', 'wiki-docs.home.example', 'wiki-admin.home.example']);
  // A domain change needs no record change.
  assert.deepEqual(appHosts(meta, 'new.example'), ['wiki.new.example', 'wiki-docs.new.example', 'wiki-admin.new.example']);
  assert.deepEqual(appHosts(record({ routes: [docs], noWebAddress: true })), ['wiki-docs.home.example']);
  assert.deepEqual(appHosts(record({ subdomain: '' })), []);
  assert.deepEqual(routeVariables({ routes: [{ name: 'docs', container: 'main', port: 8081 }] }, 'wiki', 'home.example'),
    { docs: { url: 'https://wiki-docs.home.example', fqdn: 'wiki-docs.home.example' } });
  assert.deepEqual([...recordedHosts([meta, record({ appId: 'blog', subdomain: 'blog', routes: [docs] })], 'wiki')],
    ['blog.home.example', 'blog-docs.home.example']);
});

test('a route is written with the app\'s gate, its app id and its container\'s address on the app bridge', async () => {
  const written: unknown[] = [];
  const deps = { addRoute: async (data: unknown) => { written.push(data); }, address: async (name: string) => `10.1.0.${name.length}` };
  await writeAppRoute({ appId: 'wiki', host: 'wiki-docs.home.example', route: docs, usePerAppBridge: true, forwardAuth: gate }, deps);
  await writeAppRoute({ appId: 'wiki', host: 'wiki-docs.home.example', route: docs, usePerAppBridge: false, forwardAuth: gate }, deps);
  assert.deepEqual(written, [
    { hostname: 'wiki-docs.home.example', path: '/*', upstream: '10.1.0.8', port: 8081, forwardAuth: gate, appId: 'wiki' },
    { hostname: 'wiki-docs.home.example', path: '/*', upstream: 'app-wiki', port: 8081, forwardAuth: gate, appId: 'wiki' },
  ]);
});

test('removing hosts removes every route of exactly those hosts, and checks none is left', async () => {
  let routes = [{ id: 'a', hostname: 'wiki.home.example' }, { id: 'b', hostname: 'wiki-docs.home.example' }, { id: 'c', hostname: 'wiki-docs.home.example.other' }];
  const deps = { getRoutes: async () => routes, removeRoute: async (id: string) => { routes = routes.filter((r) => r.id !== id); } };
  assert.deepEqual(await removeHostRoutes(['wiki-docs.home.example', 'wiki-admin.home.example'], deps), ['wiki-docs.home.example']);
  assert.deepEqual(routes.map((r) => r.id), ['a', 'c']);
  const stuck = { getRoutes: async () => [{ id: 'a', hostname: 'wiki.home.example' }], removeRoute: async () => {} };
  await assert.rejects(removeHostRoutes(['wiki.home.example'], stuck), /still exist/);
  assert.deepEqual(await removeHostRoutes([], stuck), []);
});

test('an update\'s change by name: a moved port or container is both dropped and added', () => {
  assert.deepEqual(routeChanges(undefined, [docs]), { dropped: [], added: [docs] });
  assert.deepEqual(routeChanges([docs, admin], [docs]), { dropped: [admin], added: [] });
  const moved = { ...docs, port: 9000 };
  assert.deepEqual(routeChanges([docs], [moved]), { dropped: [docs], added: [moved] });
  assert.deepEqual(routeStepNames([{ id: 'add-route-docs' }, { id: 'job-x' }, { id: 'add-route-docs' }, { id: 'add-route-../x' }], 'add-route-'), ['docs']);
});

function updateHarness(state: { caddy?: string[]; others?: InstallMetadata[]; held?: Record<string, string> } = {}) {
  const calls: string[] = [];
  let routes = (state.caddy ?? ['wiki.home.example']).map((hostname, index) => ({ id: `r${index}`, hostname }));
  const steps: string[] = [];
  const transaction = { async mutate<T>(id: string, effect: () => Promise<T>) { steps.push(id); return effect(); } };
  const deps: RouteUpdateDeps = {
    addRoute: async (data) => { calls.push(`add ${data.hostname} -> ${data.upstream}:${data.port}`); routes.push({ id: `r${routes.length}`, hostname: data.hostname }); },
    address: async () => '10.1.0.2',
    getRoutes: async () => routes,
    removeRoute: async (id) => { calls.push(`remove ${routes.find((r) => r.id === id)?.hostname}`); routes = routes.filter((r) => r.id !== id); },
    caddy: (work) => work(),
    forwardAuth: async () => gate,
    records: async () => [record({ routes: [] }), ...(state.others ?? [])],
    holder: async (host) => state.held?.[host] ? { appId: state.held[host] } : null,
    hold: async (appId, host) => { calls.push(`hold ${host}`); },
    release: async (appId, hosts) => { calls.push(`release ${hosts.join(',')}`); },
    observeIssue: async (issue) => { calls.push(`issue ${issue.id}: ${issue.body}`); },
    resolveIssue: async (id) => { calls.push(`resolve ${id}`); },
  };
  const run = (before: AppRouteMeta[] | undefined, after: AppRouteMeta[]) => updateAppRoutes(transaction, {
    appId: 'wiki', before, after, subdomain: 'wiki', domain: 'home.example', usePerAppBridge: true, appName: 'Wiki',
    fence: async () => { calls.push('fence'); },
  }, deps);
  return { calls, steps, run, routes: () => routes.map((r) => r.hostname) };
}

test('an update adding a route holds its address, writes it with the gate and raises the fence over it, in its own step', async () => {
  const h = updateHarness();
  assert.deepEqual(await h.run(undefined, [docs]), [docs]);
  assert.deepEqual(h.steps, ['add-route-docs']);
  assert.deepEqual(h.calls, ['hold wiki-docs.home.example', 'add wiki-docs.home.example -> 10.1.0.2:8081', 'fence',
    `resolve ${takenRouteIssueId('wiki', 'docs')}`]);
});

test('an update dropping a route removes it and lets go of its address; a moved one is rewritten and kept', async () => {
  const dropping = updateHarness({ caddy: ['wiki.home.example', 'wiki-docs.home.example'] });
  assert.deepEqual(await dropping.run([docs], []), []);
  assert.deepEqual(dropping.steps, ['remove-route-docs']);
  assert.deepEqual(dropping.calls.slice(0, 2), ['remove wiki-docs.home.example', 'release wiki-docs.home.example']);
  assert.deepEqual(dropping.routes(), ['wiki.home.example']);

  const moved = { ...docs, port: 9000 };
  const moving = updateHarness({ caddy: ['wiki.home.example', 'wiki-docs.home.example'] });
  assert.deepEqual(await moving.run([docs], [moved]), [moved]);
  assert.deepEqual(moving.steps, ['remove-route-docs', 'add-route-docs']);
  assert.ok(!moving.calls.some((call) => call.startsWith('release')), 'its address stays the app\'s');
  assert.ok(moving.calls.includes('add wiki-docs.home.example -> 10.1.0.2:9000'));
});

test('a new address another app holds is skipped: the update goes on and a health issue names it', async () => {
  for (const state of [
    { others: [record({ appId: 'docs', subdomain: 'wiki-docs' })] },
    { caddy: ['wiki.home.example', 'wiki-docs.home.example'] },
    { held: { 'wiki-docs.home.example': 'docs' } },
  ]) {
    const h = updateHarness(state);
    assert.deepEqual(await h.run(undefined, [docs, admin]), [admin]);
    assert.deepEqual(h.steps, ['add-route-admin']);
    const issue = h.calls.find((call) => call.startsWith('issue '));
    assert.match(issue ?? '', new RegExp(`^issue ${takenRouteIssueId('wiki', 'docs').replaceAll('.', '\\.')}: .*another app already uses the address wiki-docs\\.home\\.example`));
    assert.ok(!h.calls.includes('hold wiki-docs.home.example'));
  }
});

test('no change touches nothing', async () => {
  const h = updateHarness();
  assert.deepEqual(await h.run([docs], [docs]), [docs]);
  assert.deepEqual(h.steps, []);
  assert.deepEqual(h.calls, []);
});
