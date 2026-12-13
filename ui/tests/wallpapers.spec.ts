// Run: node --import tsx --test tests/wallpapers.spec.ts
// Live wallpapers: the frame governor (frame rates, pauses, the pointer feed), every registered wallpaper
// drawing on a stub canvas with and without the pointer, names in the five languages, the time of day's
// colours, what the Weather wallpaper shows (and every fallback), and saved wallpapers from earlier
// releases.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FrameGate, PointerFeed, PREVIEW_FPS, TOUCH_FPS, frameInterval, pixelRatio } from "../src/components/backgrounds/governor";
import { coverHome, isHomeCovered, subscribeHomeCover } from "../src/lib/home-cover";
import { ANIMATED_BACKGROUNDS } from "../src/components/backgrounds/index";
import { ANIMATED_STYLES, COLOR_PRESET_IDS, DEFAULT_BACKGROUND, WALLPAPER_DEFAULT_PRESETS, backgroundSaveProblem, normalizeBackground, savedBackground } from "../src/components/backgrounds/background-config";
import { COLOR_PRESETS, DEFAULT_CUSTOMIZATION } from "../src/components/backgrounds/shared";
import { NO_POINTER, hexRgb, type PainterEnv, type WeatherKind } from "../src/components/backgrounds/painter";
import { DEFAULT_SUNRISE, DEFAULT_SUNSET, TIME_OF_DAY_ANCHORS, sensibleSun, timeOfDay } from "../src/components/backgrounds/time-of-day";
import {
  INITIAL_WEATHER_STATE,
  WEATHER_KEEP_MS,
  nextWeatherState,
  parseWeatherAnswer,
  sunHour,
  wallpaperWeather,
  weatherKindOf,
  weatherTileLine,
} from "../src/components/backgrounds/weather";

// ---------------------------------------------------------------- the governor

/** Frames drawn in one second of a 60 Hz screen. */
function framesInASecond(gate: FrameGate, start = 0) {
  let drawn = 0;
  for (let i = 0; i < 60; i++) if (gate.tick(start + (i * 1000) / 60)) drawn++;
  return drawn;
}

test("30 frames a second on a touch screen, 20 for a gallery tile, every frame with a mouse", () => {
  assert.equal(framesInASecond(new FrameGate({ preview: false, coarse: true })), TOUCH_FPS);
  assert.equal(framesInASecond(new FrameGate({ preview: true, coarse: false })), PREVIEW_FPS);
  assert.equal(framesInASecond(new FrameGate({ preview: true, coarse: true })), PREVIEW_FPS);
  assert.equal(framesInASecond(new FrameGate({ preview: false, coarse: false })), 60);
  assert.equal(frameInterval({ preview: false, coarse: false }), 0);
});

test("canvas pixel ratio at most 1.5, and 1 for a gallery tile", () => {
  assert.equal(pixelRatio(3, false), 1.5);
  assert.equal(pixelRatio(1.25, false), 1.25);
  assert.equal(pixelRatio(3, true), 1);
  assert.equal(pixelRatio(0, false), 1);
});

test("no frames while hidden, covered or (a tile) scrolled away; it picks up where it stopped", () => {
  for (const flag of ["hidden", "covered"] as const) {
    const gate = new FrameGate({ preview: false, coarse: true });
    framesInASecond(gate, 0);
    const before = gate.tick(1000)!.t;
    gate.set({ [flag]: true });
    assert.equal(gate.running, false);
    assert.equal(framesInASecond(gate, 2000), 0, flag);
    gate.set({ [flag]: false });
    assert.equal(gate.running, true);
    // ten minutes later: one short frame, not a jump of ten minutes
    const back = gate.tick(600_000)!;
    assert.ok(back.dt < 0.05, `${flag}: dt ${back.dt}`);
    assert.ok(back.t - before < 0.1, `${flag}: t jumped from ${before} to ${back.t}`);
    assert.equal(framesInASecond(gate, 600_100), TOUCH_FPS);
  }
  const tile = new FrameGate({ preview: true, coarse: false });
  tile.set({ offscreen: true });
  assert.equal(framesInASecond(tile), 0);
  tile.set({ offscreen: false });
  assert.equal(framesInASecond(tile, 5000), PREVIEW_FPS);
  // the home's own wallpaper is never "scrolled away"
  const home = new FrameGate({ preview: false, coarse: false });
  home.set({ offscreen: true });
  assert.equal(home.running, true);
});

