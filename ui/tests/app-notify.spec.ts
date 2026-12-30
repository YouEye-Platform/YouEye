// Apps' notifications into YouEye (docs/app-notifications.md): the four kinds of address, who may send, and who gets it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { appNotifyDigest, parseAppNotifyProjection, parseNoticeDeliveries, parseNotifyDirectory } from "../../shared/app-notify";
import type { AppNotice, NotifySender } from "../src/lib/db/queries/app-notify";
import { deliverNotices } from "../src/lib/notify/deliver";
import { receiveNotice, type ReceiveDeps } from "../src/lib/notify/receive";
import { headerText } from "../src/lib/notify/shapes";
import { NOTIFY_LIMITS, ownLink, plainMessage, plainTitle } from "../src/lib/notify/text";
import { cameThroughProxy } from "../src/lib/peer";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ADMIN, ANA, BEN, GUEST] = [id(1), id(2), id(3), id(4)];
const token = (kind: "a" | "p", letter: string) => `yen${kind}_${letter.repeat(43)}`;
const APP = token("a", "A");
const ANAS = token("p", "B");
const OFF = token("a", "C");
const GUESTS = token("p", "D");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

const person = (n: string, changes = {}) => ({ id: n, active: true, deleted: false, groupIds: [], uiUserId: null, ...changes });
const policy = (changes = {}) => ({
  schemaVersion: 1 as const, appId: "seerr", installationId: id(90), ownerId: ADMIN, mode: "users" as const, userIds: [ANA, BEN], groupIds: [],
  revision: 1, state: "ready" as const, publicAccess: false, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...changes,
});
const directory = [
  { id: ADMIN, username: "admin", email: "admin@example.test", admin: true },
  { id: ANA, username: "Ana", email: "ana@example.test", admin: false },
  { id: BEN, username: "ben", email: "shared@example.test", admin: false },
  { id: GUEST, username: "guest", email: "shared@example.test", admin: true },
];

function box(changes: Partial<ReceiveDeps> & { audience?: NotifySender["audience"]; items?: boolean } = {}) {
  const { audience = "everyone", items = true, ...deps } = changes;
  const senders: Record<string, NotifySender> = {
    [hash(APP)]: { appId: "seerr", enabled: true, audience, items, person: null },
    [hash(ANAS)]: { appId: "seerr", enabled: true, audience, items, person: ANA },
    [hash(GUESTS)]: { appId: "seerr", enabled: true, audience, items, person: GUEST },
    [hash(OFF)]: { appId: "seerr", enabled: false, audience, items, person: null },
  };
  const stored: Array<{ people: string[] } & AppNotice> = [];
  const held: unknown[] = [];
  const all: ReceiveDeps = {
    forwarded: () => false, sender: async (value) => senders[value] ?? null,
    admission: () => ({ policy: policy(), principals: [ADMIN, ANA, BEN, GUEST].map((item) => person(item)) }),
    directory: async () => directory, accounts: async () => [{ id: BEN, account: "42" }],
    app: async () => ({ name: "Seerr", origin: "https://seerr.box.example" }), limit: () => ({ allowed: true, resetMs: 0 }),
    hold: async (_, notice) => { held.push(notice); }, store: async (_, people, notice) => { stored.push({ people: [...people].sort(), ...notice }); },
    now: () => new Date("2026-12-29T10:00:00Z"), ...deps,
  };
  return {
    stored, held,
    async send(path: string, init: RequestInit & { json?: unknown } = {}) {
      const { json, ...rest } = init;
      const request = new Request(`http://10.0.0.1:3001/api/apps/v1/notify/${path}`, json === undefined ? { method: "POST", ...rest }
        : { method: "POST", ...rest, headers: { "Content-Type": "application/json", ...rest.headers }, body: JSON.stringify(json) });
      return receiveNotice(request, new URL(request.url).pathname.split("/").slice(5).map(decodeURIComponent), all);
    },
  };
}
const bearer = { Authorization: `Bearer ${APP}` };

