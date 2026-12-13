// Run: node --import tsx --test tests/caddy-upstreams.spec.ts
// Where the dashboard reaches an app's own server (the Weather wallpaper's request, live app manifests): read
// from Caddy's config, where an app's route first proxies to YouEye ID's forward auth and then to the app.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { appUpstreamsFromCaddy, caddyAppUpstreams, type CaddyServers } from "../src/lib/caddy-upstreams";

// The shape a box's Caddy holds for a native app (addresses from the documentation range).
const appRoute = (host: string, app: string) => ({
  match: [{ host: [host] }],
  handle: [
    { handler: "headers", request: { delete: ["X-YouEye-App", "X-YouEye-User"] } },
    {
      handler: "reverse_proxy",
      upstreams: [{ dial: "192.0.2.18:3001" }],
      rewrite: { method: "GET", uri: "/forward-auth/caddy" },
      handle_response: [{ match: { status_code: [2] }, routes: [] }],
    },
    { handler: "reverse_proxy", upstreams: [{ dial: app }] },
  ],
});

test("an app's upstream is its own server, not the forward-auth hop before it", () => {
  const servers: CaddyServers = {
    srv0: {
      routes: [
        appRoute("weather.box.example", "198.51.100.130:3000"),
        appRoute("notes.box.example", "198.51.100.2:3000"),
        { match: [{ host: ["id.box.example"] }], handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "192.0.2.18:3001" }] }] },
        { match: [{ host: ["static.box.example"] }], handle: [{ handler: "file_server" }] },
        { handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "192.0.2.99:80" }] }] },
      ],
    },
  };
  const map = appUpstreamsFromCaddy(servers);
  assert.equal(map.get("weather"), "http://198.51.100.130:3000");
  assert.equal(map.get("notes"), "http://198.51.100.2:3000");
  assert.equal(map.get("id"), "http://192.0.2.18:3001", "a route without forward auth is its own proxy");
  assert.equal(map.has("static"), false, "no proxy, no upstream");
  assert.equal(map.size, 3);
});

test("a route that only goes through forward auth has no app upstream", () => {
  const route = appRoute("half.box.example", "198.51.100.7:3000");
  route.handle = route.handle.slice(0, 2);
  assert.equal(appUpstreamsFromCaddy({ srv0: { routes: [route] } }).size, 0);
  assert.equal(appUpstreamsFromCaddy({}).size, 0);
});

test("an app route inside a subroute (boxes from before 0.6.18) is found too", () => {
  const route = appRoute("notes.box.example", "198.51.100.40:3000");
  const servers: CaddyServers = {
    srv0: { routes: [{ match: route.match, handle: [{ handler: "subroute", routes: [{ handle: route.handle }] }] }] },
  };
  assert.equal(appUpstreamsFromCaddy(servers).get("notes"), "http://198.51.100.40:3000");
});

// A stand-in for Caddy's admin API: it answers only a Host naming the address it listens on, as Caddy does.
async function fakeCaddy(): Promise<{ server: Server; port: number; hosts: string[] }> {
  const hosts: string[] = [];
  const server = createServer((req, res) => {
    hosts.push(String(req.headers.host));
    const port = (server.address() as AddressInfo).port;
    if (req.headers.host !== `127.0.0.1:${port}` || req.url !== "/config/apps/http/servers") {
      res.writeHead(403).end("host not allowed");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ srv0: { routes: [appRoute("weather.box.example", "198.51.100.130:3000")] } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, port: (server.address() as AddressInfo).port, hosts };
}

test("Caddy's admin is asked by its address, so its Host check lets the request in", async () => {
  const caddy = await fakeCaddy();
  try {
    const map = await caddyAppUpstreams({ name: "caddy.example", port: caddy.port, resolve: async () => "127.0.0.1" });
    assert.equal(map.get("weather"), "http://198.51.100.130:3000");
    assert.deepEqual(caddy.hosts, [`127.0.0.1:${caddy.port}`]);
  } finally {
    caddy.server.close();
  }
});

test("a refusal, a name that does not resolve or a resolver that never answers gives no upstreams, in time", async () => {
  const caddy = await fakeCaddy();
  try {
    // asked by a name, the Host is that name: refused, as Caddy refuses it
    const refused = await caddyAppUpstreams({ name: "caddy.example", port: caddy.port, resolve: async () => "localhost" });
    assert.equal(refused.size, 0, "403 from the admin API");
  } finally {
    caddy.server.close();
  }
  assert.equal((await caddyAppUpstreams({ resolve: async () => { throw new Error("ENOTFOUND"); } })).size, 0);
  const started = Date.now();
  const stuck = await caddyAppUpstreams({ timeoutMs: 200, resolve: () => new Promise<string>(() => undefined) });
  assert.equal(stuck.size, 0);
  assert.ok(Date.now() - started < 2000, "the time limit covers the name's resolution");
});
