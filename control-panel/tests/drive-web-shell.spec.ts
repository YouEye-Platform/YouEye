/**
 * Drive's pages wear the native apps' header and phone shell (YouEye-Canvas's AppHeader, PhoneBar, YouEyeButton): the
 * same structure, buttons in the same order, the dashboard's frames at the same addresses and sandbox, and Drive's own
 * places — the phone bar's Home · Shared with me · Library · Upload · Recent · Apps, the sidebar's Home, Shared with me,
 * Recent, Starred, Apps, the Library with its folders, then Trash. Rendered with react-dom/server, as the native apps' header-convergence specs check theirs.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppHeader } from '../drive-web/src/header';
import { AppIcon } from '../drive-web/src/icons';
import { PhoneBar } from '../drive-web/src/phone';
import { pageTitle, phonePlaces } from '../drive-web/src/app';
import {
  FRAME_SANDBOX, PHONE_SHELL_MEDIA, accountFrameSrc, isDrawerSearchShortcut, overlayFrameSrc, readAccountMessage, readOverlayMessage,
  readSheetMessage, sheetFrameSrc,
} from '../drive-web/src/shell-links';
import { Sidebar } from '../drive-web/src/side';
import { coloursFor, themeClassFor } from '../drive-web/src/theme';
import type { Me } from '../drive-web/src/api';
import type { Route } from '../drive-web/src/views';

const ROOT = join(import.meta.dirname, '..');
const dashboard = 'https://box.example.test';
const drive = 'https://drive.box.example.test';

const me: Me = {
  person: { id: 'p1', username: 'anna', name: 'Anna Miller', admin: true },
  language: 'en', csrf: 'x', site_name: "The Millers' Box", dashboard,
  places: [
    { root: 'home', kind: 'home', name: 'Home', used_bytes: 1024, limit_bytes: null, mounted: true },
    { root: 'with-me', kind: 'with-me', name: 'Shared with me', level: 'view', items: 2, mounted: true },
    { root: 'movies', kind: 'library', id: 'movies', icon: 'film', name: 'Movies', level: 'edit', mounted: true },
    { root: 'photos', kind: 'shared', name: 'Photos', used_bytes: 0, limit_bytes: null, level: 'edit', mounted: true },
    { root: 'media', kind: 'space', name: 'Media', used_bytes: 0, limit_bytes: null, level: 'view', mounted: true },
  ],
  apps: [], connect: { domain: 'box.example.test', smb: '', windows: '', webdav: '', login: 'anna' },
  trash_days: 30, max_piece: 1 << 20,
};

const order = (html: string, needles: string[]) => {
  const at = needles.map(needle => html.indexOf(needle));
  assert.ok(at.every(index => index >= 0), `all of ${needles.join(', ')} are there`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `in the order ${needles.join(', ')}`);
};

test('an app\'s icon: its picture as it is, its own or a light tile for dark mode, else a plain mark', () => {
  const light = 'data:image/png;base64,iVBORw0KGgo=', dark = 'https://box.example.test/dark.png';
  const draw = (app: { icon?: string; icon_dark?: string }) => renderToStaticMarkup(h(AppIcon, { app, size: 24 }));
  assert.match(draw({ icon: light }), /<img class="app" /);
  assert.match(draw({ icon: light, icon_dark: 'tile' }), /<img class="app on-tile" /);
  assert.match(draw({ icon: light, icon_dark: dark }), /<img class="app for-light" [^>]*iVBOR[^>]*><img class="app for-dark" [^>]*dark\.png/);
  assert.match(draw({ icon: 'cloud' }), /<span class="app none"/);
  const css = readFileSync(join(ROOT, 'drive-web/src/style.css'), 'utf8');
  assert.match(css, /\.app\.for-dark, \.dark \.app\.for-light \{ display: none; \}/);
});

test('the header is Canvas\'s: Drive at the left to its Home, then Home, the drawer, the bell and the account menu', () => {
  const html = renderToStaticMarkup(h(AppHeader, {
    base: dashboard, siteName: "The Millers' Box", name: 'Anna Miller', avatarUrl: null, unread: 120, onUnread: () => {}, homeHref: '/files/home', onHome: () => {},
  }));
  // React hoists the icon's preload ahead of the header.
  assert.match(html, /^(<link rel="preload" as="image" href="\/icons\/drive.svg"\/>)?<header class="ye-top">/);
  assert.match(html, /<a class="ye-app-title" href="\/files\/home" title="Drive"><img src="\/icons\/drive.svg" alt="" width="24" height="24"\/><span>Drive<\/span><\/a>/);
  assert.match(html, /<div class="ye-top-c"><\/div><div class="ye-top-a">/);
  // Home names the box by its own name; the drawer has the dashboard's shortcut; the bell's badge stops at 99+.
  order(html, [`href="${dashboard}/" title="The Millers&#x27; Box"`, 'aria-keyshortcuts="Control+K Meta+K"', 'aria-label="Notifications"', 'aria-label="You"']);
  assert.match(html, /<span class="ye-badge">99\+<\/span>/);
  assert.match(html, /aria-haspopup="dialog" aria-expanded="false"/);
  // The initials stand in for the picture.
  assert.match(html, /<span class="ye-avatar"><span aria-hidden="true" class="ye-initials">AM<\/span><\/span>/);
  // No frame on the first paint: they load after it, and only where the header's buttons show.
  assert.doesNotMatch(html, /<iframe/);
  // No unread: no badge. No box name: Home says Home.
  const plain = renderToStaticMarkup(h(AppHeader, { base: dashboard, name: 'Anna', unread: 0, onUnread: () => {}, homeHref: '/files/home', onHome: () => {} }));
  assert.doesNotMatch(plain, /ye-badge/);
  assert.match(plain, /title="Home" aria-label="Home"/);
  assert.doesNotMatch(plain + html, /YouEye/);
});

test('the dashboard\'s frames: the same pages and sandbox as Canvas, the account menu with Drive\'s row', () => {
  assert.equal(FRAME_SANDBOX, 'allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation');
  assert.equal(PHONE_SHELL_MEDIA, '(max-width: 640px), (display-mode: standalone)');
  assert.equal(overlayFrameSrc(dashboard, 'drawer', 'dark'), `${dashboard}/embed/drawer?mode=dark`);
  assert.equal(overlayFrameSrc(dashboard, 'launcher', 'light'), `${dashboard}/embed/launcher?mode=light`);
  assert.equal(overlayFrameSrc(dashboard, 'notifications', 'light'), `${dashboard}/embed/notifications?mode=light`);
  assert.equal(accountFrameSrc(dashboard, 'panel', 'light'), `${dashboard}/embed/account?surface=panel&mode=light&app=drive`);
  assert.equal(accountFrameSrc(dashboard, 'sheet', 'dark'), `${dashboard}/embed/account?surface=sheet&mode=dark&app=drive`);
  assert.equal(sheetFrameSrc(dashboard, 'drawer', { mode: 'light', isAdmin: true }), `${dashboard}/embed/drawer?surface=sheet&mode=light&admin=true`);
  assert.equal(sheetFrameSrc(dashboard, 'launcher', { mode: 'light', isAdmin: true }), `${dashboard}/embed/launcher?surface=sheet&mode=light`);
  assert.equal(overlayFrameSrc('', 'drawer', 'light'), '');
  // The style sheet hides the header's buttons and shows the phone's shell on the same query the code uses.
  const css = readFileSync(join(ROOT, 'drive-web/src/style.css'), 'utf8');
  assert.match(css, /@media \(max-width: 640px\), \(display-mode: standalone\) \{\n  \.ye-top \{ grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /\.ye-top-c, \.ye-top-a \{ display: none !important; \}\n  \.ye-mobile-shell-only \{ display: flex; \}/);
  assert.match(css, /\.ye-top \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 640px\) minmax\(0, 1fr\);/);
});

test('a message counts only from the dashboard and from the frame it belongs to', () => {
  const from = (data: unknown, origin = dashboard) => ({ origin, data });
  assert.deepEqual(readAccountMessage(from({ type: 'youeye:account-sign-out' }), dashboard, true), { kind: 'sign-out' });
  assert.equal(readAccountMessage(from({ type: 'youeye:account-sign-out' }, drive), dashboard, true), null);
  assert.equal(readAccountMessage(from({ type: 'youeye:account-sign-out' }), dashboard, false), null);
  assert.deepEqual(readAccountMessage(from({ type: 'youeye:account-theme', mode: 'dark' }), dashboard, true), { kind: 'theme', mode: 'dark' });
  assert.equal(readAccountMessage(from({ type: 'youeye:account-theme', mode: 'pink' }), dashboard, true), null);
  assert.deepEqual(readAccountMessage(from({ type: 'youeye:resize', height: 410.2 }), dashboard, true), { kind: 'resize', height: 411 });
  assert.deepEqual(readOverlayMessage(from({ type: 'youeye:notifications', unread_count: 4.7 }), dashboard, true), { kind: 'unread', count: 4 });
  assert.deepEqual(readOverlayMessage(from({ type: 'youeye:overlay-command', command: 'open-launcher' }), dashboard, true), { kind: 'open-launcher' });
  assert.equal(readOverlayMessage(from({ type: 'youeye:close' }), dashboard, false), null);
  // The app list's sheet: only while it is open (the header's drawer sends the same messages).
  assert.deepEqual(readSheetMessage(from({ type: 'youeye:close' }), dashboard, true, true), { kind: 'close' });
  assert.equal(readSheetMessage(from({ type: 'youeye:close' }), dashboard, true, false), null);
  // Ctrl+K, or Cmd+K on a Mac.
  const key = { key: 'k', altKey: false, shiftKey: false, metaKey: false, ctrlKey: true };
  assert.equal(isDrawerSearchShortcut(key, 'Linux x86_64'), true);
  assert.equal(isDrawerSearchShortcut(key, 'MacIntel'), false);
  assert.equal(isDrawerSearchShortcut({ ...key, ctrlKey: false, metaKey: true }, 'MacIntel'), true);
});

test('the phone bar: Home · Shared with me · Library · Upload · Recent · Apps, Upload the main action, then your picture', () => {
  const route: Route = { view: 'recent' };
  const places = phonePlaces(me, route, () => {}, () => {});
  assert.deepEqual(places.map(place => place.key), ['home', 'with-me', 'library', 'upload', 'recent', 'apps']);
  assert.deepEqual(places.filter(place => place.primary).map(place => place.key), ['upload']);
  const html = renderToStaticMarkup(h(PhoneBar, { places, base: dashboard, name: 'Anna Miller', isAdmin: true, unread: 2 }));
  assert.match(html, /^<nav aria-label="Main" class="ye-mobile-shell-only ye-shell ye-bar">/);
  order(html, ['aria-label="Home"', 'aria-label="Shared with me"', 'aria-label="Library"', 'aria-label="Upload"', 'aria-label="Recent"', 'aria-label="Apps"', 'aria-label="You, 2 unread notifications"']);
  assert.match(html, /href="\/recent" class="ye-slot" aria-label="Recent" title="Recent" aria-current="page"><span class="ye-pill on">/);
  assert.match(html, /<button type="button" class="ye-slot" aria-label="Upload" title="Upload"><span class="ye-pill primary">/);
  assert.match(html, /<span aria-hidden="true" class="ye-dot"><\/span>/);
  // In a Library folder (and in a whole space an admin opened from its page), Library is the current place.
  const inPhotos = phonePlaces(me, { view: 'files', path: '/photos/2026' }, () => {}, () => {});
  assert.deepEqual(inPhotos.filter(place => place.active).map(place => place.key), ['library']);
  assert.equal(inPhotos[2].href, '/library');
  for (const path of ['/movies', '/media/Movies']) {
    const inIt = phonePlaces(me, { view: 'files', path }, () => {}, () => {});
    assert.deepEqual(inIt.filter(place => place.active).map(place => place.key), ['library'], path);
  }
  // Starred is a switch in Recent: the same button, lit on both.
  assert.deepEqual(phonePlaces(me, { view: 'starred' }, () => {}, () => {}).filter(place => place.active).map(place => place.key), ['recent']);
  // Shared with me: its own address and picture, and the current place in anything shared too.
  assert.match(html, /href="\/shared-with-me" class="ye-slot" aria-label="Shared with me"[^>]*><span class="ye-pill"><svg[^>]*lucide-(hand-helping|helping-hand)/);
  assert.match(html, /href="\/library" class="ye-slot"[^>]*><span class="ye-pill"><svg[^>]*lucide-users/);
  for (const inIt of [{ view: 'with-me' }, { view: 'with-me', tab: 'by-me' }, { view: 'files', path: '/with-me/s1/Garden' }] as Route[]) {
    assert.deepEqual(phonePlaces(me, inIt, () => {}, () => {}).filter(place => place.active).map(place => place.key), ['with-me']);
  }
  // In an app's own folder (the apps folder), Apps is.
  const inApp = phonePlaces({ ...me, apps_root: 'apps' }, { view: 'files', path: '/apps/Nextcloud/Notes' }, () => {}, () => {});
  assert.deepEqual(inApp.filter(place => place.active).map(place => place.key), ['apps']);
});

test('seven slots fit the phone bar: no gap, and a pill never wider than its slot', () => {
  const css = readFileSync(join(ROOT, 'drive-web/src/style.css'), 'utf8');
  assert.match(css, /\n\.ye-bar \{ gap: 0; \}\n\.ye-bar \.ye-slot \{ min-width: 0; \}\n\.ye-bar \.ye-pill \{ width: min\(100%, 56px\); \}/);
  // A dialog is above the bar, which would cover its buttons at the bottom of a phone's screen.
  const above = (selector: string) => Number(css.match(new RegExp(`\\n\\${selector} \\{[^}]*z-index: (\\d+)`))![1]);
  assert.ok(above('.layer') > above('.ye-bar') && above('.layer') > above('.ye-top'));
});

test('the sidebar: Home, Shared with me, Recent, Starred, Apps, the Library with its folders under it, then Trash; Connect at its foot', () => {
  const html = renderToStaticMarkup(h(Sidebar, { me, route: { view: 'library' }, go: () => {}, onOrder: () => {}, onConnect: () => {} }));
  order(html, ['href="/files/home"', 'href="/shared-with-me"', 'href="/recent"', 'href="/starred"', 'href="/apps"', 'href="/library"', 'href="/files/movies"', 'href="/files/photos"', 'href="/trash"', 'class="dside-foot"', 'Connect your computer']);
  assert.match(html, /<a class="nav on" href="\/library" title="Library" aria-current="page">/);
  // Each folder with its own picture, by its name; one with none is a folder.
  assert.match(html, /<a class="nav in" href="\/files\/movies" title="Movies"><svg[^>]*lucide-film.*?<\/svg><span>Movies<\/span><\/a>/);
  assert.match(html, /<a class="nav in" href="\/files\/photos" title="Photos"><svg[^>]*lucide-folder.*?<\/svg><span>Photos<\/span><\/a>/);
  // A whole space is on the Library's page alone.
  assert.doesNotMatch(html, /\/files\/media|\/files\/with-me|Household|dtitle/);
  const starred = renderToStaticMarkup(h(Sidebar, { me, route: { view: 'starred' }, go: () => {}, onOrder: () => {}, onConnect: () => {} }));
  assert.match(starred, /<a class="nav on" href="\/starred" title="Starred" aria-current="page"><svg[^>]*lucide-star.*?<\/svg><span>Starred<\/span><\/a>/);
  assert.equal(starred.match(/aria-current="page"/g)?.length, 1);
  const inMovies = renderToStaticMarkup(h(Sidebar, { me, route: { view: 'files', path: '/movies/2026' }, go: () => {}, onOrder: () => {}, onConnect: () => {} }));
  assert.match(inMovies, /<a class="nav in on" href="\/files\/movies" title="Movies" aria-current="true">/);
  assert.equal(inMovies.match(/aria-current=/g)?.length, 1);
  const inGarden = renderToStaticMarkup(h(Sidebar, { me, route: { view: 'files', path: '/with-me/s1/Garden' }, go: () => {}, onOrder: () => {}, onConnect: () => {} }));
  assert.match(inGarden, /<a class="nav on" href="\/shared-with-me" title="Shared with me" aria-current="page">/);
  assert.equal(inGarden.match(/aria-current="page"/g)?.length, 1);
  // An app's own folder marks Apps, not the Library.
  const inApp = renderToStaticMarkup(h(Sidebar, {
    me: { ...me, apps_root: 'apps' }, route: { view: 'files', path: '/apps/Nextcloud' }, go: () => {}, onOrder: () => {}, onConnect: () => {},
  }));
  assert.match(inApp, /<a class="nav on" href="\/apps" title="Apps" aria-current="true">/);
  assert.equal(inApp.match(/aria-current=/g)?.length, 1);
});

test('the title and the look: the box\'s own name, the person\'s theme', () => {
  assert.equal(pageTitle("The Millers' Box"), "Drive – The Millers' Box");
  assert.equal(pageTitle(undefined), 'Drive');
  assert.equal(pageTitle(''), 'Drive');
  assert.equal(themeClassFor('system', true), 'dark');
  assert.equal(themeClassFor('light', true), 'light');
  assert.deepEqual(coloursFor('dark', { light: { '--primary': '#111' }, dark: { '--primary': '#eee' } }), { '--primary': '#eee' });
  assert.deepEqual(coloursFor('dark', { light: { '--primary': '#111' } }), { '--primary': '#111' });
  assert.deepEqual(coloursFor('light', {}), {});
});

test('Drive\'s words: the Library, never Household or shared folders for it, and the box is never called YouEye', () => {
  const old: Record<string, RegExp> = {
    en: /^Shared$|shared folder|household/i, ru: /^Общие$|общ(ие|ей|ую) папк|семь/i, es: /^Compartido$|carpetas? compartidas?|hogar/i,
    de: /^Geteilt$|geteilte[nr]? Ordner|haushalt/i, fr: /^Partagés$|dossiers? partagés?|foyer/i,
  };
  const words = (node: unknown): string[] => typeof node === 'string' ? [node] : Object.values(node as object).flatMap(words);
  for (const [language, pattern] of Object.entries(old)) {
    const messages = JSON.parse(readFileSync(join(ROOT, 'drive-web', 'messages', `${language}.json`), 'utf8'));
    for (const text of words(messages)) {
      assert.doesNotMatch(text, pattern, `${language}: "${text}"`);
      assert.doesNotMatch(text.replace(/YouEye ID/g, ''), /YouEye/, `${language}: "${text}"`);
    }
    assert.ok(messages.library && messages.recent, `${language}: Library and Recent`);
  }
  // Drive's own menu and its way "back to YouEye" are gone.
  const sources = ['app.tsx', 'side.tsx', 'header.tsx', 'phone.tsx', 'views.tsx'].map(file => readFileSync(join(ROOT, 'drive-web/src', file), 'utf8')).join('\n');
  assert.doesNotMatch(sources, /backToYouEye|'YouEye'|settingsDrive/);
});
