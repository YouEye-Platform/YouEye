#!/usr/bin/env node
// Drive's icon in every size its pages and the dashboard use, from packages/branding/icons/drive.svg:
// - control-panel/public/icons/drive/icon-192.png, icon-512.png: the icon as drawn (rounded, transparent corners);
// - maskable-512.png: for Android's shaped icons, the mint frame to the edges and the window inside the middle 80%
//   (the safe zone every mask keeps);
// - apple-180.png: the same, opaque (iOS rounds it itself and shows transparency black);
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
const MINT = /<rect x="28" y="28" width="200" height="200" rx="52" fill="(#[0-9A-Fa-f]{6})"\/>/;
const frame = MINT.exec(svg);
if (!frame) throw new Error(`${source}: the mint frame (the first rect, 28..228) is not where the renders expect it`);

/** The full-bleed version: the frame filled to the edges, the window scaled to stay inside the 80% safe circle. */
function fullBleed(text) {
  const inner = text.replace(MINT, '').replace(/<title>[^<]*<\/title>/, '').replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  // The window (136 of 256) at 0.56 of the side: its far corner stays within 0.4 of the side from the centre.
  const scale = (0.56 * 256) / 136;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" fill="${frame[1]}"/>`
    + `<g transform="translate(128 128) scale(${scale.toFixed(4)}) translate(-128 -128)">${inner}</g></svg>`;
}

const renders = [
  ['icon-192.png', svg, 192, false],
  ['icon-512.png', svg, 512, false],
  ['maskable-512.png', fullBleed(svg), 512, false],
  ['apple-180.png', fullBleed(svg), 180, true],
];

async function render(text, size, opaque) {
  let image = sharp(Buffer.from(text), { density: Math.ceil((72 * size) / 256) * 2 }).resize(size, size);
  if (opaque) image = image.flatten({ background: frame[1] });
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
