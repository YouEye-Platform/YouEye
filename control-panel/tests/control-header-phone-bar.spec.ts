// Run: node --import tsx --test tests/control-header-phone-bar.spec.ts
// On a phone, Settings and the Market show Home's bar (Home, Search, All apps, Timeline, then YouEye's
// button), as the dashboard does; a sign-in without a dashboard keeps YouEye's button alone, in the corner.
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import Module from "node:module";

// The header's site name pulls in the title's stylesheet; Node has no use for it here.
(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }) => void> })._extensions[".css"] = (m) => { m.exports = {}; };
const header = import("../src/components/control-surface/control-header");

const messages = (locale: string) => JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));

async function render(hasUserContext: boolean, locale = "en") {
  const { ControlHeader } = await header;
  return renderToStaticMarkup(createElement(NextIntlClientProvider, {
    locale, messages: messages(locale), timeZone: "UTC", now: new Date("2026-01-01T00:00:00Z"),
  }, createElement(ControlHeader, { username: "tester", isAdmin: true, hasUserContext })));
}

/** The phone bar's markup: the <nav> with the floating bar's classes. */
function phoneBar(html: string) {
  const match = html.match(/<nav aria-label="[^"]*" class="ye-mobile-shell-only ye-shell fixed inset-x-3\.5[\s\S]*?<\/nav>/);
  return match?.[0] ?? null;
}

/** Each slot of the bar in order: its tag, label and href. */
function slots(bar: string) {
  return [...bar.matchAll(/<(a|button)\b([^>]*)>/g)]
    .map(([, tag, attrs]) => ({
      tag,
      label: attrs.match(/aria-label="([^"]*)"/)?.[1] ?? null,
      href: attrs.match(/href="([^"]*)"/)?.[1] ?? null,
      current: /aria-current=/.test(attrs),
      expanded: attrs.match(/aria-expanded="([^"]*)"/)?.[1] ?? null,
    }))
    .filter((slot) => slot.label !== null);
}

test("a dashboard user's phone header is Home's bar: five places in order, nothing current", async () => {
  const html = await render(true);
  const bar = phoneBar(html);
  assert.ok(bar, "the floating bar is there");
  const found = slots(bar);
  assert.deepEqual(found.map((s) => s.label), ["Home", "Search", "All apps", "Timeline", "You"]);
  // The dashboard's address is not known before the header's config loads: this origin's.
  assert.equal(found[0].href, "/");
  assert.equal(found[0].tag, "a");
  assert.equal(found[3].href, "/timeline");
  assert.equal(found[3].tag, "a");
  assert.deepEqual([found[1].tag, found[2].tag], ["button", "button"]);
  assert.deepEqual([found[1].expanded, found[2].expanded], ["false", "false"], "Search and All apps open a sheet");
  assert.ok(found.every((s) => !s.current), "no place is highlighted in Settings or the Market");
  assert.equal((html.match(/ye-mobile-shell-only ye-shell fixed right-3\.5/g) ?? []).length, 0, "no corner button");
});

test("a sign-in without a dashboard user keeps YouEye's button alone, in the corner", async () => {
  const html = await render(false);
  assert.equal(phoneBar(html), null);
  const corner = html.match(/<div class="ye-mobile-shell-only ye-shell fixed right-3\.5[^"]*">([\s\S]*?)<\/div>/);
  assert.ok(corner, "the corner button is there");
  assert.deepEqual(slots(corner[0]).map((s) => s.label), ["You"]);
  assert.doesNotMatch(html, /aria-label="(Search|All apps)"/);
});

for (const locale of ["ru", "es", "de", "fr"]) {
  test(`the bar's places are in ${locale}, as the dashboard words them`, async () => {
    const shell = messages(locale).shell;
    const ui = JSON.parse(readFileSync(new URL(`../../ui/messages/${locale}.json`, import.meta.url), "utf8")).shell;
    for (const key of ["home", "search", "allApps", "timeline", "navLabel"]) assert.equal(shell[key], ui[key], key);
    const bar = phoneBar(await render(true, locale));
    assert.ok(bar);
    assert.deepEqual(slots(bar).slice(0, 4).map((s) => s.label), [shell.home, shell.search, shell.allApps, shell.timeline]);
  });
}