test("reduced motion draws one still frame and no moving ones", () => {
  const gate = new FrameGate({ preview: false, coarse: false });
  gate.set({ reduced: true });
  assert.equal(gate.running, false);
  assert.equal(gate.still, true);
  assert.equal(framesInASecond(gate), 0);
  gate.set({ hidden: true });
  assert.equal(gate.still, false);
});

test("covering the home tells every wallpaper, and only the last release uncovers it", () => {
  const seen: boolean[] = [];
  const off = subscribeHomeCover((covered) => seen.push(covered));
  const a = coverHome();
  const b = coverHome();
  assert.equal(isHomeCovered(), true);
  a();
  a(); // a second release changes nothing
  assert.equal(isHomeCovered(), true);
  b();
  assert.equal(isHomeCovered(), false);
  off();
  coverHome()();
  assert.deepEqual(seen, [true, false]);
});

test("the pointer feed: moves and taps reach the wallpaper, none with React to mouse off or in a tile", () => {
  const feed = new PointerFeed(false, true);
  feed.move(120, 80);
  assert.deepEqual(feed.position, { x: 120, y: 80 });
  assert.equal(feed.tap(), true);
  feed.setEnabled(false);
  assert.deepEqual(feed.position, { x: NO_POINTER, y: NO_POINTER });
  feed.move(10, 10);
  assert.deepEqual(feed.position, { x: NO_POINTER, y: NO_POINTER });
  assert.equal(feed.tap(), false);
  feed.setEnabled(true);
  feed.move(10, 10);
  assert.deepEqual(feed.position, { x: 10, y: 10 });
  feed.leave();
  assert.equal(feed.position.x, NO_POINTER);

  const tile = new PointerFeed(true, true);
  tile.setEnabled(true);
  tile.move(5, 5);
  assert.equal(tile.position.x, NO_POINTER);
  assert.equal(tile.tap(), false);
  assert.equal(new PointerFeed(false, false).reacts, false);
});

// ---------------------------------------------------------------- every wallpaper on a stub canvas

/**
 * A 2D context that accepts what a browser's does and refuses what a browser's throws on (a negative
 * radius), and counts drawing calls with numbers that are not finite.
 */
const DRAWS = new Set(["fill", "stroke", "fillRect", "strokeRect", "drawImage", "putImageData", "fillText"]);
const drawCount = { n: 0 };