test("ntfy: text at a topic with headers, JSON at the root, and a look at the server", async () => {
  const { send, stored } = box();
  const first = await send("ntfy/youeye", { body: "Dune is ready", headers: { ...bearer, Title: "New film", Priority: "high", Click: "/movie/1", Tags: "tada" } });
  assert.equal(first.status, 200);
  const reply = await first.json() as Record<string, unknown>;
  assert.equal(reply.event, "message");
  assert.equal(reply.topic, "youeye");
  assert.equal(reply.message, "Dune is ready");
  assert.deepEqual(stored[0], { people: [ADMIN, ANA, BEN], title: "New film", message: "Dune is ready", level: "warning", link: "https://seerr.box.example/movie/1" });
  assert.equal((await send("ntfy", { json: { topic: "ana", title: "Yours", message: "Approved" }, headers: bearer })).status, 200);
  assert.deepEqual(stored[1].people, [ANA]);
  assert.equal((await send("ntfy", { json: { message: "x" }, headers: bearer })).status, 400);
  assert.equal((await send("ntfy/ana", { method: "PUT", body: "b", headers: { Authorization: `Basic ${Buffer.from(`any:${APP}`).toString("base64")}` } })).status, 200);
  assert.equal((await send("ntfy/youeye", { body: "picture bytes", headers: { ...bearer, Filename: "poster.jpg", Message: "The poster" } })).status, 200);
  assert.equal(stored[3].message, "The poster");
  const stream = await send("ntfy/youeye/json", { method: "GET", headers: bearer });
  assert.equal(stream.status, 200);
  assert.equal(await stream.text(), "");
  assert.equal(stored.length, 4);
});

test("Gotify: /message with X-Gotify-Key or ?token=", async () => {
  const { send, stored } = box();
  const reply = await send("gotify/message", { json: { title: "Disk", message: "Almost full", priority: 8, extras: { "client::notification": { click: { url: "https://seerr.box.example/a" } } } }, headers: { "X-Gotify-Key": APP } });
  assert.equal(reply.status, 200);
  assert.equal((await reply.json() as { title: string }).title, "Disk");
  assert.deepEqual([stored[0].level, stored[0].link], ["warning", "https://seerr.box.example/a"]);
  const form = new FormData();
  form.set("title", "By form");
  form.set("message", "x");
  assert.equal((await send(`gotify/message?token=${APP}`, { body: form })).status, 200);
  assert.equal(stored[1].title, "By form");
  const refused = await send("gotify/message", { json: { message: "x" }, headers: { "X-Gotify-Key": token("a", "Z") } });
  assert.equal(refused.status, 401);
  assert.equal((await refused.json() as { errorCode: number }).errorCode, 401);
  assert.equal((await send("gotify/version", { method: "GET" })).status, 200);
});

test("webhook and Apprise: the token is in the path", async () => {
  const { send, stored } = box();
  assert.equal((await send(`webhook/${APP}`, { json: { title: "Backup", message: "Done", type: "success", link: "https://seerr.box.example/x" } })).status, 200);
  assert.equal(stored[0].level, "success");
  assert.equal((await send(`webhook/${APP}?to=ben`, { json: { subject: "Doc", text: "Yours", to: "ana" } })).status, 200);
  assert.deepEqual([stored[1].title, stored[1].people], ["Doc", [BEN]], "the address the admin wrote wins over the body");
  assert.equal((await send(`webhook/${APP}`, { body: "Just words", headers: { "Content-Type": "text/plain" } })).status, 200);
  assert.deepEqual([stored[2].title, stored[2].message], ["Seerr", "Just words"]);
  for (const path of [`apprise/${APP}/notify`, `apprise/${APP}/notify/youeye`]) {
    assert.deepEqual(await (await send(path, { json: { title: "T", body: "B", type: "failure" } })).json(), { error: null, details: [] });
  }
  assert.equal(stored[4].level, "error");
  assert.equal((await send(`apprise/${APP}/status`, { method: "GET", headers: {} })).status, 200);
  assert.equal((await send(`apprise/${APP}/json/urls/youeye`, { method: "GET" })).status, 200);
  assert.equal((await send(`webhook/${APP}`, { json: { eventType: "Test" } })).status, 400, "nothing to show");
  assert.equal((await send(`webhook/${APP}`, { body: "{", headers: { "Content-Type": "application/json" } })).status, 400);
  assert.equal(stored.length, 5);
});

