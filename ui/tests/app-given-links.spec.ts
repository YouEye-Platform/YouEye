// Links an app or a stored setting gives the dashboard are checked before they become links: the timeline card's link
// (`entry.data.url`, from the app) and the bookmarks widget's (`bookmark.url`, stored). Only a web address (http or
// https) or a dashboard path is a link; `javascript:`, `data:`, `//host` and `\\host` give no link (the entry or the
// bookmark still shows). A new bookmark whose address is not a web address is refused with a plain message.
// Run: node --import tsx --test tests/app-given-links.spec.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { TimelineEmbed } from "@/components/timeline/timeline-embed";
import { BookmarksWidget } from "@/components/widgets/bookmarks-widget";
import { bookmarkAddress, bookmarkHref } from "@/components/widgets/bookmark-address";
import { isAppPath } from "@/lib/apps/drawer-json";

const messages = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"));
const render = (element: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: "en", messages, timeZone: "UTC" } as Parameters<typeof NextIntlClientProvider>[0], element));

const REFUSED = ["javascript:alert(1)", "JavaScript:alert(document.cookie)", "data:text/html,<script>alert(1)</script>", "//evil.example/x", "\\\\evil.example\\x", "/\\evil.example", " javascript:alert(1)"];
const KEPT = ["https://example.com/watch?v=1", "http://nas.local:8080/", "/settings/apps"];
const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((match) => match[1].replace(/&amp;/g, "&"));

function timelineCard(url: string) {
  return render(createElement(TimelineEmbed, {
    entry: { app_id: "ye-cinema", entry_type: "cinema-watched", title: "Watched a film", timestamp: "2026-12-13T10:00:00Z", tags: {}, data: { url, description: "A film" } },
    domain: "box.example",
  }));
}

function bookmarks(urls: string[]) {
  return render(createElement(BookmarksWidget, {
    settings: { pages: [{ id: "p", name: "Links", bookmarks: urls.map((url, index) => ({ id: `b${index}`, url, title: `Bookmark ${index}` })) }] },
  }));
}

test("the timeline card links only a web address or a dashboard path, and still shows the entry", () => {
  for (const url of REFUSED) {
    const html = timelineCard(url);
    assert.deepEqual(hrefs(html), [], `${url} gives no link`);
    assert.match(html, /Watched a film/, `${url}: the entry still shows`);
  }
  for (const url of KEPT) assert.deepEqual(hrefs(timelineCard(url)), [url], `${url} is kept`);
});

test("the bookmarks widget links only a web address or a dashboard path; a refused bookmark shows as text", () => {
  const html = bookmarks([...REFUSED, ...KEPT]);
  assert.deepEqual(hrefs(html), KEPT);
  for (let index = 0; index < REFUSED.length; index++) assert.match(html, new RegExp(`Bookmark ${index}<`), `bookmark ${index} still shows`);
  assert.equal(html.match(/data-bookmark-unlinked/g)?.length, REFUSED.length);
  for (const url of REFUSED) assert.equal(bookmarkHref(url), null, url);
  assert.equal(bookmarkHref(undefined), null);
  assert.equal(bookmarkHref(42), null);
});

test("a new bookmark: a web address is saved (https:// added when no scheme), anything else is refused", () => {
  assert.equal(bookmarkAddress("github.com"), "https://github.com");
  assert.equal(bookmarkAddress("  https://example.com/a  "), "https://example.com/a");
  assert.equal(bookmarkAddress("http://nas.local:8080"), "http://nas.local:8080");
  for (const typed of ["javascript:alert(1)", "data:text/html,x", "\\\\evil.example", "https://", "", "   "]) {
    assert.equal(bookmarkAddress(typed), null, JSON.stringify(typed));
  }
  const editor = readFileSync(new URL("../src/components/widgets/bookmarks-editor.tsx", import.meta.url), "utf8");
  assert.match(editor, /const url = bookmarkAddress\(newUrl\);\n\s+if \(!url\) \{\n\s+setAddressRefused\(true\);\n\s+return;/);
  assert.match(editor, /role="alert"[^>]*>\s*\{bookmarkWords\("addressRefused"\)\}/);
  for (const locale of ["en", "ru", "es", "de", "fr"]) {
    const catalogue = JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));
    assert.ok(catalogue.bookmarksWidget.addressRefused, `${locale} says why`);
  }
});

test("an app's sign-in entry (from its manifest) is only a path on the app's own address", () => {
  for (const path of ["/login", "/auth/oidc?next=%2F", "/"]) assert.ok(isAppPath(path), path);
  for (const path of ["@evil.example/login", "//evil.example", "/\\evil.example", "javascript:alert(1)", "https://evil.example", "login", ""]) {
    assert.equal(isAppPath(path), false, path);
  }
  const source = readFileSync(new URL("../src/lib/apps/drawer-json.ts", import.meta.url), "utf8");
  assert.match(source, /app\.ssoEntryUrl && isAppPath\(app\.ssoEntryUrl\) \? `\$\{baseUrl\}\$\{app\.ssoEntryUrl\}` : baseUrl/);
});

test("the permission page's way back (an app's return_to) is only a web address or a dashboard path", () => {
  const page = readFileSync(new URL("../src/app/permissions/approve/page.tsx", import.meta.url), "utf8");
  assert.match(page, /returnTo=\{safeActionUrl\(params\.return_to\) \?\? undefined\}/);
});
