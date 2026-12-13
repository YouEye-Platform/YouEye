// Run: node --import tsx --test tests/wallpaper-photo.spec.ts
// Your own photo as the wallpaper: each kind is taken, a file over 20 MB or a renamed non-image is refused,
// a second photo replaces the first (only once the new one is in place), and another person's photo
// address answers 404. Also the one-use tickets the box sends with the Weather wallpaper's request, and
// what GET /api/v1/home/weather makes of Weather's answers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  WALLPAPER_MAX_BYTES,
  isWallpaperFile,
  newestWallpaper,
  pruneWallpapers,
  sniffWallpaperImage,
  storeWallpaper,
  wallpaperInUse,
  wallpapersToRemove,
  type WallpaperStore,
} from "../src/lib/wallpaper-upload";
import { WEATHER_APP_ID, parseWeatherAnswer } from "../src/components/backgrounds/weather";
import { TICKET_TTL_MS, dropInterAppTicket, issueInterAppTicket, redeemInterAppTicket } from "../src/lib/inter-app-ticket";

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
const GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");

const file = (name: string, bytes: Uint8Array, size = bytes.length) => ({ name, size, bytes: async () => bytes });

function memoryStore() {
  const files = new Map<string, Uint8Array>();
  const rows: { id: string; userId: string; storagePath: string; filename: string; mimeType: string; createdAt: Date }[] = [];
  const log: string[] = [];
  let next = 0;
  const store: WallpaperStore = {
    list: async (userId) => rows.filter((r) => r.userId === userId).map(({ id, storagePath, createdAt }) => ({ id, storagePath, createdAt })),
    write: async (userId, filename, bytes) => {
      log.push(`write ${filename}`);
      files.set(`/user-assets/${userId}/${filename}`, bytes);
    },
    unlink: async (storagePath) => {
      log.push(`unlink ${storagePath}`);
      files.delete(storagePath);
    },
    create: async (row) => {
      const id = `row-${++next}`;
      log.push(`create ${id}`);
      rows.push({ id, userId: row.userId, storagePath: row.storagePath, filename: row.filename, mimeType: row.mimeType, createdAt: new Date(1_000_000 + next * 1000) });
      return { id };
    },
    remove: async (id, userId) => {
      log.push(`remove ${id}`);
      const i = rows.findIndex((r) => r.id === id && r.userId === userId);
      if (i >= 0) rows.splice(i, 1);
    },
    newId: () => `id${next + 1}`,
  };
  return { store, files, rows, log };
}

test("a JPEG, a PNG and a WebP are each taken, their kind read from the bytes", async () => {
  for (const [bytes, type, ext] of [[JPEG, "image/jpeg", "jpg"], [PNG, "image/png", "png"], [WEBP, "image/webp", "webp"]] as const) {
    const m = memoryStore();
    // the name says nothing: a PNG called .jpg is stored as the PNG it is
    const result = await storeWallpaper("u1", file("holiday.jpg", bytes), m.store);
    assert.equal(result.ok, true, type);
    assert.ok(result.ok && result.url.startsWith("/user-assets/u1/wallpaper-") && result.url.endsWith(`.${ext}`), type);
    assert.equal(m.rows[0].mimeType, type);
    assert.ok(isWallpaperFile(path.basename(m.rows[0].storagePath)));
  }
});

test("a photo over 20 MB is refused before it is read; a renamed non-image is refused", async () => {
  const m = memoryStore();
  let read = false;
  const big = await storeWallpaper("u1", { name: "big.jpg", size: WALLPAPER_MAX_BYTES + 1, bytes: async () => { read = true; return JPEG; } }, m.store);
  assert.deepEqual(big, { ok: false, status: 413, error: "The photo is larger than 20 MB" });
  assert.equal(read, false);
  // a size that lies: the bytes count
  const lying = await storeWallpaper("u1", { name: "big.jpg", size: 10, bytes: async () => new Uint8Array(WALLPAPER_MAX_BYTES + 1) }, m.store);
  assert.equal(lying.ok, false);
  assert.equal(!lying.ok && lying.status, 413);
  for (const [name, bytes] of [["page.jpg", HTML], ["anim.png", GIF], ["empty.webp", new Uint8Array(0)]] as const) {
    const result = await storeWallpaper("u1", file(name, bytes), m.store);
    assert.deepEqual(result, { ok: false, status: 400, error: "Choose a photo: JPEG, PNG or WebP" }, name);
  }
  assert.deepEqual(m.log, []);
  assert.equal(sniffWallpaperImage(WEBP.subarray(0, 11)), null);
});

