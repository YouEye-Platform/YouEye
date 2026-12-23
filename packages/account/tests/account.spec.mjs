import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { h, loadAccount, packageRoot, render } from "./helpers.mjs";

const account = loadAccount();
const keys = (items) => items.map((item) => item.key);
const anna = { name: "Anna Lee", email: "anna@example.test", isAdmin: true, avatarUrl: null };

test("the panel holds Timeline, Settings, Appearance and Sign out, in that order", () => {
  assert.deepEqual(keys(account.accountItems()), ["timeline", "settings", "walkthrough", "appearance", "sign-out"]);
  const items = account.accountItems({ baseUrl: "https://box.example.test/" });
  assert.equal(items.find((item) => item.key === "timeline").href, "https://box.example.test/timeline");
  assert.equal(items.find((item) => item.key === "settings").href, "https://box.example.test/settings");
});

test("a sign-in without a dashboard person gets only Settings (its System page) and Sign out", () => {
  for (const surface of ["panel", "sheet"]) {
    const items = account.accountItems({ hasUserContext: false, surface, apps: true, notifications: true, editHome: true });
    assert.deepEqual(keys(items), ["settings", "sign-out"]);
    assert.equal(items[0].href, "/settings/system");
  }
});

test("an app adds its own settings row after Settings", () => {
  const items = account.accountItems({ appSettings: { name: "Notes", href: "https://box.example.test/settings/apps/notes?tab=app-settings" } });
  assert.deepEqual(keys(items), ["timeline", "settings", "app-settings", "walkthrough", "appearance", "sign-out"]);
  assert.equal(items[2].appName, "Notes");
  // Without a name or address there is no row.
  assert.deepEqual(keys(account.accountItems({ appSettings: { name: "", href: "/x" } })), ["timeline", "settings", "walkthrough", "appearance", "sign-out"]);
});

test("the sheet adds Home, Apps, notifications and Edit home where the host has them", () => {
  assert.deepEqual(
    keys(account.accountItems({ surface: "sheet", apps: true, notifications: true, editHome: true, appSettings: { name: "Wiki", href: "/w" } })),
    ["home", "apps", "timeline", "settings", "app-settings", "walkthrough", "notifications", "edit-home", "appearance", "sign-out"],
  );
  assert.deepEqual(keys(account.accountItems({ surface: "sheet" })), ["home", "timeline", "settings", "walkthrough", "appearance", "sign-out"]);
  assert.equal(account.accountItems({ surface: "sheet" })[0].href, "/");
});

test("Light, Dark and Auto mark the saved mode; no saved mode is Auto", () => {
  const checked = (mode) => account.themeChoices(mode).filter((choice) => choice.checked).map((choice) => choice.mode);
  assert.deepEqual(account.themeChoices("dark").map((choice) => choice.mode), ["light", "dark", "system"]);
  assert.deepEqual(checked("light"), ["light"]);
  assert.deepEqual(checked("dark"), ["dark"]);
  assert.deepEqual(checked("system"), ["system"]);
  assert.deepEqual(checked(undefined), ["system"]);
  assert.deepEqual(checked("sepia"), ["system"]);

  const html = render(account, h(account.AccountPanel, { user: anna, items: account.accountItems(), themeMode: "dark" }));
  assert.match(html, /role="radio" aria-checked="true" data-mode="dark"[^>]*>Dark</);
  assert.match(html, /aria-checked="false" data-mode="system"[^>]*>Auto</);
});

test("every message key is in all five catalogs, with the same arguments", () => {
  const en = account.accountCatalogs.en;
  const args = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  for (const locale of account.accountLocales) {
    const catalog = JSON.parse(readFileSync(join(packageRoot, "messages", `${locale}.json`), "utf8"));
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(en).sort(), `${locale} has the same keys`);
    for (const [key, text] of Object.entries(catalog)) {
      assert.ok(text.trim(), `${locale}.${key} is not empty`);
      assert.equal(args(text), args(en[key]), `${locale}.${key} has the same arguments`);
    }
  }
  assert.equal(account.normalizeAccountLocale("de-AT"), "de");
  assert.equal(account.normalizeAccountLocale("ja"), "en");
});

