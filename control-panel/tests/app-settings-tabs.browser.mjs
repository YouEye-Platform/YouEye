// An app's page in Settings → Apps in a real browser: what happens in one tab is still there after a look at another.
// A running removal and its last words, a refused save, a typed value and a YouEye app's own settings frame all outlive
// a change of tab; the line about an unfinished removal leads to Uninstall; blocked updates are said on the Overview.
// YOUEYE_BROWSER_TEST=1 node --test tests/app-settings-tabs.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { selected, skip, start, tab, turnOff, visible, withAppSettings } from "./helpers/app-settings-page.mjs";

test("work, answers and typed values of a tab outlive a look at another", { skip, timeout: 120000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    // A typed key, over a look at another tab and over a new name saved there (which renames the whole page).
    let page = await open("jellyfin?tab=advanced");
    const key = page.locator("input[name=API_KEY]");
    await key.fill("typed");
    await tab(page, "overview");
    assert.equal(await key.isVisible(), false, "one tab shows at a time");
    await page.locator("#name-and-icon input").first().fill("Films");
    await page.locator("#name-and-icon").getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Films" }).waitFor();
    await page.waitForTimeout(300);
    await tab(page, "advanced");
    assert.equal(await key.inputValue(), "typed");

    // A save that is refused while another tab shows: said on return, with the value still there to correct.
    box.save = Promise.withResolvers();
    await page.locator("#inputs").getByRole("button", { name: "Save", exact: true }).click();
    await tab(page, "connections");
    box.save.resolve([{ error: "the new key was refused" }, 502]);
    await page.waitForTimeout(300);
    await tab(page, "advanced");
    await page.getByText("the new key was refused").waitFor();
    assert.equal(await key.inputValue(), "typed");
    await page.close();

    // A tab's sections ask for their data when the tab is first opened, and once.
    box.calls.length = 0;
    page = await open("jellyfin");
    await page.waitForTimeout(300);
    const reads = () => box.calls.filter((call) => call.endsWith("/jellyfin/inputs")).length;
    assert.equal(reads(), 0, "Advanced was not opened");
    for (const id of ["advanced", "access", "advanced"]) await tab(page, id);
    await page.locator("#inputs").waitFor();
    assert.equal(reads(), 1);
    await page.close();

    // A YouEye app's own settings: the frame is not loaded again, and keeps what was typed in it.
    page = await open("notes");
    const own = page.frameLocator("#settings iframe").locator("#own");
    await own.fill("typed");
    await tab(page, "overview");
    assert.equal(await visible(page, "#settings"), false);
    await tab(page, "app-settings");
    assert.equal(await own.inputValue(), "typed");
    assert.equal(box.frames, 1);
    await page.close();
  });
});

test("the personal header look follows a new default, and is the person's own only when they choose it", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    const page = await open("jellyfin");
    const own = page.locator("#name-and-icon");
    const save = (form) => form.getByRole("button", { name: "Save", exact: true }).click();
    await own.locator("input").first().fill("Films");
    await tab(page, "advanced");
    const byDefault = page.locator("#default-look");
    await byDefault.locator("select").selectOption("text-only");
    await save(byDefault);
    await page.waitForTimeout(300);
    await tab(page, "overview");
    assert.equal(await own.locator("select").inputValue(), "text-only", "the new default shows");
    assert.equal(await own.locator("input").first().inputValue(), "Films", "the typed name stays");
    await save(own);
    await page.getByRole("heading", { level: 1, name: "Films" }).waitFor();
    assert.deepEqual(box.ownHeader, {}, "a new name chooses no header look");

    // Chosen by the person: saved as theirs, and a later default changes nothing of it.
    await own.locator("select").selectOption("logo-only");
    await tab(page, "advanced");
    await byDefault.locator("select").selectOption("logo-text");
    await save(byDefault);
    await page.waitForTimeout(300);
    await tab(page, "overview");
    assert.equal(await own.locator("select").inputValue(), "logo-only", "a choice not saved yet stays");
    await save(own);
    await page.waitForTimeout(300);
    assert.deepEqual(box.ownHeader, { jellyfin: "logo-only" });
    await page.close();
  });
});

test("opened tabs read what depends on the app running again after Restart, and keep what was typed", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    const page = await open("jellyfin?tab=advanced");
    const key = page.locator("input[name=API_KEY]");
    await key.fill("typed");
    for (const id of ["connections", "access", "overview"]) await tab(page, id);
    await page.waitForTimeout(300);
    const reads = (end) => box.calls.filter((call) => call.startsWith("GET ") && call.endsWith(end)).length;
    const before = [reads("/api/bridges"), reads("/jellyfin/access")];
    await page.getByRole("button", { name: "Restart", exact: true }).click();
    await page.waitForTimeout(500);
    assert.deepEqual([reads("/api/bridges"), reads("/jellyfin/access")], before.map((count) => count + 1));
    await tab(page, "advanced");
    assert.equal(await key.inputValue(), "typed");
    await page.close();
  });
});

