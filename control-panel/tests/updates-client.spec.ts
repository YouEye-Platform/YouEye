import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import { UpdatesClient } from "../src/components/settings-shell/updates-client";
import { AutomaticUpdatesLine } from "../src/components/settings-shell/updates-summary";
import type { UpdatesSettingsResponse } from "../src/lib/updates/updates-view";

const load = (locale: string) => JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));

const data: UpdatesSettingsResponse = {
  settings: { timezone: "Australia/Melbourne", timezoneSet: true, system: true, apps: true, window: { start: "03:00", end: "05:00" }, noticeShown: true },
  nextWindow: { start: "2026-12-10T16:00:00.000Z", end: "2026-12-10T18:00:00.000Z", inside: false },
  history: [
    { id: "auto-2", kind: "system", from: "0.7.0", to: "0.7.1", at: "2026-12-09T16:20:00Z", result: "rolled-back", automatic: true, reason: "the dashboard did not answer" },
    { id: "cp-1", kind: "system", from: "0.6.9", to: "0.7.0", at: "2026-12-01T09:00:00Z", result: "installed", automatic: false },
  ],
  system: {
    lastCheck: { at: "2026-12-09T16:05:00Z", result: "up-to-date" },
    held: { night: "2026-12-10", code: "failed-before", detail: "0.7.1", at: "2026-12-09T16:05:00Z" },
    failed: [{ version: "0.7.1", result: "rolled-back", at: "2026-12-09T16:20:00Z" }],
  },
  installedVersion: "0.7.0",
};

function render(locale: string, initial: UpdatesSettingsResponse | null, appsSection?: React.ReactNode) {
  return renderToStaticMarkup(createElement(NextIntlClientProvider, {
    locale, messages: load(locale), timeZone: "UTC", now: new Date("2026-12-10T00:00:00Z"),
  }, createElement(UpdatesClient, { initial, appsSection })));
}

for (const locale of ["en", "ru", "es", "de", "fr"]) {
  test(`Settings → Updates renders actual ${locale} messages`, () => {
    const messages = load(locale).settingsUpdates;
    const html = render(locale, data);
    for (const text of [messages.automatic.system, messages.window.label, messages.timezone.label, messages.recent.title, messages.recent.rolledBack]) {
      assert.ok(html.includes(text.replace(/'/g, "&#x27;")), `${locale}: ${text}`);
    }
    assert.doesNotMatch(html, /MISSING_MESSAGE|settingsUpdates\./);
  });
}

test("the page shows the switch, the window, the zone, why the job holds and what was updated", () => {
  const html = render("en", data, createElement("section", { id: "apps-slot" }, "apps here"));
  assert.match(html, /role="switch"[^>]*aria-checked="true"/);
  assert.match(html, /value="03:00"/);
  assert.match(html, /value="05:00"/);
  assert.match(html, /in the server(&#x27;|')s time \(Melbourne\)/);
  assert.match(html, /YouEye 0\.7\.1 did not install here before and is not tried again/);
  assert.match(html, /YouEye 0\.7\.0 → 0\.7\.1/);
  assert.match(html, /Why: the dashboard did not answer/);
  assert.match(html, /Started by an admin/);
  assert.match(html, /Installed: YouEye 0\.7\.0/);
  // The apps part sits between the System part and "Recently updated".
  assert.ok(html.indexOf('id="updates-system"') < html.indexOf("apps-slot"));
  assert.ok(html.indexOf("apps-slot") < html.indexOf('id="updates-recent"'));
});

test("an attempt tried again the next night says nothing changed, not that it failed", () => {
  const html = render("en", { ...data, history: [
    { id: "auto-3", kind: "system", from: "0.7.0", to: "0.7.2", at: "2026-12-10T16:06:00Z", result: "failed", automatic: true, retry: true, reason: "not enough free space" },
  ] });
  assert.match(html, /Why: not enough free space/);
  assert.match(html, /Nothing changed; it tries again the next night\./);
  assert.match(html, /Not installed yet/);
  const recent = html.slice(html.indexOf('id="updates-recent"'));
  assert.doesNotMatch(recent, />Failed</);
  assert.doesNotMatch(recent, /text-destructive/);
});

test("switched off, the page says where updates are installed by hand", () => {
  const html = render("en", { ...data, settings: { ...data.settings, system: false, apps: false } });
  assert.match(html, /role="switch"[^>]*aria-checked="false"/);
  assert.match(html, /Automatic YouEye updates are off/);
  assert.match(html, /href="\/settings\/system"/);
  assert.doesNotMatch(html, /did not install here before/);
  assert.doesNotMatch(html, /Next window/);
  // Apps still update by themselves: the window that governs them is shown.
  assert.match(render("en", { ...data, settings: { ...data.settings, system: false, apps: true } }), /Next window/);
});

test("an app updated by itself shows its release notes, folded, under What's new; a failed one does not", () => {
  const history = [
    { id: "app-auto:memos", kind: "app" as const, appId: "memos", name: "Memos", from: "26.11.2", to: "26.11.3", at: "2026-12-10T16:30:00Z",
      result: "installed" as const, automatic: true, notes: "Each Space has one shared timeline.\nBengali." },
    { id: "app-auto:immich", kind: "app" as const, appId: "immich", name: "Immich", from: "2.1.0", to: "2.2.0", at: "2026-12-10T16:40:00Z",
      result: "rolled-back" as const, automatic: true, reason: "The update failed and the app was put back as it was.", notes: "Not shown" },
  ];
  const html = render("en", { ...data, history });
  assert.match(html, /Memos 26\.11\.2 → 26\.11\.3/);
  assert.match(html, /<details[^>]*><summary[^>]*>.*What(&#x27;|')s new<\/summary><p[^>]*>Each Space has one shared timeline\.\nBengali\.<\/p><\/details>/s);
  assert.doesNotMatch(html, /<details[^>]* open/, "folded until opened");
  assert.doesNotMatch(html, /Not shown/);
  for (const locale of ["ru", "es", "de", "fr"]) {
    assert.ok(render(locale, { ...data, history }).includes(load(locale).appAutoUpdates.whatsNew), locale);
  }
});

test("before the first answer the page says it is loading; an empty history says so", () => {
  assert.match(render("en", null), /Loading/);
  assert.match(render("en", { ...data, history: [], system: null }), /Nothing has been updated since this list began/);
});

test("the System card links to Settings → Updates", () => {
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: "en", messages: load("en"), timeZone: "UTC" }, createElement(AutomaticUpdatesLine)));
  assert.match(html, /href="\/settings\/updates"/);
});

test("the five locales translate every settingsUpdates and autoUpdates key", () => {
  const keys = (value: unknown, prefix = ""): string[] => typeof value === "string" ? [prefix]
    : Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => keys(child, `${prefix}.${key}`));
  for (const namespace of ["settingsUpdates", "autoUpdates"]) {
    const english = keys(load("en")[namespace]).sort();
    for (const locale of ["ru", "es", "de", "fr"]) assert.deepEqual(keys(load(locale)[namespace]).sort(), english, `${locale} ${namespace}`);
  }
});
