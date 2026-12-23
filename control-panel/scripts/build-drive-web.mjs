#!/usr/bin/env node
// Builds Drive's pages (drive-web/) into a folder youeye-drive serves (api/internal/drive, -web-assets):
// index.html, assets/<name>-<hash>.js|css, fonts/, icons/ (Drive's icon, rendered by ui/scripts/render-drive-icons.mjs),
// favicon.svg, sw.js (the service worker; it keeps the built files, fonts, icons and offline.html) and offline.html
// (Settings' own). youeye-drive writes manifest.webmanifest itself (it holds the box's name).
// Usage: node scripts/build-drive-web.mjs <out dir>
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, '.drive-web'));
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'fonts'), { recursive: true });

const result = await build({
  absWorkingDir: root,
  entryPoints: { app: 'drive-web/src/main.tsx' },
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022', 'safari16'],
  jsx: 'automatic',
  outdir: join(out, 'assets'),
  entryNames: '[name]-[hash]',
  assetNames: '[name]-[hash]',
  external: ['/fonts/*'],
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'linked',
  metafile: true,
  logLevel: 'warning',
});

const outputs = Object.keys(result.metafile.outputs).map(file => relative(out, resolve(root, file)));
const script = outputs.find(file => file.endsWith('.js'));
const style = outputs.find(file => file.endsWith('.css'));
if (!script || !style) throw new Error('the build made no script or no stylesheet');
const page = readFileSync(join(root, 'drive-web/index.html'), 'utf8')
  .replace('<!--styles-->', `<link rel="stylesheet" href="/${style}">`)
  .replace('<!--scripts-->', `<script type="module" src="/${script}"></script>`);
writeFileSync(join(out, 'index.html'), page);
for (const font of ['IBMPlexSans-Regular.woff2', 'IBMPlexSans-SemiBold.woff2', 'IBMPlexMono-Regular.woff2', 'LICENSE.txt']) {
  copyFileSync(join(root, 'public/onboarding-fonts', font), join(out, 'fonts', font));
}
mkdirSync(join(out, 'icons'), { recursive: true });
const icons = ['icon-192.png', 'icon-512.png', 'maskable-512.png', 'apple-180.png'];
for (const icon of icons) copyFileSync(join(root, 'public/icons/drive', icon), join(out, 'icons', icon));
copyFileSync(join(root, '../packages/branding/icons/drive.svg'), join(out, 'icons', 'drive.svg'));
copyFileSync(join(root, '../packages/branding/icons/drive.svg'), join(out, 'favicon.svg'));
copyFileSync(join(root, 'public/offline.html'), join(out, 'offline.html'));

// The service worker last: it keeps exactly what this build made, under a name of its own.
const keep = [script, style, 'fonts/IBMPlexSans-Regular.woff2', 'fonts/IBMPlexSans-SemiBold.woff2', 'fonts/IBMPlexMono-Regular.woff2',
  ...icons.map(icon => `icons/${icon}`), 'icons/drive.svg', 'favicon.svg', 'offline.html'].map(file => `/${file}`);
const version = createHash('sha256');
for (const file of keep) version.update(file).update(readFileSync(join(out, file)));
await build({
  absWorkingDir: root,
  entryPoints: ['drive-web/src/sw.ts'],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022', 'safari16'],
  outfile: join(out, 'sw.js'),
  define: { DRIVE_PRECACHE: JSON.stringify(keep), DRIVE_BUILD: JSON.stringify(version.digest('hex').slice(0, 16)) },
  logLevel: 'warning',
});
// The built files, index.html, the fonts and their licence, the icons, drive.svg, favicon.svg, offline.html and sw.js.
console.log(`Drive's pages: ${outputs.length + 5 + icons.length + 4} files in ${out}`);
