// No white box behind an app's embed on a dark dashboard, in a real browser. An app's embed page declares no
// color-scheme; when the frame's own scheme differs from its page's (the dark dashboard's root is "dark"), the
// browser paints an opaque light backdrop behind the page, so every widget, card and notification sat in a white
// box. Each kind of UnifiedEmbed is drawn here on a dark root from another origin (as an app's subdomain is), and
// the frame's scheme is "normal" and the pixels inside it are the dashboard's dark background, not white.
// YOUEYE_BROWSER_TEST=1 node --test tests/unified-embed-color-scheme.browser.mjs   (skips without it)
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { skip, withSurface, openPage } from "./browser/harness.mjs";

const KINDS = ["widget", "info-card", "timeline-card", "notification", "settings-panel"];

const source = `
  import { UnifiedEmbed } from "@/components/embeds/unified-embed";

  function Fixture() {
    const app = new URLSearchParams(window.location.search).get("app");
    return (
      <div style={{ background: "rgb(20, 20, 30)", padding: 16, display: "grid", gap: 16, width: 360 }}>
        {${JSON.stringify(KINDS)}.map((kind) => (
          <div key={kind} data-kind={kind} style={{ height: 120 }}>
            <UnifiedEmbed url={app + "/embed/" + kind} kind={kind} fill timeout={10000} />
          </div>
        ))}
      </div>
    );
  }
`;

/** An app's embed page on another origin: transparent, no color-scheme, says it is ready. */
async function withApp(run) {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">' +
      '<script>parent.postMessage({ type: "youeye:ready" }, "*")</script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  // "localhost" against the dashboard's 127.0.0.1: another origin, as an app's subdomain is.
  try { await run(`http://localhost:${server.address().port}`); } finally { server.close(); }
}

test("every kind of app embed keeps the dark dashboard's background: no light box behind it", { skip: skip && "set YOUEYE_BROWSER_TEST=1" }, async () => {
  await withApp((app) => withSurface({ source, api: async () => undefined }, async ({ browser, origin }) => {
    const { page, errors } = await openPage(browser, origin, { width: 600, height: 900, dark: true, path: `/?app=${encodeURIComponent(app)}` });
    // The dashboard's root is dark as the theme makes it.
    await page.evaluate(() => { document.documentElement.style.colorScheme = "dark"; });
    for (const kind of KINDS) {
      const frame = page.locator(`[data-kind="${kind}"] iframe`);
      await frame.waitFor({ state: "attached", timeout: 10000 });
      // Ready: the frame fades in.
      await page.waitForFunction((k) => Number(getComputedStyle(document.querySelector(`[data-kind="${k}"] iframe`)).opacity) === 1, kind, { timeout: 10000 });
      assert.equal(await frame.evaluate((element) => getComputedStyle(element).colorScheme), "normal", `${kind}: the frame's color-scheme`);
    }
    const shot = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: 400, height: 16 + KINDS.length * 136 } });
    // The pixels in the middle of each frame, read back through the browser.
    const dataUrl = `data:image/png;base64,${shot.toString("base64")}`;
    const pixels = await page.evaluate(async ({ dataUrl, kinds }) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return kinds.map((kind, index) => [kind, [...context.getImageData(16 + 180, 16 + index * 136 + 60, 1, 1).data].slice(0, 3)]);
    }, { dataUrl, kinds: KINDS });
    for (const [kind, [r, g, b]] of pixels) {
      assert.ok(r < 60 && g < 60 && b < 70, `${kind}: the frame shows the dark background (rgb ${r}, ${g}, ${b})`);
    }
    assert.deepEqual(errors, []);
  }));
});