test("who can use an app is right after it was turned off and on, with a choice not saved yet kept", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    const settle = (page) => page.waitForTimeout(300);
    const save = (page) => page.locator("#access").getByRole("button", { name: /^Save/ }).click();
    let page = await open("jellyfin?tab=access");
    const who = page.locator("#access select").first();
    await who.selectOption("all_users");
    await turnOff(page);
    await settle(page);
    assert.equal(await page.locator("#access [role=switch]").isDisabled(), true, "an app that is off is opened to nobody");
    await start(page);
    await settle(page);
    assert.equal(await who.inputValue(), "all_users", "the choice is still there");
    await save(page);
    await page.waitForTimeout(300);
    assert.deepEqual(box.accessSaves.map((body) => [body.expectedRevision, body.policy.mode]), [[3, "all_users"]]);
    assert.equal(box.policy.mode, "all_users");

    // Changed by somebody else meanwhile: theirs shows, and nothing chosen here goes over it unseen.
    box.policy.mode = "owner"; box.policy.revision += 1;
    await turnOff(page);
    await settle(page);
    assert.equal(await who.inputValue(), "owner");
    await who.selectOption("all_users");
    box.policy.ownerId = "u2"; box.policy.revision += 1;
    await start(page);
    await settle(page);
    assert.equal(await who.inputValue(), "owner");
    assert.equal(await page.locator("#access select").nth(1).inputValue(), "u2");
    await page.close();

    // Opened while the app is off, then started.
    await fetch(`${new URL(await (page = await open("jellyfin")).url()).origin}/api/apps/jellyfin/control`, { method: "POST", body: JSON.stringify({ action: "stop" }) });
    await page.close();
    page = await open("jellyfin?tab=access");
    await page.locator("#access [role=switch]").waitFor();
    assert.equal(await page.locator("#access [role=switch]").isDisabled(), true);
    await start(page);
    await settle(page);
    assert.equal(await page.locator("#access [role=switch]").isDisabled(), false);

    // Connections that can't be read just after a restart: what was shown stays.
    await tab(page, "connections");
    await page.waitForTimeout(300);
    const before = await page.locator("#app-tabpanel").innerText();
    box.bridgesDown = true;
    await page.getByRole("button", { name: "Restart", exact: true }).click();
    await page.waitForTimeout(500);
    assert.equal(await page.locator("#app-tabpanel").innerText(), before);
    await page.close();
  });
});

test("a YouEye app's own settings load when their tab is opened after a start, and are not loaded again once there", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    const page = await open("notes");
    const own = page.frameLocator("#settings iframe").locator("#own");
    await own.waitFor();
    await tab(page, "overview");
    await turnOff(page);
    await start(page);
    // (Longer than the page waits for a frame before it offers help.)
    await page.waitForTimeout(6800);
    await tab(page, "app-settings");
    await own.fill("typed");
    assert.equal(await page.locator("#settings [role=status]").count(), 0, "no word of settings that haven't loaded");
    const frames = box.frames;
    for (const id of ["overview", "app-settings"]) await tab(page, id);
    assert.equal(await own.inputValue(), "typed");
    assert.equal(box.frames, frames);
    await page.close();
  });
});

test("Connections shows an app's AI and home network address as they are after Start, and when it is opened again", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    box.ai = { supported: true, enabled: true, currentActorId: "u1", installation: { routingOwner: { externalSubject: "u1", displayName: "Anna", state: "active" }, drift: { codes: [], healthy: true } },
      connection: { ownerUserId: "u1", modelGroupId: "g1", groupName: "Home", keyPreview: "k…", state: "active" },
      groups: [{ id: "g1", name: "Home", isDefault: true, enabledModelCount: 1, unavailableRouteCount: 0, status: "available" }] };
    box.lan = { address: "192.0.2.7" };
    const page = await open("jellyfin");
    const ai = page.locator("#ai [role=switch]");
    const devices = page.locator("#devices");
    const aiIs = (on) => page.waitForFunction((want) => document.querySelector("#ai [role=switch]")?.getAttribute("aria-checked") === want, String(on));
    await turnOff(page);
    await tab(page, "connections");
    await aiIs(false);
    await devices.getByText("has no address on your home network yet").waitFor();
    await start(page);
    await aiIs(true);
    await devices.getByText("192.0.2.7").waitFor();

    // The home's router gives the address a while after Start answered: it shows without another look.
    box.lan.slow = 2000;
    await turnOff(page);
    await aiIs(false);
    await start(page);
    await devices.getByText("has no address on your home network yet").waitFor();
    await devices.getByText("192.0.2.7").waitFor();

    // Changed elsewhere: seen when the tab is opened again. A read that fails leaves what is shown.
    await tab(page, "overview");
    box.ai.enabled = false; box.lan.address = "192.0.2.8";
    await tab(page, "connections");
    await aiIs(false);
    await devices.getByText("192.0.2.8").waitFor();
    box.readsFail = true;
    await page.getByRole("button", { name: "Restart", exact: true }).click();
    await page.waitForTimeout(500);
    assert.equal(await ai.getAttribute("aria-checked"), "false");
    assert.ok(await devices.getByText("192.0.2.8").isVisible());
    assert.equal(await page.locator("#ai [role=alert]").count(), 0);
    await page.close();
  });
});