test("a second photo replaces the first, which goes only once the new one is in place", async () => {
  const m = memoryStore();
  const first = await storeWallpaper("u1", file("a.jpg", JPEG), m.store);
  const other = await storeWallpaper("u2", file("theirs.png", PNG), m.store);
  m.log.length = 0;
  const second = await storeWallpaper("u1", file("b.png", PNG), m.store);
  assert.ok(first.ok && second.ok && other.ok);
  assert.deepEqual(m.rows.filter((r) => r.userId === "u1").map((r) => r.storagePath), [second.url]);
  assert.equal(m.files.has(first.url), false);
  assert.equal(m.files.has(second.url), true);
  // the other person's photo is untouched
  assert.equal(m.files.has(other.url), true);
  assert.deepEqual(m.log.map((l) => l.split(" ")[0]), ["write", "create", "remove", "unlink"]);
});

test("the photo on the home stays when another is uploaded (and cancelled), until another wallpaper is saved", async () => {
  const m = memoryStore();
  const onHome = await storeWallpaper("u1", file("a.jpg", JPEG), m.store);
  assert.ok(onHome.ok);
  const inUse = wallpaperInUse({ type: "image", settings: { imageUrl: onHome.url } }, "u1");
  assert.equal(inUse, onHome.url);
  // a second and a third upload while the first is the saved wallpaper: the first stays, the second goes
  const second = await storeWallpaper("u1", file("b.png", PNG), m.store, inUse);
  const third = await storeWallpaper("u1", file("c.webp", WEBP), m.store, inUse);
  assert.ok(second.ok && third.ok);
  assert.deepEqual(m.rows.map((r) => r.storagePath).sort(), [onHome.url, third.url].sort());
  assert.equal(m.files.has(second.url), false);
  // "Your photo" is the newest
  assert.equal(newestWallpaper(await m.store.list("u1"))?.storagePath, third.url);
  // the third saved: the first goes
  await pruneWallpapers("u1", third.url, m.store);
  assert.deepEqual(m.rows.map((r) => r.storagePath), [third.url]);
  assert.equal(m.files.has(onHome.url), false);
  // a plain colour saved: the newest stays for the gallery
  await pruneWallpapers("u1", null, m.store);
  assert.deepEqual(m.rows.map((r) => r.storagePath), [third.url]);
});

test("only the person's own photo counts as in use; nothing to remove from one photo", () => {
  assert.equal(wallpaperInUse({ type: "image", settings: { imageUrl: "/user-assets/u2/wallpaper-x.jpg" } }, "u1"), null);
  assert.equal(wallpaperInUse({ type: "image", settings: { imageUrl: "https://images.example.test/a.jpg" } }, "u1"), null);
  assert.equal(wallpaperInUse({ type: "solid", settings: {} }, "u1"), null);
  assert.deepEqual(wallpapersToRemove([{ id: "1", storagePath: "/user-assets/u1/wallpaper-1.jpg", createdAt: null }], null), []);
  assert.equal(newestWallpaper([]), null);
});

// ---------------------------------------------------------------- the photo's address

const root = path.join(import.meta.dirname, "..");