test("Search opens the dashboard's app list with its search field focused; All apps the same list", async () => {
  const { appsSheetSrc } = await import("../src/components/control-surface/apps-sheet");
  assert.equal(appsSheetSrc("", { mode: "light", isAdmin: false, search: true }), "");
  assert.equal(
    appsSheetSrc("https://box.example/", { mode: "dark", isAdmin: true, search: true }),
    "https://box.example/embed/drawer?surface=sheet&mode=dark&admin=true&focus=search",
  );
  assert.equal(
    appsSheetSrc("https://box.example", { mode: "light", isAdmin: false, search: false }),
    "https://box.example/embed/drawer?surface=sheet&mode=light",
  );
});

test("the sheet's notification list is as tall as the dashboard's frame says, and only that frame is heard", () => {
  const src = readFileSync(new URL("../src/components/control-surface/youeye-button.tsx", import.meta.url), "utf8");
  assert.match(src, /event\.data\?\.type === "youeye:resize"/);
  assert.match(src, /event\.source !== listFrame\.current\.contentWindow\) return;/);
  assert.match(src, /height: listHeight \?\? 340/);
  assert.doesNotMatch(src, /h-\[340px\]/);
});

// One All apps: the header's frames (the drawer and All apps, the bell's list) and the phone's (YouEye's sheet, the
// app list's sheet) are on the same page and the dashboard sends the same messages from each. Each shell acts only
// on its own frame's: the drawer's All apps opens the header's All apps, never the phone's sheet too.
test("each shell hears only its own frames, and the header's frames load only where its buttons show", () => {
  const read = (file: string) => readFileSync(new URL(`../src/components/control-surface/${file}`, import.meta.url), "utf8");
  const header = read("control-header.tsx");
  assert.match(header, /\[drawerFrame\.current, launcherFrame\.current, notificationsFrame\.current\]/);
  assert.match(header, /event\.source === frame\.contentWindow/);
  for (const [kind, ref] of [["drawer", "drawerFrame"], ["launcher", "launcherFrame"], ["notifications", "notificationsFrame"]]) {
    assert.match(header, new RegExp(`kind="${kind}"[\\s\\S]{0,200}?frameRef=\\{${ref}\\}`), `${kind} frame passes its ref`);
  }
  assert.match(header, /export const PHONE_SHELL_MEDIA = "\(max-width: 640px\), \(display-mode: standalone\)";/);
  assert.match(header, /if \(!uiBaseUrl \|\| !headerShown\) return;/);
  assert.match(header, /if \(!hasUserContext \|\| !uiBaseUrl \|\| !headerShown\) return;/);
  // Where the header's frames are not loaded (a phone), the YouEye button's dot still follows the count: the header
  // asks for it every 30 s while the page is seen.
  assert.match(header, /if \(!hasUserContext \|\| !uiBaseUrl \|\| headerShown\) return;[\s\S]{0,200}?fetch\(bridgeApi\("notifications"\)/);
  assert.match(header, /setInterval\(refresh, 30_000\)/);
  const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
  assert.ok(css.includes("@media (max-width: 640px), (display-mode: standalone)"), "the same query hides the header's buttons");

  const sheet = read("apps-sheet.tsx");
  assert.match(sheet, /event\.source !== frame\.current\.contentWindow\) return;/);
  assert.match(sheet, /<iframe\s+ref=\{frame\}/);
  const button = read("youeye-button.tsx");
  assert.match(button, /if \(!listFrame\.current \|\| event\.source !== listFrame\.current\.contentWindow\) return;\n\s+if \(event\.data\?\.type === "youeye:notifications"/);
});
