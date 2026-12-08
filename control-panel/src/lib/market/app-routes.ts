/**
 * An app's other web addresses (manifest `routes:`): `https://<subdomain>-<name>.<domain>`, one label under the box's
 * domain (the box's wildcard DNS name and its one-label certificate rule already cover it), to a port of main or a
 * sidecar. Each is a Caddy route like the app's own: the same gate (forward auth), an app route id, the container's
 * address as upstream, and its host in the app's admission routes, so public access and "who may use it" apply to
 * every address.
 *
 * The install record keeps `routes: [{ name, containerName, port }]`; a host always follows the record's subdomain
 * and domain (`routeHost`), so a domain change needs no record change.
 */

import type { AppManifest, AppRouteMeta, InstallMetadata } from './types';
import { getContainerName } from './engine-helpers';

/** A route name (app-format `ROUTE_NAME`), for names read back from a record or a journal. */
export const ROUTE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;

/** A DNS label's limit: the longest route label decides whether a subdomain can take the app's routes. */
export const MAX_DNS_LABEL = 63;

/** The host of the route `name` of an app at `subdomain` under `domain`. */
export function routeHost(subdomain: string, name: string, domain: string): string {
  return `${subdomain}-${name}.${domain}`;
}

/** Why `subdomain` cannot take the app's routes (a label past 63 characters), or null. */
export function routeLabelProblem(subdomain: string, routes: ReadonlyArray<{ name: string }> | undefined): string | null {
  const longest = (routes ?? []).reduce((best, route) => route.name.length > best.length ? route.name : best, '');
  if (!longest) return null;
  const label = `${subdomain}-${longest}`;
  return label.length > MAX_DNS_LABEL
    ? `The address ${subdomain} is too long for this app's other web address ${label} (at most ${MAX_DNS_LABEL} characters in one part of a name)`
    : null;
}

/** The record's routes of a manifest: each to the Incus instance of its container. */
export function routeRecords(manifest: Pick<AppManifest, 'routes' | 'containers'>, appId: string): AppRouteMeta[] {
  return (manifest.routes ?? []).map((route) => ({
    name: route.name,
    containerName: getContainerName(appId, route.container, manifest.containers.length),
    port: route.port,
  }));
}

type HostRecord = Pick<InstallMetadata, 'subdomain' | 'domain' | 'routes'>;

/** The hosts of the record's other web addresses (none without a subdomain and domain). */
export function routeHosts(meta: HostRecord, domain = meta.domain): string[] {
  if (!meta.subdomain || !domain) return [];
  return (meta.routes ?? []).map((route) => routeHost(meta.subdomain, route.name, domain));
}

/** Every web address of the app: its own (unless it has no web page) and its routes'. */
export function appHosts(meta: HostRecord & Pick<InstallMetadata, 'noWebAddress'>, domain = meta.domain): string[] {
  if (!meta.subdomain || !domain) return [];
  return [...(meta.noWebAddress ? [] : [`${meta.subdomain}.${domain}`]), ...routeHosts(meta, domain)];
}

/** `${route.<name>.url}` and `${route.<name>.fqdn}`. */
export function routeVariables(manifest: Pick<AppManifest, 'routes'>, subdomain: string, domain: string):
  Record<string, { url: string; fqdn: string }> {
  return Object.fromEntries((manifest.routes ?? []).map((route) => {
    const fqdn = routeHost(subdomain, route.name, domain);
    return [route.name, { url: `https://${fqdn}`, fqdn }];
  }));
}

/** The hosts other apps' records hold (their own and their routes'), for an install's collision check. */
export function recordedHosts(records: ReadonlyArray<InstallMetadata>, except: string): Set<string> {
  return new Set(records.filter((record) => record.appId !== except).flatMap((record) => appHosts(record)));
}

export interface RouteWriteDeps {
  addRoute: (data: {
    hostname: string; path: string; upstream: string; port: number; appId: string;
    forwardAuth?: { upstreamDial: string; uri: string; copyHeaders: string[] };
  }) => Promise<unknown>;
  address: (containerName: string, appId: string) => Promise<string>;
}

