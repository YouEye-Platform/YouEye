// Run: node --import tsx --test tests/install-queue-row.spec.ts
// The home's "Your apps" row (docs/home.md): the Control Panel's snapshot through the bridge route (token checked, an
// older one ignored), read only by an admin, and the row's status line and tiles for waiting, running, held and failed
// installs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { NextResponse } from "next/server";
import * as readiness from "../src/lib/auth/app-credential-readiness";
import * as row from "../src/lib/apps/install-queue";
import { InstallQueueRow, InstallQueueRowView, installRowLineText } from "../src/components/dashboard/install-queue-row";
import english from "../messages/en.json";
import russian from "../messages/ru.json";
import spanish from "../messages/es.json";
import german from "../messages/de.json";
import french from "../messages/fr.json";

const root = path.join(import.meta.dirname, "..");
const TOKEN = "bridge-token-for-tests";

type Session = { isAdmin: boolean } | null;

function route(state: { session: Session }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, "src/app/api/v1/apps/install-queue/route.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse },
    "@/lib/auth": { getSession: async () => state.session },
    "@/lib/admin/bridge-client": { getBridgeToken: () => TOKEN },
    "@/lib/auth/app-credential-readiness": readiness,
    "@/lib/apps/install-queue": row,
  };
  runInNewContext(code, {
    exports: api, Date, Symbol, URL,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency: ${id}`);
    },
  });
  return api;
}

const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const BOOT = "11111111-2222-4333-8444-555555555555";
function snapshot(revision: number, jobs: Partial<row.InstallQueueJob>[], blockedBy: row.InstallQueueBlock | null = null, bootId = BOOT) {
  return {
    schema: "youeye.install-queue/1" as const, bootId, revision, blockedBy,
    jobs: jobs.map((job, index) => ({ id: `job-${index}`, kind: "install", appId: "immich", name: "Immich", state: "waiting", queuedAt: iso(10), ...job })),
  };
}
const get = (query = "") => new Request(`http://youeye-ui:3000/api/v1/apps/install-queue${query}`);
const post = (body: unknown, headers: Record<string, string> = { "x-ui-bridge-token": TOKEN }) =>
  new Request("http://youeye-ui:3000/api/v1/apps/install-queue", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });

test("the bridge route: no token or a wrong one 401, a snapshot kept, an older one ignored, a malformed one 400", async () => {
  const state = { session: { isAdmin: true } as Session };
  const api = route(state);
  const first = snapshot(200, [{ appId: "immich", name: "Immich", state: "running" }, { appId: "jellyfin", name: "Jellyfin", position: 1 }]);
  assert.equal((await api.POST(post(first, {}))).status, 401, "no token");
  assert.equal((await api.POST(post(first, { "x-ui-bridge-token": "wrong" }))).status, 401, "a wrong token");
  assert.equal((await api.POST(post(first, { "x-ui-bridge-token": TOKEN, "x-youeye-app": "notes", "x-youeye-user": "u" }))).status, 401,
    "an app's headers with the token are not the bridge");
  assert.equal((await (await api.GET(get())).json()).jobs.length, 0, "nothing kept from the refused ones");

  const kept = await api.POST(post(first));
  assert.equal(kept.status, 200);
  assert.deepEqual(await kept.json(), { ok: true, kept: true, revision: 200 });
  const older = await api.POST(post(snapshot(150, [])));
  assert.deepEqual(await older.json(), { ok: true, kept: false, revision: 200 }, "an older snapshot (sent late) is ignored");
  assert.equal((await api.POST(post(snapshot(200, [])))).status, 200);
  const read = await (await api.GET(get())).json();
  assert.deepEqual(read.jobs.map((job: row.InstallQueueJob) => `${job.appId}:${job.state}`), ["immich:running", "jellyfin:waiting"]);

  const restarted = await api.POST(post(snapshot(20, [{ appId: "kavita", name: "Kavita" }], null, "99999999-2222-4333-8444-555555555555")));
  assert.deepEqual(await restarted.json(), { ok: true, kept: true, revision: 20 },
    "a snapshot of the Control Panel's next run replaces the kept one, whatever its revision (a clock set back)");
  assert.deepEqual((await (await api.GET(get())).json()).jobs.map((job: row.InstallQueueJob) => job.appId), ["kavita"]);

  for (const bad of [{ schema: "other", revision: 300, jobs: [] }, { ...snapshot(300, []), revision: -1 }, { ...snapshot(300, []), jobs: "x" },
    { ...snapshot(300, []), bootId: "x" }, { ...snapshot(300, []), bootId: 7 }, { ...snapshot(300, []), bootId: undefined }]) {
    assert.equal((await api.POST(post(bad))).status, 400);
  }
  const notJson = new Request("http://youeye-ui:3000/api/v1/apps/install-queue", { method: "POST", headers: { "x-ui-bridge-token": TOKEN }, body: "{" });
  assert.equal((await api.POST(notJson)).status, 400);
});

test("the read: an admin gets the snapshot without ended installs past an hour; a member 403, signed out 401", async () => {
  const state = { session: { isAdmin: true } as Session };
  const api = route(state);
  await api.POST(post(snapshot(500, [
    { appId: "vaultwarden", name: "Vaultwarden", state: "done", endedAt: iso(5) },
    { appId: "freshrss", name: "FreshRSS", state: "done", endedAt: iso(70) },
    { appId: "kavita", name: "Kavita", state: "failed", endedAt: iso(2), error: "The image could not be downloaded" },
    { appId: "Bad Id", name: "x" },
    { appId: "wallabag", name: "Wallabag", icon: "javascript:alert(1)" },
  ])));
  const admin = await api.GET(get());
  assert.equal(admin.status, 200);
  assert.equal(admin.headers.get("cache-control"), "no-store");
  const body = await admin.json();
  assert.deepEqual(body.jobs.map((job: row.InstallQueueJob) => job.appId), ["vaultwarden", "kavita", "wallabag"],
    "an install ended over an hour ago and a malformed job are left out");
  assert.equal(body.jobs[1].error, "The image could not be downloaded");
  assert.equal(body.jobs[2].icon, undefined, "only a data URL of a picture is kept");

  const unchanged = await (await api.GET(get(`?boot=${BOOT}&revision=500`))).json();
  assert.deepEqual(unchanged, { unchanged: true, bootId: BOOT, revision: 500 }, "the home already has it: no pictures sent again");
  assert.equal((await (await api.GET(get(`?boot=${BOOT}&revision=499`))).json()).jobs.length, 3, "an older one: the whole snapshot");
  assert.equal((await (await api.GET(get("?boot=other&revision=500"))).json()).jobs.length, 3, "another run: the whole snapshot");

  state.session = { isAdmin: false };
  assert.equal((await api.GET(get())).status, 403, "a member never reads the row");
  state.session = null;
  assert.equal((await api.GET(get())).status, 401);
});

test("the home's snapshot after each answer: unchanged kept, older ignored, another run taken, empty cleared", () => {
  const first = row.parseInstallQueueSnapshot(snapshot(500, [
    { appId: "vaultwarden", name: "Vaultwarden", state: "done", endedAt: iso(5) },
    { appId: "freshrss", name: "FreshRSS", state: "running" },
  ]))!;
  assert.ok(first);
  assert.equal(row.nextInstallQueue(null, snapshot(500, []), now)?.revision, 500);
  assert.equal(row.nextInstallQueue(first, { unchanged: true, bootId: BOOT, revision: 500 }, now), first, "the same object: no new render");
  const aged = row.nextInstallQueue(first, { unchanged: true, bootId: BOOT, revision: 500 }, now + 60 * 60_000);
  assert.deepEqual(aged?.jobs.map((job) => job.appId), ["freshrss"], "an install ended over an hour ago leaves even when nothing changed");
  assert.equal(row.nextInstallQueue(first, { unchanged: true, bootId: BOOT, revision: 400 }, now), first, "an answer about another snapshot");
  assert.equal(row.nextInstallQueue(first, snapshot(450, []), now), first, "an older answer (two reads crossing) is ignored");
  assert.equal(row.nextInstallQueue(first, snapshot(600, []), now)?.revision, 600);
  assert.equal(row.nextInstallQueue(first, snapshot(3, [], null, "99999999-2222-4333-8444-555555555555"), now)?.revision, 3,
    "the Control Panel's next run");
  assert.equal(row.nextInstallQueue(first, { schema: "youeye.install-queue/1", bootId: "none-yet", revision: 0, blockedBy: null, jobs: [] }, now), null,
    "the dashboard has none (it restarted): the row clears");
  assert.equal(row.nextInstallQueue(first, { schema: "nonsense" }, now), first, "a malformed answer changes nothing");
});

const t = (key: string, values: Record<string, string | number> = {}) => {
  let text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], english.installRow) as string;
  for (const [name, value] of Object.entries(values)) text = text.replace(`{${name}}`, String(value));
  return text;
};
const list = (names: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
const lineOf = (value: ReturnType<typeof snapshot>, dismissed = new Set<string>()) => {
  const view = row.installRowView(row.parseInstallQueueSnapshot(value), dismissed);
  return view.line ? installRowLineText(view.line, t, list) : null;
};

test("the status line: running, waiting between two, held by the queue, and failed", () => {
  assert.equal(lineOf(snapshot(1, [
    { appId: "vaultwarden", name: "Vaultwarden", state: "done", endedAt: iso(1) },
    { appId: "immich", name: "Immich", state: "running" },
    { appId: "vaultwarden2", name: "Vaultwarden", position: 2 },
    { appId: "jellyfin", name: "Jellyfin", position: 1 },
  ])), "Installing Immich. Then Jellyfin and Vaultwarden. 1 of 4 ready.");
  assert.equal(lineOf(snapshot(1, [{ appId: "immich", name: "Immich", state: "running" }])), "Installing Immich. 0 of 1 ready.");
  assert.equal(lineOf(snapshot(1, [
    { appId: "immich", name: "Immich", state: "done", endedAt: iso(1) },
    { appId: "jellyfin", name: "Jellyfin", position: 1 },
  ])), "Next: Jellyfin. 1 of 2 ready.");
  for (const [by, words] of [["backup", "Waiting for the backup to finish."], ["system", "Waiting for the system update to finish."],
    ["starting", "Waiting for the server to finish starting."], ["address", "Waiting for the address change to finish."]] as const) {
    assert.equal(lineOf(snapshot(1, [{ appId: "jellyfin", name: "Jellyfin", position: 1 }, { appId: "immich", name: "Immich", position: 2 }], by)),
      `${words} 0 of 2 ready.`);
  }

  const failed = snapshot(1, [
    { appId: "immich", name: "Immich", state: "done", endedAt: iso(1) },
    { id: "job-kavita", appId: "kavita", name: "Kavita", state: "failed", endedAt: iso(1), error: "The image could not be downloaded" },
  ]);
  const view = row.installRowView(row.parseInstallQueueSnapshot(failed));
  assert.equal(view.show, true, "a failure keeps the row");
  assert.deepEqual(view.failures.map((failure) => failure.name), ["Kavita"]);
  assert.equal(lineOf(failed), "1 of 1 ready.", "a failure is not counted as one to wait for");
  const gone = row.installRowView(row.parseInstallQueueSnapshot(failed), new Set(["job-kavita"]));
  assert.equal(gone.show, false, "dismissed, with nothing waiting or running: the row goes");
  assert.equal(row.installRowView(row.parseInstallQueueSnapshot(snapshot(1, [{ state: "done", endedAt: iso(1) }]))).show, false,
    "all installed: the apps are normal tiles now");
});

test("a failed install tried again: only the newest try shows, whether it waits, runs, is done or failed too", () => {
  const first = { id: "try-1", appId: "kavita", name: "Kavita", state: "failed" as const, queuedAt: iso(9), endedAt: iso(8), error: "The image could not be downloaded" };
  const view = (jobs: Partial<row.InstallQueueJob>[], dismissed = new Set<string>()) =>
    row.installRowView(row.parseInstallQueueSnapshot(snapshot(1, jobs)), dismissed);
  const again = { id: "try-2", appId: "kavita", name: "Kavita", queuedAt: iso(5) };

  const waiting = view([first, { ...again, state: "waiting", position: 1 }]);
  assert.deepEqual([waiting.tiles.map((tile) => tile.id), waiting.failures], [["try-2"], []]);
  const running = view([{ ...again, state: "running" }, first]);
  assert.deepEqual([running.tiles.map((tile) => tile.id), running.failures], [["try-2"], []], "whatever the order of the jobs");
  assert.equal(view([first, { ...again, state: "done", endedAt: iso(1) }]).show, false, "installed after all: nothing is left to say");

  const failedAgain = [first, { ...again, state: "failed" as const, endedAt: iso(1), error: "The disk is full" }];
  assert.deepEqual(view(failedAgain).failures.map((failure) => failure.error), ["The disk is full"], "one message, the newest");
  assert.equal(view(failedAgain, new Set(["try-2"])).show, false, "the newest one dismissed: the older one does not come back");

  const clockBack = view([first, { ...again, queuedAt: iso(30), state: "done", endedAt: iso(29) }]);
  assert.equal(clockBack.show, false, "the server's clock set back between the two tries: the later one still counts");

  const other = view([first, { ...again, id: "other", appId: "immich", name: "Immich", state: "done", endedAt: iso(1) }]);
  assert.deepEqual(other.failures.map((failure) => failure.id), ["try-1"], "another app's install does not clear it");
  const reinstalled = view([{ ...again, id: "one", queuedAt: iso(20), state: "done", endedAt: iso(15) }, { ...again, state: "running" }]);
  assert.deepEqual(reinstalled.line, { kind: "installing", name: "Kavita", next: [], ready: 0, total: 1 }, "removed and installed again: counted once");
});

function render(view: row.InstallRowView, urls = new Map<string, string>(), messages: Record<string, unknown> = english, locale = "en") {
  return renderToStaticMarkup(h(NextIntlClientProvider, {
    locale, messages, timeZone: "UTC", children: h(InstallQueueRowView, { view, urls, variant: "phone", onDismiss: () => {} }),
  }));
}

test("the row: tiles say Open, Installing (with a spinner) and Waiting; a failure links to its Market page and can be dismissed", () => {
  const view = row.installRowView(row.parseInstallQueueSnapshot(snapshot(1, [
    { appId: "vaultwarden", name: "Vaultwarden", state: "done", endedAt: iso(1), icon: "data:image/png;base64,AAAA" },
    { appId: "immich", name: "Immich", state: "running" },
    { appId: "jellyfin", name: "Jellyfin", position: 1 },
    { appId: "kavita", name: "Kavita", state: "failed", endedAt: iso(1), error: "The image could not be downloaded" },
  ])));
  const html = render(view, new Map([["vaultwarden", "https://vaultwarden.box.example.test"]]));
  assert.match(html, /<h2[^>]*>Your apps<\/h2>/);
  assert.match(html, /role="status"[^>]*>Installing Immich\. Then Jellyfin\. 1 of 3 ready\.<\/p>/);
  assert.match(html, /<a href="https:\/\/vaultwarden\.box\.example\.test"[^>]*>.*Vaultwarden.*data-tile-state="done"[^>]*>Open<\/span><\/a>/);
  assert.match(html, /data-tile-state="running"[^>]*><svg[^>]*animate-spin[^>]*motion-reduce:animate-none[^>]*>.*<\/svg>Installing<\/span>/);
  assert.match(html, /data-tile-state="waiting"[^>]*>Waiting<\/span>/);
  assert.match(html, /Couldn(&#x27;|')t install Kavita: The image could not be downloaded/);
  assert.match(html, /<a href="\/market\/kavita"[^>]*>See it in the Market<\/a>/);
  assert.match(html, /<button[^>]*aria-label="Dismiss the message about Kavita"/);
  assert.match(html, /<img src="data:image\/png;base64,AAAA" alt=""/);

  const noUrl = render(view);
  assert.match(noUrl, /data-tile-state="done"[^>]*>Ready<\/span>/, "an app not on the home yet is Ready, without a link");
  assert.equal(render(row.installRowView(null)), "", "nothing installing: no row");
});

test("a member's home has no row, and the row reads in every language", () => {
  const member = renderToStaticMarkup(h(NextIntlClientProvider, {
    locale: "en", messages: english, timeZone: "UTC", children: h(InstallQueueRow, { isAdmin: false, variant: "desktop" }),
  }));
  assert.equal(member, "");
  const view = row.installRowView(row.parseInstallQueueSnapshot(snapshot(1, [
    { appId: "immich", name: "Immich", state: "running" },
    { appId: "jellyfin", name: "Jellyfin", position: 1 },
    { appId: "kavita", name: "Kavita", state: "failed", endedAt: iso(1), error: "x" },
  ])));
  for (const [locale, messages] of [["ru", russian], ["es", spanish], ["de", german], ["fr", french]] as const) {
    const html = render(view, new Map(), messages, locale);
    assert.ok(html.includes((messages as typeof english).installRow.title), `${locale}: title`);
    assert.ok(!html.includes("Your apps") && !html.includes("Installing"), `${locale}: no English left`);
    assert.ok(html.includes("Immich") && html.includes("Jellyfin") && html.includes("Kavita"), `${locale}: app names kept`);
  }
});
