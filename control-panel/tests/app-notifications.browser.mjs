// An app's Notifications section in Settings → Apps → the app: the admin's switch, audience, test and addresses, and
// the address a person makes for themselves.
// YOUEYE_BROWSER_TEST=1 node --test tests/app-notifications.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { skip, withAppSettings } from "./helpers/app-settings-page.mjs";

const options = { skip, timeout: 60000 };
const addresses = (token) => ({
  url: "http://192.0.2.1:3001/n", ntfy_url: "http://192.0.2.1:3001/n/ntfy", gotify_url: "http://192.0.2.1:3001/n/gotify",
  webhook_url: `http://192.0.2.1:3001/n/webhook/${token}`, apprise_url: `json://192.0.2.1:3001/n/webhook/${token}`,
  apprise_api_url: `http://192.0.2.1:3001/n/apprise/${token}`, token,
});
/** A box whose Jellyfin can send: `app` and `me` are what its two routes answer. */
function notifying(box, more = {}) {
  const state = {
    app: { appId: "jellyfin", enabled: false, audience: "admins", automatic: false, pending: null, problem: null, addresses: null, ...more },
    me: { setup: null, addresses: null }, saved: [], made: 0, answer: null,
  };
  box.hook = async (method, path, body) => {
    const own = await state.answer?.(method, path, body);
    if (own) return own;
    if (path.endsWith("/jellyfin/notify/test")) return [{ sent: true }];
    if (path.endsWith("/jellyfin/notify/me")) {
      if (method === "POST") state.me.addresses = addresses(`person-token-${++state.made}`);
      if (method === "DELETE") state.me.addresses = null;
      return [{ enabled: state.app.enabled, ...state.me }];
    }
    if (!path.endsWith("/jellyfin/notify")) return null;
    if (method === "PUT") {
      state.saved.push(body);
      Object.assign(state.app, body);
      state.app.addresses = state.app.enabled ? addresses("app-token") : null;
    }
    return [state.app];
  };
  return state;
}
const section = (page) => page.locator("section#notifications");
const main = (page) => section(page).getByRole("switch");

describe("notifications", { concurrency: 3 }, () => {
test("an admin turns them on, says who gets the rest, sends a test and sees the addresses with the token masked", options, () => withAppSettings(async ({ box, open }) => {
  const state = notifying(box);
  const page = await open("jellyfin?tab=connections");
  await main(page).waitFor();
  assert.equal(await section(page).getByRole("combobox").count(), 0);
  assert.equal(await section(page).getByText("Your own address").count(), 0);
  await main(page).click();
  await section(page).getByRole("combobox").selectOption("everyone");
  await section(page).getByRole("button", { name: "Send a test" }).click();
  await section(page).getByText("It is in your notifications now").waitFor();
  assert.deepEqual(state.saved, [{ enabled: true }, { audience: "everyone" }]);
  // Set up by hand: the addresses are there to be entered, but not the token.
  await section(page).getByText("http://192.0.2.1:3001/n/ntfy", { exact: true }).waitFor();
  assert.equal(await section(page).getByText("app-token").count(), 0);
  await section(page).getByRole("button", { name: "Show: Token" }).click();
  await section(page).getByText("app-token", { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "nothing is wider than a phone");
}));

test("an app that is set up by itself keeps its addresses closed, and says when it is not set up yet and why", options, () => withAppSettings(async ({ box, open }) => {
  const state = notifying(box, { enabled: true, automatic: true, pending: "setup", problem: "The app did not answer", addresses: addresses("app-token") });
  const page = await open("jellyfin?tab=connections");
  await section(page).getByText("The app did not answer").waitFor();
  assert.equal(await section(page).getByText("ntfy server").isVisible(), false);
  Object.assign(state.app, { pending: null, problem: null });
  await section(page).getByText("The app did not answer").waitFor({ state: "detached", timeout: 15000 });
}));

test("a refusal is said in words and changes nothing; a lost answer is read back", options, () => withAppSettings(async ({ box, open }) => {
  const state = notifying(box);
  const page = await open("jellyfin?tab=connections");
  await main(page).waitFor();
  state.answer = (method) => (method === "PUT" ? [{ error: "busy", code: "operation_in_progress" }, 409] : null);
  await main(page).click();
  await section(page).getByRole("alert").getByText("busy with another change").waitFor();
  assert.equal(await main(page).getAttribute("aria-checked"), "false");
  state.answer = (method) => {
    if (method !== "PUT") return null;
    Object.assign(state.app, { enabled: true, addresses: addresses("app-token") });
    return "drop";
  };
  await main(page).click();
  await section(page).getByRole("combobox").waitFor();
  await section(page).getByRole("alert").waitFor({ state: "detached" });
}));

test("a person who is not an admin: nothing while they are off, then an address of their own that is renewed and removed", options, () => withAppSettings(async ({ box, open }) => {
  const state = notifying(box);
  let page = await open("jellyfin?member", { wait: false });
  await page.locator("#permissions, header#overview").first().waitFor();
  assert.equal(await section(page).count(), 0);
  state.app.enabled = true;
  page = await open("jellyfin?member", { wait: false });
  await section(page).getByRole("button", { name: "Make my address" }).click();
  await section(page).getByText("http://192.0.2.1:3001/n/ntfy", { exact: true }).waitFor();
  assert.equal(await section(page).getByRole("switch").count(), 0);
  await section(page).getByRole("button", { name: "Make a new one" }).click();
  assert.equal(state.made, 1, "asked first");
  await page.getByRole("dialog").getByRole("button", { name: "Make a new one" }).click();
  await section(page).getByRole("button", { name: "Show: Token" }).click();
  await section(page).getByText("person-token-2", { exact: true }).waitFor();
  await section(page).getByRole("button", { name: "Remove" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await section(page).getByRole("button", { name: "Make my address" }).waitFor();
  assert.ok(!box.calls.some((call) => call.endsWith("/notify")), "the app's own switch is never asked for");
}));
});
