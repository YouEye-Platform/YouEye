// The set-up page and the claim of a YouEye Names address in a real browser: the answer that never comes, a page put to
// sleep, a claim over a minute, a refresh at any moment. The page, its follower and the CSS are the shipped ones.
// Run: YOUEYE_BROWSER_TEST=1 node --import tsx --test tests/setup-names-claim.browser.mjs   (skips without it)
// Needs the pinned Playwright browser: node node_modules/.pnpm/playwright@1.59.1/node_modules/playwright/cli.js install chromium
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { FQDN, NAME, withSetupPage } from "./helpers/setup-page.mjs";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const en = JSON.parse(readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const NAMED = { name: NAME, fqdn: FQDN };
const HELD = { ...NAMED, stage: "certificate_waiting" };
const heading = (page, name) => page.getByRole("heading", { level: 1, name }).waitFor({ timeout: 8_000 });
const text = (page, words, timeout = 8_000) => page.getByText(words, { exact: true }).waitFor({ timeout });

/** The address box while the name is claimed: the address, a spinner and what happens; nothing of the finished check,
 * nothing to press. */
async function claimingScreen(page) {
  await text(page, en.setup.namesStarting);
  await text(page, FQDN);
  assert.equal(await page.locator("iframe").count(), 0, "the check's frame is gone");
  assert.equal(await page.getByText(en.setup.verifiedNames.challenge).count(), 0);
  assert.equal(await page.locator("#root button:enabled, #root summary, #root input").count(), 0, "nothing to press");
}
/** The name is claimed: the box says so, and Continue goes on to the title step. */
async function claimed(page) {
  await text(page, en.setup.address.yours);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await titleStep(page);
}
/** The title step, with the claimed name on its way. */
async function titleStep(page) {
  await text(page, en.setup.namesCertificate.waiting.replace("{fqdn}", FQDN));
}

// Four browsers at a time: most of each case is waiting.
describe("the claim of an address in setup", { skip, concurrency: 4 }, () => {
test("the start's answer never comes: the page moves on, and a refresh lands on the title step", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = () => { box.starting = NAMED; };
    const page = await open();
    await claim(page);
    await claimingScreen(page);
    box.starting = null; box.lease = HELD;
    await claimed(page);
    assert.equal(box.starts.length, 1);
    await page.reload();
    await titleStep(page);
    // Nothing is locked in: Back still leads to another name, and to a backup.
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("button", { name: "Choose a different name" }).waitFor();
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("button", { name: /restore/i }).waitFor();
  });
});

test("a page asleep during the claim, as on a locked phone", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = () => { box.starting = NAMED; };
    const page = await open();
    await claim(page);
    await claimingScreen(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    box.starting = null; box.lease = HELD;
    await wait(4_000);
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    await claimed(page);
    await page.reload();
    await titleStep(page);
  });
});

test("a claim that takes long: a refresh shows the same screen again, a second browser too", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    let answer;
    box.onStart = (reply) => { box.starting = NAMED; answer = reply; };
    const page = await open();
    await claim(page);
    await wait(6_000);
    await claimingScreen(page);
    await page.reload();
    await claimingScreen(page);
    const second = await open();
    await claimingScreen(second);
    box.starting = null; box.lease = HELD;
    answer();
    await Promise.all([claimed(page), claimed(second)]);
    assert.equal(box.starts.length, 1, "a refresh never claims again");
  });
});

test("a check that did not reach the server: said after 20 s, and a new one goes through", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = () => {};
    const page = await open();
    await claim(page);
    await claimingScreen(page);
    await text(page, "The check did not reach your server. Run it again.", 25_000);
    // The used check is gone: the button starts a fresh one.
    assert.equal(await page.locator("iframe").count(), 0);
    box.onStart = (answer) => { box.lease = HELD; answer(); };
    await page.getByRole("button", { name: "Get this address" }).click();
    await claimed(page);
    assert.equal(box.starts.length, 2);
  });
});

test("a failed claim: its plain words at the address, also after a refresh", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = (answer) => { box.startError = "Please wait before trying again."; answer({ error: box.startError }, 409); };
    const page = await open();
    await claim(page);
    await text(page, "Please wait before trying again.");
    await page.getByRole("button", { name: "Get this address" }).waitFor();
    // It fails while the page is being refreshed.
    box.startError = null; box.starting = NAMED;
    await page.reload();
    await claimingScreen(page);
    box.starting = null; box.startError = "Please wait before trying again.";
    await text(page, "Please wait before trying again.");
    await page.getByRole("button", { name: "Get this address" }).waitFor();
    // Another browser got another name meanwhile: the address step offers it.
    box.startError = null;
    box.onStart = (answer) => { box.lease = { name: "quiet-wood", fqdn: "quiet-wood.names.test", stage: "ready" }; answer({ error: "held" }, 409); };
    await page.reload();
    await claim(page);
    await page.getByRole("button", { name: "Choose a different name" }).waitFor();
    await page.getByText("quiet-wood.names.test").first().waitFor();
  });
});