test("a removal's last words are seen, whichever tab is open when it ends", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    const removed = { ...box.apps[0] };
    async function removing() {
      const page = await open("jellyfin?tab=advanced");
      box.uninstall = Promise.withResolvers();
      await page.locator("#uninstall button").click();
      await page.locator("[role=dialog] button").last().click();
      await tab(page, "overview");
      await page.waitForTimeout(200);
      assert.equal(await selected(page), "app-tab-overview", "a running removal leaves the reader where they are");
      await tab(page, "connections");
      await page.waitForTimeout(200);
      assert.equal(await page.getByText("did not finish").count(), 0, "it still runs");
      return page;
    }
    // Another app may still list it: the page says so, and offers no second removal.
    let page = await removing();
    box.uninstall.resolve([{ success: true, connectionsLeft: [{ appId: "seerr", name: "Seerr" }] }]);
    await page.getByText("Seerr may still list Jellyfin").waitFor();
    assert.ok(await page.getByText("Seerr may still list Jellyfin").isVisible());
    assert.equal(await page.locator("[role=tab]").count(), 0, "nothing is left to set");
    assert.equal(await page.locator("#inputs, #default-look, #diagnostics, #name-and-icon").count(), 0);
    assert.equal(await page.getByRole("button", { name: "Uninstall…" }).count(), 0);
    assert.equal(await page.locator("header#overview button").count(), 0, "nothing to start, restart or turn off");
    await page.close();
    box.apps.unshift(removed);

    // Refused: the reason stands beside the button.
    page = await removing();
    box.uninstall.resolve([{ success: false, errors: ["another operation is running"] }, 409]);
    await page.waitForTimeout(300);
    await tab(page, "advanced");
    await page.getByText("another operation is running").waitFor();
    await page.close();
  });
});

test("a removal whose connection drops is looked after until the app is gone", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ box, open }) => {
    const page = await open("jellyfin?tab=advanced");
    let asked = 0;
    page.on("request", (request) => { if (request.url().endsWith("/market/uninstall")) asked += 1; });
    // (Chromium repeats a request by itself when its connection breaks: the page asks once.)
    // The proxy gave up on the long request; the removal goes on and ends 10 s later.
    box.hook = (method, path) => {
      if (!path.endsWith("/market/uninstall")) return undefined;
      setTimeout(() => { box.apps = box.apps.filter((one) => one.id !== "jellyfin"); }, 10_000);
      return "drop";
    };
    await page.locator("#uninstall button").click();
    await page.locator("[role=dialog] button").last().click();
    await page.waitForTimeout(6000);
    assert.equal(await page.locator("#uninstall [role=alert]").count(), 0, "no failure is said while it may still run");
    assert.ok(await page.locator("#uninstall button").isDisabled());
    await page.waitForFunction(() => window.pushed === "/settings/apps", null, { timeout: 20_000 });
    assert.equal(asked, 1, "the removal is asked for once");
    await page.close();
  });
});

test("what the page says leads to the right tab", { skip, timeout: 60000 }, async () => {
  await withAppSettings(async ({ open }) => {
    // The Uninstall section is under Advanced, wherever the reader is, and again after they moved away.
    for (const path of ["gone", "gone?tab=access", "gone?tab=advanced"]) {
      const page = await open(path);
      const line = page.locator("header [role=status]");
      assert.match(await line.innerText(), /under Advanced/);
      for (let round = 0; round < 2; round += 1) {
        await line.getByRole("button", { name: "Go to Uninstall" }).click();
        await page.locator("#uninstall button").waitFor();
        assert.equal(await selected(page), "app-tab-advanced");
        await page.waitForFunction(() => document.activeElement?.id === "uninstall-heading");
        assert.equal(new URL(page.url()).hash, "#uninstall");
        if (!round) await page.locator("#app-tab-advanced").focus();
      }
      await tab(page, "overview");
      assert.equal(await visible(page, "#uninstall"), false);
      await page.close();
    }
    let page = await open("tailscale#away-from-home");
    assert.equal(await selected(page), "app-tab-access");
    await page.locator("#away-from-home").waitFor();
    await page.close();
    page = await open("blocked");
    assert.match(await page.locator("#glance").innerText(), /Version 1\.0, updates are blocked/);
    await page.close();
  });
});
