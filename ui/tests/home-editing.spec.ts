// Run: node --import tsx --test tests/home-editing.spec.ts
// Edit home: the toolbar's state (one gallery at a time, Esc, Done), the wallpaper gallery's state
// (preview, cancel, one save, colours, Time of day as its own choice, React to mouse kept and saved),
// and the widget gallery's arithmetic (each preview's scale and its half or whole row, the first free place, the phone's sizes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EDIT_HOME_IDLE, WallpaperSaveTurn, editHomeReducer, type EditHomeAction, type EditHomeState } from "../src/components/dashboard/edit-toolbar-state";
import {
  cancelGallery,
  gallerySections,
  isSelected,
  openGallery,
  pickImage,
  pickTile,
  rebaseGallery,
  setColours,
  setCustom,
  setReacts,
  setStill,
  showsFooter,
  tileConfig,
  wallpaperToSave,
  type GalleryState,
  type GalleryTile,
} from "../src/components/backgrounds/wallpaper-gallery-state";
import { NEW_STYLES, CLASSIC_STYLES, normalizeBackground } from "../src/components/backgrounds/background-config";
import {
  MAX_PREVIEW_HEIGHT,
  PREVIEW_GAP,
  PREVIEW_MARGIN,
  dropPlace,
  firstFreePlace,
  phoneGallerySizes,
  MIN_PHONE_SCREEN,
  phoneGalleryScreen,
  phoneHomeGrid,
  phoneTilePixels,
  previewPlace,
  previewScale,
} from "../src/components/dashboard/widget-gallery-layout";

const run = (actions: EditHomeAction[], from: EditHomeState = EDIT_HOME_IDLE) => actions.reduce(editHomeReducer, from);

test("the toolbar opens one gallery at a time, the pressed one closes it again", () => {
  assert.deepEqual(run([{ type: "start" }]), { editing: true, gallery: null });
  assert.deepEqual(run([{ type: "start" }, { type: "toggle", gallery: "wallpaper" }]), { editing: true, gallery: "wallpaper" });
  assert.deepEqual(run([{ type: "start" }, { type: "toggle", gallery: "wallpaper" }, { type: "toggle", gallery: "widgets" }]), { editing: true, gallery: "widgets" });
  assert.deepEqual(run([{ type: "start" }, { type: "toggle", gallery: "widgets" }, { type: "toggle", gallery: "widgets" }]), { editing: true, gallery: null });
});

test("Esc closes the open gallery first, then leaves editing; Done leaves at once", () => {
  const open = run([{ type: "start" }, { type: "toggle", gallery: "wallpaper" }]);
  assert.deepEqual(editHomeReducer(open, { type: "escape" }), { editing: true, gallery: null });
  assert.deepEqual(run([{ type: "escape" }, { type: "escape" }], open), EDIT_HOME_IDLE);
  assert.deepEqual(editHomeReducer(open, { type: "done" }), EDIT_HOME_IDLE);
  assert.deepEqual(editHomeReducer(EDIT_HOME_IDLE, { type: "escape" }), EDIT_HOME_IDLE);
});

