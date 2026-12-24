// Run: node --import tsx --test tests/drive-tile.spec.ts
// The dashboard's Drive tile while Drive's pages aren't there (an app has Drive's address, or there is no domain):
// no address, no link, and nothing is asked of whoever has it.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import { DriveTile, readDrive, type DriveState } from "../src/components/widgets/drive-widget";
import { loadRoute } from "./support/load-module";

const ADDRESS = "https://drive.example.test";
const usage = { used_bytes: 10, limit_bytes: 100 };
const messages = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"));

/** GET /api/v1/drive with the keeper's last word (`pages`) and who asks. */
async function route(pages: unknown, session: { identityId: string } | null) {
  const { GET } = loadRoute(new URL("../src/app/api/v1/drive/route.ts", import.meta.url), {
    "@/lib/auth": { getSession: async () => session },
    "@/lib/drive-pages": await import("../src/lib/drive-pages"),
    "@/lib/db/queries/drive-pages": { getDrivePages: async () => { if (pages instanceof Error) throw pages; return pages; } },
  });
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

test("the route gives Drive's address only while its pages are served, and only signed in", async () => {
  const { drivePagesFromStored } = await import("../src/lib/drive-pages");
  const anna = { identityId: "anna" };
  const served = drivePagesFromStored({ origin: ADDRESS, subjects: ["anna"], keySha256: "a".repeat(64) });
  assert.deepEqual(await route(served, anna), { status: 200, body: { url: ADDRESS } });
  // What the Control Panel says while an app, installed or with kept data, has the address.
  const held = drivePagesFromStored({ origin: null, subjects: [], keySha256: null });
  assert.deepEqual(await route(held, anna), { status: 200, body: { url: null } });
  assert.deepEqual(await route(new Error("no database"), anna), { status: 200, body: { url: null } });
  assert.deepEqual(await route(served, null), { status: 401, body: { error: "Unauthorized" } });
});

/** Answers by address; every address asked is kept. */
function answering(answers: Record<string, () => Response>) {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    const answer = answers[String(input)];
    if (!answer) throw new TypeError("Failed to fetch");
    return answer();
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = original; } };
}

async function read(last: DriveState, answers: Record<string, () => Response>) {
  const server = answering(answers);
  try {
    return { state: await readDrive(last), asked: server.asked };
  } finally {
    server.restore();
  }
}

test("without an address the tile asks nothing more", async () => {
  const none = await read({ kind: "loading" }, { "/api/v1/drive": () => Response.json({ url: null }) });
  assert.deepEqual(none, { state: { kind: "off" }, asked: ["/api/v1/drive"] });
});

test("a tile that had Drive's address gives it up when an app takes it", async () => {
  const ready = await read({ kind: "loading" }, {
    "/api/v1/drive": () => Response.json({ url: ADDRESS }), [`${ADDRESS}/api/usage`]: () => Response.json(usage),
  });
  assert.deepEqual(ready.state, { kind: "ready", url: ADDRESS, usage });
  const taken = await read(ready.state, { "/api/v1/drive": () => Response.json({ url: null }) });
  assert.deepEqual(taken, { state: { kind: "off" }, asked: ["/api/v1/drive"] });
});

test("a dashboard or a Drive that doesn't answer for a moment changes nothing on the tile", async () => {
  const ready: DriveState = { kind: "ready", url: ADDRESS, usage };
  assert.deepEqual((await read(ready, { "/api/v1/drive": () => new Response("", { status: 502 }) })).state, ready);
  assert.deepEqual((await read(ready, { "/api/v1/drive": () => Response.json({ url: ADDRESS }) })).state, ready);
  assert.deepEqual((await read({ kind: "loading" }, {})).state, { kind: "off" });
  const address = { "/api/v1/drive": () => Response.json({ url: ADDRESS }) };
  assert.deepEqual((await read({ kind: "loading" }, address)).state, { kind: "signed-out", url: ADDRESS });
  assert.deepEqual((await read(ready, { ...address, [`${ADDRESS}/api/usage`]: () => new Response("", { status: 401 }) })).state,
    { kind: "signed-out", url: ADDRESS });
});

test("the tile has a link only with an address", () => {
  const html = (state: DriveState) => renderToStaticMarkup(createElement(NextIntlClientProvider,
    { locale: "en", messages, timeZone: "UTC" } as Parameters<typeof NextIntlClientProvider>[0], createElement(DriveTile, { state })));
  const off = html({ kind: "off" });
  assert.doesNotMatch(off, /<a\b|href="https/);
  assert.match(off, new RegExp(messages.widgets.drive.off.replace(/[.?]/g, "\\$&").replace(/'/g, "&#x27;")));
  assert.match(html({ kind: "signed-out", url: ADDRESS }), /href="https:\/\/drive\.example\.test"/);
});
