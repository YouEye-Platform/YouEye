// Run: node --import tsx --test tests/screen-logo.spec.ts
// The server's logo for the box's own screen: drawn from what is saved, after every save and at the start; gone when
// there is no design or it can't be drawn.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import sharp from "sharp";
import ts from "typescript";
import { defaultDesign, fitDesign } from "../../packages/branding/lib/design";
import { applyTitleStyle } from "../../packages/branding/creative/starter";
import { drawScreenLogo, refreshScreenLogoAtStart, screenLogoKeeper, SCREEN_LOGO, type ScreenLook } from "../src/lib/screen-logo";

const root = path.join(import.meta.dirname, "..");
const fonts = path.join(root, "public/mytitle/fonts");
const design = fitDesign({ ...applyTitleStyle(defaultDesign, 0), name: "The Millers" });

function folder(t: { after: (f: () => void) => void }) {
  const directory = mkdtempSync(path.join(tmpdir(), "screen-logo-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a design becomes a transparent picture inside its limits; the sticker is above it only when switched on", async () => {
  const wide = fitDesign({ ...design, name: "The Very Long Name Of A House By The Sea And More" });
  for (const input of [design, wide, fitDesign({ ...design, name: "Nest" })]) {
    const [plain, sticker] = await Promise.all([drawScreenLogo(input, false, fonts), drawScreenLogo(input, true, fonts)]);
    const [a, b] = await Promise.all([sharp(plain).metadata(), sharp(sticker).metadata()]);
    assert.equal(a.format, "png");
    assert.ok(a.hasAlpha && b.hasAlpha);
    assert.ok(a.width! <= 2400 && a.height! <= 755, `${a.width}x${a.height}`);
    assert.ok(a.width! >= 2398 || a.height! >= 753, `as large as the limits allow: ${a.width}x${a.height}`);
    assert.ok(b.width! <= 2400 && b.height! <= 1000 && b.height! > 445, `${b.width}x${b.height}`);
    // Corners are see-through, and the sticker's place is drawn.
    const corner = await sharp(sticker).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
    if (b.width! > 378) assert.equal(corner[3], 0);
    const middle = await sharp(sticker).extract({ left: Math.floor(b.width! / 2) - 50, top: 100, width: 100, height: 100 }).ensureAlpha().raw().toBuffer();
    assert.ok(middle.some((value, index) => index % 4 === 3 && value > 0), "the sticker is there");
  }
});

test("a save writes the picture, the sticker switch is passed on, a style without a design removes it", async (t) => {
  const directory = folder(t);
  let look: ScreenLook | null = { mytitle: design };
  const drawn: [string, boolean][] = [];
  const refresh = screenLogoKeeper({ directory, saved: async () => look, draw: async (input, sticker) => { drawn.push([input.name, sticker]); return Buffer.from(`${input.name} ${sticker}`); } });
  const file = path.join(directory, SCREEN_LOGO);
  await refresh();
  assert.equal(readFileSync(file, "utf8"), "The Millers false", "an absent switch is off");
  look = { mytitle: design, showHeaderLogo: true };
  await refresh();
  assert.equal(readFileSync(file, "utf8"), "The Millers true");
  look = { mytitle: design, showHeaderLogo: false };
  await refresh();
  assert.equal(readFileSync(file, "utf8"), "The Millers false");
  for (const none of [{ fontFamily: "Inter" } as ScreenLook, null]) {
    look = { mytitle: design };
    await refresh();
    assert.ok(existsSync(file));
    look = none;
    await refresh();
    assert.ok(!existsSync(file), "no design: the server's name instead");
  }
  assert.deepEqual(readdirSync(directory), []);
});

test("a design that can't be drawn or read as one removes the old picture and never throws", async (t) => {
  const directory = folder(t);
  t.mock.method(console, "warn", () => undefined);
  let look: ScreenLook = { mytitle: design };
  let fail = false;
  const refresh = screenLogoKeeper({ directory, saved: async () => look, draw: async () => { if (fail) throw new Error("no"); return Buffer.from("x"); } });
  await refresh();
  fail = true;
  assert.equal(await refresh(), true);
  assert.deepEqual(readdirSync(directory), []);
  fail = false;
  await refresh();
  look = { mytitle: { version: 9 } };
  await refresh();
  assert.deepEqual(readdirSync(directory), []);
});

test("saves at the same time end with the later one, one drawing at a time", async (t) => {
  const directory = folder(t);
  let look: ScreenLook = { mytitle: { ...design, name: "First" } };
  let active = 0, most = 0, count = 0;
  const refresh = screenLogoKeeper({ directory, saved: async () => look, draw: async (input) => {
    count++; most = Math.max(most, ++active);
    await new Promise((resolve) => setTimeout(resolve, input.name === "First" ? 40 : 5));
    active--;
    return Buffer.from(input.name);
  } });
  const first = refresh();
  await new Promise((resolve) => setTimeout(resolve, 10));
  look = { mytitle: { ...design, name: "Second" } };
  const second = refresh();
  look = { mytitle: { ...design, name: "Third" } };
  await Promise.all([first, second, refresh()]);
  assert.equal(readFileSync(path.join(directory, SCREEN_LOGO), "utf8"), "Third");
  assert.equal(most, 1);
  assert.equal(count, 2);
  // A call after the last one ended draws again.
  look = { mytitle: { ...design, name: "Fourth" } };
  await refresh();
  assert.equal(readFileSync(path.join(directory, SCREEN_LOGO), "utf8"), "Fourth");
});

test("the start tries until the saved look can be read, and keeps the last picture until then", async (t) => {
  const directory = folder(t);
  t.mock.method(console, "warn", () => undefined);
  let failures = 0;
  const refresh = screenLogoKeeper({ directory, saved: async () => { if (failures-- > 0) throw new Error("starting"); return { mytitle: design }; }, draw: async () => Buffer.from("drawn") });
  await refresh();
  failures = 3;
  assert.equal(await refresh(), false);
  assert.deepEqual(readdirSync(directory), [SCREEN_LOGO]);
  const keep = setInterval(() => undefined, 50); // the wait itself never holds the process
  await refreshScreenLogoAtStart(refresh, 1);
  clearInterval(keep);
  assert.equal(failures, -1);
  let tries = 0;
  const ticking = setInterval(() => undefined, 50);
  await refreshScreenLogoAtStart(async () => { tries++; return false; }, 1, 4);
  clearInterval(ticking);
  assert.equal(tries, 4);
});

test("every branding save and the start draw it, after what they saved, without waiting for it", async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const events: string[] = [];
  const rows: unknown[] = [];
  const query = { from: () => ({ where: async () => rows }) };
  const tx = { execute: async () => undefined, select: () => query, insert: () => ({ values: () => ({ onConflictDoUpdate: async () => { events.push("saved"); } }) }) };
  const code = ts.transpileModule(readFileSync(path.join(root, "src/lib/db/queries/branding.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "@/db": { ensureSchema: async () => undefined, db: { select: () => query, transaction: async (work: (value: typeof tx) => Promise<void>) => { await work(tx); events.push("committed"); } } },
    "@/db/schema": { systemSettings: {} },
    "drizzle-orm": { eq: () => null, inArray: () => null, sql: () => null },
    "@/lib/runtime-phase": { isNextProductionBuild: () => false },
    "@youeye/branding": { designSchema: { parse: (value: unknown) => value } },
    "@/lib/screen-logo": { refreshScreenLogo: () => { events.push("drawing"); return new Promise(() => undefined); } },
  };
  runInNewContext(code, { exports: api, require(id: string) {
    if (Object.hasOwn(dependencies, id)) return dependencies[id];
    throw Error(`Unexpected dependency: ${id}`);
  } });
  await api.updateBranding({ accent_color: "#112233" });
  assert.deepEqual(events.splice(0), ["saved", "committed", "drawing"]);
  await api.setBrandingAsset("logo", "/branding/logo.png");
  assert.deepEqual(events.splice(0), ["saved", "committed", "drawing"]);
  assert.match(readFileSync(path.join(root, "src/instrumentation.ts"), "utf8"), /await ensureFreshSchema\(\);[\s\S]*void refreshScreenLogoAtStart\(\);/);
});
