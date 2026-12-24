#!/usr/bin/env node
// Drive's icon in every size its pages and the dashboard use, from packages/branding/icons/drive.svg:
// - control-panel/public/icons/drive/icon-192.png, icon-512.png: the folder as drawn, on nothing (transparent);
// - maskable-512.png: for Android's shaped icons, the folder on white inside the middle 80% (the safe zone every
//   mask keeps);
// - apple-180.png: the same (iOS rounds it itself and shows transparency black);
// - ui/public/icons/drive.svg: the dashboard's copy (the app drawer, search and the widget).
// `--check` renders them again and fails when a committed file differs (a changed SVG not rendered again).
// Usage: node scripts/render-drive-icons.mjs [--check]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const source = join(repo, 'packages/branding/icons/drive.svg');
const pngDir = join(repo, 'control-panel/public/icons/drive');
const uiCopy = join(repo, 'ui/public/icons/drive.svg');
const check = process.argv.includes('--check');

const svg = readFileSync(source, 'utf8');
const inner = /^<svg [^>]*viewBox="0 0 256 256">\s*<title>[^<]*<\/title>([\s\S]*)<\/svg>\s*$/.exec(svg)?.[1];
if (!inner) throw new Error(`${source}: not the 256 by 256 drawing with a title the renders expect`);

/** The folder on white, small enough that its corners (100 across, 78 down from the middle) stay in the safe circle. */
const scale = (0.4 * 256) / Math.hypot(100, 78);
const onWhite = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" fill="#FFFFFF"/>'
  + `<g transform="translate(128 128) scale(${scale.toFixed(4)}) translate(-128 -130)">${inner}</g></svg>`;

const renders = [
  ['icon-192.png', svg, 192, false],
  ['icon-512.png', svg, 512, false],
  ['maskable-512.png', onWhite, 512, false],
  ['apple-180.png', onWhite, 180, true],
];

async function render(text, size, opaque) {
  let image = sharp(Buffer.from(text), { density: Math.ceil((72 * size) / 256) * 2 }).resize(size, size);
  if (opaque) image = image.flatten({ background: '#FFFFFF' });
  return image.png({ compressionLevel: 9, palette: false }).toBuffer();
}

/** Pixels of two PNGs differ by more than rounding (another libvips may encode the same picture differently). */
async function differs(a, b) {
  const [x, y] = await Promise.all([a, b].map(buffer => sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })));
  if (x.info.width !== y.info.width || x.info.height !== y.info.height) return true;
  for (let i = 0; i < x.data.length; i++) if (Math.abs(x.data[i] - y.data[i]) > 3) return true;
  return false;
}

const stale = [];
mkdirSync(pngDir, { recursive: true });
for (const [name, text, size, opaque] of renders) {
  const file = join(pngDir, name);
  const png = await render(text, size, opaque);
  if (check) {
    if (!existsSync(file) || await differs(png, readFileSync(file))) stale.push(file);
  } else {
    writeFileSync(file, png);
  }
}
if (check) {
  if (!existsSync(uiCopy) || readFileSync(uiCopy, 'utf8') !== svg) stale.push(uiCopy);
} else {
  mkdirSync(dirname(uiCopy), { recursive: true });
  writeFileSync(uiCopy, svg);
}
if (stale.length) {
  console.error(`Drive's icons are not rendered from ${source}:\n  ${stale.join('\n  ')}\nRun node ui/scripts/render-drive-icons.mjs`);
  process.exit(1);
}
console.log(check ? "Drive's icons match their SVG" : `Drive's icons rendered into ${pngDir} and ${uiCopy}`);
