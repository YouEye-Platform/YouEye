import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadBranding, packageRoot, requireBranding, requireTools } from "./helpers.mjs";

const React = requireBranding("react");
const { renderToStaticMarkup } = requireTools("react-dom/server");
const b = loadBranding();
const draw = (props) => renderToStaticMarkup(React.createElement(b.AppIcon, props));
const LOGO = "data:image/svg+xml;base64,PHN2Zy8+";
const WHITE = "data:image/svg+xml;base64,PHN2ZyBpZD0idyIvPg==";
const images = (html) => [...html.matchAll(/<img[^>]*>/g)].map((match) => match[0]);
const background = (html) => /class="ye-app-icon-tile" style="background:([^"]+)"/.exec(html)?.[1] ?? null;

test("a picture is drawn bare: one image at the full size, no tile", () => {
  const html = draw({ icon: LOGO, id: "vaultwarden", size: 50 });
  assert.equal(images(html).length, 1);
  assert.match(images(html)[0], /class="ye-app-icon-picture"/);
  assert.match(html, /style="width:50px;height:50px"/);
  assert.equal(background(html), null);
  const css = readFileSync(join(packageRoot, "app-icon.css"), "utf8");
  const picture = /\.ye-app-icon-picture \{([^}]*)\}/.exec(css)[1];
  assert.match(picture, /object-fit: contain/);
  assert.doesNotMatch(picture, /background|border|shadow|radius|padding/);
});

test("a dark picture stands beside the light one and the theme's class chooses", () => {
  const html = draw({ icon: LOGO, iconDark: WHITE });
  const [light, dark] = images(html);
  assert.match(light, new RegExp(`src="${LOGO.replace(/[+]/g, "\\+")}".*ye-app-icon-light`));
  assert.match(dark, /ye-app-icon-dark/);
  assert.match(dark, /loading="lazy"/, "not fetched while it is not shown");
  const css = readFileSync(join(packageRoot, "app-icon.css"), "utf8");
  assert.match(css, /\.ye-app-icon-dark \{ display: none; \}/);
  assert.match(css, /:is\(\.dark, \[data-theme="dark"\]\) \.ye-app-icon-dark \{ display: block; \}/);
  assert.match(css, /:is\(\.dark, \[data-theme="dark"\]\) \.ye-app-icon-light \{ display: none; \}/);
});

test("`tile` keeps the one picture and gives it a light tile in dark mode only", () => {
  const html = draw({ icon: LOGO, iconDark: "tile" });
  assert.equal(images(html).length, 1);
  assert.match(html, /ye-app-icon-on-tile/);
  const css = readFileSync(join(packageRoot, "app-icon.css"), "utf8");
  assert.equal(css.match(/^.*ye-app-icon-on-tile.*$/gm).length, 1);
  assert.match(css, /^:is\(\.dark, \[data-theme="dark"\]\) \.ye-app-icon-on-tile \{.*background: #f3f5f7/m);
  // A dark value that is neither a picture nor the word changes nothing.
  assert.equal(draw({ icon: LOGO, iconDark: "sun" }), draw({ icon: LOGO }));
});

test("a person's own icon wins over the app's, its dark one and the built-in ones", () => {
  const html = draw({ icon: LOGO, iconDark: WHITE, customIcon: "https://pictures.example.test/mine.png" });
  assert.equal(images(html).length, 1);
  assert.match(html, /src="https:\/\/pictures\.example\.test\/mine\.png"/);
  assert.match(html, /ye-app-icon-on-tile/, "nobody checked it for dark mode");
  assert.match(draw({ id: "platform-drive", customIcon: "https://pictures.example.test/mine.png" }), /mine\.png/);
});

test("a symbol is white on a filled tile in the app's colour, else its category's, else grey", () => {
  const notes = draw({ icon: "sticky-note", id: "notes", category: "productivity" });
  assert.match(notes, /lucide-sticky-note/);
  assert.equal(background(notes), "#b45309");
  assert.equal(background(draw({ icon: "Store", id: "platform-market" })), "#245f80");
  assert.equal(background(draw({ icon: "film", id: "somebodys-app", category: "media" })), "#db2777");
  assert.equal(background(draw({ icon: "film", id: "constructor", category: "toString" })), "#52525b");
});

test("no icon, an unknown name and Lucide's base component draw the package", () => {
  for (const icon of [null, undefined, "", "no-such-symbol", "icon"]) {
    assert.match(draw({ icon, id: "x" }), /lucide-package/, String(icon));
  }
  assert.match(draw({ icon: "home", id: "x" }), /lucide-house/, "an alias still works");
});

test("YouEye and Drive are known by their id", () => {
  assert.match(draw({ id: "youeye" }), /src="data:image\/svg\+xml/);
  assert.ok(draw({ id: "youeye" }).includes(b.YOUEYE_SYMBOL_DATA_URL.replaceAll("'", "&#x27;")));
  assert.ok(draw({ id: "platform-drive", icon: "/icons/drive.svg" }).includes(b.DRIVE_ICON_DATA_URL.replaceAll("'", "&#x27;")));
  assert.match(draw({ id: "drive", icon: "/own.svg" }), /src="\/own\.svg"/, "an app from the Market that is called drive keeps its own");
  assert.equal(b.DRIVE_ICON_SVG, readFileSync(join(packageRoot, "icons/drive.svg"), "utf8"));
});

test("an emoji stands on its own, and what a place adds goes on the outer element", () => {
  const html = draw({ icon: "emoji:🎬", id: "x", size: 40, className: "opacity-45", "data-drawer-icon": "" });
  assert.match(html, /^<span data-drawer-icon="" aria-hidden="true" class="ye-app-icon opacity-45"/);
  assert.match(html, />🎬<\/text>/);
  assert.equal(background(html), null);
  assert.match(draw({ icon: LOGO, name: "Vaultwarden" }), /^<span role="img" aria-label="Vaultwarden"/);
  assert.match(draw({ icon: LOGO, onWallpaper: true }), /ye-app-icon-raised/);
  assert.doesNotMatch(draw({ icon: LOGO }), /ye-app-icon-raised/);
});

test("a picture that does not load becomes the tile; a dark one that does not load becomes the light tile", () => {
  const face = b.appIconFace({ icon: LOGO, iconDark: WHITE });
  assert.deepEqual(b.appIconFaceAfter(face, {}), { kind: "picture", light: LOGO, dark: WHITE });
  assert.deepEqual(b.appIconFaceAfter(face, { dark: true }), { kind: "picture", light: LOGO, dark: "tile" });
  assert.deepEqual(b.appIconFaceAfter(face, { light: true }), { kind: "symbol", name: "package" });
});

const luminance = (hex) => {
  const [r, g, bl] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
};
test("every tile colour has at least 3:1 with the white symbol", () => {
  const { apps, categories, other } = b.APP_TILE_COLORS;
  for (const [name, color] of [...Object.entries(apps), ...Object.entries(categories), ["other", other]]) {
    assert.match(color, /^#[0-9a-f]{6}$/, name);
    assert.ok(1.05 / (luminance(color) + 0.05) >= 3, `${name} ${color}`);
  }
});

test("the tile as a file: the symbol's shapes in white on the colour", () => {
  const svg = b.appTileSvg('<svg class="x" width="24" stroke="currentColor"><path d="M1 1"/></svg>', "#b45309");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="24" fill="#b45309"\/>/);
  assert.match(svg, /translate\(22 22\) scale\(2\.3333\)" fill="none" stroke="#fff"/);
  assert.match(svg, /<path d="M1 1"\/><\/g><\/svg>$/);
});
