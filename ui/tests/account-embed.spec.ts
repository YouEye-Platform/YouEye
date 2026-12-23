// Run: node --import tsx --test tests/account-embed.spec.ts
// The account menu the native apps and Canvas show through the dashboard (/embed/account): who may host it, the
// messages both ways, where the panel stands, which app gets its settings row, and the page as it renders.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { ThemeProvider } from "next-themes";
import {
  accountAppFor,
  accountMessages,
  driveAccountApp,
  accountPanelMaxHeight,
  accountPanelPosition,
  isAccountHostOrigin,
  postAccountMessage,
  readAccountHostMessage,
  resolveAccountHostOrigin,
} from "../src/lib/account-embed";
import { AccountEmbed, type AccountEmbedProps } from "../src/components/layout/account-embed";
import { accountFrameAncestors } from "../src/proxy";
import english from "../messages/en.json";
import russian from "../messages/ru.json";

const root = path.join(import.meta.dirname, "..");
const dashboard = "https://box.example.test";
const notes = "https://notes.box.example.test";

test("the menu's hosts: the dashboard and the apps on its own subdomains, nothing else", () => {
  assert.equal(isAccountHostOrigin(dashboard, dashboard), true);
  assert.equal(isAccountHostOrigin(notes, dashboard), true);
  for (const origin of [
    "https://evil.example",
    "https://box.example.test.evil.example",
    "https://notesbox.example.test",
    "https://a.notes.box.example.test",
    "http://notes.box.example.test",
    "https://notes.box.example.test:8443",
    "null",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isAccountHostOrigin(origin, dashboard), false, String(origin));
  }
});

test("the host is the named app's own address, else the frame's parent when it may host the menu", () => {
  assert.equal(resolveAccountHostOrigin({ appOrigin: notes, dashboardOrigin: dashboard, ancestorOrigin: "https://wiki.box.example.test" }), notes);
  assert.equal(resolveAccountHostOrigin({ appOrigin: "https://evil.example", dashboardOrigin: dashboard }), null);
  assert.equal(resolveAccountHostOrigin({ ancestorOrigin: notes, dashboardOrigin: dashboard }), notes);
  assert.equal(resolveAccountHostOrigin({ referrer: `${notes}/notes/42?x=1`, dashboardOrigin: dashboard }), notes);
  assert.equal(resolveAccountHostOrigin({ ancestorOrigin: "https://evil.example", referrer: "https://evil.example/", dashboardOrigin: dashboard }), null);
  assert.equal(resolveAccountHostOrigin({ dashboardOrigin: dashboard }), null);

  // A box on another port or over plain http: the app's host with the parent's real scheme and port, never another app.
  const portDashboard = "http://box.example.test:8080";
  assert.equal(
    resolveAccountHostOrigin({ appOrigin: notes, dashboardOrigin: portDashboard, ancestorOrigin: "http://notes.box.example.test:8080" }),
    "http://notes.box.example.test:8080",
  );
  assert.equal(
    resolveAccountHostOrigin({ appOrigin: notes, dashboardOrigin: portDashboard, referrer: "http://notes.box.example.test:8080/x" }),
    "http://notes.box.example.test:8080",
  );
  assert.equal(
    resolveAccountHostOrigin({ appOrigin: notes, dashboardOrigin: portDashboard, ancestorOrigin: "http://wiki.box.example.test:8080" }),
    null,
    "another app's page is not the named app",
  );
  assert.equal(
    resolveAccountHostOrigin({ appOrigin: notes, dashboardOrigin: dashboard, ancestorOrigin: "http://notes.box.example.test" }),
    notes,
    "a parent on another scheme than the dashboard's is not a host; the registered address stays",
  );
  assert.equal(resolveAccountHostOrigin({ appOrigin: "not a url", dashboardOrigin: dashboard, ancestorOrigin: notes }), null);
});

