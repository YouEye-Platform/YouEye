/**
 * Settings → Apps → updates: the rows of the System's parts (Caddy, Pi-hole, PostgreSQL, YouEye AI) say when they
 * install. With the automatic System updates on: tonight; with them off: only when the owner clicks Update.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import { useAutoUpdateStandingText, type AutoUpdateView } from "../src/components/market/auto-update-standing";
import { partStanding } from "../src/lib/market/auto-update/job";
import { emptyAutoUpdateState } from "../src/lib/market/auto-update/state";

const LOCALES = ["en", "ru", "es", "de", "fr"];
const load = (locale: string) => JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));

function Sentences({ views }: { views: AutoUpdateView[] }) {
  const text = useAutoUpdateStandingText();
  return createElement("ul", null, ...views.map((view) => createElement("li", { key: view.appId }, text(view) ?? "-")));
}

function render(locale: string, views: AutoUpdateView[]) {
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: load(locale), timeZone: "UTC" },
    createElement(Sentences, { views })));
}

const part = (appId: string, version: string, boxOn: boolean): AutoUpdateView => ({
  appId, name: appId, version, part: true, standing: partStanding({ part: { id: appId as never, name: appId, from: "0", version }, state: emptyAutoUpdateState(), boxOn, night: null }).standing,
} as AutoUpdateView);

test("with automatic System updates on, every part's row says it installs tonight", () => {
  const html = render("en", [part("caddy", "2.11.9", true), part("pihole", "2026.11.0", true), part("postgres", "18.8", true), part("pointer", "0.8.0", true)]);
  for (const version of ["2.11.9", "2026.11.0", "18.8", "0.8.0"]) assert.ok(html.includes(`${version} installs by itself tonight.`), version);
});

test("with them off, the row says it installs only when you update it", () => {
  const html = render("en", [part("caddy", "2.11.9", false)]);
  assert.match(html, /2\.11\.9 installs only when you update it: automatic YouEye updates are off\./);
  assert.doesNotMatch(html, /tonight/);
});

test("a part that failed, could not be put back, was held or skipped says so", () => {
  const view = (standing: string, code?: string) => ({ appId: `x-${standing}-${code}`, name: "Caddy", version: "2.11.9", part: true, standing, code } as AutoUpdateView);
  const html = render("en", [view("failed", "rolled-back"), view("held", "recovery-required"), view("held", "skipped-nights"), view("skipped", "update-refused")]);
  assert.match(html, /failed and was put back as it was/);
  assert.match(html, /could not be put back/);
  assert.match(html, /three nights in a row/);
  assert.match(html, /could not start\. It is tried again the next night/);
});

test("every locale renders the part sentences", () => {
  for (const locale of LOCALES) {
    const messages = load(locale).appAutoUpdates;
    const html = render(locale, [part("caddy", "2.11.9", true), part("pihole", "2026.11.0", false)])
      .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    assert.ok(html.includes(messages.tonight.replace("{version}", "2.11.9")), locale);
    assert.ok(html.includes(messages.partManual.replace("{version}", "2026.11.0")), locale);
  }
});

test("the five locales carry the same appAutoUpdates keys", () => {
  const english = Object.keys(load("en").appAutoUpdates).sort();
  for (const locale of LOCALES.slice(1)) assert.deepEqual(Object.keys(load(locale).appAutoUpdates).sort(), english, locale);
});

test("the updates list shows the Tonight mark on a due row and the sentence on a part the owner updates by hand", () => {
  const source = readFileSync(new URL("../src/components/settings-shell/apps-client.tsx", import.meta.url), "utf8");
  assert.match(source, /auto\?\.standing === "due" && !operation\?\.pending/);
  assert.match(source, /auto\.part && auto\.standing === "box-off"/);
});