test("switching between the phone and computer layouts ends editing and cancels an open wallpaper gallery", () => {
  for (const gallery of ["wallpaper", "widgets"] as const) {
    assert.deepEqual(editHomeReducer(run([{ type: "start" }, { type: "toggle", gallery }]), { type: "layout" }), EDIT_HOME_IDLE);
  }
  assert.deepEqual(editHomeReducer(EDIT_HOME_IDLE, { type: "layout" }), EDIT_HOME_IDLE);
  // The grid: a flip clears the gallery's draft (the home shows the saved wallpaper) and the phone's sheet,
  // before the new layout is painted; the first measurement (nothing open yet) only takes note.
  const source = readFileSync(new URL("../src/components/dashboard/widget-grid.tsx", import.meta.url), "utf8");
  const effect = source.slice(source.indexOf("const layoutRef = useRef(phone)"));
  const body = effect.slice(0, effect.indexOf("}, [phone, act, nextGalleryTurn]);"));
  assert.ok(body.length > 0, "the grid watches the layout");
  assert.match(body, /useLayoutEffect\(/);
  assert.match(body, /if \(!editRef\.current\.editing && galleryRef\.current === null\) return;\s*nextGalleryTurn\(\);/);
  for (const step of ["setPhoneWallpaperOpen(false)", "setGallery(null)", 'act({ type: "layout" })']) {
    assert.ok(body.includes(step), `a layout flip runs ${step}`);
  }
  assert.match(source, /const shownBackground = gallery \? gallery\.draft : bgConfig;/);
});

test("the empty home's Add widget opens editing with the widget gallery", () => {
  assert.deepEqual(editHomeReducer(EDIT_HOME_IDLE, { type: "open", gallery: "widgets" }), { editing: true, gallery: "widgets" });
});

test("the phone's edit bar names Add widget, Wallpaper and Done", () => {
  const source = readFileSync(new URL("../src/components/dashboard/phone-home.tsx", import.meta.url), "utf8");
  const bar = source.slice(source.indexOf('role="toolbar"'), source.indexOf("</div>", source.indexOf('role="toolbar"')));
  const labels = [...bar.matchAll(/\{t\("(\w+)"\)\}/g)].map((m) => m[1]);
  assert.deepEqual(labels, ["addWidget", "wallpaper", "done"]);
  const en = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8")).phoneHome;
  assert.deepEqual(labels.map((k) => en[k]), ["Add widget", "Wallpaper", "Done"]);
});

const tiles = (state: GalleryState | null = null) => gallerySections({ ownImageUrl: state ? null : "/user-assets/u1/wallpaper-1.jpg" }).flatMap((s) => s.tiles);
const tile = (key: string): GalleryTile => {
  const found = tiles().find((t) => t.key === key);
  assert.ok(found, key);
  return found;
};

const SAVED = { type: "animated", settings: { animatedStyle: "smooth-wavy", animatedPreset: "sunset", customization: { speed: 1, scale: 1, intensity: 1, reactivity: 1, gradientEnabled: false } } };

test("the gallery's sections come in order, the ten new ones first and marked new", () => {
  const sections = gallerySections({ ownImageUrl: "/user-assets/u1/wallpaper-1.jpg" });
  assert.deepEqual(sections.map((s) => s.id), ["live", "time", "own", "plain"]);
  const live = sections[0].tiles;
  assert.equal(live.length, NEW_STYLES.length + CLASSIC_STYLES.length);
  assert.deepEqual(live.slice(0, 10).map((t) => t.kind === "animated" && t.style), [...NEW_STYLES]);
  assert.ok(live.slice(0, 10).every((t) => t.kind === "animated" && t.isNew));
  assert.ok(live.slice(10).every((t) => t.kind === "animated" && !t.isNew));
  assert.deepEqual(sections[1].tiles.map((t) => t.kind === "animated" && `${t.style}/${t.preset}`), ["weather/time", "liquid/time", "aurora/time", "horizon/time"]);
  assert.deepEqual(sections[2].tiles.map((t) => t.kind), ["upload", "image"]);
  assert.deepEqual(gallerySections({ ownImageUrl: null })[2].tiles.map((t) => t.kind), ["upload"]);
  assert.equal(sections[3].tiles.length, 5);
});

test("a tap previews, Cancel puts the saved one back, Done saves once and only a change", () => {
  let s = openGallery(SAVED);
  assert.equal(wallpaperToSave(s), null);
  s = pickTile(s, tile("live:aurora"));
  assert.equal(s.draft.settings.animatedStyle, "aurora");
  assert.equal(s.draft.settings.animatedPreset, "neon");
  assert.ok(isSelected(tile("live:aurora"), s));
  assert.ok(!isSelected(tile("time:aurora"), s));
  assert.deepEqual(cancelGallery(s).draft, normalizeBackground(SAVED));
  const save = wallpaperToSave(s);
  assert.ok(save);
  assert.equal(save.settings.animatedStyle, "aurora");
  // back to the saved one: nothing to save
  assert.equal(wallpaperToSave(pickTile(pickTile(s, tile("live:smooth-wavy")), tile("live:smooth-wavy"))), null);
  // the upload tile changes nothing by itself
  assert.equal(pickTile(s, tile("upload")), s);
});

test("a colour applies to the draft and to every Live tile, not to Time of day tiles", () => {
  let s = pickTile(openGallery(SAVED), tile("live:silk"));
  s = setColours(s, "ocean");
  assert.equal(s.draft.settings.animatedPreset, "ocean");
  assert.equal(tileConfig(tile("live:halftone"), s)?.settings.animatedPreset, "ocean");
  assert.equal(tileConfig(tile("live:flowing-lines"), s)?.settings.animatedPreset, "ocean");
  assert.equal(tileConfig(tile("time:liquid"), s)?.settings.animatedPreset, "time");
  // a Live tile picked after the choice keeps the colour
  s = pickTile(s, tile("live:orbits"));
  assert.equal(s.draft.settings.animatedPreset, "ocean");
});

test("the same pattern in Time of day colours is its own choice", () => {
  let s = pickTile(openGallery(SAVED), tile("time:aurora"));
  assert.equal(s.draft.settings.animatedPreset, "time");
  assert.ok(isSelected(tile("time:aurora"), s));
  assert.ok(!isSelected(tile("live:aurora"), s));
  s = pickTile(s, tile("live:aurora"));
  assert.ok(isSelected(tile("live:aurora"), s));
  assert.ok(!isSelected(tile("time:aurora"), s));
  // Weather always follows the time of day and has no footer
  s = pickTile(s, tile("time:weather"));
  assert.equal(s.draft.settings.animatedPreset, "time");
  assert.equal(showsFooter(s), false);
  assert.equal(showsFooter(pickTile(s, tile("live:drift"))), true);
  assert.equal(showsFooter(pickTile(s, tile("solid:slate"))), false);
});

test("React to mouse is kept when another live wallpaper is picked and saved as reactsToPointer", () => {
  let s = setReacts(openGallery(SAVED), false);
  assert.equal(s.draft.settings.customization?.reactsToPointer, false);
  s = pickTile(s, tile("solid:mist"));
  s = pickTile(s, tile("live:ripples"));
  assert.equal(s.draft.settings.customization?.reactsToPointer, false);
  const save = wallpaperToSave(s);
  assert.equal(save?.settings.customization?.reactsToPointer, false);
  assert.equal(normalizeBackground(save).settings.customization?.reactsToPointer, false);
  // on again (and nothing else changed): the same as the saved wallpaper, where missing means on
  assert.equal(wallpaperToSave(setReacts(setReacts(openGallery(SAVED), false), true)), null);
  // a saved "off" opens as off
  const off = openGallery(save);
  assert.equal(off.customization.reactsToPointer, false);
});

test("More settings and Turn off animation stay with the person's wallpaper", () => {
  let s = setCustom(openGallery(SAVED), "speed", 2.5);
  s = setStill(s, true);
  s = pickTile(s, tile("live:contours"));
  assert.equal(s.draft.settings.customization?.speed, 2.5);
  assert.equal(s.draft.settings.disableAnimations, true);
  assert.equal(setCustom(s, "speed", 99).draft.settings.customization?.speed, 3);
  assert.equal(setStill(s, false).draft.settings.disableAnimations, undefined);
});

test("plain colours and your own photo", () => {
  const s = pickTile(openGallery(SAVED), tile("solid:harbor"));
  assert.deepEqual(s.draft, { type: "solid", settings: { solidColor: "linear-gradient(160deg, #0f3d4c, #2a7a86)" } });
  assert.ok(isSelected(tile("solid:harbor"), s));
  const photo = pickImage(s, "/user-assets/u1/wallpaper-1.jpg");
  assert.deepEqual(photo.draft, { type: "image", settings: { imageUrl: "/user-assets/u1/wallpaper-1.jpg" } });
  assert.ok(isSelected(tile("image"), photo));
  assert.deepEqual(wallpaperToSave(photo), photo.draft);
});

test("a preview is as large as fits its tile: never above its real size, at most 200 px high", () => {
  // There is room: its real size.
  assert.equal(previewScale({ width: 180, height: 60 }, 400), 1);
  // Too wide: 12 px free on both sides.
  assert.equal(previewScale({ width: 504, height: 80 }, 400), (400 - 2 * PREVIEW_MARGIN) / 504);
  // Too high.
  assert.equal(previewScale({ width: 300, height: 400 }, 400), MAX_PREVIEW_HEIGHT / 400);
  // Not measured yet: nothing divides by nothing.
  assert.equal(previewScale({ width: 0, height: 0 }, 400), 1);
  assert.equal(previewScale({ width: 100, height: 50 }, 0), 0);
});

test("a preview takes half a row where it is drawn at 0.7 or more there, else a whole one", () => {
  const panel = 400;
  const inner = (panel - PREVIEW_GAP) / 2 - 2 * PREVIEW_MARGIN; // 170
  assert.deepEqual(previewPlace({ width: 120, height: 60 }, panel), { half: true, scale: 1 });
  assert.deepEqual(previewPlace({ width: inner / 0.7 - 0.01, height: 60 }, panel).half, true);
  assert.deepEqual(previewPlace({ width: inner / 0.7 + 0.01, height: 60 }, panel).half, false);
  // On a whole row it uses all of it.
  assert.deepEqual(previewPlace({ width: 752, height: 90 }, panel), { half: false, scale: 0.5 });
  // A high, narrow one is never helped by a whole row, only by its height.
  assert.deepEqual(previewPlace({ width: 200, height: 400 }, panel), { half: false, scale: 0.5 });
});

test("a click adds at the first free place, reading from the top left", () => {
  assert.deepEqual(firstFreePlace([], { width: 20, height: 10 }), { positionX: 2, positionY: 2 });
  const placed = [{ positionX: 0, positionY: 0, width: 40, height: 20 }];
  const p = firstFreePlace(placed, { width: 20, height: 10 });
  assert.equal(p.positionY, 2);
  assert.ok(p.positionX >= 41);
  const full = [{ positionX: 0, positionY: 0, width: 100, height: 100 }];
  assert.deepEqual(firstFreePlace(full, { width: 20, height: 10 }), { positionX: 40, positionY: 45 });
  assert.deepEqual(dropPlace(99, 1, { width: 20, height: 10 }), { positionX: 80, positionY: 0 });
});

test("a click while the gallery covers the left of the home adds the widget beside it, where it is seen", () => {
  const panel = [{ positionX: 0, positionY: 0, width: 32, height: 100 }];
  const p = firstFreePlace([], { width: 20, height: 10 }, panel);
  assert.ok(p.positionX >= 33, `x ${p.positionX}`);
  assert.equal(p.positionY, 2);
  // a home with no room beside the gallery: the first place among the widgets alone
  assert.deepEqual(firstFreePlace([], { width: 20, height: 10 }, [{ positionX: 0, positionY: 0, width: 100, height: 100 }]), { positionX: 2, positionY: 2 });
});

test("the phone gallery draws a tile as wide as the home does, from the home's own grid", () => {
  const measures = { rowHeight: 86, rowGap: 14, columnGap: 10, side: 16, columns: 4 };
  // a 390 px iPhone: the home's grid is the screen less 16 px a side, 358 px; a full-width tile spans it
  const grid = phoneHomeGrid(390, measures);
  assert.equal(grid.width, 358);
  assert.equal(phoneTilePixels("4x2", grid).width, 358);
  assert.equal(phoneTilePixels("2x2", grid).width, 174);
  assert.equal(phoneHomeGrid(0, measures).columnWidth, 0);
  // the gallery uses the home's measures and the screen's width, not copies or the sheet's width
  const home = readFileSync(new URL("../src/components/dashboard/phone-home.tsx", import.meta.url), "utf8");
  assert.match(home, /export const PHONE_GRID = \{ rowHeight: ROW, rowGap: ROW_GAP, columnGap: COL_GAP, side: SIDE, columns: COLS \}/);
  assert.match(home, /setGridW\(Math\.max\(0, el\.clientWidth - 2 \* SIDE\)\)/);
  const gallery = readFileSync(new URL("../src/components/dashboard/add-widget-dialog.tsx", import.meta.url), "utf8");
  assert.match(gallery, /phoneHomeGrid\(phoneGalleryScreen\(screenWidth, listWidth, PHONE_GRID\.side\), PHONE_GRID\)/);
  assert.doesNotMatch(gallery, /PHONE_GRID_GAP|PHONE_ROW/);
});

test("the phone offers each widget's own sizes, the starting one first", () => {
  assert.deepEqual(phoneGallerySizes("clock"), ["2x2", "4x1", "4x2"]);
  assert.deepEqual(phoneGallerySizes("server-name"), ["4x1", "4x2"]);
  assert.deepEqual(phoneGallerySizes("app-widget"), ["4x2", "2x2", "4x4"]);
  assert.deepEqual(phoneTilePixels("4x2", { columnWidth: 80, rowHeight: 86, columnGap: 10, rowGap: 14 }), { width: 350, height: 186 });
});

test("the phone gallery sizes tiles for the measured screen, even one narrower than a phone; a guess only before it", () => {
  // a 280 px cover screen: its own grid (248 px), not a 320 px phone's, so a full-width tile fits the sheet
  assert.equal(phoneGalleryScreen(280, 250, 16), 280);
  assert.equal(phoneHomeGrid(phoneGalleryScreen(280, 250, 16), { rowHeight: 86, rowGap: 14, columnGap: 10, side: 16, columns: 4 }).width, 248);
  assert.equal(phoneGalleryScreen(390, 342, 16), 390);
  // before the first measurement: the gallery's width plus the padding, never under a narrow phone
  assert.equal(phoneGalleryScreen(0, 342, 16), 374);
  assert.equal(phoneGalleryScreen(0, 0, 16), MIN_PHONE_SCREEN);
});

test("a wallpaper save belongs to its gallery: once that gallery is closed it neither closes nor locks the next", () => {
  const turn = new WallpaperSaveTurn();
  // Done: the save starts and the gallery takes no new picks; a second Done does nothing
  const first = turn.begin();
  assert.notEqual(first, null);
  assert.equal(turn.busy, true);
  assert.equal(turn.begin(), null);
  // Cancel, the sheet swiped away, a layout switch: the next gallery opens free
  turn.next();
  assert.equal(turn.busy, false, "the gallery opened after it takes picks");
  assert.equal(turn.owns(first!), false, "the earlier save no longer closes it");
  const second = turn.begin();
  assert.notEqual(second, null, "the gallery opened after it can save");
  // the earlier save lands: it frees nothing of the open gallery's
  assert.equal(turn.finish(first!), false);
  assert.equal(turn.busy, true);
  assert.equal(turn.owns(second!), true);
  assert.equal(turn.finish(second!), true);
  assert.equal(turn.busy, false);
  // a save that fails while its gallery is open frees it for another try
  const third = turn.begin()!;
  assert.equal(turn.finish(third), true);
  assert.notEqual(turn.begin(), null);
});

test("a gallery opened while an earlier save is under way starts from what it stores, and comes back if it fails", () => {
  const before = normalizeBackground({ type: "solid", settings: { solidColor: "#1e3a5f" } });
  const storing = normalizeBackground({ type: "animated", settings: { animatedStyle: "aurora", animatedPreset: "neon" } });
  // the grid: an open starts from the wallpaper being stored, saves wait for the one before, a failed
  // earlier save moves the open gallery back onto what is stored
  const source = readFileSync(new URL("../src/components/dashboard/widget-grid.tsx", import.meta.url), "utf8");
  assert.match(source, /const savedWallpaper = useCallback\(\(\) => storing\.current \?\? bgRef\.current, \[\]\);/);
  assert.equal(source.match(/openGallery\(savedWallpaper\(\)\)/g)?.length, 2, "both the side panel and the phone's sheet");
  assert.doesNotMatch(source, /openGallery\(bg(Ref\.current|Config)\)/);
  const save = source.slice(source.indexOf("const saveWallpaper = useCallback"));
  const saveBody = save.slice(0, save.indexOf("}, [gallery, saveTurn, closeWallpaperGallery, wallpaperT]);"));
  assert.match(saveBody, /const before = lastSave\.current;\s*const put = \(async \(\) => \{\s*if \(before\) await before;\s*const response = await fetch\(/);
  assert.match(saveBody, /lastSave\.current = put\.catch\(\(\) => undefined\);\s*storing\.current = next;/);
  assert.match(saveBody, /if \(saveTurn\.owns\(turn\)\) closeWallpaperGallery\(\);/);
  assert.match(saveBody, /if \(!saveTurn\.owns\(turn\) && storing\.current === next\) setGallery\(\(s\) => \(s \? rebaseGallery\(s, bgRef\.current\) : s\)\);/);
  assert.match(saveBody, /finally \{\s*if \(storing\.current === next\) storing\.current = null;\s*if \(saveTurn\.finish\(turn\)\) setSavingWallpaper\(false\);/);

  // the save failed, the gallery untouched: it shows and starts from the stored one
  const untouched = rebaseGallery(openGallery(storing), before);
  assert.deepEqual(untouched.saved, before);
  assert.deepEqual(untouched.draft, before);
  assert.equal(wallpaperToSave(untouched), null);
  // a pick made meanwhile stays on the home, and Done saves it
  const plain = normalizeBackground({ type: "solid", settings: { solidColor: "#000000" } });
  const picked = rebaseGallery({ ...openGallery(storing), draft: plain }, before);
  assert.deepEqual(picked.draft, plain);
  assert.deepEqual(wallpaperToSave(picked), plain);
  // the wallpaper being stored, picked again on purpose: a pick all the same; kept, and Done saves it
  const navy = normalizeBackground({ type: "solid", settings: { solidColor: "#123456" } });
  const tile = { key: "navy", kind: "solid", colour: { value: "#123456" } } as GalleryTile;
  const repicked = pickTile(openGallery(navy), tile);
  assert.deepEqual(repicked.draft, navy);
  const kept = rebaseGallery(repicked, before);
  assert.deepEqual(kept.draft, navy);
  assert.deepEqual(wallpaperToSave(kept), navy);
});
