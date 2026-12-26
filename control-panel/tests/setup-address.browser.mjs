// Setup's address step in a real browser at three widths: one address to accept, another one, the check in the address
// box, one's own domain, a home address, a held name, no internet. The page and the CSS are the shipped ones, against
// the stand-in box of helpers/setup-page.mjs.
// Run: YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/setup-address.browser.mjs (skips without it; the
// pinned Playwright browser: see setup-names-claim.browser.mjs)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { CODE, FQDN, NAME, withSetupPage } from "./helpers/setup-page.mjs";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const en = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8")).setup;
const HELD = { name: NAME, fqdn: FQDN, stage: "certificate_waiting" };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const shown = (page, name) => page.getByText(`${name}.names.test`, { exact: true }).waitFor();
const says = (page, words, timeout = 8_000) => page.getByText(words, { exact: true }).waitFor({ timeout });
/** Nothing is cut off or pushes the page sideways. */
async function fits(page) {
  assert.deepEqual(await page.evaluate(() => {
    const wide = document.documentElement.scrollWidth > innerWidth ? ["the page"] : [];
    return [...wide, ...[...document.querySelectorAll(".setup-address *, .first-run-actions *")]
      .filter((item) => item.getBoundingClientRect().right > innerWidth + 1).map((item) => item.textContent)];
  }), []);
}

describe("setup's address step", { skip, concurrency: 4 }, () => {
for (const [width, height] of [[390, 780], [768, 1024], [1280, 800]]) {
  test(`one address, another one, and it is yours (${width} px)`, async () => {
    await withSetupPage(async ({ box, open, toAddress }) => {
      box.names = [[NAME, "quiet-wood"], ["old-lamp"]];
      box.check = "press";
      box.onStart = (answer) => { box.lease = { ...HELD, name: "old-lamp", fqdn: "old-lamp.names.test" }; answer(); };
      const page = await open({ width, height });
      await toAddress(page);
      await page.getByRole("heading", { level: 1, name: en.address.title }).waitFor();
      await shown(page, NAME);
      // One question: no name to type, nothing to tick.
      assert.equal(await page.locator("#root input:visible").count(), 0);
      await fits(page);
      await button(page, en.address.another).click();
      await shown(page, "quiet-wood");
      assert.equal(box.previews, 1, "the names the service gave come first");
      await button(page, en.address.another).click();
      await shown(page, "old-lamp");
      assert.equal(box.previews, 2);
      // The notice of today, behind its link.
      await button(page, en.address.notice).click();
      await says(page, "Notice");
      await button(page, en.address.get).click();
      const frame = page.frameLocator("iframe");
      await frame.getByRole("button", { name: "I am not a robot" }).waitFor();
      assert.deepEqual(box.starts, [], "nothing is claimed before the check");
      await fits(page);
      // Back closes the check, and the address is still there.
      await button(page, "Back").click();
      await button(page, en.address.another).waitFor();
      assert.equal(await page.locator("iframe").count(), 0);
      await page.waitForFunction((name) => document.activeElement?.textContent === name, en.address.get);
      await button(page, en.address.get).click();
      await frame.getByRole("button", { name: "I am not a robot" }).click();
      await says(page, en.address.yours);
      const [start] = box.starts;
      assert.deepEqual([box.starts.length, start.name, start.fqdn, start.termsVersion, start.ctAccepted],
        [1, "old-lamp", "old-lamp.names.test", "1", true]);
      assert.equal(await button(page, en.namesLease.change).count(), 0, "a new name is just yours");
      await button(page, "Continue").click();
      await says(page, en.namesCertificate.waiting.replace("{fqdn}", "old-lamp.names.test"));
    });
  });

  test(`one's own domain, a home address and the fields behind them (${width} px)`, async () => {
    await withSetupPage(async ({ box, open, toAddress }) => {
      box.lastName = "Rivera";
      const page = await open({ width, height });
      await toAddress(page);
      const other = page.getByText(en.address.other, { exact: true });
      await other.click();
      await button(page, en.advancedSettings).click();
      await page.getByLabel(en.identityProviderName).waitFor();
      await fits(page);
      await page.getByRole("button", { name: en.address.ownDomain }).click();
      await page.locator("#byoDomain").waitFor();
      await button(page, en.yenBack).click();
      await shown(page, NAME);
      await other.click();
      await page.getByRole("button", { name: en.address.home }).click();
      // Made from the server's name, and one can change it.
      assert.equal(await page.locator("#domainSlug").inputValue(), "the-riveras");
      await page.locator("#domainSlug").fill("ourhome");
      await fits(page);
      await button(page, "Continue").click();
      await page.locator(".studio-actions").waitFor();
      assert.deepEqual(box.starts, []);
    });
  });
}

test("a name this server holds: go on with it, or give it back for another", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.lease = HELD;
    const page = await open();
    await says(page, en.namesCertificate.waiting.replace("{fqdn}", FQDN));
    await button(page, "Back").click();
    await says(page, en.namesLease.title);
    assert.equal(box.previews, 0, "no new names while one is held");
    await button(page, en.namesLease.change).click();
    await says(page, en.namesLease.changeConfirm.replace("{fqdn}", FQDN));
    await button(page, en.namesLease.cancel).click();
    await button(page, en.namesLease.change).click();
    box.names = [["quiet-wood"]];
    await button(page, en.namesLease.changeConfirmButton).click();
    await shown(page, "quiet-wood");
    assert.equal(box.releases, 1);
    await button(page, en.address.get).waitFor();
  });
});