test("a server that does not answer during the claim: the page says so and goes on by itself", async () => {
  await withSetupPage(async ({ box, open, claim }) => {
    box.onStart = () => { box.starting = NAMED; };
    const page = await open();
    await claim(page);
    await claimingScreen(page);
    box.away = true;
    await text(page, "Your server does not answer right now. This page goes on by itself.");
    box.away = false;
    await claimingScreen(page);
    box.starting = null; box.lease = HELD;
    await claimed(page);
  });
});

test("a request of the page's start that is never answered ends on a screen that tries again", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.config = { domain: FQDN, tls_choice: "youeye-names" };
    box.lease = HELD;
    const limit = 20_000;
    await Promise.all([
      ...["/api/setup/config", "/api/setup/branding", "/api/setup/status", "/api/setup/names/status"].map(async (path) => {
        const page = await open({ held: [path] });
        await page.getByRole("heading", { name: "Setup status is unavailable" }).waitFor({ timeout: limit });
        await page.unroute(`**${path}`);
        await page.getByRole("button", { name: "Retry" }).click();
        await titleStep(page);
      }),
      (async () => {
        const page = await open({ held: ["/api/setup/readiness"] });
        await text(page, "Readiness is unknown.", limit);
        await page.unroute("**/api/setup/readiness");
        await page.getByRole("button").first().click();
        await titleStep(page);
      })(),
      (async () => {
        const page = await open({ held: ["/api/setup/language"] });
        await titleStep(page).catch(() => titleStep(page));
      })(),
      (async () => {
        // An answer that is no status is no "nothing was started" either.
        const page = await open({ failing: ["/api/setup/status"] });
        await page.getByRole("heading", { name: "Setup status is unavailable" }).waitFor({ timeout: limit });
        await page.unroute("**/api/setup/status");
        await page.getByRole("button", { name: "Retry" }).click();
        await titleStep(page);
      })(),
    ]);
  });
});

test("a released name whose answer never came is gone; one that is still held says to try again", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.lease = HELD;
    const page = await open();
    await titleStep(page);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.getByRole("button", { name: "Choose a different name" }).click();
    const release = page.getByRole("button", { name: "Release and choose another" });
    await page.route("**/api/tls/youeye-names/release", (route) => route.abort());
    await release.click();
    await text(page, "Could not release this name. Try again.");
    await page.unroute("**/api/tls/youeye-names/release");
    await page.route("**/api/tls/youeye-names/release", async (route) => { await route.fetch(); await route.abort(); });
    await release.click();
    await page.getByRole("button", { name: "Get this address" }).waitFor();
    assert.equal(box.releases, 1);
  });
});

test("a setup run that cannot be asked for says so in the page's words", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.config = { domain: FQDN, tls_choice: "youeye-names" };
    box.lease = HELD;
    box.progress = { state: "pending", steps: { config: "done", names: "pending" }, running: false };
    const page = await open({ held: ["/api/auth/csrf"] });
    await text(page, "Could not reach the appliance. Try again.", 25_000);
    assert.ok(!box.asked.includes("/api/setup/run"));
  });
});

test("a setup run, going on or failed, and an address of one's own go on as before", async () => {
  await withSetupPage(async ({ box, open }) => {
    box.lease = HELD;
    box.config = { domain: FQDN, tls_choice: "youeye-names" };
    box.progress = { state: "pending", steps: { config: "done", names: "pending" }, running: true };
    await heading(await open(), /setting up/i);
    box.progress = { state: "error", steps: { config: "done", names: "error" }, running: false };
    await (await open()).getByRole("button", { name: "Set up YouEye" }).waitFor();
    box.config = { domain: "youeye.home", tls_choice: "selfsigned" };
    box.progress = { state: "pending", steps: {}, running: false };
    await (await open()).getByRole("button", { name: "Set up YouEye" }).waitFor();
  });
});

test("while free names load the page says that; a check that runs is still called a check", async () => {
  await withSetupPage(async ({ box, open }) => {
    const toNames = async (held) => {
      const page = await open({ held });
      await page.getByRole("button", { name: "Set up YouEye" }).click();
      return page;
    };
    const names = await toNames(["/api/tls/youeye-names/preview"]);
    await text(names, "Finding free names…");
    assert.equal(await names.getByText("Verification is in progress…").count(), 0);
    // An older Names service registers the server first, in a window of its own.
    box.capabilities = [];
    const older = await toNames(["/api/tls/youeye-names/enrollment"]);
    await text(older, en.setup.address.registerFirst);
    await older.getByRole("button", { name: "Get a secure address" }).click();
    await text(older, "Verification is in progress…");
  });
});
});
