import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const uiRoot = process.env.UI_ROOT || join(import.meta.dirname, "..");
const read = (path) => readFileSync(join(uiRoot, path), "utf8");

test("UnifiedEmbed implements the unified youeye: protocol", () => {
  const src = read("src/components/embeds/unified-embed.tsx");
  assert.match(src, /["']youeye:ready["']/);
  assert.match(src, /["']youeye:resize["']/);
  assert.match(src, /["']youeye:action["']/);
});

test("UnifiedEmbed is origin-validated, lazy, with a visible timeout fallback", () => {
  const src = read("src/components/embeds/unified-embed.tsx");
  assert.match(src, /isFromEmbed\(event, frameRef\.current, expectedOrigin\)/);
  const checks = read("src/components/embeds/embed-messages.ts");
  assert.match(checks, /event\.source !== frame\.contentWindow/);
  assert.match(checks, /event\.origin !== expectedOrigin/);
  assert.match(src, /IntersectionObserver/);
  assert.match(src, /setTimeout/);
  assert.match(src, /onError\?\.\("timeout"\)/);
  assert.match(src, /sandbox="allow-scripts allow-same-origin allow-forms"/);
});

test("UnifiedEmbed delivers theme tokens and rejects the retired message names", () => {
  const src = read("src/components/embeds/unified-embed.tsx");
  assert.match(src, /searchParams\.set\("theme"/);
  assert.match(src, /searchParams\.set\("mode"/);
  assert.doesNotMatch(src, /youeye-embed-resize|youeye-card-ready|youeye-app-settings-resize|LEGACY_/);
});

test("every UnifiedEmbed frame takes color-scheme normal, so a dark dashboard paints no light box behind an app's page", () => {
  const src = read("src/components/embeds/unified-embed.tsx");
  const frame = src.slice(src.indexOf("<iframe"), src.indexOf("/>", src.indexOf("<iframe")));
  assert.match(frame, /colorScheme: "normal"/);
  // The notification card's own fix went with it; the in-page check is tests/unified-embed-color-scheme.browser.mjs.
  assert.doesNotMatch(read("src/components/notifications/notification-surface-embed.tsx"), /color-scheme:normal/);
});