test("Apprise addresses handed over with a message: only this app's own, each to whom it belongs, and never to everyone instead", async () => {
  const { send, stored } = box();
  const own = (secret: string, more = "") => `json://10.0.0.1:3001/api/apps/v1/notify/webhook/${secret}${more}`;
  const album = { title: "Shared Album Invitation", body: "Ben shared an album (Sea) with you\nhttps://seerr.box.example/albums/7", type: "info", format: "text" };
  const apprise = (urls: unknown) => send(`apprise/${APP}/notify`, { json: { ...album, urls } });
  assert.equal((await apprise([own(ANAS)])).status, 200);
  assert.deepEqual(stored, [{ people: [ANA], title: album.title, message: "Ben shared an album (Sea) with you", link: "https://seerr.box.example/albums/7", level: "info" }]);
  assert.equal((await apprise(`${own(ANAS)}, ${own(APP, "?to=ben")} ${own(ANAS)}`)).status, 200);
  assert.deepEqual(stored[1].people, [ANA, BEN], "one message for each person, however often they are named");
  assert.equal((await apprise([own(APP)])).status, 200);
  assert.deepEqual(stored[2].people, [ADMIN, ANA, BEN], "the app's own address without a name: its audience");
  assert.equal((await apprise([])).status, 200, "none handed over: as a message for no one in particular");
  // Another service, a wrong token, an app that is off, someone who may not open the app: nobody gets it.
  for (const urls of [["mailto://a:b@example.test"], [own(token("p", "Z"))], [own(OFF)], [own(GUESTS)], "tgram://x/y"]) {
    const before: number = stored.length;
    assert.ok([403, 424].includes((await apprise(urls)).status), String(urls));
    assert.equal(stored.length, before);
  }
  const both = await apprise([own(ANAS), "tgram://x/y"]);
  assert.deepEqual([both.status, stored.at(-1)?.people], [424, [ANA]], "what leads elsewhere is said not to have gone");
  const other = box({ sender: async (value) => (value === hash(APP) ? { appId: "seerr", enabled: true, audience: "everyone", items: false, person: null } : { appId: "other", enabled: true, audience: "everyone", items: false, person: ANA }) });
  assert.equal((await other.send(`apprise/${APP}/notify`, { json: { ...album, urls: [own(ANAS)] } })).status, 424, "an address of another app");
  assert.equal(other.stored.length, 0);
  // A link of another site stays in the words.
  await send(`webhook/${APP}`, { json: { message: "See\nhttps://elsewhere.example/x" } });
  assert.deepEqual([stored.at(-1)?.message, stored.at(-1)?.link], ["See\nhttps://elsewhere.example/x", null]);
});

test("who may send: a wrong token 401, off 403, through the box's address 404, too fast 429, too large 413", async () => {
  const { send, stored } = box();
  for (const wrong of [token("a", "Z"), "x", "", "Bearer"]) {
    assert.equal((await send("ntfy/youeye", { body: "x", headers: wrong ? { Authorization: `Bearer ${wrong}` } : {} })).status, 401);
  }
  assert.equal((await send(`webhook/${OFF}`, { json: { message: "x" } })).status, 403);
  assert.equal((await send("ntfy/youeye", { body: "x", headers: { "X-YouEye-App": "seerr", "X-YouEye-Token": "x" } })).status, 401, "a service credential opens nothing");
  for (const path of ["", "ntfy/a/b/c", "webhook", "smtp/x", `webhook/${APP}/more`]) assert.equal((await send(path, { headers: bearer, body: "x" })).status, 404, path);
  assert.equal((await send(`webhook/${APP}`, { method: "GET" })).status, 404);
  assert.equal((await box({ forwarded: () => true }).send(`webhook/${APP}`, { json: { message: "x" } })).status, 404);
  const fast = await box({ limit: () => ({ allowed: false, resetMs: 1500 }) }).send(`webhook/${APP}`, { json: { message: "x" } });
  assert.deepEqual([fast.status, fast.headers.get("Retry-After")], [429, "2"]);
  assert.equal((await send(`webhook/${APP}`, { json: { message: "x".repeat(NOTIFY_LIMITS.body) } })).status, 413);
  const endless = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(16 * 1024)); } });
  assert.equal((await send(`webhook/${APP}`, { body: endless, duplex: "half" } as RequestInit)).status, 413, "a body without a length is cut");
  const system = box({ sender: async () => ({ appId: "ye-system", enabled: true, audience: "everyone", items: false, person: null }) });
  assert.equal((await system.send(`webhook/${APP}`, { json: { message: "x" } })).status, 401, "no app speaks as YouEye");
  assert.equal(stored.length, 0);
});

test("without a current list of who may open the app nothing is stored and the app is asked to try again", async () => {
  const pending = () => ({ policy: policy({ state: "pending" }), principals: [person(ADMIN)] }) as never;
  for (const deps of [{ admission: () => null }, { admission: pending }]) {
    const { send, stored } = box(deps);
    const reply = await send(`webhook/${APP}`, { json: { message: "x" } });
    assert.deepEqual([reply.status, reply.headers.get("Retry-After"), stored.length], [503, "20", 0]);
  }
  const early = box({ directory: async () => null });
  assert.equal((await early.send(`webhook/${APP}?to=ana`, { json: { message: "x" } })).status, 503);
  assert.equal((await early.send(`webhook/${APP}`, { json: { message: "x" } })).status, 200, "everyone needs no names");
});

