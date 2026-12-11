import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('..', import.meta.url));
const sharp = createRequire(import.meta.url).resolve('sharp');

// Draws a letter the way the server icon does (an SVG <text> through sharp) in a child process that sees only the
// fontconfig file given, and counts the pixels it painted.
function paintedPixels(fontconfigFile, cache) {
  const script = `
    const sharp = require(${JSON.stringify(sharp)});
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><text x="30" y="160" font-size="160" font-family="Caveat, sans-serif">A</text></svg>';
    sharp(Buffer.from(svg)).raw().toBuffer({ resolveWithObject: true }).then(({ data, info }) => {
      let n = 0;
      for (let i = info.channels - 1; i < data.length; i += info.channels) if (data[i] > 0) n++;
      process.stdout.write(String(n));
    });`;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { PATH: process.env.PATH, FONTCONFIG_FILE: fontconfigFile, XDG_CACHE_HOME: cache, HOME: cache },
    encoding: 'utf8',
  });
  return Number(out);
}

test('the image fontconfig file gives sharp the fonts the dashboard carries', () => {
  const work = mkdtempSync(join(tmpdir(), 'ui-fontconfig-'));
  try {
    // The image's layout: fonts.conf beside public/ (ui/scripts/postbuild.js), nothing else.
    const app = join(work, 'app');
    mkdirSync(app);
    copyFileSync(join(ui, 'fontconfig', 'fonts.conf'), join(app, 'fonts.conf'));
    symlinkSync(join(ui, 'public'), join(app, 'public'));
    // No fonts at all, as in an image without /etc/fonts: the letter is not drawn.
    const empty = join(work, 'empty.conf');
    writeFileSync(empty, `<?xml version="1.0"?><fontconfig><cachedir>${join(work, 'cache-empty')}</cachedir></fontconfig>`);
    const without = paintedPixels(empty, work);
    const withFonts = paintedPixels(join(app, 'fonts.conf'), work);
    assert.ok(without < 200, `no fonts painted ${without} pixels`);
    assert.ok(withFonts > 1000, `the dashboard's fonts painted only ${withFonts} pixels`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