test("the panel is the home's: email, the 76 px picture, Hi, the rows and Sign out; no account page link", () => {
  const html = render(account, h(account.AccountPanel, {
    user: anna,
    items: account.accountItems({ appSettings: { name: "Notes", href: "/settings/apps/notes?tab=app-settings" } }),
    themeMode: "system",
    linkTarget: "_top",
  }));
  assert.match(html, /anna@example\.test/);
  assert.match(html, /size-\[76px\]/);
  // The initials on the warm colour alone: a muted ground beside it would win or lose by the stylesheet's order.
  assert.match(html, /rounded-full bg-\[#f9ece6\]/);
  assert.doesNotMatch(html, /bg-muted bg-\[#f9ece6\]/);
  assert.match(html, />Hi, Anna</);
  assert.match(html, /aria-label="Administrator"/);
  const order = [...html.matchAll(/data-account-item="([\w-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["timeline", "settings", "app-settings", "walkthrough", "appearance", "sign-out"]);
  assert.match(html, /href="\/settings\/apps\/notes\?tab=app-settings" target="_top"/);
  assert.match(html, />Notes settings</);
  assert.doesNotMatch(html, /Manage your account/);
  assert.doesNotMatch(html, /About this server/);
  // The segmented Light/Dark/Auto control, not a cycle button.
  assert.equal([...html.matchAll(/role="radio"/g)].length, 3);
  // The panel's box: wide, inside a narrow window, glass.
  assert.match(account.ACCOUNT_PANEL_CLASS, /w-\[min\(340px,calc\(100vw-24px\)\)\]/);
  assert.match(account.ACCOUNT_PANEL_CLASS, /rounded-2xl/);
  assert.match(account.ACCOUNT_PANEL_CLASS, /bg-popover\/85/);
  assert.match(account.ACCOUNT_PANEL_CLASS, /backdrop-blur-xl/);
  assert.match(account.ACCOUNT_PANEL_CLASS, /shadow-xl/);
  assert.equal(account.ACCOUNT_PANEL_OFFSET, 14);
});

test("the short panel for a system sign-in", () => {
  const html = render(account, h(account.AccountPanel, { user: { name: "root", email: "root" }, items: account.accountItems({ hasUserContext: false }) }));
  const order = [...html.matchAll(/data-account-item="([\w-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["settings", "sign-out"]);
  assert.match(html, /href="\/settings\/system"/);
  assert.doesNotMatch(html, /role="radio"/);
  assert.doesNotMatch(html, /Administrator/);
});

test("the sheet draws its places, the notifications slot and Edit home in order", () => {
  const html = render(account, h(account.AccountSheet, {
    user: anna,
    items: account.accountItems({ surface: "sheet", apps: true, notifications: true, editHome: true }),
    notifications: h("div", { id: "the-list" }, "list"),
  }), "ru");
  const order = [...html.matchAll(/data-account-item="([\w-]+)"|id="the-list"/g)].map((m) => m[1] ?? "list");
  assert.deepEqual(order, ["home", "apps", "timeline", "settings", "walkthrough", "list", "edit-home", "appearance", "sign-out"]);
  assert.match(html, />Здравствуйте, Anna</);
  assert.match(html, />Выйти</);
  // The list sits straight on the sheet under its heading, never inside a bordered box.
  assert.match(html, /<\/h3><div id="the-list">/);
});

test("the trigger: 36 px, a 28 px picture or initials, You, a dialog it opens, a focus ring", () => {
  const html = render(account, h(account.AccountTrigger, { name: "Anna Lee", open: true }));
  assert.match(html, /aria-label="You"/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /data-state="open"/);
  assert.match(html, /h-9 w-9/);
  assert.match(html, /size-7/);
  assert.match(html, /focus-visible:ring-2/);
  assert.match(html, />AL</);
  const picture = render(account, h(account.AccountTrigger, { name: "Anna", avatarUrl: "/a.png" }));
  assert.match(picture, /<img src="\/a\.png"/);
  assert.doesNotMatch(picture, /aria-expanded/);
});
