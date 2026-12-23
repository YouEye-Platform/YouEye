// Run: node --import tsx --test tests/account-menu.spec.ts
// The account menu at the top right of Settings and the Market is the shared one of @youeye/account,
// the dashboard's; a sign-in without a dashboard person gets only Settings (its System page) and Sign out.
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import Module from "node:module";

(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }) => void> })._extensions[".css"] = (m) => { m.exports = {}; };
const menu = import("../src/components/control-surface/account-menu");
const header = import("../src/components/control-surface/control-header");

async function panel(hasUserContext: boolean, locale = "en") {
  const { ControlAccountPanel } = await menu;
  return renderToStaticMarkup(createElement(ControlAccountPanel, {
    user: { name: "Test User", email: "tester@example.test", avatarUrl: null, isAdmin: true },
    hasUserContext,
    uiBaseUrl: hasUserContext ? "https://box.example.test" : "",
    themeMode: "dark",
    locale,
    onThemeChange: () => {},
    onSignOut: () => {},
  }));
}

const rows = (html: string) => [...html.matchAll(/data-account-item="([\w-]+)"/g)].map((m) => m[1]);

test("a dashboard user's menu: Timeline, Settings, Show me around, Appearance, Sign out, in that order", async () => {
  const html = await panel(true);
  assert.deepEqual(rows(html), ["timeline", "settings", "walkthrough", "appearance", "sign-out"]);
  assert.match(html, /href="https:\/\/box\.example\.test\/timeline"/);
  assert.match(html, /href="https:\/\/box\.example\.test\/settings"/);
  assert.ok(html.includes('href="https://box.example.test/?walkthrough=1"'));
  assert.match(html, />Hi, Test</);
  assert.match(html, /tester@example\.test/);
  assert.match(html, /role="radio" aria-checked="true" data-mode="dark"/);
});

test("a sign-in without a dashboard person: Settings (the System page) and Sign out only", async () => {
  const html = await panel(false);
  assert.deepEqual(rows(html), ["settings", "sign-out"]);
  assert.match(html, /href="\/settings\/system"/);
  assert.doesNotMatch(html, /role="radio"/);
});

test("the menu speaks the person's language", async () => {
  const html = await panel(true, "de");
  assert.match(html, />Zeitleiste</);
  assert.match(html, />Darstellung</);
  assert.match(html, />Abmelden</);
});

test("the header's picture is the shared trigger, opening a dialog", async () => {
  const { ControlHeader } = await header;
  const messages = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"));
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, {
    locale: "en", messages, timeZone: "UTC", now: new Date("2026-01-01T00:00:00Z"),
  }, createElement(ControlHeader, { username: "tester", isAdmin: true, hasUserContext: true })));
  const desktop = html.match(/<div class="ye-mobile-shell-desktop[\s\S]*?<\/header>/)?.[0] ?? "";
  assert.match(desktop, /<button type="button" aria-label="You" title="You" aria-haspopup="dialog"[^>]*class="inline-flex h-9 w-9[^"]*focus-visible:ring-2/);
  // The older opaque panel is gone.
  assert.doesNotMatch(html, /rounded-3xl p-0 overflow-hidden border bg-muted/);
});

test("a short window: the panel ends 12 px above the window's bottom and scrolls inside itself", () => {
  const src = readFileSync(new URL("../src/components/control-surface/account-menu.tsx", import.meta.url), "utf8");
  assert.match(src, /collisionPadding=\{\{ bottom: 12 \}\}/);
  assert.match(src, /max-h-\[var\(--radix-popover-content-available-height\)\]/);
  assert.match(src, /\$\{POPOVER_PANEL_CLASS\}/);
  assert.match(src, /const POPOVER_PANEL_CLASS = ACCOUNT_PANEL_CLASS\.replace\("overflow-hidden", "overflow-x-hidden overflow-y-auto"\);/);
});