test("a held name keeps the fields behind an address: sub-addresses and the YouEye ID name", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = (answer) => { box.lease = HELD; answer(); };
    const page = await open({ width: 390, height: 844 });
    await claim(page);
    await says(page, en.address.yours);
    // Just claimed: they are there already.
    await button(page, en.advancedSettings).click();
    await page.getByLabel(en.controlPanel, { exact: true }).fill("panel");
    await page.getByLabel(en.identityProviderName).fill("Our ID");
    assert.ok(await page.getByTitle(`.${FQDN}`).first().isVisible());
    await fits(page);
    if (process.env.YOUEYE_SCREENSHOTS) await page.screenshot({ path: `${process.env.YOUEYE_SCREENSHOTS}/held-fields.png`, fullPage: true });
    // On, and back from the title: the same, as they were left, and the name was not given back for it.
    await button(page, "Continue").click();
    await page.locator(".studio-actions").waitFor();
    await button(page, "Back").click();
    await says(page, en.namesLease.title);
    await button(page, en.advancedSettings).click();
    assert.equal(await page.getByLabel(en.controlPanel, { exact: true }).inputValue(), "panel");
    assert.equal(await page.getByLabel(en.identityProviderName).inputValue(), "Our ID");
    assert.equal(box.releases, 0);
    // After a refresh, too.
    await page.reload();
    await page.locator(".studio-actions").waitFor();
    await button(page, "Back").click();
    await button(page, en.advancedSettings).waitFor();
  });
});

test("a name just claimed is held after Back: one can still choose another", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = (answer) => { box.lease = HELD; answer(); };
    const page = await open();
    await claim(page);
    await says(page, en.address.yours);
    await button(page, "Back").click();
    await button(page, "Set up YouEye").click();
    await says(page, en.namesLease.title);
    await button(page, en.namesLease.change).waitFor();
  });
});

test("by keyboard: the focus stays on the page when what was pressed goes away", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.names = [[NAME], ["quiet-wood"], ["old-lamp"]];
    const page = await open();
    await button(page, "Set up YouEye").click();
    await shown(page, NAME);
    const focus = () => page.evaluate(() => document.activeElement.tagName + ": " + document.activeElement.textContent);
    const press = async (locator) => { await locator.focus(); await page.keyboard.press("Enter"); };
    // New names are asked for: the button that asks keeps the focus.
    await press(button(page, en.address.another));
    await shown(page, "quiet-wood");
    assert.equal(await focus(), `BUTTON: ${en.address.another}`);
    await press(page.getByText(en.address.other, { exact: true }));
    await press(page.getByRole("button", { name: en.address.home }));
    await page.locator("#domainSlug").waitFor();
    assert.equal(await focus(), `H1: ${en.address.title}`);
    await press(button(page, en.yenBack));
    await shown(page, "quiet-wood");
    assert.match(await focus(), /^DIV: quiet-wood/);
  });
});