function assetRoute(session: { userId: string } | null, served: string[][]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, "src/app/user-assets/[userId]/[filename]/route.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "@/lib/persistent-assets": {
      USER_ASSET_DIR: "/data/user-assets",
      persistentAssetResponse: (_dir: string, parts: string[]) => {
        served.push(parts);
        return new Response("image", { status: 200 });
      },
    },
    "@/lib/auth": { getSession: async () => session },
    "@/lib/wallpaper-upload": { WALLPAPER_MAX_BYTES, isWallpaperFile },
  };
  runInNewContext(code, {
    exports: api, Response,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency: ${id}`);
    },
  });
  return api;
}

const get = (route: Record<string, (...a: unknown[]) => Promise<Response>>, userId: string, filename: string) =>
  route.GET(new Request(`http://youeye-ui:3000/user-assets/${userId}/${filename}`), { params: Promise.resolve({ userId, filename }) });

test("only its owner gets the photo; anyone else (or nobody signed in) gets 404", async () => {
  const served: string[][] = [];
  assert.equal((await get(assetRoute({ userId: "u1" }, served), "u1", "wallpaper-1.jpg")).status, 200);
  assert.equal((await get(assetRoute({ userId: "u2" }, served), "u1", "wallpaper-1.jpg")).status, 404);
  assert.equal((await get(assetRoute(null, served), "u1", "wallpaper-1.jpg")).status, 404);
  assert.equal(JSON.stringify(served), JSON.stringify([["u1", "wallpaper-1.jpg"]]));
  // other assets (an app icon, an avatar) are served as before
  assert.equal((await get(assetRoute(null, served), "u1", "avatar-1.png")).status, 200);
});

// ---------------------------------------------------------------- tickets

test("a ticket works once, for the app it was issued to, within a minute", () => {
  const grant = { toAppId: "weather", identityId: "id-1", requestType: "current-conditions" };
  const t = issueInterAppTicket(grant, 1000);
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(redeemInterAppTicket(t, "weather", 1000), { identityId: "id-1", requestType: "current-conditions" });
  assert.equal(redeemInterAppTicket(t, "weather", 1000), null, "used once");

  const late = issueInterAppTicket(grant, 1000);
  assert.equal(redeemInterAppTicket(late, "weather", 1000 + TICKET_TTL_MS), null, "expired");

  const stolen = issueInterAppTicket(grant, 1000);
  assert.equal(redeemInterAppTicket(stolen, "ye-notes", 1000), null, "another app");
  assert.equal(redeemInterAppTicket(stolen, "weather", 1000), null, "burnt by the wrong app");

  const dropped = issueInterAppTicket(grant, 1000);
  dropInterAppTicket(dropped);
  assert.equal(redeemInterAppTicket(dropped, "weather", 1000), null, "dropped");

  for (const junk of [undefined, 42, "", "short", "x".repeat(43) + "="]) assert.equal(redeemInterAppTicket(junk, "weather", 1000), null);
});

// ---------------------------------------------------------------- the Weather wallpaper's request

test("the home asks the Weather app by the id a box installs it under", () => {
  // The native Weather's manifest (YE-App-Weather youeye-app.yaml; the Control Panel's fixture is a copy) says
  // `id: weather`; the dashboard's apps table holds that id, so any other id reads as "not installed".
  const manifest = readFileSync(path.join(root, "../control-panel/tests/fixtures/native-apps/weather.yaml"), "utf8");
  assert.equal(manifest.match(/^id:\s*(\S+)/m)?.[1], "weather");
  assert.equal(WEATHER_APP_ID, "weather");
});

function weatherRoute(session: { userId: string; identityId?: string } | null, answer: unknown, asked: unknown[][]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, "src/app/api/v1/home/weather/route.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    "@/lib/auth": { getSession: async () => session },
    "@/lib/db/queries/inter-app": { requestFromAppForHome: async (...args: unknown[]) => { asked.push(args); return answer; } },
    "@/components/backgrounds/weather": { parseWeatherAnswer, WEATHER_APP_ID },
  };
  runInNewContext(code, {
    exports: api,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency: ${id}`);
    },
  });
  return api;
}

test("the home's weather: Weather's answer, or which piece is missing", async () => {
  const person = { userId: "u1", identityId: "id-1" };
  const ask = async (answer: unknown, session: { userId: string; identityId?: string } | null = person) => {
    const asked: unknown[][] = [];
    const response: Response = await weatherRoute(session, answer, asked).GET();
    return { status: response.status, body: await response.json(), asked, cache: response.headers.get("cache-control") };
  };
  const rain = { place: "Home", weather_code: 61, is_day: true, sunrise: "2026-12-13T08:00", sunset: "2026-12-13T16:30", temperature: 4, temperature_unit: "celsius" };
  const ok = await ask({ success: true, data: { result: rain } });
  assert.deepEqual(ok.body, { status: "ok", ...rain });
  assert.equal(ok.cache, "private, no-store");
  assert.equal(JSON.stringify(ok.asked), JSON.stringify([[{ id: "u1", identityId: "id-1" }, "weather", "current-conditions", {}]]));
  assert.deepEqual((await ask({ success: true, data: { result: null } })).body, { status: "no-place" });
  assert.deepEqual((await ask({ success: false, error: { code: "APP_NOT_FOUND" } })).body, { status: "no-app" });
  assert.deepEqual((await ask({ success: false, error: { code: "UNKNOWN_REQUEST_TYPE" } })).body, { status: "old-app" });
  assert.deepEqual((await ask({ success: false, error: { code: "APP_UNAVAILABLE" } })).body, { status: "unavailable" });
  assert.deepEqual((await ask({ success: true, data: { result: { weather_code: "rain" } } })).body, { status: "unavailable" });
  // a person without a YouEye ID has no Weather of their own
  const noId = await ask({ success: true, data: { result: rain } }, { userId: "u1" });
  assert.deepEqual(noId.body, { status: "no-app" });
  assert.equal(noId.asked.length, 0);
  assert.equal((await ask(null, null)).status, 401);
});