test("a host message from another origin, of another kind or malformed is ignored", () => {
  const anchor = { type: "youeye:account-anchor", rect: { top: 8, right: 1420, bottom: 44, left: 1384 } };
  assert.deepEqual(readAccountHostMessage({ origin: notes, data: anchor }, notes), { kind: "anchor", rect: anchor.rect });
  assert.equal(readAccountHostMessage({ origin: "https://evil.example", data: anchor }, notes), null);
  assert.equal(readAccountHostMessage({ origin: "https://wiki.box.example.test", data: anchor }, notes), null);
  assert.equal(readAccountHostMessage({ origin: notes, data: anchor }, null), null, "no host, nothing heard");
  assert.equal(readAccountHostMessage({ origin: notes, data: { type: "youeye:account-anchor", rect: { top: "8" } } }, notes), null);
  assert.equal(readAccountHostMessage({ origin: notes, data: { type: "youeye:account-anchor", rect: { top: NaN, right: 1, bottom: 1, left: 1 } } }, notes), null);
  assert.equal(readAccountHostMessage({ origin: notes, data: null }, notes), null);
  assert.equal(readAccountHostMessage({ origin: notes, data: "youeye:account-anchor" }, notes), null);
  assert.deepEqual(
    readAccountHostMessage({ origin: notes, data: { type: "youeye:overlay-visibility", kind: "account", open: true } }, notes),
    { kind: "visibility", open: true },
  );
  assert.deepEqual(
    readAccountHostMessage({ origin: notes, data: { type: "youeye:overlay-visibility", kind: "account", open: "yes" } }, notes),
    { kind: "visibility", open: false },
  );
  assert.equal(readAccountHostMessage({ origin: notes, data: { type: "youeye:overlay-visibility", kind: "drawer", open: true } }, notes), null);
});

test("each action posts its message, only to the host's origin", () => {
  const sent: { message: unknown; origin: string }[] = [];
  const parent = { postMessage: (message: unknown, origin: string) => sent.push({ message, origin }) };
  const actions = [
    accountMessages.ready(),
    accountMessages.close(),
    accountMessages.theme("dark"),
    accountMessages.signOut(),
    accountMessages.openApps(),
    accountMessages.resize(612.4),
    accountMessages.unread(3),
  ];
  for (const message of actions) assert.equal(postAccountMessage(parent, notes, message), true);
  assert.deepEqual(sent.map((entry) => entry.message), [
    { type: "youeye:account-ready" },
    { type: "youeye:account-close" },
    { type: "youeye:account-theme", mode: "dark" },
    { type: "youeye:account-sign-out" },
    { type: "youeye:account-open-apps" },
    { type: "youeye:resize", height: 613 },
    { type: "youeye:notifications", unread_count: 3 },
  ]);
  assert.ok(sent.every((entry) => entry.origin === notes), "never to *");
  assert.equal(postAccountMessage(parent, null, accountMessages.close()), false);
  assert.equal(postAccountMessage(null, notes, accountMessages.close()), false);
  assert.equal(sent.length, actions.length);
});

test("the panel stands under the trigger, its right edge on the trigger's, inside the window", () => {
  assert.deepEqual(accountPanelPosition({ top: 8, right: 1420, bottom: 44, left: 1384 }, 1440, 14), { top: 58, right: 20 });
  assert.deepEqual(accountPanelPosition({ top: 8, right: 1438, bottom: 44, left: 1402 }, 1440, 14), { top: 58, right: 12 });
  assert.deepEqual(accountPanelPosition(null, 1440, 14), { top: 60, right: 12 });
});

test("only one of the person's native apps gets its settings row", () => {
  const apps = [
    { id: "notes", name: "Notes", customName: null, subdomain: "notes", manifest: { integration: "native" } },
    { id: "wiki", name: "Wiki", customName: "Family wiki", subdomain: "wiki", manifest: { integration: "native" } },
    { id: "immich", name: "Immich", customName: null, subdomain: "photos", manifest: {} },
  ];
  assert.deepEqual(accountAppFor("notes", apps), { id: "notes", name: "Notes", subdomain: "notes", settingsHref: "/settings/apps/notes?tab=app-settings" });
  assert.equal(accountAppFor("ye-notes", apps)?.id, "notes");
  assert.equal(accountAppFor("wiki", apps)?.name, "Family wiki");
  assert.equal(accountAppFor("immich", apps), null, "a Market app has no YouEye settings tab");
  assert.equal(accountAppFor("made-up", apps), null);
  assert.equal(accountAppFor("", apps), null);
  assert.equal(accountAppFor(undefined, apps), null);
});

const person = { name: "Anna Smith", email: "anna@example.test", avatarUrl: null, isAdmin: true };

function render(props: Partial<AccountEmbedProps>, locale = "en") {
  const element = h(AccountEmbed, {
    surface: "panel",
    mode: "light",
    user: person,
    themeMode: "dark",
    appSettings: null,
    appOrigin: null,
    ...props,
  });
  return renderToStaticMarkup(
    h(NextIntlClientProvider, {
      locale,
      messages: locale === "ru" ? russian : english,
      timeZone: "UTC",
      children: h(ThemeProvider, { attribute: "class", children: element }),
    }),
  );
}