test("a home address keeps every letter of the name", async () => {
  await withSetupPage(async ({ box, open }) => {
    for (const [name, slug] of [["Weiß", "the-weisses"], ["Sørensen", "the-sorensens"], ["Łukasz", "the-lukaszes"], ["Müller", "the-mullers"]]) {
      box.lastName = name;
      const page = await open();
      await button(page, "Set up YouEye").click();
      await page.getByText(en.address.other, { exact: true }).click();
      await page.getByRole("button", { name: en.address.home }).click();
      assert.equal(await page.locator("#domainSlug").inputValue(), slug);
    }
  });
});

test("no internet, or no new names for now: a home address is the way on, and one can try again", async () => {
  await withSetupPage(async ({ box, open }) => {
    for (const service of ["offline", "paused"]) {
      box.service = service;
      const page = await open();
      await button(page, "Set up YouEye").click();
      await button(page, "Retry").waitFor();
      if (service === "offline") await says(page, en.yenOfflineNote);
      await page.getByRole("button", { name: en.address.homeHint }).waitFor();
      box.service = "ready";
      await button(page, "Retry").click();
      await shown(page, NAME);
      box.service = service;
      await page.reload();
      await button(page, "Set up YouEye").click();
      await button(page, en.yenUseHomeAddress).click();
      await page.locator("#domainSlug").waitFor();
    }
    assert.deepEqual(box.starts, []);
  });
});

test("a notice that does not load: no address is asked for without it", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.noticeFails = true;
    box.names = [[NAME, "quiet-wood"]];
    const page = await open();
    await button(page, "Set up YouEye").click();
    await says(page, "The notice did not load.");
    // Another name doesn't bring the notice: its reason and the way to ask again stay.
    await shown(page, NAME);
    await button(page, en.address.another).click();
    await shown(page, "quiet-wood");
    await says(page, "The notice did not load.");
    assert.equal(await button(page, en.address.get).count(), 0);
    box.noticeFails = false;
    await button(page, "Retry").click();
    await page.waitForFunction(() => document.activeElement?.className === "setup-address");
    await button(page, en.address.get).click();
    await says(page, en.address.yours);
  });
});

test("the check does not load here: its own page, a wrong code, the right one", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.check = "loads never";
    box.onStart = (answer) => { box.lease = HELD; answer(); };
    const page = await open();
    await claim(page);
    await says(page, en.verifiedNames.waiting);
    await says(page, en.verifiedNames.stuck, 16_000);
    await fits(page);
    const popup = page.waitForEvent("popup");
    await page.getByRole("link", { name: en.verifiedNames.openPage }).click();
    await popup;
    await page.getByLabel(en.verifiedNames.verificationCode).fill("not-the-code");
    await button(page, en.verifiedNames.useCode).click();
    await says(page, en.verifiedNames.invalidCode);
    assert.deepEqual(box.starts, []);
    await page.getByLabel(en.verifiedNames.verificationCode).fill(CODE);
    await button(page, en.verifiedNames.useCode).click();
    await says(page, en.address.yours);
    assert.equal(box.starts[0].verifiedSetupSession, CODE);
  });
});

test("a check left too long: opening it starts a fresh one", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.check = "press";
    box.checkLasts = 2_500;
    const page = await open();
    await claim(page);
    await page.frameLocator("iframe").getByRole("button", { name: "I am not a robot" }).waitFor();
    await says(page, en.verifiedNames.stuck);
    assert.equal(await page.locator("iframe").count(), 0);
    box.checkLasts = 200_000;
    const popup = page.waitForEvent("popup");
    await button(page, en.verifiedNames.openPage).click();
    // Closed once it is there: a window closed while it loads can hold up the browser.
    const opened = await popup;
    await opened.getByText("Stand-in check").waitFor();
    await opened.close();
    await page.getByLabel(en.verifiedNames.verificationCode).fill(CODE);
    await button(page, en.verifiedNames.useCode).click();
    await says(page, en.address.yours);
  });
});

test("a refused name: its reason beside the address, gone with another one", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.names = [[NAME, "quiet-wood"]];
    box.onStart = (answer) => answer({ error: "This name was just taken." }, 409);
    const page = await open();
    await claim(page);
    await says(page, "This name was just taken.");
    await button(page, en.address.another).click();
    await shown(page, "quiet-wood");
    assert.equal(await page.getByText("This name was just taken.").count(), 0);
    box.onStart = (answer) => { box.lease = { ...HELD, name: "quiet-wood", fqdn: "quiet-wood.names.test" }; answer(); };
    await button(page, en.address.get).click();
    await says(page, en.address.yours);
    await shown(page, "quiet-wood");
  });
});
});