/** Write the route of `route` for the app: its gate, its app route id, the container's address on the app bridge. */
export async function writeAppRoute(input: {
  appId: string; host: string; route: AppRouteMeta; usePerAppBridge: boolean;
  forwardAuth: { upstreamDial: string; uri: string; copyHeaders: string[] };
}, deps?: RouteWriteDeps): Promise<void> {
  const use = deps ?? {
    addRoute: (await import('../caddy/client')).addRoute,
    address: (await import('../incus/app-network')).appContainerAddress,
  };
  const upstream = input.usePerAppBridge ? await use.address(input.route.containerName, input.appId) : input.route.containerName;
  await use.addRoute({ hostname: input.host, path: '/*', upstream, port: input.route.port, forwardAuth: input.forwardAuth, appId: input.appId });
}

export interface RouteRemoveDeps {
  getRoutes: () => Promise<Array<{ id: string; hostname?: string }>>;
  removeRoute: (id: string) => Promise<void>;
}

/** Remove every Caddy route of these exact hosts and check none is left. Returns the hosts that had one. */
export async function removeHostRoutes(hosts: readonly string[], deps?: RouteRemoveDeps): Promise<string[]> {
  if (!hosts.length) return [];
  const use = deps ?? await import('../caddy/client');
  const wanted = new Set(hosts);
  const removed = new Set<string>();
  for (const route of await use.getRoutes()) {
    if (route.hostname && wanted.has(route.hostname)) {
      await use.removeRoute(route.id);
      removed.add(route.hostname);
    }
  }
  if ((await use.getRoutes()).some((route) => route.hostname && wanted.has(route.hostname))) {
    throw new Error('Caddy routes still exist after their removal');
  }
  return [...removed];
}

/**
 * What an update changes in the app's other web addresses, by name: `dropped` go (their route is removed), `added`
 * come (written). A route whose container or port changes is both: its old route goes and its new one is written.
 */
export function routeChanges(before: readonly AppRouteMeta[] | undefined, after: readonly AppRouteMeta[]):
  { dropped: AppRouteMeta[]; added: AppRouteMeta[] } {
  const same = (a: AppRouteMeta, b: AppRouteMeta) => a.name === b.name && a.containerName === b.containerName && a.port === b.port;
  return {
    dropped: (before ?? []).filter((old) => !after.some((route) => same(route, old))),
    added: after.filter((route) => !(before ?? []).some((old) => same(route, old))),
  };
}

/** The journal step of an update that removes the route `name`, and the one that writes it. */
export const REMOVE_ROUTE_STEP = 'remove-route-';
export const ADD_ROUTE_STEP = 'add-route-';

/** The route names an update's journal steps with `prefix` name. */
export function routeStepNames(steps: ReadonlyArray<{ id: string }>, prefix: string): string[] {
  return [...new Set(steps.filter((step) => step.id?.startsWith(prefix)).map((step) => step.id.slice(prefix.length))
    .filter((name) => ROUTE_NAME_PATTERN.test(name)))];
}

/** The health issue of a route an update could not give the app because another app holds its address. */
export function takenRouteIssueId(appId: string, name: string): string {
  return `market.route-taken.${appId}.${name}`;
}

export interface RouteUpdateDeps extends RouteWriteDeps, RouteRemoveDeps {
  /** Serialize a Caddy read-modify-write with the Control Panel's other writers. */
  caddy: <T>(work: () => Promise<T>) => Promise<T>;
  forwardAuth: () => Promise<{ upstreamDial: string; uri: string; copyHeaders: string[] }>;
  records: () => Promise<InstallMetadata[]>;
  holder: (host: string) => Promise<{ appId: string } | null>;
  hold: (appId: string, host: string) => Promise<unknown>;
  release: (appId: string, hosts: string[]) => Promise<void>;
  observeIssue: (issue: { id: string; severity: 'warning'; source: string; title: string; body: string }) => Promise<unknown>;
  resolveIssue: (id: string) => Promise<void>;
}

