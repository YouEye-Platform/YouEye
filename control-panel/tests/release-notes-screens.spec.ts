import test from "node:test";
import assert from "node:assert/strict";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import {
  ReleaseNotesDot, ReleaseNotesHistory, WhatsNew, WhatsNewSinceUpdate, type ReleaseNotesView,
} from "../src/components/settings-shell/release-notes";
import { CoreSystemUpdate } from "../src/components/settings-shell/core-system-update";
import { linesForHistory, linesForUpdate, parseReleaseNotes, type ShownReleaseNotes } from "../src/lib/releases/release-notes";
import type { CoreUpdateStatus } from "../src/lib/spine/client";

const sample = parseReleaseNotes(JSON.parse(readFileSync(new URL("../../releasecache/testdata/release-notes.json", import.meta.url), "utf8"))).lines;

function render(element: ReactElement, locale = "en") {
  const messages = JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));
  const html = renderToStaticMarkup(createElement(NextIntlClientProvider, {
    locale, messages, timeZone: "UTC", now: new Date("2026-01-01T00:00:00Z"),
  }, element));
  assert.doesNotMatch(html, /MISSING_MESSAGE|releaseNotes\.[a-zA-Z]+/);
  return html;
}

const view = (overrides: Partial<ReleaseNotesView> = {}): ReleaseNotesView => ({
  language: "en", installed: "0.6.21", unavailable: false, current: linesForHistory(sample, "0.6.21", "en")[0],
  history: linesForHistory(sample, "0.6.22", "en"), unread: true, ...overrides,
});

test("What's new is folded by default, one block per line, newest first", () => {
  const html = render(createElement(WhatsNew, { lines: linesForUpdate(sample, "0.6.20", "0.6.22", "en") }));
  assert.match(html, /^<details class="group">/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /<summary[^>]*>.*What&#x27;s new<\/span><\/summary>/);
  const first = html.indexOf("YouEye 0.6.22"), second = html.indexOf("YouEye 0.6.21");
  assert.ok(first > 0 && second > first, "newest line first");
  assert.match(html, /Release notes on your box, in your language\./);
  assert.match(html, />New<\/p>.*Settings, System shows what&#x27;s new/);
  assert.match(html, />Fixed<\/p>/);
  // 0.6.22 has no improved entries: no empty heading for it (0.6.21 has one).
  assert.equal(html.split(">Improved</p>").length - 1, 1);
  assert.match(html, /Plus 4 internal improvements/);
  assert.doesNotMatch(html, /Plus 0 internal/);
  assert.doesNotMatch(html, /Shown in/);
});

test("no notes means no section at all", () => {
  assert.equal(render(createElement(WhatsNew, { lines: [] })), "");
  assert.equal(render(createElement(WhatsNew, { lines: undefined })), "");
});

test("a line not in the person's language says which language it is shown in", () => {
  const html = render(createElement(WhatsNew, { lines: linesForUpdate(sample, "0.6.20", "0.6.22", "fr") }), "fr");
  assert.match(html, /Affiché en anglais/);
  assert.match(html, />Nouveautés</);
  const german = render(createElement(WhatsNew, { lines: linesForUpdate(sample, "0.6.20", "0.6.22", "de") }), "de");
  assert.doesNotMatch(german, /Angezeigt auf/);
  assert.match(german, /Versionshinweise auf deiner Box/);
  assert.match(german, /Dazu 4 interne Verbesserungen/);
});

test("the quiet line and the dot show only while the notes are unread", () => {
  const html = render(createElement(WhatsNewSinceUpdate, { view: view() }));
  assert.match(html, /What&#x27;s new in YouEye 0\.6\.21/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /rounded-full bg-primary/);
  assert.equal(render(createElement(WhatsNewSinceUpdate, { view: view({ unread: false }) })), "");
  assert.equal(render(createElement(WhatsNewSinceUpdate, { view: view({ current: null }) })), "");
  assert.equal(render(createElement(WhatsNewSinceUpdate, { view: null })), "");
  // The navigation dot has a name for screen readers.
  assert.match(render(createElement(ReleaseNotesDot)), /aria-hidden="true".*<span class="sr-only">New release notes<\/span>/);
});

test("notes are plain text: hostile text is escaped, never markup", () => {
  const hostile: ShownReleaseNotes = {
    line: "0.6.22", version: "0.6.22", internalCount: 0, language: "en", fallback: false,
    summary: "<img src=x onerror=alert(1)>", new: ["<script>alert(1)</script>"], improved: ["**bold** [link](https://example.test)"], fixed: [],
  };
  const html = render(createElement(WhatsNew, { lines: [hostile] }));
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /\*\*bold\*\* \[link\]\(https:\/\/example\.test\)/);
});

test("the history lists every line, or says why it is empty", () => {
  const html = render(createElement(ReleaseNotesHistory, { view: view({ unread: false }) }));
  assert.ok(html.indexOf("<h2") >= 0 && html.indexOf("YouEye 0.6.22") < html.indexOf("YouEye 0.6.21"));
  assert.match(render(createElement(ReleaseNotesHistory, { view: undefined })), /Loading release notes/);
  assert.match(render(createElement(ReleaseNotesHistory, { view: view({ history: [], unread: false }) })), /This channel has no release notes yet/);
  assert.match(render(createElement(ReleaseNotesHistory, { view: view({ history: [], unavailable: true, unread: false }) })), /can&#x27;t be loaded right now/);
  assert.match(render(createElement(ReleaseNotesHistory, { view: null })), /can&#x27;t be loaded right now/);
});

for (const locale of ["en", "de", "es", "fr", "ru"]) {
  test(`every release notes string renders in ${locale}`, () => {
    const lines = linesForUpdate(sample, "0.6.20", "0.6.22", locale === "en" ? "ja" : locale);
    const html = render(createElement("div", null,
      createElement(WhatsNew, { lines }),
      createElement(WhatsNewSinceUpdate, { view: view({ installed: "0.6.21" }) }),
      createElement(ReleaseNotesDot),
      createElement(ReleaseNotesHistory, { view: view({ history: [], unread: false }) }),
      createElement(ReleaseNotesHistory, { view: undefined }),
      createElement(ReleaseNotesHistory, { view: null }),
    ), locale);
    assert.ok(html.length > 0);
    if (locale === "ru") assert.match(html, /И ещё 4 внутренних улучшения/);
  });
}

test("the Update card renders with release notes wired in, in Russian too", () => {
  const status: CoreUpdateStatus = {
    schema: "youeye.core-status.v1", managed: true,
    installed: { manifest_sha256: "a".repeat(64), release: { version: "0.6.21", tag: "youeye-v0.6.21", sequence: 1, source_tree: "b".repeat(40) }, accepted_at: "2026-11-18T10:00:00Z", machine_bound: true, payload_observation: "not-observed" },
  };
  for (const locale of ["en", "ru"]) {
    const html = render(createElement(CoreSystemUpdate, { initial: status }), locale);
    // Before the notes are read, the card shows nothing about them.
    assert.doesNotMatch(html, /<details|release-notes/);
  }
});