test("the panel: the shared rows in order, the app's settings row, links in the top window", () => {
  const html = render({ appSettings: { name: "Notes", href: "/settings/apps/notes?tab=app-settings" }, appOrigin: notes });
  assert.match(html, /data-account-embed="panel"/);
  assert.match(html, /role="dialog"/);
  assert.match(html, /anna@example\.test/);
  assert.match(html, /Hi, Anna/);
  const order = [...html.matchAll(/data-account-item="([a-z-]+)"/g)].map((match) => match[1]);
  assert.match(html, /href="\/\?walkthrough=1" target="_top"/);
  assert.deepEqual(order, ["timeline", "settings", "app-settings", "walkthrough", "appearance", "sign-out"]);
  assert.match(html, /href="\/settings\/apps\/notes\?tab=app-settings" target="_top"/);
  assert.match(html, /Notes settings/);
  assert.match(html, /href="\/timeline" target="_top"/);
  assert.match(html, /role="radio" aria-checked="true"[^>]*data-mode="dark"/);
  // A click outside closes it: the transparent cover under the panel.
  assert.match(html, /aria-hidden="true" class="absolute inset-0 block h-full w-full cursor-default bg-transparent"/);
  // Tab stays inside the open panel (it is a modal dialog).
  const component = readFileSync(path.join(root, "src/components/layout/account-embed.tsx"), "utf8");
  assert.match(component, /onKeyDown=\{keepFocusIn\}/);
  assert.match(component, /event\.shiftKey && \(now === first \|\| now === event\.currentTarget\)\) \{\s*event\.preventDefault\(\);\s*last\.focus\(\);/);
  assert.match(component, /!event\.shiftKey && now === last\) \{\s*event\.preventDefault\(\);\s*first\.focus\(\);/);
});