test("a person's own token reaches only them, whatever the message says", async () => {
  const { send, stored } = box({ audience: "admins" });
  assert.equal((await send(`webhook/${ANAS}?to=ben`, { json: { message: "x", to: "admin", item: "7" } })).status, 200);
  assert.deepEqual(stored[0].people, [ANA]);
  assert.equal((await send(`webhook/${GUESTS}`, { json: { message: "x" } })).status, 403, "they may not open the app");
  assert.equal(stored.length, 1);
});

test("a named person: by user name, then email, then the app's id; anyone else is the admins' business", async () => {
  const { send, stored } = box();
  const to = async (body: Record<string, unknown>, query = "") => {
    assert.equal((await send(`webhook/${APP}${query}`, { json: { message: "x", ...body } })).status, 200);
    return stored.at(-1)!.people;
  };
  assert.deepEqual(await to({ to: "ANA" }), [ANA]);
  assert.deepEqual(await to({ to: "ana@Example.test" }), [ANA]);
  assert.deepEqual(await to({ to_id: 42 }), [BEN]);
  assert.deepEqual(await to({ to_id: "43" }), [ADMIN]);
  assert.deepEqual(await to({ to: "42" }), [ADMIN], "an app id is no name");
  assert.deepEqual(await to({ to: "nobody" }), [ADMIN]);
  assert.deepEqual(await to({ to: "shared@example.test" }), [ADMIN], "an address two people share names neither");
  assert.deepEqual(await to({ to: "guest" }), [ADMIN], "a person who may not open the app; an admin who may not gets nothing either");
  assert.deepEqual(await to({ to: ["ana"] }), [ADMIN], "a name that is no text is one nobody has");
  assert.deepEqual(await to({ to_id: { id: 42 } }), [ADMIN]);
  assert.deepEqual(await to({ to: null }), [ADMIN, ANA, BEN]);
  assert.deepEqual(await to({}), [ADMIN, ANA, BEN]);
  assert.deepEqual(await to({}, "?audience=admins"), [ADMIN]);
  assert.deepEqual(await to({ audience: "admins" }), [ADMIN, ANA, BEN], "only the address narrows it");
  const admins = box({ audience: "admins" });
  await admins.send(`webhook/${APP}?audience=everyone`, { json: { message: "x" } });
  assert.deepEqual(admins.stored[0].people, [ADMIN], "never wider than the setting");
});

test("a message about an item waits until YouEye asked who may see it", async () => {
  const { send, stored, held } = box();
  assert.equal((await send(`webhook/${APP}?audience=everyone`, { json: { title: "New", message: "Dune", item: "abc", group: "s1", link: "https://evil.example/" } })).status, 200);
  assert.deepEqual(held, [{ item: "abc", group: "s1", title: "New", message: "Dune", link: null }]);
  assert.equal(stored.length, 0);
  // A named person and the admins get it as any other message; it never goes to who can see the item instead.
  await send(`webhook/${APP}`, { json: { message: "Approved", item: "abc", to: "ana" } });
  await send(`webhook/${APP}`, { json: { message: "Approved", item: "abc", to_id: "43" } });
  await send(`webhook/${APP}?audience=admins`, { json: { message: "Scan failed", item: "abc" } });
  assert.deepEqual(stored.map((one) => one.people), [[ANA], [ADMIN], [ADMIN]]);
  const admins = box({ audience: "admins" });
  await admins.send(`webhook/${APP}`, { json: { message: "New", item: "abc" } });
  assert.deepEqual([admins.stored[0].people, admins.held.length], [[ADMIN], 0]);
  // An app that cannot be asked about items: the field is one of its own, and the message is not lost.
  const plain = box({ items: false });
  await plain.send(`webhook/${APP}`, { json: { message: "Bought", item: "Milk" } });
  assert.deepEqual([plain.stored[0].people, plain.held.length], [[ADMIN, ANA, BEN], 0]);
  assert.equal(held.length, 1);
});

