// An app's embedded surfaces (widgets, notifications) are built on the address the server gives,
// `https://<the app's subdomain>.<the box's domain>`, never on the page's host minus its first label.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { publicAppOrigin, publicAppUrl, publicBaseDomain } from "../src/lib/surfaces/app-url";
import { surfaceEmbedUrl } from "../src/lib/surfaces/embed-url";

const read = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");

test("the box's domain is the host the dashboard was asked on, whole; a service call uses UI_EXTERNAL_URL", () => {
  const env = { UI_EXTERNAL_URL: "https://box.example" };
  // The dashboard on the box's own domain (a YouEye Name, a domain of the owner's, a test box's example.test).
  for (const domain of ["azure-delta.ui.bingo", "home.example", "example.test", "box.example"]) {
    assert.equal(publicBaseDomain(domain, false, env), domain);
    assert.equal(publicBaseDomain(`${domain}:443`, false, env), domain);
    assert.equal(publicAppOrigin("notes", publicBaseDomain(domain, false, env)), `https://notes.${domain}`);
  }
  // A native app calling the service API arrives on the internal address.
  assert.equal(publicBaseDomain("youeye-ui.youeye:3000", true, env), "box.example");
  assert.equal(publicBaseDomain("box.example", true, {}), "box.example");
  // No domain to build on: an IP address (setup, recovery), a single label, an IPv6 literal.
  for (const host of ["192.168.1.40", "192.168.1.40:3000", "localhost", "[fe80::1]:3000", "", null]) {
    assert.equal(publicBaseDomain(host, false, env), "", String(host));
    assert.equal(publicAppOrigin("notes", publicBaseDomain(host, false, env)), null);
  }
  assert.equal(publicBaseDomain("evil.example/x", false, env), "", "not a host name");
});

test("an app's address uses its own subdomain; one without a subdomain keeps its registered address for widgets", () => {
  assert.equal(publicAppOrigin("my-notes", "box.example"), "https://my-notes.box.example");
  assert.equal(publicAppOrigin(null, "box.example"), null);
  assert.equal(publicAppUrl({ subdomain: "wiki", containerUrl: "http://ye-wiki.youeye:3000" }, "box.example"), "https://wiki.box.example");
  assert.equal(publicAppUrl({ subdomain: null, containerUrl: "http://ye-wiki.youeye:3000" }, "box.example"), "http://ye-wiki.youeye:3000");
});

test("the embed address is the surface's path on the app's address, never another origin", () => {
  assert.equal(
    surfaceEmbedUrl("https://notes.azure-delta.ui.bingo", "/embed/notification?x=1", { notification_id: "n1", surface_id: "s1" }),
    "https://notes.azure-delta.ui.bingo/embed/notification?x=1&notification_id=n1&surface_id=s1",
  );
  assert.equal(surfaceEmbedUrl(null, "/embed"), null);
  assert.equal(surfaceEmbedUrl("https://notes.box.example", ""), null);
  assert.equal(surfaceEmbedUrl("https://notes.box.example", "https://other.example/embed"), null);
  assert.equal(surfaceEmbedUrl("https://notes.box.example", "//other.example/embed"), null);
  assert.equal(surfaceEmbedUrl("http://ye-notes.youeye:3000", "/embed"), null, "an internal address is not embedded");
  assert.equal(surfaceEmbedUrl("not a url", "/embed"), null);
});

test("the notification embed takes app_url from the server and no longer reads the page's host", () => {
  const embed = read("src/components/notifications/notification-surface-embed.tsx");
  assert.match(embed, /surfaceEmbedUrl\(surface\.app_url, surface\.embed_path/);
  assert.doesNotMatch(embed, /window\.location/);
  assert.doesNotMatch(embed, /replace\(\/\^ye-\//);
  const route = read("src/app/api/v1/notifications/route.ts");
  assert.match(route, /publicBaseDomain\(request\.headers\.get\("host"\), false\)/);
  assert.match(route, /app_url: publicAppOrigin\(subdomain, baseDomain\)/);
  const surfaces = read("src/app/api/v1/apps/surfaces/route.ts");
  assert.match(surfaces, /from "@\/lib\/surfaces\/app-url"/);
  assert.doesNotMatch(surfaces, /function publicBaseDomain/);
});

// The subdomain is written by an admin or the Control Panel, but one with a dot, a slash or an `@` would make
// the origin another host's; it must be one DNS label.
test("an app's subdomain must be one DNS label, lower-cased", () => {
  assert.equal(publicAppOrigin("Notes", "box.example"), "https://notes.box.example");
  assert.equal(publicAppOrigin("a".repeat(63), "box.example"), `https://${"a".repeat(63)}.box.example`);
  for (const bad of ["notes.evil", "evil.example/x", "user@evil.example", "-notes", "notes-", "no tes", "a".repeat(64), "nötes", ""]) {
    assert.equal(publicAppOrigin(bad, "box.example"), null, bad);
  }
  assert.equal(publicAppUrl({ subdomain: "evil.example/x", containerUrl: null }, "box.example"), null);
});

// Widgets, their previews and timeline info cards framed new URL(embed_path, app_url) without the
// same-origin check the notification embed has: an absolute embed_path framed another site.
test("widgets, widget previews and timeline info cards frame only the app's own https origin", () => {
  const widget = read("src/components/widgets/app-widget.tsx");
  assert.match(widget, /const url = surfaceEmbedUrl\(surface\.app_url, surface\.embed_path\);\s*if \(!url\) \{\s*setError\(/);
  const preview = read("src/components/dashboard/add-widget-dialog.tsx");
  assert.match(preview, /const url = def \? surfaceEmbedUrl\(def\.app_url, def\.embed_path\) : null;/);
  assert.match(preview, /live && url \? <UnifiedEmbed url=\{url\}/);
  const card = read("src/components/timeline/timeline-info-card.tsx");
  assert.match(card, /return surfaceEmbedUrl\(match\.surface\.app_url, match\.surface\.embed_path,/);
  assert.match(card, /status === "ready" && !embedUrl\)\) && fallback/);
  for (const source of [widget, preview, card]) assert.doesNotMatch(source, /new URL\([^)]*embed_?[pP]ath/);
  // What they now get for a cross-origin path, the internal address, and a card's parameters.
  assert.equal(surfaceEmbedUrl("https://notes.box.example", "https://evil.example/widget"), null);
  assert.equal(surfaceEmbedUrl("http://ye-notes.youeye:3000", "/widget"), null);
  assert.equal(surfaceEmbedUrl("https://wiki.box.example", "/card", { url: "https://en.wikipedia.org/wiki/X", w: "480" }),
    "https://wiki.box.example/card?url=https%3A%2F%2Fen.wikipedia.org%2Fwiki%2FX&w=480");
});
