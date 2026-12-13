// Where each app's own server is, read from Caddy's config (the dashboard asks Caddy's admin API).

import { request } from "node:http";
import { lookup } from "node:dns/promises";

type CaddyHandler = {
  handler?: string;
  upstreams?: Array<{ dial?: string }>;
  handle_response?: unknown;
  rewrite?: unknown;
  routes?: CaddyRoute[];
};
type CaddyRoute = { match?: Array<{ host?: string[] }>; handle?: CaddyHandler[] };
export type CaddyServers = Record<string, { routes?: CaddyRoute[] }>;

/** A route's handlers in order, those inside a `subroute` (how boxes from before 0.6.18 keep an app's route) included. */
function handlersOf(handle: CaddyHandler[] | undefined): CaddyHandler[] {
  return (handle ?? []).flatMap((h) =>
    h?.handler === "subroute" ? (h.routes ?? []).flatMap((route) => handlersOf(route?.handle)) : [h]);
}

/**
 * Each app's own server from Caddy's config: subdomain → "http://<ip>:<port>". An app's route proxies twice,
 * first to YouEye ID's forward auth (a proxy with `handle_response` and a `rewrite`), then to the app; only
 * the plain proxy is the app.
 */
export function appUpstreamsFromCaddy(servers: CaddyServers): Map<string, string> {
  const map = new Map<string, string>();
  for (const server of Object.values(servers ?? {})) {
    for (const route of server?.routes ?? []) {
      const hosts = route?.match?.[0]?.host ?? [];
      const proxy = handlersOf(route?.handle)
        .filter((h) => h?.handler === "reverse_proxy" && !h.handle_response && !h.rewrite)
        .at(-1);
      const dial = proxy?.upstreams?.[0]?.dial;
      if (!dial) continue;
      for (const host of hosts) {
        const dot = host.indexOf(".");
        if (dot > 0) map.set(host.substring(0, dot), `http://${dial}`);
      }
    }
  }
  return map;
}

export interface CaddyAdminOptions {
  /** Caddy's container name on the Incus bridge. */
  name?: string;
  port?: number;
  /** The whole lookup, the name's resolution included. */
  timeoutMs?: number;
  resolve?: (name: string) => Promise<string>;
}

/**
 * Ask Caddy's admin API where each app's server is. Caddy answers its admin API only for a Host naming the address
 * it listens on, so it is asked by its address, not its name; and through node:http, as fetch adds an Origin header.
 * Anything wrong (no Caddy, a refusal, too slow) gives an empty map: callers fall back to the registered address.
 */
export async function caddyAppUpstreams(options: CaddyAdminOptions = {}): Promise<Map<string, string>> {
  const {
    name = "youeye-caddy.youeye",
    port = 2019,
    timeoutMs = 5000,
    resolve = async (host: string) => (await lookup(host, { family: 4 })).address,
  } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let req: ReturnType<typeof request> | undefined;
  const ask = (async () => {
    const address = await resolve(name);
    const body = await new Promise<string>((done, fail) => {
      req = request({ host: address, port, path: "/config/apps/http/servers", method: "GET" }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => (res.statusCode === 200 ? done(text) : fail(new Error(`Caddy admin answered ${res.statusCode}`))));
        res.on("error", fail);
      });
      req.on("error", fail);
      req.end();
    });
    return appUpstreamsFromCaddy(JSON.parse(body) as CaddyServers);
  })();
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      req?.destroy();
      fail(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([ask, late]);
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
    ask.catch(() => undefined);
  }
}
