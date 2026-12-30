// Settings → System → Usage on every screen: no sideways scrolling and room for a finger, in German (the longest words).
// YOUEYE_BROWSER_TEST=1 node --test tests/usage-layout.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { options, withUsage } from "./helpers/usage-page.mjs";

test("Usage has no sideways scrolling and room for a finger, on every screen and in every situation", options, async (t) => {
  const pages = [["usual", ""], ["filling", ""], ["problem", ""], ["unknown", ""], ["old-spine", ""], ["fresh", "/immich"], ["usual", "/immich"], ["usual", "/jellyfin"], ["problem", "/immich/app-immich-machine-learning"],
    ["usual", "/_youeye"], ["unknown", "/_other/default/app-paperless-ngx-main-before-update"]];
  await withUsage(async ({ box, open, situation }) => {
    for (const [name, paths] of Map.groupBy(pages, ([situation]) => situation)) {
      await t.test(name, async () => {
        situation(name);
        await Promise.all(paths.flatMap(([, path]) => [[390, true], [820, true], [1024, false], [1440, false]].map(async ([width, touch]) => {
          const at = `${path || "the table"} at ${width} px`;
          const page = await open(path, { width, height: width < 500 ? 844 : 900, look: "de-light", touch });
          page.setDefaultTimeout(8_000);
          await page.waitForTimeout(150);
          const folded = page.locator("table button[aria-expanded=false]");
          for (let left = await folded.count(); left > 0; left -= 1) await folded.first().click();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, at);
          if (touch) {
            const small = await page.evaluate(() => [...document.querySelectorAll("main button, main table a")].filter((element) => element.getClientRects().length && element.getBoundingClientRect().height < 43.5).map((element) => element.textContent));
            assert.deepEqual(small, [], at);
          }
          await page.context().close();
        })));
      });
    }
    assert.ok(box.calls.length > 0);
  });
});