function stubContext(canvas: { width: number; height: number }, problems: string[]) {
  const state: Record<string | symbol, unknown> = { canvas, globalAlpha: 1, lineWidth: 1, fillStyle: "#000", strokeStyle: "#000" };
  const gradient = { addColorStop(offset: number, colour: string) {
    if (!(offset >= 0 && offset <= 1)) throw new RangeError(`addColorStop offset ${offset}`);
    if (typeof colour !== "string" || /NaN|undefined/.test(colour)) problems.push(`colour ${colour}`);
  } };
  const image = (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(Math.max(1, Math.round(w) * Math.round(h) * 4)) });
  const methods: Record<string, (...args: unknown[]) => unknown> = {
    createLinearGradient: () => gradient,
    createRadialGradient: (...a) => {
      if ((a[2] as number) < 0 || (a[5] as number) < 0) throw new RangeError("createRadialGradient: negative radius");
      return gradient;
    },
    createConicGradient: () => gradient,
    createPattern: () => ({}),
    createImageData: (w, h) => image(w as number, h as number),
    getImageData: (_x, _y, w, h) => image(w as number, h as number),
    measureText: () => ({ width: 0 }),
    isPointInPath: () => false,
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    getLineDash: () => [],
    arc: (...a) => {
      if ((a[2] as number) < 0) throw new RangeError(`arc: negative radius ${a[2]}`);
    },
    ellipse: (...a) => {
      if ((a[2] as number) < 0 || (a[3] as number) < 0) throw new RangeError("ellipse: negative radius");
    },
  };
  return new Proxy(state, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === "string" && key in methods) return (...args: unknown[]) => {
        if (args.some((v) => typeof v === "number" && !Number.isFinite(v))) problems.push(`${key}(${args.join(",")})`);
        return methods[key](...args);
      };
      return (...args: unknown[]) => {
        if (DRAWS.has(String(key))) drawCount.n++;
        if (args.some((v) => typeof v === "number" && !Number.isFinite(v))) problems.push(`${String(key)}(${args.join(",")})`);
      };
    },
    set(target, key, value) {
      if ((key === "fillStyle" || key === "strokeStyle") && typeof value === "string" && /NaN|undefined/.test(value)) {
        problems.push(`${String(key)} = ${value}`);
      }
      target[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

function stubCanvas(w: number, h: number, problems: string[]) {
  const canvas = { width: w, height: h } as { width: number; height: number; getContext?: () => CanvasRenderingContext2D };
  const ctx = stubContext(canvas, problems);
  canvas.getContext = () => ctx;
  return canvas as unknown as HTMLCanvasElement;
}

function env(options: { preset: string; bg: string; preview: boolean; weather?: WeatherKind; hour?: number }, problems: string[]): PainterEnv {
  const colors = [...COLOR_PRESETS[options.preset as keyof typeof COLOR_PRESETS].colors];
  return {
    ctx: stubCanvas(1280, 800, problems).getContext("2d") as CanvasRenderingContext2D,
    w: 1280,
    h: 800,
    colors,
    rgb: colors.map(hexRgb),
    bg: options.bg,
    c: { ...DEFAULT_CUSTOMIZATION },
    mouse: { x: NO_POINTER, y: NO_POINTER },
    preview: options.preview,
    hour: options.hour ?? 13,
    sun: { rise: DEFAULT_SUNRISE, set: DEFAULT_SUNSET },
    weather: options.weather ?? "clear",
    makeCanvas: (w, h) => stubCanvas(w, h, problems),
  };
}

const ids = Object.keys(ANIMATED_BACKGROUNDS);

test("every wallpaper id is registered once, with a painter", () => {
  assert.deepEqual([...ids].sort(), [...ANIMATED_STYLES].sort());
  for (const id of ids) assert.equal(typeof ANIMATED_BACKGROUNDS[id as keyof typeof ANIMATED_BACKGROUNDS].painter, "function", id);
});

test("every wallpaper has a name and a description in the five languages", () => {
  for (const lang of ["en", "ru", "es", "de", "fr"]) {
    const messages = JSON.parse(readFileSync(new URL(`../messages/${lang}.json`, import.meta.url), "utf8")).wallpapers;
    for (const id of ids) {
      assert.ok(messages?.[id]?.name?.trim(), `${lang}: wallpapers.${id}.name`);
      assert.ok(messages?.[id]?.description?.trim(), `${lang}: wallpapers.${id}.description`);
    }
  }
});

for (const id of ids) {
  test(`${id} draws ten frames on a stub canvas, with the pointer fed and with it off, in light and dark`, () => {
    const { painter } = ANIMATED_BACKGROUNDS[id as keyof typeof ANIMATED_BACKGROUNDS];
    const cases = [
      { preset: "neon", bg: "#0b0d12", preview: false, pointer: true },
      { preset: "sunset", bg: "#f4f1ea", preview: false, pointer: false },
      { preset: "ocean", bg: "#0b0d12", preview: true, pointer: false },
    ];
    for (const c of cases) {
      for (const weather of id === "weather" ? (["clear", "clouds", "rain", "snow", "storm", "fog"] as const) : (["clear"] as const)) {
        for (const hour of id === "weather" ? [3, 13] : [13]) {
          const problems: string[] = [];
          const e = env({ ...c, weather, hour }, problems);
          const p = painter(e);
          p.resize?.();
          let t = 0;
          for (let i = 0; i < 10; i++) {
            if (c.pointer) {
              e.mouse.x = 400 + i * 20;
              e.mouse.y = 300 + i * 10;
            }
            if (c.pointer && i === 3) p.click?.(640, 400);
            t += 1 / 60;
            const before = drawCount.n;
            p.frame(t, 1 / 60);
            assert.ok(drawCount.n > before, `${id} drew nothing in frame ${i} ${JSON.stringify(c)}`);
          }
          // a long pause (the governor caps dt at 0.1 s) and a new size
          p.frame(t + 0.1, 0.1);
          e.w = 390;
          e.h = 844;
          p.resize?.();
          p.frame(t + 0.2, 0.1);
          assert.deepEqual(problems.slice(0, 5), [], `${id} ${JSON.stringify({ ...c, weather, hour })}`);
        }
      }
    }
  });
}

test("each wallpaper follows every colour preset without a problem", () => {
  for (const id of ids) {
    for (const preset of COLOR_PRESET_IDS) {
      const problems: string[] = [];
      const p = ANIMATED_BACKGROUNDS[id as keyof typeof ANIMATED_BACKGROUNDS].painter(env({ preset, bg: "#101418", preview: false }, problems));
      p.resize?.();
      p.frame(1, 1 / 60);
      p.frame(1.1, 0.1);
      assert.deepEqual(problems.slice(0, 3), [], `${id} in ${preset}`);
    }
  }
});

test("the customization's extremes still draw", () => {
  for (const id of ids) {
    for (const c of [{ speed: 0.1, scale: 0.5, intensity: 0.1, reactivity: 0 }, { speed: 3, scale: 2, intensity: 2, reactivity: 2 }]) {
      const problems: string[] = [];
      const e = env({ preset: "blue", bg: "#101418", preview: false }, problems);
      e.c = { ...e.c, ...c };
      e.mouse.x = 640;
      e.mouse.y = 400;
      const p = ANIMATED_BACKGROUNDS[id as keyof typeof ANIMATED_BACKGROUNDS].painter(e);
      p.resize?.();
      const before = drawCount.n;
      for (let i = 1; i <= 5; i++) p.frame(i / 30, 1 / 30);
      assert.ok(drawCount.n > before, `${id} drew nothing with ${JSON.stringify(c)}`);
      assert.deepEqual(problems.slice(0, 3), [], `${id} ${JSON.stringify(c)}`);
    }
  }
});

// ---------------------------------------------------------------- time of day

test("the time of day's anchors: midday at midday, night at night, sunrise near sunrise", () => {
  const midday = timeOfDay((DEFAULT_SUNRISE + DEFAULT_SUNSET) / 2);
  assert.deepEqual(midday, { colors: [...TIME_OF_DAY_ANCHORS.MIDDAY.colors], bg: TIME_OF_DAY_ANCHORS.MIDDAY.bg });
  assert.deepEqual(timeOfDay(0), { colors: [...TIME_OF_DAY_ANCHORS.NIGHT.colors], bg: TIME_OF_DAY_ANCHORS.NIGHT.bg });
  assert.equal(timeOfDay(DEFAULT_SUNRISE + 0.6).bg, TIME_OF_DAY_ANCHORS.SUNRISE.bg);
  // midnight from both sides is the same night
  assert.deepEqual(timeOfDay(24), timeOfDay(0));
  assert.deepEqual(timeOfDay(-1), timeOfDay(23));
});

test("the colours drift through the day without a jump", () => {
  const distance = (a: string, b: string) => {
    const x = hexRgb(a), y = hexRgb(b);
    return Math.max(Math.abs(x.r - y.r), Math.abs(x.g - y.g), Math.abs(x.b - y.b));
  };
  for (const [rise, set] of [[DEFAULT_SUNRISE, DEFAULT_SUNSET], [4.2, 21.9], [8.7, 15.8]]) {
    let prev = timeOfDay(0, rise, set);
    for (let m = 1; m <= 24 * 60; m++) {
      const now = timeOfDay(m / 60, rise, set);
      assert.ok(distance(prev.bg, now.bg) <= 12, `bg jumps at ${m} min (${rise}–${set})`);
      now.colors.forEach((c, i) => assert.ok(distance(prev.colors[i], c) <= 12, `colour ${i} jumps at ${m} min`));
      prev = now;
    }
  }
});

test("sunrise and sunset from Weather move the day; nonsense ones fall back to 06:30 and 18:30", () => {
  assert.notDeepEqual(timeOfDay(7, 8.5, 16), timeOfDay(7));
  assert.deepEqual(sensibleSun(5.5, 21), { rise: 5.5, set: 21 });
  for (const [rise, set] of [[null, 18], [7, null], [NaN, 18], [19, 6], [1, 18], [6, 23.5], [10, 12]] as const) {
    assert.deepEqual(sensibleSun(rise, set), { rise: DEFAULT_SUNRISE, set: DEFAULT_SUNSET }, `${rise}–${set}`);
  }
});

// ---------------------------------------------------------------- weather

test("Weather's codes map to what the wallpaper draws", () => {
  const cases: [number[], WeatherKind][] = [
    [[0, 1], "clear"],
    [[2, 3], "clouds"],
    [[45, 48], "fog"],
    [[51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82], "rain"],
    [[71, 73, 75, 77, 85, 86], "snow"],
    [[95, 96, 99], "storm"],
    [[-1, 4, 1000], "clear"],
  ];
  for (const [codes, kind] of cases) for (const code of codes) assert.equal(weatherKindOf(code), kind, String(code));
});

test("a Weather answer is checked before it is used", () => {
  assert.deepEqual(parseWeatherAnswer(null), { status: "unavailable" });
  assert.deepEqual(parseWeatherAnswer({ status: "ok" }), { status: "unavailable" });
  assert.deepEqual(parseWeatherAnswer({ status: "ok", weather_code: "61" }), { status: "unavailable" });
  assert.deepEqual(parseWeatherAnswer({ status: "no-place" }), { status: "no-place" });
  const ok = parseWeatherAnswer({ status: "ok", weather_code: 61, place: "x".repeat(500), is_day: 1, sunrise: "2026-12-13T08:12", temperature_unit: "kelvin" });
  assert.equal(ok.status, "ok");
  if (ok.status === "ok") {
    assert.equal(ok.place.length, 120);
    assert.equal(ok.is_day, false);
    assert.equal(ok.temperature_unit, "celsius");
    assert.equal(ok.sunset, null);
  }
  assert.equal(sunHour("2026-12-13T08:12"), 8.2);
  assert.equal(sunHour("08:12"), null);
  assert.equal(sunHour(null), null);
});

const RAIN = { status: "ok", place: "Home", weather_code: 61, is_day: true, sunrise: "2026-12-13T08:00", sunset: "2026-12-13T16:30", temperature: 4, temperature_unit: "celsius" } as const;
const HOUR = 60 * 60 * 1000;

test("Weather's answer: its weather, its place and its sunrise and sunset", () => {
  const s = nextWeatherState(INITIAL_WEATHER_STATE, parseWeatherAnswer(RAIN), 0);
  const w = wallpaperWeather(s, 0);
  assert.deepEqual(w, { kind: "rain", sun: { rise: 8, set: 16.5 }, status: "ok", place: "Home" });
  assert.deepEqual(weatherTileLine(w), { key: "ok", kind: "rain", place: "Home", link: null, warn: false });
  const nameless = wallpaperWeather(nextWeatherState(INITIAL_WEATHER_STATE, parseWeatherAnswer({ ...RAIN, place: "" }), 0), 0);
  assert.equal(weatherTileLine(nameless).key, "okNoPlace");
});

test("every fallback is a clear sky through the day, with the right line and link", () => {
  const expected = {
    "no-app": { key: "noApp", link: "market" },
    "old-app": { key: "oldApp", link: "market" },
    "no-place": { key: "noPlace", link: "weather" },
    unavailable: { key: "unavailable", link: null },
  } as const;
  for (const [status, line] of Object.entries(expected)) {
    const s = nextWeatherState(INITIAL_WEATHER_STATE, { status } as never, 0);
    const w = wallpaperWeather(s, 0);
    assert.equal(w.kind, "clear", status);
    assert.equal(w.sun, null, status);
    assert.deepEqual(weatherTileLine(w), { key: line.key, kind: null, place: null, link: line.link, warn: true }, status);
  }
  const waiting = wallpaperWeather(INITIAL_WEATHER_STATE, 0);
  assert.equal(waiting.kind, "clear");
  assert.deepEqual(weatherTileLine(waiting), { key: "waiting", kind: null, place: null, link: null, warn: false });
});

test("a failed request keeps the last answer for 3 hours, then a clear sky", () => {
  let s = nextWeatherState(INITIAL_WEATHER_STATE, parseWeatherAnswer(RAIN), 0);
  s = nextWeatherState(s, { status: "unavailable" }, 2 * HOUR);
  assert.equal(wallpaperWeather(s, 2 * HOUR).kind, "rain");
  assert.equal(weatherTileLine(wallpaperWeather(s, 2 * HOUR)).key, "ok");
  assert.equal(wallpaperWeather(s, WEATHER_KEEP_MS).kind, "rain");
  // a failed request after 3 hours: a clear sky and the "not answering" line
  s = nextWeatherState(s, { status: "unavailable" }, WEATHER_KEEP_MS + 1);
  const w = wallpaperWeather(s, WEATHER_KEEP_MS + 1);
  assert.equal(w.kind, "clear");
  assert.equal(w.place, null);
  assert.equal(weatherTileLine(w).key, "unavailable");
  // and without a new request the kept answer also runs out
  const kept = nextWeatherState(INITIAL_WEATHER_STATE, parseWeatherAnswer(RAIN), 0);
  assert.equal(wallpaperWeather(kept, WEATHER_KEEP_MS + 1).kind, "clear");
  // Weather removed meanwhile: no kept answer
  assert.equal(wallpaperWeather(nextWeatherState(kept, { status: "no-app" }, HOUR), HOUR).kind, "clear");
});

// ---------------------------------------------------------------- saved wallpapers from earlier releases

test("wallpapers saved by earlier releases read back as they were", () => {
  const earlier = [
    { type: "animated", settings: { animatedStyle: "flowing-ribbons", animatedPreset: "forest", customization: { speed: 1.4, scale: 0.8, intensity: 1.2, reactivity: 0.5, gradientEnabled: true } } },
    { type: "animated", settings: { animatedStyle: "dot-particles", animatedPreset: "pink", disableAnimations: true } },
    { type: "solid", settings: { solidColor: "#1f2a33" } },
    { type: "image", settings: { imageUrl: "https://images.example.test/beach.jpg" } },
  ];
  const [ribbons, particles, solid, image] = earlier.map(normalizeBackground);
  assert.deepEqual(ribbons, { type: "animated", settings: { animatedStyle: "flowing-ribbons", animatedPreset: "forest", customization: { speed: 1.4, scale: 0.8, intensity: 1.2, reactivity: 0.5, gradientEnabled: true } } });
  assert.equal(particles.settings.animatedStyle, "dot-particles");
  assert.equal(particles.settings.disableAnimations, true);
  assert.deepEqual(particles.settings.customization, { ...DEFAULT_CUSTOMIZATION, gradientEnabled: false });
  assert.deepEqual(solid, earlier[2]);
  assert.deepEqual(image, earlier[3]);
  // React to mouse: missing means on, and is not written back as anything
  assert.equal("reactsToPointer" in ribbons.settings.customization!, false);
});

test("what earlier readers drew for a half-saved wallpaper is kept; nonsense reads as the default", () => {
  // earlier readers drew Flowing Lines in Purple when a saved wallpaper named neither
  assert.deepEqual(normalizeBackground({ type: "animated", settings: {} }).settings.animatedStyle, "flowing-lines");
  assert.deepEqual(normalizeBackground({ type: "animated", settings: {} }).settings.animatedPreset, "purple");
  assert.equal(normalizeBackground({ type: "animated", settings: { animatedStyle: "lava-lamp", animatedPreset: "mauve" } }).settings.animatedStyle, "smooth-wavy");
  assert.deepEqual(normalizeBackground(null), DEFAULT_BACKGROUND);
  assert.deepEqual(normalizeBackground({ type: "video" }), DEFAULT_BACKGROUND);
  // a photo address that could break out of CSS is never shown
  assert.deepEqual(normalizeBackground({ type: "image", settings: { imageUrl: "x) ; background: url(evil" } }), DEFAULT_BACKGROUND);
  assert.deepEqual(normalizeBackground({ type: "image", settings: { imageUrl: "javascript:alert(1)" } }), DEFAULT_BACKGROUND);
  assert.deepEqual(normalizeBackground({ type: "solid", settings: { solidColor: "red; background:url(x)" } }), { type: "solid", settings: {} });
  // out-of-range settings come back inside the ranges
  const c = normalizeBackground({ type: "animated", settings: { animatedStyle: "aurora", customization: { speed: 50, scale: -1, intensity: "big", reactivity: 9 } } }).settings.customization!;
  assert.deepEqual([c.speed, c.scale, c.intensity, c.reactivity], [3, 0.5, DEFAULT_CUSTOMIZATION.intensity, 2]);
});

test("the new kinds read back: Time of day colours, Weather, React to mouse off", () => {
  const saved = { type: "animated", settings: { animatedStyle: "weather", animatedPreset: "time", customization: { ...DEFAULT_CUSTOMIZATION, reactsToPointer: false } } };
  const read = normalizeBackground(saved);
  assert.equal(read.settings.animatedStyle, "weather");
  assert.equal(read.settings.animatedPreset, "time");
  assert.equal(read.settings.customization?.reactsToPointer, false);
  for (const style of ANIMATED_STYLES) assert.equal(normalizeBackground({ type: "animated", settings: { animatedStyle: style } }).settings.animatedStyle, style);
});

test("a save of an unknown kind is refused; anything earlier releases saved is accepted", () => {
  assert.match(backgroundSaveProblem({ type: "video", settings: {} }) ?? "", /Unknown wallpaper type/);
  assert.match(backgroundSaveProblem(null) ?? "", /JSON object/);
  assert.match(backgroundSaveProblem({ type: "solid", settings: [] }) ?? "", /must be an object/);
  assert.match(backgroundSaveProblem({ type: "solid", settings: { solidColor: "x".repeat(9000) } }) ?? "", /too large/);
  assert.equal(backgroundSaveProblem({ type: "animated", settings: { animatedStyle: "smooth-wavy", animatedPreset: "sunset" } }), null);
  assert.equal(backgroundSaveProblem({ type: "image" }), null);
});

test("Time of day colours are stored so the release before still reads them after a rollback", () => {
  for (const style of ["weather", "liquid", "aurora", "horizon"] as const) {
    const stored = savedBackground("animated", { animatedStyle: style, animatedPreset: "time", customization: { speed: 1 } });
    // the release before looks the colour set up by name: it must be a real one
    assert.ok(Object.hasOwn(COLOR_PRESETS, stored.animatedPreset as string), `${style}: ${stored.animatedPreset}`);
    assert.equal(stored.animatedPreset, WALLPAPER_DEFAULT_PRESETS[style]);
    assert.equal(stored.timeOfDay, true);
    assert.deepEqual(stored.customization, { speed: 1 });
    // and this release reads it back as Time of day
    const read = normalizeBackground({ type: "animated", settings: stored });
    assert.equal(read.settings.animatedPreset, "time");
    assert.equal(read.settings.animatedStyle, style);
  }
  // anything else is stored as sent
  const plain = { animatedStyle: "silk", animatedPreset: "ocean" };
  assert.equal(savedBackground("animated", plain), plain);
  assert.equal(savedBackground("solid", { solidColor: "#123456" }).timeOfDay, undefined);
  // a row a development build stored with "time" still reads
  assert.equal(normalizeBackground({ type: "animated", settings: { animatedStyle: "aurora", animatedPreset: "time" } }).settings.animatedPreset, "time");
});