async function routeUpdateDeps(): Promise<RouteUpdateDeps> {
  const caddy = await import('../caddy/client');
  const { withCaddyMutation } = await import('../caddy/serial');
  const store = await import('../admission/store');
  const { admissionForwardAuth } = await import('../admission/lifecycle');
  const { listInstalledApps } = await import('./metadata');
  const issues = await import('../health/issues');
  return {
    addRoute: caddy.addRoute, getRoutes: caddy.getRoutes, removeRoute: caddy.removeRoute,
    address: (await import('../incus/app-network')).appContainerAddress,
    caddy: withCaddyMutation, forwardAuth: admissionForwardAuth, records: listInstalledApps,
    holder: (host) => store.resolveAdmissionRoute(host, '/'),
    hold: (appId, host) => store.ensureAppAdmission({ appId, routes: [{ host }], installed: true }),
    release: store.forgetAppAdmissionRoutes,
    observeIssue: issues.observeIssue, resolveIssue: issues.resolveIssue,
  };
}

/**
 * An update's change of the app's other web addresses, in its transaction: a dropped route goes (`remove-route-`),
 * a new one is written (`add-route-`: its address held for the app, its gate, then the app's maintenance fence raised
 * over it too, since a write sorts the new route ahead of the fence). A rollback takes the new ones back and writes
 * the dropped ones again (update-provider.ts). A new address another app holds, or one too long for the app's
 * address, is skipped: the update goes on, the app keeps no route there, and a health issue says so. Returns the
 * routes the app has after, for its record.
 */
export async function updateAppRoutes(transaction: { mutate<T>(id: string, effect: () => Promise<T>): Promise<T> }, input: {
  appId: string; before?: AppRouteMeta[]; after: AppRouteMeta[]; subdomain: string; domain: string;
  usePerAppBridge: boolean; appName: string; fence: () => Promise<void>;
}, deps?: RouteUpdateDeps): Promise<AppRouteMeta[]> {
  const { dropped, added } = routeChanges(input.before, input.after);
  if (!dropped.length && !added.length) return input.after;
  if (!input.subdomain || !input.domain) return [];
  const use = deps ?? await routeUpdateDeps();
  const host = (name: string) => routeHost(input.subdomain, name, input.domain);
  const rewritten = new Set(added.map((route) => route.name));
  for (const route of dropped) {
    await transaction.mutate(`${REMOVE_ROUTE_STEP}${route.name}`, async () => {
      await use.caddy(() => removeHostRoutes([host(route.name)], use));
      if (!rewritten.has(route.name)) await use.release(input.appId, [host(route.name)]);
    });
    if (!rewritten.has(route.name)) await use.resolveIssue(takenRouteIssueId(input.appId, route.name));
  }
  const routes = input.after.filter((route) => !rewritten.has(route.name));
  if (!added.length) return routes;
  const own = new Set((input.before ?? []).map((route) => host(route.name)));
  const others = recordedHosts(await use.records(), input.appId);
  const inCaddy = new Set((await use.getRoutes()).map((route) => route.hostname));
  const forwardAuth = await use.forwardAuth();
  for (const route of added) {
    const address = host(route.name);
    let problem = routeLabelProblem(input.subdomain, [route]);
    if (!problem && !own.has(address)) {
      const holder = await use.holder(address);
      if (others.has(address) || inCaddy.has(address) || (holder && holder.appId !== input.appId)) {
        problem = `another app already uses the address ${address}`;
      }
    }
    if (problem) {
      console.warn(`[Market] Update of ${input.appId}: its web address ${route.name} is skipped: ${problem}`);
      await use.observeIssue({
        id: takenRouteIssueId(input.appId, route.name), severity: 'warning', source: 'market-update',
        title: `${input.appName} has no address for its page ${route.name}`,
        body: `The new version of ${input.appName} has another web page, ${route.name}, but ${problem}. The app works `
          + 'without that page. Once the address is free (the other app removed), reinstalling this app adds it.',
      });
      continue;
    }
    await transaction.mutate(`${ADD_ROUTE_STEP}${route.name}`, async () => {
      await use.hold(input.appId, address);
      await use.caddy(() => writeAppRoute({ appId: input.appId, host: address, route,
        usePerAppBridge: input.usePerAppBridge, forwardAuth }, use));
      await input.fence();
    });
    await use.resolveIssue(takenRouteIssueId(input.appId, route.name));
    routes.push(route);
  }
  // In the release's order.
  return input.after.filter((route) => routes.includes(route));
}
