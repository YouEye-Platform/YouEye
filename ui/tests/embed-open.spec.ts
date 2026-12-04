// Run: node --import tsx --test tests/embed-open.spec.ts
// A plain click on a link with target="_top" in an app's widget or card posts youeye:open; the dashboard opens the
// URL when it is on the app's own origin and ignores anything else. The notification bell no longer runs the old
// install-message handler that any frame could use to create notifications.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { isFromEmbed, openTarget } from "../src/components/embeds/embed-messages";

const root = path.join(import.meta.dirname, "..");
const origin = "https://notes.example.test";

test("youeye:open opens a URL on the app's own origin", () => {
  assert.equal(openTarget({ type: "youeye:open", url: `${origin}/notes/42?x=1#top` }, origin), `${origin}/notes/42?x=1#top`);
  assert.equal(openTarget({ type: "youeye:open", url: `${origin}` }, origin), `${origin}/`);
});

test("youeye:open ignores another origin, javascript:, relative and unparsable URLs", () => {
  for (const url of [
    "https://evil.example/",
    "https://wiki.example.test/",
    "http://notes.example.test/",
    "javascript:alert(1)",
    "/notes/42",
    "notes/42",
    "",
    "https://",
    42,
    null,
    undefined,
  ]) {
    assert.equal(openTarget({ type: "youeye:open", url }, origin), null, String(url));
  }
  assert.equal(openTarget(null, origin), null);
  assert.equal(openTarget({ type: "youeye:open", url: `${origin}/` }, null), null, "no registered origin, no open");
});

test("only messages from the embed's own frame and origin are heard", () => {
  const frameWindow = {};
  const frame = { contentWindow: frameWindow };
  assert.equal(isFromEmbed({ source: frameWindow, origin }, frame, origin), true);
  assert.equal(isFromEmbed({ source: {}, origin }, frame, origin), false, "another frame of the same app");
  assert.equal(isFromEmbed({ source: frameWindow, origin: "https://evil.example" }, frame, origin), false);
  assert.equal(isFromEmbed({ source: {}, origin }, { contentWindow: null }, origin), false, "a frame not loaded yet");
});

test("UnifiedEmbed handles youeye:open from its own frame only and keeps its sandbox", () => {
  const source = readFileSync(path.join(root, "src/components/embeds/unified-embed.tsx"), "utf8");
  assert.match(source, /\{ type: "youeye:open", url \}/, "the protocol comment lists it");
  const branch = source.slice(source.indexOf('if (type === "youeye:open")'));
  assert.match(branch, /if \(!frameRef\.current \|\| event\.source !== frameRef\.current\.contentWindow\) return;/);
  assert.match(branch, /openTarget\(data, expectedOrigin\)/);
  assert.match(branch, /window\.location\.assign\(target\)/);
  assert.match(source, /sandbox="allow-scripts allow-same-origin allow-forms"/);
});

test("the notification bell has no youeye-app-install handler", () => {
  const bell = readFileSync(path.join(root, "src/components/layout/notification-bell.tsx"), "utf8");
  assert.doesNotMatch(bell, /youeye-app-install/);
  assert.doesNotMatch(bell, /activeInstalls/);
});
