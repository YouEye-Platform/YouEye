/**
 * Drive installs like the dashboard and Settings, and its service worker keeps nothing of anyone's: no page, no API
 * answer (Recent included), no download, upload or sign-in — only the build's files, fonts, icons and the offline page.
 * In the style of tests/pwa-cache-privacy.spec.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isPublicAsset, isPublicPrecache, routeOf } from '../drive-web/src/pwa-cache-policy';

const ROOT = join(import.meta.dirname, '..');
const origin = 'https://drive.example.test';

test('the cache never keeps identity, API, file, upload, sign-in, page or remote answers', () => {
  for (const path of ['/', '/files/home', '/recent', '/household', '/offline.html?who=anna', '/api/me', '/api/header', '/api/recent',
    '/api/files?path=/home', '/api/download?path=/home/a.pdf', '/api/uploads/u1', '/api/trash', '/auth/sign-in?next=/', '/auth/callback?code=x',
    '/manifest.webmanifest', '/sw.js', '/assets/app-1.js?v=2', '/icons/drive.svg?token=x', '/fonts/a.woff2?user=anna',
    'https://other.example.test/icons/drive.svg', 'https://home.example.test/fonts/IBMPlexSans-Regular.woff2']) {
    const url = new URL(path, origin);
    assert.equal(isPublicAsset(url, origin), false, path);
    assert.equal(isPublicPrecache(url, origin), false, path);
  }
  for (const path of ['/assets/app-ZFYZC2MC.js', '/assets/app-63TY4EBL.css', '/fonts/IBMPlexSans-Regular.woff2', '/icons/icon-192.png', '/icons/drive.svg', '/favicon.svg']) {
    assert.equal(isPublicAsset(new URL(path, origin), origin), true, path);
  }
  assert.equal(isPublicPrecache(new URL('/offline.html', origin), origin), true);
  assert.equal(isPublicAsset(new URL('/offline.html', origin), origin), false);
});

test('the worker: built files from its cache, pages from the box, the rest passes by', () => {
  const at = (path: string, mode = 'cors', method = 'GET') => routeOf({ method, mode, url: new URL(path, origin).href }, origin);
  assert.equal(at('/assets/app-1.js', 'no-cors'), 'cache');
  assert.equal(at('/icons/drive.svg', 'no-cors'), 'cache');
  assert.equal(at('/files/home', 'navigate'), 'page');
  assert.equal(at('/recent', 'navigate'), 'page');
  // A download, a sign-in and its way back open as pages, and an upload is a PUT: the worker stays out of them.
  assert.equal(at('/api/download?path=/home/a.pdf', 'navigate'), 'pass');
  assert.equal(at('/auth/sign-in?next=/', 'navigate'), 'pass');
  assert.equal(at('/auth/callback?code=x', 'navigate'), 'pass');
  assert.equal(at('/api/uploads/u1', 'cors', 'PUT'), 'pass');
  assert.equal(at('/open/abc/file', 'cors'), 'pass');
  assert.equal(at('/open/abc/file', 'cors', 'PUT'), 'pass');
  assert.equal(at('/api/recent'), 'pass');
  assert.equal(at('/api/me'), 'pass');
  assert.equal(at('/assets/app-1.js', 'cors', 'POST'), 'pass');
  assert.equal(at('https://home.example.test/embed/drawer?mode=light', 'navigate'), 'pass');
  // It keeps an answer only when it is whole and its own (never an error page or another site's).
  const worker = readFileSync(join(ROOT, 'drive-web/src/sw.ts'), 'utf8');
  assert.match(worker, /if \(answer\.ok && answer\.type === 'basic'\) await cache\.put/);
  assert.match(worker, /isPublicPrecache\(new URL\(path, origin\), origin\)/);
  assert.doesNotMatch(worker, /cache\.put\(event\.request, (?!answer)/);
  // A new version's files come from the box: an icon the browser kept for an hour under the same name is the old one.
  assert.match(worker, /new Request\(path, \{ cache: 'reload' \}\)/);
  assert.match(worker, /cache\.addAll\(fresh\)/);
});

test('the build: the worker keeps exactly the build\'s public files, the page links the manifest and the phone\'s tags', () => {
  const out = mkdtempSync(join(tmpdir(), 'drive-web-'));
  try {
    execFileSync(process.execPath, [join(ROOT, 'scripts/build-drive-web.mjs'), out], { cwd: ROOT, stdio: 'pipe' });
    const worker = readFileSync(join(out, 'sw.js'), 'utf8');
    const kept = JSON.parse(worker.match(/\["\/assets\/[^\]]+\]/)![0]) as string[];
    assert.ok(kept.every(path => isPublicPrecache(new URL(path, origin), origin)), kept.join(' '));
    assert.ok(kept.includes('/offline.html') && kept.includes('/icons/maskable-512.png') && kept.some(path => /^\/assets\/app-\w+\.js$/.test(path)));
    for (const path of kept) readFileSync(join(out, path));
    const page = readFileSync(join(out, 'index.html'), 'utf8');
    for (const tag of ['<link rel="manifest" href="/manifest.webmanifest">', '<link rel="apple-touch-icon" href="/icons/apple-180.png">',
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">',
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#11171b">',
      '<meta name="apple-mobile-web-app-capable" content="yes">', '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
      '<meta name="apple-mobile-web-app-title" content="Drive">']) {
      assert.ok(page.includes(tag), tag);
    }
    // Settings' offline page, word for word; it never names the box "YouEye".
    const offline = readFileSync(join(out, 'offline.html'), 'utf8');
    assert.equal(offline, readFileSync(join(ROOT, 'public/offline.html'), 'utf8'));
    assert.doesNotMatch(offline + page, /YouEye/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  const main = readFileSync(join(ROOT, 'drive-web/src/main.tsx'), 'utf8');
  assert.match(main, /navigator\.serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/);
});