test("text is plain and bounded, and a link only leads to the app", () => {
  assert.equal(plainTitle("<b>Dune</b>\nis \u202eready"), "Dune is ready");
  assert.equal(plainMessage("a<br>b &amp; c</p>"), "a\nb & c");
  assert.equal(plainMessage("1 < 2 > 0 &amp;"), "1 < 2 > 0 &amp;");
  assert.equal(plainMessage("<i>x</i>"), "x");
  assert.equal(plainMessage("<i>y</i>"), "y");
  assert.equal(plainTitle("x".repeat(300)).length, 200);
  assert.equal(plainMessage(`${"x".repeat(1998)}😀😀`).length, 1999);
  const origin = "https://seerr.box.example";
  assert.equal(ownLink("/movie/1?x=2", origin), `${origin}/movie/1?x=2`);
  assert.equal(ownLink(`${origin}/a`, origin), `${origin}/a`);
  for (const bad of ["https://evil.example/", "http://seerr.box.example/", "//evil.example", "javascript:alert(1)", "https://a@seerr.box.example/", "https://seerr.box.example.evil/", "/\\evil", 5, null]) {
    assert.equal(ownLink(bad, origin), null, String(bad));
  }
  assert.equal(ownLink("/a", null), null);
  assert.equal(headerText("=?UTF-8?B?0J/RgNC40LLQtdGC?="), "Привет");
  assert.equal(headerText("=?utf-8?Q?Caf=C3=A9_au_lait?="), "Café au lait");
  assert.equal(headerText(Buffer.from("Привет", "utf8").toString("latin1")), "Привет");
});

test("a request through the box's address is known by the launcher's mark; without it a server trusts nothing", () => {
  const env = process.env as Record<string, string | undefined>;
  const before = { flag: env.YOUEYE_PEER_HEADER, node: env.NODE_ENV };
  try {
    env.YOUEYE_PEER_HEADER = "1";
    assert.equal(cameThroughProxy(new Headers({ "x-youeye-forwarded": "0" })), false);
    assert.equal(cameThroughProxy(new Headers({ "x-youeye-forwarded": "1" })), true);
    assert.equal(cameThroughProxy(new Headers()), true);
    delete env.YOUEYE_PEER_HEADER;
    env.NODE_ENV = "production";
    assert.equal(cameThroughProxy(new Headers({ "x-youeye-forwarded": "0" })), true);
  } finally {
    for (const [key, value] of [["YOUEYE_PEER_HEADER", before.flag], ["NODE_ENV", before.node]] as const) if (value === undefined) delete env[key]; else env[key] = value;
  }
});

test("the Control Panel's documents are read strictly", () => {
  const good = { appId: "seerr", revision: 1, enabled: true, audience: "admins", items: false, tokenSha256: hash(APP), people: [{ id: ANA, tokenSha256: null, account: "7" }] };
  assert.deepEqual(parseAppNotifyProjection(good), good);
  assert.ok(parseAppNotifyProjection({ ...good, enabled: false, tokenSha256: null }));
  for (const bad of [{ ...good, token: APP }, { ...good, tokenSha256: APP }, { ...good, tokenSha256: null }, { ...good, revision: 0 }, { ...good, audience: "all" }, { ...good, items: 1 },
    { ...good, people: [good.people[0], good.people[0]] }, { ...good, people: [{ ...good.people[0], tokenSha256: hash(APP) }] }, { ...good, appId: "../x" }]) {
    assert.equal(parseAppNotifyProjection(bad), null);
  }
  assert.equal(appNotifyDigest(good as never), appNotifyDigest({ ...good, revision: 9 } as never));
  assert.deepEqual(parseNotifyDirectory({ people: directory }), directory);
  assert.equal(parseNotifyDirectory({ people: [{ ...directory[0], password: "x" }] }), null);
  assert.equal(parseNoticeDeliveries({ deliver: [{ key: "k", people: ["ana"], title: "t", message: null, link: null }], done: [] }), null);
});

test("sorted messages go only to those of the named people who may open the app now", async () => {
  const stored: unknown[] = [];
  const dropped: string[] = [];
  const deps = {
    enabled: async () => true, app: async () => ({ name: "Films", origin: "https://films.box.example" }),
    admission: () => ({ policy: policy(), principals: [person(ANA), person(BEN), person(GUEST)] }),
    store: async (_: string, people: string[], notice: AppNotice) => { stored.push({ people, ...notice }); return people.length; },
    drop: async (_: string, ids: string[]) => { dropped.push(...ids); },
  };
  const batch = { deliver: [{ key: "i1", people: [ANA, GUEST], title: "<b>Dune</b>", message: null, link: "/x" }], done: [id(70)] };
  assert.deepEqual(await deliverNotices("films", batch, deps), { stored: 1 });
  assert.deepEqual(stored, [{ people: [ANA], key: "i1", level: "info", title: "Dune", message: null, link: "https://films.box.example/x" }]);
  assert.deepEqual(dropped, [id(70)]);
  assert.deepEqual(await deliverNotices("films", batch, { ...deps, enabled: async () => false }), { refused: "off" });
  assert.deepEqual(await deliverNotices("films", batch, { ...deps, admission: () => null as never }), { refused: "lease" });
  assert.equal(stored.length, 1);
});
