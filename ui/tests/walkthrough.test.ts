import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { lightFor, placeBubble, walkthroughStops, type Thing } from "../src/lib/walkthrough";
import en from "../messages/en.json";

test("both layouts describe exactly the available apps and actions in order", () => {
  for (const surface of ["desktop", "phone"] as const) {
    const phone = surface === "phone";
    for (const isAdmin of [false, true]) for (const drive of [false, true]) {
      const present = new Set<Thing>(["drawer", "search", "all", "market", "settings", "bell", "picture", "you"]);
      if (drive) present.add("drive");
      const stops = walkthroughStops({ surface, isAdmin, present });
      assert.deepEqual(stops.map(s => s.id), ["apps", ...(drive ? ["drive"] : []), "more", "you"]);
      assert.deepEqual(stops.map(s => s.things), [
        phone ? ["search", "all"] : ["drawer"],
        ...(drive ? [["drive"]] : []),
        isAdmin ? ["market", "settings"] : ["settings"], phone ? ["you"] : ["bell", "picture"],
      ]);
      const words = stops.flatMap(s => [s.title, s.text].map(k => {
        assert.ok(Object.hasOwn(en.walkthrough, k), k);
        return en.walkthrough[k as keyof typeof en.walkthrough];
      })).join(" ");
      assert.equal(words.includes("Set up AI in Settings."), isAdmin, "only an administrator is told about AI setup");
      assert.equal(words.includes("Drive"), drive);
      assert.equal(words.includes("Market"), isAdmin);
      assert.equal(words.includes("Search opens this."), phone);
      for (const stop of stops) assert.equal(stop.layer, stop.id === "more" || (!phone && stop.id !== "you") ? "apps" : null);
    }
    assert.deepEqual(walkthroughStops({ surface, isAdmin: true, present: new Set() }), []);
  }
});

test("even individual missing controls have their own wording in all languages", () => {
  const keys = new Set(["welcome", "intro", "introPending", "show", "later", "skip", "back", "next", "done", "progress", "note", "ok", "open", "hide"]);
  const things: Thing[] = ["drawer", "search", "all", "drive", "market", "settings", "bell", "picture", "you"];
  for (const surface of ["phone", "desktop"] as const) {
    for (let mask = 0; mask < 1 << things.length; mask++) {
      const present = new Set(things.filter((_, i) => mask & (1 << i)));
      const stops = walkthroughStops({ surface, isAdmin: true, present });
      for (const s of stops) {
        assert.ok(s.things.length && s.things.every(thing => present.has(thing)));
        keys.add(s.title);
        keys.add(s.text);
        if (!present.has("search")) assert.ok(!s.text.endsWith("PhoneText"));
      }
    }
  }
  for (const lang of ["en", "ru", "es", "de", "fr"]) {
    const catalog = JSON.parse(readFileSync(new URL(`../messages/${lang}.json`, import.meta.url), "utf8")).walkthrough;
    assert.deepEqual(new Set(Object.keys(catalog)), keys);
    for (const key of keys) assert.ok(catalog[key]?.trim(), key);
  }
});

test("the light has 8px padding and leaves 4px at the edge", () => {
  assert.deepEqual(lightFor([{ left: 0, top: 10, width: 24, height: 24 }, { left: 50, top: 20, width: 50, height: 25 }],
    { width: 100, height: 100 }), { left: 4, top: 4, width: 92, height: 49 });
});

test("desktop, laptop and phone keep the bubble clear and point at every stop", () => {
  for (const [w, h] of [[1440, 900], [1024, 640], [390, 844]]) {
    const phone = w === 390;
    const boxes = phone ? [[93, 775, 135, 48], [33, 405, 154, 85], [245, 686, 96, 44], [302, 775, 62, 48]]
      : [[w - 386, 60, 370, 460], [w - 370, 260, 340, 96], [w - 100, 470, 70, 32], [w - 92, 10, 76, 36]];
    for (const [i, [left, top, width, height]] of boxes.entries()) {
      const screen = { width: w, height: h }, bubble = { width: phone ? 300 : 320, height: 154 };
      const light = lightFor([{ left, top, width, height }], screen);
      const p = placeBubble(light, bubble, screen, !phone && i === 1 ? "left" : undefined);
      const right = p.left + bubble.width, bottom = p.top + bubble.height;
      assert.ok(p.left >= 12 && p.top >= 12 && right <= w - 12 && bottom <= h - 12);
      assert.ok(right <= light.left || bottom <= light.top || p.left >= light.left + light.width || p.top >= light.top + light.height);
      const x = p.side === "left" ? right + 10 : p.side === "right" ? p.left - 10 : p.left + p.pointer;
      const y = p.side === "above" ? bottom + 10 : p.side === "below" ? p.top - 10 : p.top + p.pointer;
      assert.ok(Math.hypot(Math.max(light.left - x, x - light.left - light.width, 0),
        Math.max(light.top - y, y - light.top - light.height, 0)) <= 10);
      if (!phone && i <= 1) assert.equal(p.side, "left");
      if (!phone && !i) assert.equal(y, light.top + 60);
    }
  }
});