test("an app that is not a registered native app gets no settings row", () => {
  const html = render({ appSettings: null });
  const order = [...html.matchAll(/data-account-item="([a-z-]+)"/g)].map((match) => match[1]);
  assert.match(html, /href="\/\?walkthrough=1" target="_top"/);
  assert.deepEqual(order, ["timeline", "settings", "walkthrough", "appearance", "sign-out"]);
  assert.doesNotMatch(html, /settings\/apps\//);
});

test("the sheet: places, the dashboard's own notifications, appearance and sign out, in Russian too", () => {
  const html = render({ surface: "sheet", appSettings: { name: "Notes", href: "/settings/apps/notes?tab=app-settings" } }, "ru");
  assert.match(html, /data-account-embed="sheet"/);
  const order = [...html.matchAll(/data-account-item="([a-z-]+)"/g)].map((match) => match[1]);
  assert.match(html, /href="\/\?walkthrough=1" target="_top"/);
  assert.deepEqual(order, ["home", "apps", "timeline", "settings", "app-settings", "walkthrough", "appearance", "sign-out"]);
  assert.match(html, /Здравствуйте, Anna/);
  assert.match(html, /Настройки Notes/);
  assert.match(html, /id="account-sheet-notifications"/);
  // The list is the dashboard's own, inside this page: no frame in a frame.
  assert.doesNotMatch(html, /<iframe/);
  assert.match(html, /href="\/" target="_top"/);
});

test("the page: signed out answers with the sign-in page; the app row and the host only for a native app", () => {
  const page = readFileSync(path.join(root, "src/app/embed/account/page.tsx"), "utf8");
  assert.match(page, /redirect\(isSSOConfigured\(\) \? `\/api\/auth\/sso\?redirect=\$\{encodeURIComponent\(back\)\}` : "\/login"\);/);
  assert.match(page, /const back = `\/embed\/account\?\$\{new URLSearchParams\(/);
  assert.match(page, /const app = drive \? null : accountAppFor\(params\.app, apps\);/);
  assert.match(page, /const appOrigin = drive \? drive\.appOrigin : app \? publicAppOrigin\(app\.subdomain, publicBaseDomain\(requestHeaders\.get\("host"\), false\)\) : null;/);
  // Drive's pages: their origin only when Drive is this person's (the keeper's list), the row for an admin.
  assert.match(page, /driveAccountApp\(params\.app, driveUrlFor\(await getDrivePages\(\)\.catch\(\(\) => null\), user\?\.identityId\), session\.isAdmin\)/);
  assert.match(page, /export const dynamic = "force-dynamic";/);
  // The sign-in guard in front of every page also covers this one: /embed is no public route.
  const middleware = readFileSync(path.join(root, "src/proxy.ts"), "utf8");
  const publicRoutes = middleware.match(/const PUBLIC_ROUTES = \[([\s\S]*?)\];/)?.[1] ?? "";
  assert.ok(publicRoutes.length > 0, "the public routes are listed");
  assert.doesNotMatch(publicRoutes, /"\/embed/);
});

test("only the dashboard and its subdomains may frame the menu", () => {
  assert.equal(accountFrameAncestors("box.example.test"), "frame-ancestors 'self' box.example.test:* *.box.example.test:*");
  assert.equal(accountFrameAncestors("Box.Example.Test:8443"), "frame-ancestors 'self' box.example.test:* *.box.example.test:*");
  assert.equal(accountFrameAncestors("box.example.test.:443"), "frame-ancestors 'self' box.example.test:* *.box.example.test:*");
  for (const bad of [null, "", "evil.example; script-src *", "a b", "[::1]:3000", "localhost:3000", "192.168.1.5", "box..test"]) {
    assert.equal(accountFrameAncestors(bad), "frame-ancestors 'self'", String(bad));
  }
  const middleware = readFileSync(path.join(root, "src/proxy.ts"), "utf8");
  assert.match(middleware, /pathname === "\/embed\/account"/);
  assert.match(middleware, /accountFrameAncestors\(request\.headers\.get\("host"\)\)/);
});

test("the notification list in a sheet tells its host its height, on its own origin only", () => {
  const src = readFileSync(path.join(root, "src/app/embed/notifications/page.tsx"), "utf8");
  assert.match(src, /type: "youeye:resize"/);
  assert.match(src, /window\.location\.origin\)/);
  assert.match(src, /new ResizeObserver\(send\)/);
});

test("a notification's link in the menu's sheet opens in the whole window", () => {
  const list = readFileSync(path.join(root, "src/components/notifications/notifications-list.tsx"), "utf8");
  assert.match(list, /const go = [\s\S]{0,400}\(window\.top \?\? window\)\.location\.href = url;/);
});

test("a short window: the panel ends 12 px above the window's bottom and scrolls inside itself", () => {
  assert.equal(accountPanelMaxHeight(60), "calc(100dvh - 72px)");
  assert.equal(accountPanelMaxHeight(59.6), "calc(100dvh - 72px)");
  const embed = readFileSync(path.join(root, "src/components/layout/account-embed.tsx"), "utf8");
  assert.match(embed, /maxHeight: accountPanelMaxHeight\(position\.top\)/);
  assert.match(embed, /const PANEL_CLASS = ACCOUNT_PANEL_CLASS\.replace\("overflow-hidden", "overflow-x-hidden overflow-y-auto"\);/);
  // The dashboard's own popover: Radix's room below the picture, less the same margin.
  const menu = readFileSync(path.join(root, "src/components/layout/user-menu.tsx"), "utf8");
  assert.match(menu, /collisionPadding=\{\{ bottom: 12 \}\}/);
  assert.match(menu, /max-h-\[var\(--radix-popover-content-available-height\)\]/);
  assert.match(menu, /\$\{POPOVER_PANEL_CLASS\}/);
  assert.match(menu, /const POPOVER_PANEL_CLASS = ACCOUNT_PANEL_CLASS\.replace\("overflow-hidden", "overflow-x-hidden overflow-y-auto"\);/);
});

test("Drive's pages: Drive settings for an admin, the menu talks to Drive's origin, nothing when Drive is not theirs", () => {
  const drive = "https://drive.box.example.test";
  assert.deepEqual(driveAccountApp("drive", drive, true), { appSettings: { name: "Drive", href: "/settings/drive" }, appOrigin: drive });
  // Someone who is not an admin: no settings row, but the menu still answers Drive's pages.
  assert.deepEqual(driveAccountApp("drive", drive, false), { appSettings: null, appOrigin: drive });
  // Drive not set up, or not this person's: nothing (the menu then talks only to the frame's parent as reported).
  assert.equal(driveAccountApp("drive", null, true), null);
  assert.equal(driveAccountApp("notes", drive, true), null);
  assert.equal(driveAccountApp(undefined, drive, true), null);
  // Drive's origin is a direct subdomain of the dashboard, so the menu takes it as its host.
  assert.equal(resolveAccountHostOrigin({ appOrigin: drive, ancestorOrigin: drive, dashboardOrigin: dashboard }), drive);
  assert.equal(resolveAccountHostOrigin({ appOrigin: drive, ancestorOrigin: notes, dashboardOrigin: dashboard }), drive);
});
