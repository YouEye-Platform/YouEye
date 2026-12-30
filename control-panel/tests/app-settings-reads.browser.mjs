// What an app's page in Settings → Apps shows stays true while the box changes: after a start, when a read failed, when
// answers come back in another order than they were asked for, and when something was changed elsewhere.
// YOUEYE_BROWSER_TEST=1 node --test tests/app-settings-reads.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { skip, start, tab, turnOff, withAppSettings } from "./helpers/app-settings-page.mjs";

const options = { skip, timeout: 60000 };
const later = (ms) => new Promise((done) => setTimeout(done, ms));
const no = [{ error: "no" }, 503];
const usable = { enabledModelCount: 1, unavailableRouteCount: 0, status: "available" };
const connectedAI = () => ({
  supported: true, enabled: true, currentActorId: "u1",
  installation: { routingOwner: { externalSubject: "u1", displayName: "Anna", state: "active" }, drift: { codes: [], healthy: true } },
  connection: { ownerUserId: "u1", modelGroupId: "g1", groupName: "Home", keyPreview: "k…", state: "active" },
  groups: [{ id: "g1", name: "Home", isDefault: true, ...usable }, { id: "g2", name: "Big", isDefault: false, ...usable }],
});
const off = (app) => Object.assign(app, { status: "stopped", enabled: false, desiredState: "stopped", containers: [{ name: app.id, status: "stopped" }] });
const appOf = (box, id) => box.apps.find((app) => app.id === id);
const header = (page) => page.locator("header#overview");
/** The page's intervals run fifty times as fast (from its next load): what it still asks after an hour is seen in a minute. */
const fast = (page) => page.addInitScript(() => {
  const real = window.setInterval;
  window.setInterval = (run, ms, ...rest) => real(run, ms / 50, ...rest);
  const once = window.setTimeout;
  window.setTimeout = (run, ms, ...rest) => once(run, ms >= 10000 ? ms / 50 : ms, ...rest);
});
const asked = (box, end) => box.calls.filter((call) => call.endsWith(end)).length;
/** The box's list is asked for so many times more. */
const askedAgain = async (box, times) => {
  const start = asked(box, "/apps/unified");
  for (const end = Date.now() + 15000; asked(box, "/apps/unified") - start < times; await later(100)) {
    assert.ok(Date.now() < end, `asked ${asked(box, "/apps/unified") - start} times, then no more`);
  }
};
/** Opens another tab and comes back. */
const lookAgain = async (page, id) => { await tab(page, id === "overview" ? "access" : "overview"); await tab(page, id); };

// (Each has its own box and browser, and most wait for time to pass.)
describe("reads", { concurrency: 3 }, () => {
test("AI: said to be unavailable while YouEye AI is away, and there again when Connections is opened again", options, () => withAppSettings(async ({ box, open }) => {
  // The box answers so while its AI service is stopped: the app does support it.
  box.hook = (method, path) => path.endsWith("/jellyfin/ai") ? [{ supported: true, currentActorId: "u1", error: "down" }, 503] : null;
  const page = await open("jellyfin?tab=ai");
  await page.locator("#ai [role=alert]").getByText("AI Settings are unavailable").waitFor();
  box.hook = null;
  box.ai = connectedAI();
  await lookAgain(page, "connections");
  await page.locator("#ai [role=switch]").waitFor();
  assert.equal(await page.locator("#ai [role=alert]").count(), 0);
}));

test("AI: the switch says that the app restarts, and AI off with a restart that failed says so until AI is on again", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = connectedAI();
  let restarts = false;
  box.hook = (method, path, body) => {
    if (method !== "PUT" || !path.endsWith("/jellyfin/ai")) return null;
    box.ai.enabled = body.action === "enable";
    box.ai.connection.state = box.ai.enabled ? "active" : "disabled";
    return [{ connection: box.ai.connection, ...(restarts || box.ai.enabled ? {} : { restartFailed: true }) }];
  };
  const page = await open("jellyfin?tab=connections");
  await page.locator("#ai").getByText("Jellyfin restarts when you turn this on or off.").waitFor();
  const needed = page.locator("#ai [role=alert]").getByText("Jellyfin could not be restarted");
  await page.locator("#ai [role=switch]").click();
  await needed.waitFor();
  assert.equal(await page.locator("#ai [role=switch]").getAttribute("aria-checked"), "false");
  // Another tab and back is no restart, nor is an app that falls over and comes back by itself.
  for (const state of ["unhealthy", "healthy"]) {
    appOf(box, "jellyfin").appHealthState = state;
    await askedAgain(box, 0); await lookAgain(page, "connections"); await later(600);
    await needed.waitFor();
  }
  await page.locator("#ai [role=switch][aria-checked=false]:not([disabled])").click();
  await page.locator("#ai [role=switch][aria-checked=true]:not([disabled])").waitFor();
  assert.equal(await needed.count(), 0);
  restarts = true;
  await page.locator("#ai [role=switch]").click();
  await page.locator("#ai [role=switch][aria-checked=false]:not([disabled])").waitFor();
  assert.equal(await needed.count(), 0);
}));

test("AI: the picker follows a group chosen elsewhere or not taken, and an error goes with the next good answer", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = connectedAI();
  const page = await open("jellyfin?tab=connections");
  const picker = page.locator("#ai [role=combobox]");
  await picker.getByText("Home").waitFor();
  await tab(page, "overview");
  Object.assign(box.ai.connection, { modelGroupId: "g2", groupName: "Big" });
  await tab(page, "connections");
  await picker.getByText("Big").waitFor();

  box.hook = (method, path) => method !== "GET" && path.endsWith("/jellyfin/ai") ? no : null;
  await picker.click();
  await page.getByRole("option", { name: /Home/ }).click();
  await page.locator("#ai [role=alert]").getByText("AI Settings update failed").waitFor();
  await picker.getByText("Big").waitFor();

  // Turned off, and the answer after it is lost: not known until it can be read.
  let away = true;
  box.hook = (method, path, body) => {
    if (!path.endsWith("/jellyfin/ai")) return null;
    if (method === "GET") return away ? no : null;
    box.ai.enabled = body.action === "enable";
    return [{}];
  };
  await page.locator("#ai [role=switch]").click();
  await page.locator("#ai [role=alert]").getByText("AI Settings are unavailable").waitFor();
  away = false;
  await lookAgain(page, "connections");
  await page.waitForFunction(() => document.querySelector("#ai [role=switch]")?.getAttribute("aria-checked") === "false");
  assert.equal(await page.locator("#ai [role=alert]").count(), 0);
}));

test("a connection that waited for the app is set up after Start: its row says so by itself", options, () => withAppSettings(async ({ box, open }) => {
  const link = { id: "b1", from: "jellyfin", to: "notes", active: true, direction: "one-way", rewirePending: true, waitingFor: "jellyfin" };
  box.hook = (method, path) => {
    if (path.endsWith("/bridges")) return [{ bridges: [link] }];
    if (path.endsWith("/control")) {
      delete link.waitingFor;
      setTimeout(() => { link.settingUp = true; }, 1000);
      setTimeout(() => { Object.assign(link, { settingUp: false, rewirePending: false }); }, 5000);
    }
    return null;
  };
  off(box.apps[0]);
  const page = await open("jellyfin?tab=connections");
  const row = page.locator("#connections li");
  await row.getByText("Waiting for Jellyfin to start").waitFor();
  await start(page);
  await row.getByText("Its setup runs again when both apps run.").waitFor();
  await row.getByText("One-way").waitFor({ timeout: 12000 });
  // Then it is left alone.
  const reads = () => box.calls.filter((call) => call.endsWith("/api/bridges")).length;
  const before = reads();
  await later(5000);
  assert.equal(reads(), before);
}));

test("a YouEye app's own settings show when Start is pressed on their own tab, while the app is still starting", options, () => withAppSettings(async ({ box, open }) => {
  const page = await open("notes");
  const own = page.frameLocator("#settings iframe").locator("#own");
  await own.waitFor();
  await turnOff(page);
  await page.locator("#settings").getByText("Notes is off").waitFor();
  await start(page);
  await own.waitFor({ timeout: 10000 });
  await own.fill("typed");
  assert.equal(await page.locator("#settings [role=status]").count(), 0);
  const frames = box.frames;
  await later(3000);
  assert.equal(box.frames, frames, "one that is there is not loaded again");
  assert.equal(await own.inputValue(), "typed");
}));

test("a YouEye app's own settings that never come: help shows, and nothing loads behind it any more", options, () => withAppSettings(async ({ box, open }) => {
  const page = await open("notes");
  await page.frameLocator("#settings iframe").locator("#own").waitFor();
  await turnOff(page);
  await start(page);
  box.frameDownUntil = Infinity;
  await page.getByText("Settings haven’t loaded").waitFor({ timeout: 25000 });
  const frames = box.frames;
  await later(8000);
  assert.equal(box.frames, frames, "the person may be signing in to the app in another tab");
  box.frameDownUntil = 0;
  await page.locator("#settings").getByRole("button", { name: /try again/i }).click();
  await page.frameLocator("#settings iframe").locator("#own").waitFor();
}));

test("what could not be read is read when its tab is opened again", options, () => withAppSettings(async ({ box, open }) => {
  let down = true;
  const ports = { ports: [], containers: ["main"], hostname: null, boxAddress: null, noWebAddress: false };
  const permission = { id: "p", permission: "drive.read", grantType: "always" };
  box.hook = (method, path) => {
    if (down && /\/(bridges|ports|inputs|access|credentials|gpu|jellyfin\/devices|branding\/(user|server)\/jellyfin|permissions\/app\/jellyfin|consents\/app\/jellyfin)$/.test(path)) return no;
    if (path.endsWith("/ports")) return [ports];
    if (path.endsWith("/credentials")) return [{ credentials: [{ id: "main", label: "Admin", username: "admin", password: "secret" }] }];
    if (path.endsWith("/gpu")) return [{ on: false, active: false, required: false, known: true, host: { vendor: "Intel", name: "x" }, use: ["video"] }];
    if (path.endsWith("/permissions/app/jellyfin")) return [{ permissions: [permission] }];
    if (path.endsWith("/consents/app/jellyfin")) return [{ permissions: [] }];
    return null;
  };
  const page = await open("jellyfin");
  for (const id of ["access", "connections", "advanced"]) { await tab(page, id); await page.waitForTimeout(300); }
  await tab(page, "access");
  await page.locator("#permissions").getByText("The permissions you gave Jellyfin could not be read.").waitFor();
  assert.equal(await page.locator("#permissions").getByText("You haven’t given").count(), 0, "not read is not none");
  await tab(page, "connections");
  await page.locator("#connections [role=alert]").waitFor();

  down = false;
  const shows = async (id, ...sections) => {
    await tab(page, id);
    for (const section of sections) await page.locator(section).first().waitFor();
  };
  await shows("overview", "#name-and-icon input");
  await shows("access", "#access [role=switch]", "#default-sign-in", "#permissions button");
  assert.equal(await page.locator("#permissions").getByText("could not be read").count(), 0);
  await shows("connections", "#devices [role=switch]", "#ports");
  await page.locator("#connections").getByText("No connections.").waitFor();
  await shows("advanced", "#inputs input", "#default-look select");
}));

test("permissions stay when a later read of them fails, and Revoke all takes away what was revoked", options, () => withAppSettings(async ({ box, open }) => {
  let ui = true;
  let identity = true;
  let revoked = false;
  box.hook = (method, path) => {
    if (method === "DELETE" && path.endsWith("/consents/app/jellyfin") && identity) return (revoked = true, [{ success: true }]);
    if (revoked && path.endsWith("/consents/app/jellyfin") && identity) return [{ permissions: [] }];
    if (path.endsWith("/permissions/app/jellyfin")) return ui ? [{ permissions: [{ id: "p", permission: "drive.read", grantType: "always" }] }] : no;
    if (path.endsWith("/consents/app/jellyfin")) return identity ? [{ permissions: [{ id: "i", permission: "identity:youeye-id:sign-in", grantType: "always" }] }] : no;
    return null;
  };
  const page = await open("jellyfin?tab=access");
  const rows = page.locator("#permissions").getByRole("button", { name: /^Revoke: / });
  await rows.nth(1).waitFor();
  ui = false;
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await page.waitForTimeout(600);
  assert.equal(await rows.count(), 2);
  await page.locator("#permissions").getByRole("button", { name: "Revoke all" }).click();
  await page.waitForFunction(() => document.querySelectorAll('#permissions button[aria-label^="Revoke: "]').length === 1);
}));

test("an answer asked for earlier never replaces a later one", options, () => withAppSettings(async ({ box, open }) => {
  /** The first request `path` ends with is answered as things were then, `ms` later. */
  const holdFirst = (end, answer, ms = 1500) => {
    let held = false;
    return async (method, path) => {
      if (method !== "GET" || !path.endsWith(end)) return null;
      const then = structuredClone(answer());
      if (!held) { held = true; await later(ms); }
      return Array.isArray(then) ? then : [then];
    };
  };
  const access = () => ({ policy: box.policy, reconciliation: "applied", groups: [], resources: [], siteName: "Home", users: [{ id: "u1", label: "Anna", username: "anna", active: true }] });

  // Who can use it: opened while the app was off, then started.
  off(box.apps[0]);
  box.policy.state = "pending";
  box.hook = holdFirst("/jellyfin/access", access);
  let page = await open("jellyfin?tab=access");
  await start(page);
  await later(1800);
  assert.equal(await page.locator("#access [role=switch]").first().isDisabled(), false);

  // The page itself: a new name reads the apps again just before Start.
  await turnOff(page);
  await tab(page, "overview");
  await page.locator("#name-and-icon input").first().fill("Films");
  box.hook = holdFirst("/apps/unified", () => ({ apps: box.apps }));
  await page.locator("#name-and-icon").getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForTimeout(200);
  await start(page);
  await later(1800);
  assert.ok(await page.getByRole("button", { name: "Restart", exact: true }).isVisible(), "the app runs");
  await page.close();

  // The graphics switch, pressed while a read was on its way.
  let gpu = false;
  let gate = null;
  box.hook = async (method, path) => {
    if (!path.endsWith("/jellyfin/gpu")) return null;
    const view = (on) => ({ on, active: on, required: false, known: true, host: { vendor: "Intel", name: "x" }, use: ["video"] });
    if (method !== "GET") { gpu = true; return [view(true)]; }
    const was = gpu;
    if (gate) await gate;
    return [view(was)];
  };
  page = await open("jellyfin?tab=connections");
  const graphics = page.locator("#devices [role=switch]").last();
  await graphics.waitFor();
  gate = later(1500);
  await lookAgain(page, "connections");
  await graphics.click();
  await later(1800);
  assert.equal(await graphics.getAttribute("aria-checked"), "true");
  await page.close();

  // Connections: the first read fails late, after a later one was shown.
  off(box.apps[0]);
  let first = true;
  box.hook = async (method, path) => {
    if (!path.endsWith("/bridges")) return null;
    if (first) { first = false; await later(1500); return no; }
    return [{ bridges: [{ id: "b1", from: "jellyfin", to: "notes", active: true, direction: "one-way" }] }];
  };
  page = await open("jellyfin?tab=connections");
  await start(page);
  await page.locator("#connections li").getByText("One-way").waitFor();
  await later(1800);
  assert.ok(await page.locator("#connections li").getByText("One-way").isVisible());
  await page.close();

  // Away from home: the first read, from when the app ran, comes after Turn off.
  const away = box.apps.find((app) => app.id === "tailscale");
  box.hook = holdFirst("/tailscale/remote-access", () => ({ network: "Tailscale", box: "box", routes: "advertised", homeNetwork: false, homeCidr: "192.0.2.0/24",
    boxAddress: "192.0.2.1", exitNode: false, exitNodeOffered: false, domain: null,
    status: { state: away.enabled ? "connected" : "stopped", account: "a@example.org", checkedAt: "2026-12-01T00:00:00Z" } }));
  page = await open("tailscale?tab=access");
  await turnOff(page);
  const section = page.locator("#away-from-home");
  await section.waitFor();
  const shown = await section.innerText();
  await later(1800);
  assert.equal(await section.innerText(), shown);
}));

test("an app that is still starting is said to run once it does, without a reload", options, () => withAppSettings(async ({ box, open }) => {
  const app = box.apps[0];
  app.appHealthState = "starting";
  const page = await open("jellyfin");
  const header = page.locator("header#overview");
  await header.getByText(/starting/i).waitFor();
  app.appHealthState = "healthy";
  await header.getByText(/starting/i).waitFor({ state: "detached", timeout: 8000 });
}));

test("a start or restart that did not work says why, and what came right after all is no error", options, () => withAppSettings(async ({ box, open }) => {
  const app = off(appOf(box, "jellyfin"));
  let answer = [{ success: false, status: "stopped", message: "jellyfin started", error: "Failed to start jellyfin: no space left" }, 207];
  box.hook = (method, path) => {
    if (!path.endsWith("/control")) return null;
    Object.assign(app, { enabled: true, desiredState: "running" });
    return answer;
  };
  const page = await open("jellyfin");
  const alert = header(page).locator("[role=alert]");
  await page.getByRole("button", { name: "Start app", exact: true }).click();
  await alert.getByText("no space left").waitFor();
  // The next one: its answer was lost, and the app came up.
  answer = [{ error: "gateway timeout" }, 504];
  await page.getByRole("button", { name: "Start app", exact: true }).click();
  await alert.getByText("gateway timeout").waitFor();
  app.status = "running";
  await page.getByRole("button", { name: "Restart", exact: true }).waitFor({ timeout: 8000 });
  assert.equal(await alert.count(), 0);
  // A restart that was refused stays said: the app ran before it too.
  answer = [{ error: "another operation is running" }, 409];
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await alert.getByText("another operation is running").waitFor();
}));

test("a start that worked is not called failed when the page can't be read again", options, () => withAppSettings(async ({ box, open }) => {
  off(box.apps[0]);
  const page = await open("jellyfin");
  await page.route("**/api/apps/unified", (route) => route.abort());
  await page.getByRole("button", { name: "Start app", exact: true }).click();
  await page.waitForTimeout(800);
  assert.equal(await page.locator("header#overview [role=alert]").count(), 0);
}));

test("a tab opened while the app restarts takes nothing away: the app's own settings keep what was typed", options, () => withAppSettings(async ({ box, open }) => {
  const page = await open("notes");
  const own = page.frameLocator("#settings iframe").locator("#own");
  await own.fill("typed");
  const app = appOf(box, "notes");
  box.hook = async (method, path) => {
    if (!path.endsWith("/control")) return null;
    // As it is for a moment in every restart, whoever asks.
    app.status = "stopped";
    await later(1200);
    app.status = "running";
    return null;
  };
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await later(200);
  await tab(page, "access");
  await later(300);
  await header(page).getByText("Notes is restarting").waitFor();
  assert.equal(await page.getByRole("button", { name: "Start app", exact: true }).count(), 0);
  await later(1500);
  await tab(page, "app-settings");
  assert.equal(await own.inputValue(), "typed");
  assert.equal(box.frames, 1);
}));

test("an app that is updated or restarted by the box is said to run once it does, and its page keeps what was typed", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "notes");
  Object.assign(app, { status: "stopped", appHealthState: "maintenance" });
  let page = await open("notes");
  await header(page).getByText("Notes is being updated.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Start app", exact: true }).count(), 0, "an update is not a reason to start it");
  Object.assign(app, { status: "running", appHealthState: "running" });
  await page.frameLocator("#settings iframe").locator("#own").waitFor({ timeout: 15000 });
  assert.equal(await header(page).locator("[role=status]").count(), 0);
  await page.close();

  // Stopped for a moment, without a word why: said to be off, with Start, until it runs.
  app.status = "stopped";
  page = await open("notes");
  await header(page).getByRole("button", { name: "Start app", exact: true }).waitFor();
  app.status = "running";
  await header(page).getByRole("button", { name: "Restart", exact: true }).waitFor({ timeout: 8000 });
  // And again, with its own settings in use: they stay.
  const own = page.frameLocator("#settings iframe").locator("#own");
  await own.fill("typed");
  app.appHealthState = "starting";
  await page.locator("#app-tab-overview").click();
  await page.locator("#name-and-icon input").first().fill("Mine");
  await page.locator("#name-and-icon").getByRole("button", { name: "Save", exact: true }).click();
  await header(page).getByText("is starting").waitFor();
  app.status = "stopped";
  await later(6000);
  Object.assign(app, { status: "running", appHealthState: "running" });
  await header(page).getByText("is starting").waitFor({ state: "detached", timeout: 8000 });
  await page.locator("#app-tab-app-settings").click();
  assert.equal(await own.inputValue(), "typed");
}));

test("a YouEye app's own settings show once it runs, also when the page was opened while the box started it", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "notes");
  app.appHealthState = "starting";
  box.frameDownUntil = Date.now() + 8000;
  const page = await open("notes");
  setTimeout(() => { app.appHealthState = "running"; }, 8000);
  await page.frameLocator("#settings iframe").locator("#own").waitFor({ timeout: 20000 });
}));

test("Name and icon: a second answer or a failed one takes no typed name away, and Reset stays when its read fails", options, () => withAppSettings(async ({ box, open }) => {
  for (const second of ["late", "fails"]) {
    let asked = 0;
    box.hook = async (method, path) => {
      if (method !== "GET" || !path.includes("/branding/user/")) return null;
      const mine = ++asked;
      await later(800);
      return second === "fails" && mine === 2 ? no : null;
    };
    const page = await open("jellyfin");
    await lookAgain(page, "overview");
    const name = page.locator("#name-and-icon input").first();
    await name.fill("Films");
    await later(1500);
    assert.equal(await name.inputValue(), "Films", `the second answer: ${second}`);
    await page.close();
  }
  box.names.jellyfin = "Films";
  box.hook = null;
  const page = await open("jellyfin");
  const name = page.locator("#name-and-icon input").first();
  await page.waitForFunction(() => document.querySelector("#name-and-icon input")?.value === "Films");
  box.hook = (method, path) => {
    if (!path.includes("/branding/user/")) return null;
    if (method === "DELETE") { delete box.names.jellyfin; return [{}]; }
    return no;
  };
  await page.locator("#name-and-icon").getByRole("button", { name: /reset/i }).click();
  await page.locator("#name-and-icon [role=status]").waitFor();
  assert.equal(await name.inputValue(), "");
}));

test("an app list that can't be read is not an answer: said, asked again, and nothing on the page goes with it", options, () => withAppSettings(async ({ box, open }) => {
  const lists = /\/apps\/(unified|drawer)$/;
  // One of the two, then both, as the page opens.
  for (const [down, app] of [[/\/apps\/unified$/, "jellyfin"], [lists, "jellyfin"]]) {
    let away = true;
    box.hook = (method, path) => away && down.test(path) ? no : null;
    const page = await open(app, { wait: false });
    await page.getByText("This app’s state could not be read.").waitFor();
    assert.equal(await page.getByText("isn’t installed").count(), 0);
    away = false;
    await page.locator("[role=tab]").first().waitFor({ timeout: 8000 });
    await page.close();
  }
  // A list without the app, while its page is open (the box could not read its records).
  box.hook = null;
  const page = await open("jellyfin?tab=advanced");
  await page.locator("input[name=API_KEY]").fill("typed");
  box.hook = (method, path) => path.endsWith("/apps/unified") ? [{ apps: box.apps.filter((app) => app.id !== "jellyfin") }] : null;
  await tab(page, "overview");
  await page.locator("#name-and-icon input").first().fill("Films");
  await page.locator("#name-and-icon").getByRole("button", { name: "Save", exact: true }).click();
  await later(600);
  await tab(page, "advanced");
  assert.equal(await page.locator("input[name=API_KEY]").inputValue(), "typed");
}));

test("away from home: an error just after Start is asked about again", options, () => withAppSettings(async ({ box, open }) => {
  let state = "stopped";
  off(appOf(box, "tailscale"));
  box.hook = (method, path) => {
    if (path.endsWith("/control")) { state = "unknown"; setTimeout(() => { state = "connected"; }, 1500); }
    return path.endsWith("/tailscale/remote-access") ? [{ network: "Tailscale", box: "box", routes: "advertised", homeNetwork: false, homeCidr: "192.0.2.0/24",
      boxAddress: "192.0.2.1", exitNode: false, exitNodeOffered: false, domain: null, status: { state, account: "a@example.org", checkedAt: "2026-12-01T00:00:00Z" } }] : null;
  };
  const page = await open("tailscale?tab=access");
  const section = page.locator("#away-from-home");
  await section.waitFor();
  await start(page);
  await section.getByText("a@example.org").waitFor({ timeout: 8000 });
}));

test("a state that passes is followed until the app is well: not responding, in part, stopping again and again, access pending", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "jellyfin");
  for (const [state, words] of [[{ appHealthState: "unhealthy" }, "isn’t responding"], [{ status: "partial" }, "Only part of"],
    [{ appHealthState: "crash-looping" }, "keeps stopping"], [{ serviceCredentialState: "pending" }, "Service access is pending"]]) {
    Object.assign(app, { appHealthState: "starting" });
    const page = await open("jellyfin");
    await header(page).getByText("is starting").waitFor();
    Object.assign(app, { appHealthState: "running" }, state);
    await header(page).getByText(words).waitFor({ timeout: 8000 });
    Object.assign(app, { status: "running", appHealthState: "running", serviceCredentialState: "ready" });
    await header(page).locator("[role=status]").waitFor({ state: "detached", timeout: 8000 });
    await page.close();
  }
}));

test("what takes long is still followed: a slow start, and lists that could not be read for a long time", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "jellyfin");
  app.appHealthState = "starting";
  const page = await open("jellyfin");
  await fast(page);
  await page.reload();
  await header(page).getByText("is starting").waitFor();
  await askedAgain(box, 40);
  app.appHealthState = "running";
  await header(page).locator("[role=status]").waitFor({ state: "detached" });
  const well = asked(box, "/apps/unified");
  await later(1500);
  assert.equal(asked(box, "/apps/unified"), well, "an app that runs is not asked about");

  let away = true;
  box.hook = (method, path) => away && /\/apps\/(unified|drawer)$/.test(path) ? no : null;
  await page.reload();
  await page.getByText("The page tries again by itself.").waitFor();
  await askedAgain(box, 40);
  away = false;
  await page.locator("[role=tab]").first().waitFor();
}));

test("an app that was removed is said to be gone: a removal whose answer was lost, and one made in another window", options, () => withAppSettings(async ({ box, open }) => {
  const remove = (id) => { box.apps = box.apps.filter((app) => app.id !== id); };
  let page = await open("jellyfin?tab=advanced");
  box.hook = (method, path) => {
    if (!path.endsWith("/market/uninstall")) return null;
    remove("jellyfin");
    return [{ error: "gateway timeout" }, 504];
  };
  await page.locator("#uninstall").getByRole("button").click();
  await page.locator("[role=dialog]").getByRole("button", { name: /uninstall/i }).last().click();
  await page.getByText("isn’t installed").waitFor({ timeout: 20000 });
  assert.equal(await page.getByRole("button", { name: "Restart", exact: true }).count(), 0);
  await page.close();

  box.hook = (method, path) => path.endsWith("/tailscale/control") ? [{ error: "App not found" }, 404] : null;
  page = await open("tailscale");
  remove("tailscale");
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await page.getByText("isn’t installed").waitFor({ timeout: 20000 });
}));

test("while an app is updated its page doesn't wait for the AI answer, and has it after the update", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "jellyfin");
  Object.assign(app, { status: "stopped", appHealthState: "maintenance" });
  box.ai = connectedAI();
  // (The box holds this answer until the update lets go of the app, half a minute at most.)
  box.hook = async (method, path) => {
    if (!path.endsWith("/jellyfin/ai") || app.appHealthState !== "maintenance") return null;
    await later(6000);
    return [{ error: "busy" }, 409];
  };
  const page = await open("jellyfin?tab=connections", { wait: false });
  await header(page).getByText("Jellyfin is being updated.").waitFor({ timeout: 3000 });
  await later(6500);
  Object.assign(app, { status: "running", appHealthState: "running" });
  await page.locator("#ai").waitFor({ timeout: 15000 });
}));

test("what an app was given after the page opened is there when Access is opened", options, () => withAppSettings(async ({ box, open }) => {
  let given = [];
  box.hook = (method, path) => path.endsWith("/consents/app/notes") ? [{ permissions: given }] : null;
  const page = await open("notes");
  await tab(page, "access");
  await page.locator("#permissions").getByText("haven’t given").waitFor();
  given = [{ id: "i", permission: "identity:youeye-id:sign-in", grantType: "always" }];
  await lookAgain(page, "access");
  await page.locator("#permissions").getByText("haven’t given").waitFor({ state: "detached" });
}));

test("the reader stays on the tab the page opened with when the app's own settings come later", options, () => withAppSettings(async ({ box, open }) => {
  let away = true;
  box.hook = (method, path) => away && path.endsWith("/apps/drawer") ? no : null;
  const page = await open("notes");
  const name = page.locator("#name-and-icon input").first();
  await name.fill("My n");
  away = false;
  await page.locator("#app-tab-app-settings").waitFor({ timeout: 8000 });
  assert.equal(await name.isVisible(), true);
  assert.equal(await name.inputValue(), "My n");
  // Both ways from there, and the address says which.
  await tab(page, "app-settings");
  await page.frameLocator("#settings iframe").locator("#own").waitFor();
  assert.match(page.url(), /tab=app-settings/);
  await tab(page, "overview");
  assert.equal(await name.isVisible(), true);
  assert.match(page.url(), /tab=overview/);
}));

test("nothing else can be started while the app is being removed", options, () => withAppSettings(async ({ box, open }) => {
  let answer;
  box.uninstall = { promise: new Promise((done) => { answer = done; }) };
  const page = await open("jellyfin?tab=advanced");
  await page.locator("#uninstall").getByRole("button").click();
  await page.locator("[role=dialog]").getByRole("button", { name: /uninstall/i }).last().click();
  for (const name of ["Restart", "Turn off"]) await page.locator("header#overview button:disabled", { hasText: name }).waitFor();
  answer([{ errors: ["busy"] }, 409]);
  for (const name of ["Restart", "Turn off"]) await page.locator("header#overview button:enabled", { hasText: name }).waitFor();
}));

test("lists that could not be read just after a start are read a little later", options, () => withAppSettings(async ({ box, open }) => {
  off(appOf(box, "jellyfin"));
  let away = false;
  box.hook = (method, path) => {
    if (path.endsWith("/control")) { away = true; setTimeout(() => { away = false; }, 1500); }
    return away && /\/apps\/(unified|drawer)$/.test(path) ? no : null;
  };
  const page = await open("jellyfin");
  await page.getByRole("button", { name: "Start app", exact: true }).click();
  await page.getByRole("button", { name: "Restart", exact: true }).waitFor({ timeout: 10000 });
}));

test("Access: a change that is saved but not applied is followed until it is", options, () => withAppSettings(async ({ box, open }) => {
  let applied = true;
  box.hook = (method, path, body) => {
    if (!path.endsWith("/jellyfin/access")) return null;
    if (method === "PUT") { Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 }); applied = false; }
    return [{ policy: box.policy, reconciliation: applied ? "applied" : "pending", groups: [], resources: [], siteName: "Home",
      users: [{ id: "u1", label: "Anna", username: "anna", active: true }] }];
  };
  const page = await open("jellyfin?tab=access");
  await fast(page);
  await page.reload();
  const access = page.locator("#access");
  // Who may enter.
  await access.locator("select").first().selectOption("all_users");
  await access.getByRole("button", { name: "Save app access" }).click();
  await access.getByText("access remains pending").waitFor();
  applied = true;
  await access.getByText("access remains pending").waitFor({ state: "detached" });
  // Open to everyone, applied only after the page had said that it takes long.
  await access.getByRole("switch").last().click();
  await access.getByText("saved but not applied yet").waitFor();
  applied = true;
  await access.locator("[role=alert]").waitFor({ state: "detached" });
  assert.equal(await access.getByRole("switch").last().getAttribute("aria-checked"), "false");
}));

test("Updates says what the list says when that changed while the page was open", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "blocked");
  const source = { sourceId: "s", sourceName: "S" };
  box.hook = (method, path) => path.endsWith("/market/app/blocked") ? [{ app: { id: "blocked", name: "Blocked", version: "1.0", ...source }, variants: [],
    installed: { ...source, sourceAddress: "", version: "1.0", updateBlocked: app.updateBlocked } }] : null;
  const page = await open("blocked?tab=updates");
  const updates = page.locator("#updates");
  await updates.getByText("No update source").first().waitFor();
  const was = app.updateBlocked;
  app.updateBlocked = null;
  await lookAgain(page, "updates");
  await updates.getByText("No update source").first().waitFor({ state: "detached" });
  app.updateBlocked = was;
  await lookAgain(page, "updates");
  await updates.getByText("No update source").first().waitFor();
  await later(500);
  const calls = asked(box, "/market/app/blocked");
  await later(1000);
  assert.equal(asked(box, "/market/app/blocked"), calls);
}));

test("a household member's page, which has no tabs, asks again for what it could not read", options, () => withAppSettings(async ({ box, open }) => {
  let away = true;
  box.hook = (method, path) => away && path.includes("/permissions/app/") ? no : null;
  const page = await open("notes?member", { wait: false });
  const permissions = page.locator("#permissions");
  await permissions.getByText("could not be read").waitFor();
  away = false;
  await permissions.getByText("haven’t given").waitFor({ timeout: 8000 });
}));

test("an app that is off says that it is off, and nothing of its last health check", options, () => withAppSettings(async ({ box, open }) => {
  Object.assign(off(appOf(box, "jellyfin")), { appHealthState: "unknown", healthDetail: "Intentionally stopped by administrator" });
  const page = await open("jellyfin");
  assert.doesNotMatch(await header(page).locator("[role=status]").innerText(), /Intentionally/);
  Object.assign(appOf(box, "notes"), { appHealthState: "unhealthy", healthDetail: "HTTP 502 from the app" });
  const notes = await open("notes?tab=overview");
  await header(notes).getByText("HTTP 502").waitFor();
  await turnOff(notes);
  assert.doesNotMatch(await header(notes).innerText(), /502/);
}));

test("a Turn off that ended halfway says why, until the app is off", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "jellyfin");
  // The box records the wish first, and lists an app that is not enabled as stopped, whatever its containers do.
  box.hook = (method, path) => path.endsWith("/control") ? (Object.assign(off(app), { containers: [{ name: "jellyfin", status: "running" }] }),
    [{ success: false, error: "Failed to stop it: device busy" }, 207]) : null;
  const page = await open("jellyfin?tab=overview");
  await turnOff(page);
  await header(page).locator("[role=alert]").getByText("device busy").waitFor();
  off(app);
  await lookAgain(page, "overview");
  await header(page).locator("[role=alert]").waitFor({ state: "detached" });
}));

test("a start whose answer was lost: the open tab shows what the box has", options, () => withAppSettings(async ({ box, open }) => {
  const app = off(appOf(box, "jellyfin"));
  box.ai = { ...connectedAI(), enabled: false };
  box.policy.state = "pending";
  box.hook = (method, path) => {
    if (!path.endsWith("/control")) return null;
    Object.assign(app, { status: "running", enabled: true, desiredState: "running", containers: [{ name: "jellyfin", status: "running" }] });
    box.ai.enabled = true;
    Object.assign(box.policy, { state: "ready", revision: box.policy.revision + 1 });
    return [{ error: "timeout" }, 504];
  };
  const page = await open("jellyfin?tab=connections");
  await page.locator('#ai [role=switch][aria-checked="false"]').waitFor();
  await start(page);
  await page.locator('#ai [role=switch][aria-checked="true"]').waitFor();
  assert.equal(await header(page).locator("[role=alert]").count(), 0);
}));

test("a restart that failed says so until the app is seen down and up again", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "jellyfin");
  box.hook = (method, path) => path.endsWith("/control") ? [{ error: "The box is busy" }, 409] : null;
  const page = await open("jellyfin?tab=overview");
  const alert = header(page).locator("[role=alert]");
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await alert.getByText("The box is busy").waitFor();
  await lookAgain(page, "overview");
  await later(500);
  assert.equal(await alert.count(), 1);
  box.hook = (method, path) => {
    if (!path.endsWith("/control")) return null;
    Object.assign(app, { status: "stopped", containers: [{ name: "jellyfin", status: "stopped" }] });
    return [{ success: false, error: "Its start timed out" }, 207];
  };
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await alert.getByText("Its start timed out").waitFor();
  await page.getByRole("button", { name: "Start app", exact: true }).waitFor();
  Object.assign(app, { status: "running", containers: [{ name: "jellyfin", status: "running" }] });
  await alert.waitFor({ state: "detached", timeout: 8000 });
}));

test("a change that went through though its answer was lost is shown, and its error goes", options, () => withAppSettings(async ({ box, open }) => {
  const lost = [{ error: "gateway timeout" }, 504];
  box.ai = { ...connectedAI(), enabled: false };
  let took = true;
  box.hook = (method, path, body) => {
    if (method !== "PUT") return null;
    if (path.endsWith("/jellyfin/ai")) { if (took) box.ai.enabled = body.action === "enable"; return lost; }
    if (path.endsWith("/jellyfin/access")) { if (took) Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 }); return lost; }
    return null;
  };
  const page = await open("jellyfin?tab=connections");
  await page.locator("#ai [role=switch]").click();
  await page.locator('#ai [role=switch][aria-checked="true"]').waitFor();
  assert.equal(await page.locator("#ai [role=alert]").count(), 0);
  // One that did not go through stays said, also at the next look.
  took = false;
  await page.locator("#ai [role=switch]").click();
  await page.locator("#ai [role=alert]").waitFor();
  await lookAgain(page, "connections");
  await later(500);
  assert.equal(await page.locator("#ai [role=alert]").count(), 1);

  await tab(page, "access");
  const access = page.locator("#access");
  const onlyUsers = access.getByRole("switch").last();
  await onlyUsers.click();
  await access.locator("[role=alert]").waitFor();
  assert.equal(await onlyUsers.getAttribute("aria-checked"), "true");
  took = true;
  await onlyUsers.click();
  await access.locator('[role=switch][aria-checked="false"]').last().waitFor();
  await access.locator("[role=alert]").waitFor({ state: "detached" });
  await access.locator("select").first().selectOption("all_users");
  await access.getByRole("button", { name: "Save app access" }).click();
  await access.getByRole("button", { name: "Save app access", disabled: false }).waitFor();
  assert.equal(await access.locator("select").first().inputValue(), "all_users");
  assert.equal(await access.locator("[role=alert]").count(), 0);
  assert.equal(box.policy.mode, "all_users");
}));

// Every switch of the page, with the change made and its answer lost: the connection is away for a while, or the box is
// still at it when the page reads again. Then the switch shows what the box has, and nothing stays in red.
const lan = (on) => ({ appId: "jellyfin", lanAccess: on, recorded: true, asks: true, reason: "Finds TVs.", joined: false, internet: true, awayFromHome: false });
const away = (on) => ({ network: "Tailscale", box: "box", routes: "advertised", homeNetwork: on, homeCidr: "192.0.2.0/24", boxAddress: "192.0.2.2", exitNode: false, exitNodeOffered: false, status: { state: "connected" } });
for (const [what, { at, end, section, name, answer, start: from = false, method = "PUT" }] of Object.entries({
  "Away from home, the whole home network": { at: "tailscale?tab=access", end: "/tailscale/remote-access", section: "#away-from-home", answer: away },
  "a port": { at: "jellyfin?tab=connections", end: "/jellyfin/ports", section: "#ports", answer: (on) => ({ ports: [{ name: "web", description: "Its web page", protocol: "tcp", host: 8080, open: on }], containers: ["main"] }) },
  "reaching the home network": { at: "jellyfin?tab=connections", end: "/jellyfin/network", section: "#devices", method: "POST", answer: lan },
  "its own address at home": { at: "jellyfin?tab=connections", end: "/jellyfin/devices", section: "#devices", method: "POST",
    answer: (on) => ({ appId: "jellyfin", usb: [], missing: [], lan: { reason: "Finds TVs.", enabled: on, refused: false, address: "192.0.2.7", homeNetwork: { kind: "wired" } } }) },
  "the GPU": { at: "jellyfin?tab=connections", end: "/jellyfin/gpu", section: "#devices", method: "PATCH",
    answer: (on) => ({ use: ["video"], required: false, on, active: on, host: { vendor: "intel" }, known: true }) },
  "sign-in with the box": { at: "jellyfin?tab=access", end: "/jellyfin/sign-in", section: "#access", name: /default|sign/i, answer: (on) => ({ available: true, enabled: on }) },
  "updating by itself": { at: "jellyfin?tab=updates", end: "/jellyfin/auto-update", section: "#updates", method: "PATCH", answer: (on) => ({ autoUpdate: on }) },
})) {
  test(`${what}: the answer to a change is lost, and the page shows what the box has`, options, () => withAppSettings(async ({ box, open }) => {
    let on = from;
    let answers = true;
    // The box makes the change a little later than the page can ask again, and the connection is away before that.
    let lose = "slow";
    box.hook = (asked, path) => {
      if (asked === method && path.endsWith(end)) {
        if (lose === "slow") setTimeout(() => { on = !from; }, 2500);
        else { on = from; answers = false; setTimeout(() => { answers = true; }, 3000); }
        return [{ error: "gateway timeout" }, 504];
      }
      if (!answers) return no;
      return path.endsWith(end) ? [answer(on)] : null;
    };
    const page = await open(at);
    const part = page.locator(section);
    const control = name ? part.getByRole("switch", { name }).first() : part.getByRole("switch").first();
    await control.waitFor();
    const label = await control.getAttribute("aria-label");
    const shows = (value) => (label ? part.getByRole("switch", { name: label, exact: true, checked: value })
      : part.getByRole("switch", { checked: value })).first().waitFor({ timeout: 15000 });
    await shows(from);
    await control.click();
    await part.getByText("gateway timeout").first().waitFor();
    await shows(!from);
    await part.getByText("gateway timeout").first().waitFor({ state: "detached" });
    lose = "away";
    await control.click();
    await part.getByText("gateway timeout").first().waitFor();
    await shows(from);
    await part.getByText("gateway timeout").first().waitFor({ state: "detached" });
  }));
}

test("Access and AI: the answer to a change is lost with the connection, and the page shows what the box has once it is back", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = { ...connectedAI(), enabled: false };
  let answers = true;
  const drop = () => { answers = false; setTimeout(() => { answers = true; }, 3000); return [{ error: "gateway timeout" }, 504]; };
  box.hook = (method, path, body) => {
    if (method === "PUT" && path.endsWith("/jellyfin/ai")) { box.ai.enabled = body.action === "enable"; return drop(); }
    if (method === "PUT" && path.endsWith("/jellyfin/access")) { Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 }); return drop(); }
    return answers ? null : no;
  };
  const page = await open("jellyfin?tab=connections");
  await page.locator("#ai [role=switch]").click();
  await page.locator("#ai [role=alert]").waitFor();
  await page.locator('#ai [role=switch][aria-checked="true"]').waitFor({ timeout: 15000 });
  assert.equal(await page.locator("#ai [role=alert]").count(), 0);
  await tab(page, "access");
  const access = page.locator("#access");
  await access.getByRole("switch").last().click();
  await access.locator("[role=alert]").waitFor();
  await access.locator('[role=switch][aria-checked="false"]').last().waitFor({ timeout: 15000 });
  assert.equal(await access.locator("[role=alert]").count(), 0);
}));

test("Signing in with the box only, automatic recovery and a connection: the answer to a change is lost, and the page shows what the box has", options, () => withAppSettings(async ({ box, open }) => {
  // The box makes each change a little later than the page asks again.
  const slow = (change) => { setTimeout(change, 2500); return [{ error: "gateway timeout" }, 504]; };
  let only = false;
  let grants = [{ id: "g1", appId: "jellyfin", hosts: ["films.example"], blanket: false, active: true }];
  let link = { id: "l1", from: "jellyfin", to: "notes", entry: "type:page", on: true };
  const access = () => ({ policy: box.policy, reconciliation: "applied", groups: [], resources: [], siteName: "Home", youeyeSignInOnly: { on: only },
    users: [{ id: "u1", label: "Anna", username: "anna", active: true }] });
  box.hook = (method, path, body) => {
    if (path.endsWith("/jellyfin/access")) return method === "PUT" ? slow(() => { only = body.on; }) : [access()];
    if (path.endsWith("/health-policy")) return slow(() => { box.apps[0].autoRestart = body.autoRestart; });
    if (path.endsWith("/internet-grants/g1")) return slow(() => { grants = []; });
    if (path.endsWith("/internet-grants")) return [grants];
    if (path.endsWith("/bridges/links")) return method === "POST" ? slow(() => { link = { ...link, on: body.on }; }) : [{ links: [link] }];
    return null;
  };
  const page = await open("jellyfin?tab=access");
  /** `act` makes a change whose answer is lost: that is said, `shown` comes by itself and it is said no more. */
  const lost = async (part, act, shown) => {
    await act();
    await part.getByText("gateway timeout").first().waitFor();
    await shown().waitFor({ timeout: 15000 });
    await part.getByText("gateway timeout").first().waitFor({ state: "detached" });
  };
  const signIn = page.locator("#access").getByRole("switch", { name: /^Sign in with/ });
  await lost(page.locator("#access"), () => signIn.click(), () => page.locator("#access").getByRole("switch", { name: /^Sign in with/, checked: true }));

  await tab(page, "connections");
  const connections = page.locator("#connections");
  await lost(connections, () => connections.getByRole("button", { name: "Turn off" }).click(), () => connections.getByRole("button", { name: "Turn on" }));
  await lost(connections, async () => {
    await connections.locator("li").filter({ hasText: "films.example" }).getByRole("button").click();
    await page.getByRole("dialog").getByRole("button").last().click();
  }, () => connections.locator("li:only-child"));
  assert.equal(await connections.getByText("films.example").count(), 0);

  await tab(page, "advanced");
  const recovery = page.getByRole("switch", { name: /recovery/i });
  if (!await recovery.isVisible()) await page.locator("summary").filter({ hasText: /./ }).last().click();
  await lost(page.locator("body"), () => recovery.click(), () => page.getByRole("switch", { name: /recovery/i, checked: false }));
}));

// The cases of a fix's review, each with time running fast in the page (a look every 0.1 s, later one every 0.6 s).
const gone = [{ error: "gateway timeout" }, 504];
const openFast = async (open, at) => { const page = await open(at); await fast(page); await page.reload(); return page; };
const said = (part, count = 1) => part.page().waitForFunction(([id, wanted]) =>
  (document.getElementById(id).innerText.match(/gateway timeout/g) ?? []).length === wanted, [part.id, count]);
const section = (page, id) => Object.assign(page.locator(`#${id}`), { id });
const gpuOf = (on) => ({ use: ["video"], required: false, on, active: on, host: { vendor: "intel" }, known: true });
const signsIn = (box, on, more = {}) => ({ policy: box.policy, reconciliation: "applied", groups: [], resources: [], siteName: "Home", youeyeSignInOnly: { on },
  users: [{ id: "u1", label: "Anna", username: "anna", active: true }], ...more });

test("a lost answer: a port the admin added, closed, leaves the list and its error goes", options, () => withAppSettings(async ({ box, open }) => {
  let ports = [{ name: "tcp-9000", protocol: "tcp", host: 9000, containerPort: 9000, open: true, source: "owner" }];
  box.hook = (method, path) => !path.endsWith("/jellyfin/ports") ? null : method === "PUT" ? (setTimeout(() => { ports = []; }, 800), gone) : [{ ports, containers: ["main"] }];
  const page = await openFast(open, "jellyfin?tab=connections");
  const part = section(page, "ports");
  await part.getByRole("switch").click();
  await said(part);
  await part.locator("li").waitFor({ state: "detached" });
  await said(part, 0);
}));

test("a lost answer: the box needs minutes, and the switch pressed again meanwhile is refused as busy", options, () => withAppSettings(async ({ box, open }) => {
  let on = false;
  let tries = 0;
  box.hook = (method, path) => !path.endsWith("/jellyfin/gpu") ? null
    : method === "PATCH" ? (tries++ ? [{ error: "The app is busy" }, 409] : gone) : [gpuOf(on)];
  const page = await openFast(open, "jellyfin?tab=connections");
  const part = section(page, "devices");
  const gpu = part.getByRole("switch").first();
  await gpu.click();
  await said(part);
  await later(2500);
  await gpu.click();
  await part.getByText("The app is busy").waitFor();
  await later(2500);
  assert.equal(await gpu.getAttribute("aria-checked"), "false");
  on = true;
  await part.locator('[role=switch][aria-checked="true"]').first().waitFor();
  await part.locator("[role=alert]").waitFor({ state: "detached" });
}));

test("a lost answer: a change taken back when the app's restart failed is said again", options, () => withAppSettings(async ({ box, open }) => {
  let on = false;
  box.hook = (method, path) => !path.endsWith("/jellyfin/access") ? null : method === "PUT" ? (on = true, gone) : [signsIn(box, on)];
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  const signIn = part.getByRole("switch").first();
  await signIn.click();
  await said(part, 0);
  await later(300);
  assert.equal(await signIn.getAttribute("aria-checked"), "true");
  on = false;
  await said(part);
  assert.equal(await signIn.getAttribute("aria-checked"), "false");
}));

test("a lost answer in Access is still looked for after another change there, and Default sign-in follows it", options, () => withAppSettings(async ({ box, open }) => {
  let on = true;
  box.hook = (method, path, body) => {
    if (path.endsWith("/market/credentials")) return [{ credentials: on ? [] : [{ label: "Its sign-in", username: "admin", password: "x" }] }];
    if (!path.endsWith("/jellyfin/access")) return null;
    if (method === "PUT" && body.action) return gone;
    if (method === "PUT") Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 });
    return [signsIn(box, on)];
  };
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  await part.getByRole("switch").first().click();
  await said(part);
  await part.locator("select").first().selectOption("all_users");
  await part.getByRole("button", { name: "Save app access" }).click();
  await part.getByRole("button", { name: "Save app access", disabled: false }).waitFor();
  await later(500);
  await said(part);
  on = false;
  await said(part, 0);
  assert.equal(await part.getByRole("switch").first().getAttribute("aria-checked"), "false");
  await page.locator("#default-sign-in").getByText("admin", { exact: true }).waitFor();
}));

test("a refusal stays said when an older change of the section is found made", options, () => withAppSettings(async ({ box, open }) => {
  let joined = false;
  box.hook = (method, path) => {
    if (path.endsWith("/jellyfin/devices")) return method === "POST" ? gone
      : [{ appId: "jellyfin", usb: [], missing: [], lan: { reason: "Finds TVs.", enabled: joined, refused: false, address: "192.0.2.7", homeNetwork: { kind: "wired" } } }];
    if (path.endsWith("/jellyfin/network")) return method === "POST" ? [{ error: "Refused for a reason" }, 400] : [lan(false)];
    return null;
  };
  const page = await openFast(open, "jellyfin?tab=connections");
  const part = section(page, "devices");
  await part.getByRole("switch").nth(1).click();
  await said(part);
  await part.getByRole("switch").nth(0).click();
  await part.getByText("Refused for a reason").waitFor();
  joined = true;
  await said(part, 0);
  await later(500);
  assert.equal(await part.getByText("Refused for a reason").count(), 1);
}));

/** Some looks later (five seconds of the page's time each): nothing in this section says that something failed. */
const quiet = async (part) => { await later(1600); assert.deepEqual(await part.locator("[role=alert]").allInnerTexts(), []); };

test("a lost answer, found, and then undone on purpose: a connection approved and disconnected, and the other way round", options, () => withAppSettings(async ({ box, open }) => {
  const suggestion = { id: "bridge-jellyfin-notes", type: "bridge", fromAppId: "jellyfin", targetAppId: "notes", targetInstalled: true, dismissed: false, title: "x", description: "y" };
  let connected = false;
  let answer = gone;
  box.hook = (method, path) => {
    if (path.endsWith("/suggestions")) { if (method === "GET") return [connected ? [] : [suggestion]]; connected = true; return answer; }
    if (path.endsWith("/bridges/jellyfin-to-notes") && method === "DELETE") { connected = false; return answer; }
    return path.endsWith("/bridges") ? [{ bridges: connected ? [{ id: "jellyfin-to-notes", from: "jellyfin", to: "notes", active: true, direction: "one-way" }] : [] }] : null;
  };
  const page = await openFast(open, "jellyfin?tab=connections");
  const part = section(page, "connections");
  const press = async (name) => {
    await part.getByRole("button", { name }).click();
    if (name === "Disconnect") await page.getByRole("dialog").getByRole("button").last().click();
  };
  await press("Approve");
  await part.getByRole("button", { name: "Disconnect" }).waitFor();
  await said(part, 0);
  answer = [{ ok: true }];
  await press("Disconnect");
  await part.getByRole("button", { name: "Approve" }).waitFor();
  await quiet(part);
  await press("Approve");
  await part.getByRole("button", { name: "Disconnect" }).waitFor();
  answer = gone;
  await press("Disconnect");
  await part.getByRole("button", { name: "Approve" }).waitFor();
  await said(part, 0);
  answer = [{ ok: true }];
  await press("Approve");
  await part.getByRole("button", { name: "Disconnect" }).waitFor();
  await quiet(part);
}));

test("a lost answer, found, and then undone by another change: a port of one's own, opened to everyone, the home network", options, () => withAppSettings(async ({ box, open }) => {
  let ports = [];
  let only = false;
  const network = { lanAccess: true, joined: false };
  box.hook = (method, path, body) => {
    if (path.endsWith("/jellyfin/ports")) {
      if (method === "PUT" && body.action === "add") { ports = [{ name: "tcp-9000", protocol: "tcp", host: 9000, containerPort: 9000, open: true, source: "owner" }]; return gone; }
      if (method === "PUT") ports = [];
      return [{ ports, containers: ["main"] }];
    }
    if (path.endsWith("/jellyfin/access")) {
      if (method === "PUT" && body.action) { only = body.on; Object.assign(box.policy, { publicAccess: false, revision: box.policy.revision + 1 }); }
      else if (method === "PUT") { Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 }); return gone; }
      return [signsIn(box, only)];
    }
    if (path.endsWith("/jellyfin/network")) {
      if (method === "POST") { network.lanAccess = body.lanAccess; return gone; }
      return [{ ...lan(network.joined || network.lanAccess), joined: network.joined }];
    }
    if (!path.endsWith("/jellyfin/devices")) return null;
    if (method === "POST") network.joined = body.joinHomeNetwork;
    return [{ appId: "jellyfin", usb: [], missing: [], lan: { reason: "Finds TVs.", enabled: network.joined, refused: false, address: "192.0.2.7", homeNetwork: { kind: "wired" } } }];
  };
  const page = await openFast(open, "jellyfin?tab=connections");
  const port = section(page, "ports");
  await port.getByRole("button", { name: /open another port/i }).click();
  await port.locator("input").nth(0).fill("9000");
  await port.locator("input").nth(1).fill("9000");
  await port.locator("button[type=submit]").click();
  await port.getByRole("switch").waitFor();
  await said(port, 0);
  await port.getByRole("switch").click();
  await port.getByRole("switch").waitFor({ state: "detached" });
  await quiet(port);

  const devices = section(page, "devices");
  await devices.getByRole("switch").first().click();
  await devices.locator("[role=switch][aria-checked=false]").first().waitFor();
  await said(devices, 0);
  await devices.getByRole("switch").nth(1).click();
  await devices.locator("[role=switch][aria-checked=true]").first().waitFor();
  await quiet(devices);

  await tab(page, "access");
  const access = section(page, "access");
  await access.getByRole("switch").last().click();
  await access.locator("[role=switch][aria-checked=false]").last().waitFor();
  await said(access, 0);
  await access.getByRole("switch").first().click();
  await access.locator("[role=switch][aria-checked=true]").nth(1).waitFor();
  await quiet(access);
}));

test("a lost answer, found, and then the app turned off: AI is off with it, and nothing failed", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = { ...connectedAI(), enabled: false };
  box.hook = (method, path, body) => {
    if (path.endsWith("/control")) box.ai.enabled = false;
    return method === "PUT" && path.endsWith("/jellyfin/ai") ? (box.ai.enabled = body.action === "enable", gone) : null;
  };
  const page = await openFast(open, "jellyfin?tab=connections");
  const part = section(page, "ai");
  await part.getByRole("switch").click();
  await part.locator("[role=switch][aria-checked=true]").waitFor();
  await said(part, 0);
  await turnOff(page);
  await part.locator("[role=switch][aria-checked=false]").waitFor();
  await quiet(part);
}));

test("who may enter: what is chosen after a save whose answer was lost stays when that save is found made", options, () => withAppSettings(async ({ box, open }) => {
  let made = () => {};
  box.hook = (method, path, body) => {
    if (method !== "PUT" || !path.endsWith("/jellyfin/access")) return null;
    made = () => Object.assign(box.policy, body.policy, { revision: box.policy.revision + 1 });
    return gone;
  };
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  const who = part.locator("select").first();
  await who.selectOption("all_users");
  await part.getByRole("button", { name: "Save app access" }).click();
  await part.locator("[role=alert]").first().waitFor();
  await who.selectOption("users");
  await part.locator("input[type=checkbox]").last().check();
  made();
  await part.locator("[role=alert]").first().waitFor({ state: "detached" });
  await later(500);
  assert.equal(await who.inputValue(), "users");
  assert.equal(await part.locator("input[type=checkbox]").last().isChecked(), true);
  // The next save starts from the revision that one made.
  box.hook = null;
  await part.getByRole("button", { name: "Save app access" }).click();
  await quiet(part);
  assert.equal(box.policy.mode, "users");
}));

test("who may enter, changed by another administrator, is shown after a switch here; what is chosen here stays", options, () => withAppSettings(async ({ box, open }) => {
  let only = false;
  let kept = true;
  let reconciliation = "applied";
  let slow = false;
  const answer = () => signsIn(box, only, { reconciliation, resources: [{ resourceId: "r", state: kept ? "active" : "quarantined",
    declaration: { ownerId: "u1", identityUserId: "u2", scope: "per_user", enforcement: "platform" } }] });
  box.hook = (method, path, body) => {
    if (!path.endsWith("/jellyfin/access")) return null;
    if (method === "PUT") {
      if (body.action && "on" in body) only = body.on;
      else if (body.action) kept = false;
      else if (body.expectedRevision !== box.policy.revision) return [{ error: "changed elsewhere" }, 409];
      else { Object.assign(box.policy, body.policy); reconciliation = slow ? "pending" : "applied"; }
      box.policy.revision += 1;
    }
    return [answer()];
  };
  const elsewhere = (mode) => Object.assign(box.policy, { mode, revision: box.policy.revision + 1 });
  box.policy.mode = "all_users";
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  const who = part.locator("select").first();
  const shows = (value) => page.waitForFunction((wanted) => document.querySelector("#access select").value === wanted, value);
  await who.waitFor();
  elsewhere("owner");
  await part.getByRole("switch").first().click();
  await shows("owner");

  // "Try again" of the other switch, once the page asks only now and then.
  slow = true;
  await part.getByRole("switch").last().click();
  const again = part.getByRole("button", { name: /try again/i });
  await again.waitFor();
  await later(1500);
  const calls = box.calls.length;
  while (box.calls.length === calls) await later(10);
  await later(60);
  slow = false;
  elsewhere("all_users");
  await again.click();
  await shows("all_users");
  await again.waitFor({ state: "detached" });

  // Chosen here and not saved: a person's data set aside leaves it as it is.
  await who.selectOption("owner");
  await part.locator("summary").click();
  await part.locator("details button").first().click();
  while (kept) await later(20);
  await later(500);
  assert.equal(await who.inputValue(), "owner");
  await part.getByRole("button", { name: "Save app access" }).click();
  await quiet(part);
  assert.equal(box.policy.mode, "owner");
}));

test("a lost answer, found, something else changed, and then taken back by the box: shown as it is, with no old error", options, () => withAppSettings(async ({ box, open }) => {
  let only = false;
  const permissions = [{ id: "p", permission: "drive.read", grantType: "always" }];
  box.hook = (method, path, body) => {
    if (path.endsWith("/permissions/app/jellyfin")) { if (method === "DELETE") permissions.length = 0; return [{ permissions, success: true }]; }
    return !path.endsWith("/jellyfin/access") ? null : method === "PUT" ? (only = body.on, gone) : [signsIn(box, only)];
  };
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  await part.getByRole("switch").first().click();
  await part.locator("[role=switch][aria-checked=true]").first().waitFor();
  await said(part, 0);
  await page.locator("#permissions").getByRole("button", { name: /^Revoke: / }).click();
  await page.locator("#permissions").getByRole("button", { name: /^Revoke: / }).waitFor({ state: "detached" });
  only = false;
  await page.waitForFunction(() => document.querySelector("#access [role=switch]").getAttribute("aria-checked") === "false");
  await quiet(part);
}));

test("a lost answer, made just before the app is turned off and seen while it stops: nothing failed", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = { ...connectedAI(), enabled: false };
  box.hook = async (method, path) => {
    if (path.endsWith("/jellyfin/ai") && method === "PUT") return gone;
    if (path.endsWith("/control")) { box.ai.enabled = true; await later(1500); box.ai.enabled = false; }
    return null;
  };
  const page = await openFast(open, "jellyfin?tab=connections");
  const part = section(page, "ai");
  await part.getByRole("switch").click();
  await part.locator("[role=alert]").waitFor();
  const stopped = turnOff(page);
  await part.locator("[role=switch][aria-checked=true]").waitFor();
  await stopped;
  await part.locator("[role=switch][aria-checked=false]").waitFor();
  await quiet(part);
}));

test("Revoke all also revokes a sign-in given since the page was read, and says nothing of one there never was", options, () => withAppSettings(async ({ box, open }) => {
  const permissions = [{ id: "p", permission: "drive.read", grantType: "always" }, { id: "q", permission: "drive.write", grantType: "always" }];
  const consents = [];
  let token = null;
  let away = false;
  box.hook = (method, path) => {
    if (path.endsWith("/csrf")) return token;
    if (path.endsWith("/consents/app/jellyfin")) {
      if (method !== "DELETE") return away ? no : [{ permissions: consents }];
      consents.length = 0;
      return away ? gone : [{ success: true }];
    }
    if (!path.endsWith("/permissions/app/jellyfin")) return null;
    if (method === "DELETE") permissions.length = 0;
    return [{ permissions }];
  };
  const given = { id: "s", permission: "identity:youeye-id:sign-in", grantType: "always" };
  const all = async (page) => {
    await page.locator("#permissions").getByRole("button", { name: /revoke all/i }).click();
    await later(300);
    const sure = page.locator("[role=dialog] button");
    if (await sure.count()) await sure.last().click();
  };
  const none = (page) => page.locator("#permissions").getByRole("button", { name: /^Revoke: / }).first().waitFor({ state: "detached" });
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "permissions");
  await part.getByText("drive.write").or(part.getByRole("button", { name: /^Revoke: / }).nth(1)).first().waitFor();
  // Signed in to the app in another tab meanwhile.
  consents.push(given);
  await all(page);
  await none(page);
  await quiet(part);
  assert.deepEqual(consents, []);

  // There is none, and the box can't be asked for it.
  permissions.push({ id: "p", permission: "drive.read", grantType: "always" }, { id: "q", permission: "drive.write", grantType: "always" });
  token = no;
  await lookAgain(page, "access");
  await part.getByRole("button", { name: /^Revoke: / }).first().waitFor();
  await all(page);
  await none(page);
  await quiet(part);

  // One revoked with its answer lost, found so; YouEye ID away for a moment later on is no reason to say it failed.
  token = null;
  consents.push(given);
  await lookAgain(page, "access");
  await part.getByRole("button", { name: /^Revoke: / }).first().waitFor();
  box.hook = ((before) => (method, path) => method === "DELETE" && path.endsWith("/consents/app/jellyfin") ? (consents.length = 0, gone) : before(method, path))(box.hook);
  await part.getByRole("button", { name: /^Revoke: / }).first().click();
  await none(page);
  away = true;
  await quiet(part);
}));

test("Revoke all that fails for a sign-in given since says so; one that works takes away an earlier error", options, () => withAppSettings(async ({ box, open }) => {
  let permissions = [];
  let consents = [];
  let answer = no;
  box.hook = (method, path, body) => {
    if (path.endsWith("/consents/app/jellyfin")) return method === "DELETE" ? answer : [{ permissions: consents }];
    if (!path.endsWith("/permissions/app/jellyfin")) return null;
    if (method === "DELETE" && body?.permission) return gone; // (not made)
    if (method === "DELETE") permissions = [];
    return [{ permissions }];
  };
  const both = () => [{ id: "p", permission: "drive.read", grantType: "always" }, { id: "q", permission: "drive.write", grantType: "always" }];
  const all = async (page) => {
    await page.locator("#permissions").getByRole("button", { name: /revoke all/i }).click();
    await later(300);
    const sure = page.locator("[role=dialog] button");
    if (await sure.count()) await sure.last().click();
  };
  permissions = both();
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "permissions");
  await part.getByRole("button", { name: /^Revoke: / }).nth(1).waitFor();
  consents = [{ id: "s", permission: "identity:youeye-id:sign-in", grantType: "always" }];
  await all(page);
  await part.locator("[role=alert]").first().waitFor();
  await part.getByRole("button", { name: /^Revoke: / }).first().waitFor();
  // The answer was only lost: gone from the box, it is gone from the page.
  answer = gone;
  await part.getByRole("button", { name: /^Revoke: / }).first().click();
  await part.locator("[role=alert]").first().waitFor();
  consents = [];
  await part.getByRole("button", { name: /^Revoke: / }).first().waitFor({ state: "detached" });
  await quiet(part);

  // At the page's real pace: one that got no answer and was not made, then all of them.
  permissions = both();
  answer = [{ success: true }];
  const slow = await open("jellyfin?tab=access");
  const here = section(slow, "permissions");
  await here.getByRole("button", { name: /^Revoke: / }).first().click();
  await here.locator("[role=alert]").first().waitFor();
  await later(500);
  await all(slow);
  await here.getByRole("button", { name: /^Revoke: / }).first().waitFor({ state: "detached" });
  await here.locator("[role=alert]").first().waitFor({ state: "detached", timeout: 2000 });
}));

test("who may enter: somebody else's choice that equals a save never made is shown as theirs", options, () => withAppSettings(async ({ box, open }) => {
  box.policy.mode = "owner";
  box.hook = (method, path) => method === "PUT" && path.endsWith("/jellyfin/access") ? gone : null;
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  const who = part.locator("select").first();
  const shows = (mode) => page.waitForFunction((mode) => document.querySelector("#access select")?.value === mode, mode);
  const elsewhere = (mode) => Object.assign(box.policy, { mode, revision: box.policy.revision + 1 });
  await who.selectOption("all_users");
  await part.getByRole("button", { name: "Save app access" }).click();
  await part.locator("[role=alert]").first().waitFor();
  elsewhere("groups");
  await shows("groups");
  await who.selectOption("owner");
  elsewhere("all_users");
  await shows("all_users");
  await quiet(part);
  // Found made, then changed by somebody else: nothing failed.
  await who.selectOption("owner");
  await part.getByRole("button", { name: "Save app access" }).click();
  await part.locator("[role=alert]").first().waitFor();
  elsewhere("owner");
  await part.locator("[role=alert]").first().waitFor({ state: "detached" });
  elsewhere("groups");
  await shows("groups");
  await later(500);
  await quiet(part);
  // Two saves without an answer, the first one made: the second can't be any more.
  let made = () => {};
  box.hook = (method, path, body) => {
    if (method !== "PUT" || !path.endsWith("/jellyfin/access")) return null;
    const { mode } = body.policy;
    if (mode === "all_users") made = () => elsewhere(mode);
    return gone;
  };
  for (const mode of ["all_users", "users"]) {
    await who.selectOption(mode);
    await part.getByRole("button", { name: "Save app access" }).click();
    await part.getByRole("button", { name: "Save app access", disabled: false }).waitFor();
    await part.locator("[role=alert]").first().waitFor();
  }
  await who.selectOption("owner");
  made();
  await later(1000);
  assert.equal(await who.inputValue(), "owner");
  elsewhere("users");
  await lookAgain(page, "access"); // (none can be made any more: the page asks no more by itself)
  await shows("users");
}));

test("who may enter: the owner it has is shown, also with their account turned off, and somebody else can be chosen", options, () => withAppSettings(async ({ box, open }) => {
  box.users = [{ id: "u1", label: "Anna", username: "anna", active: true }, { id: "u2", label: "Ben", username: "ben", active: false },
    { id: "u3", label: "Dan", username: "dan", active: false }];
  Object.assign(box.policy, { ownerId: "u2", publicAccess: true });
  const page = await open("jellyfin?tab=access");
  const part = section(page, "access");
  const owner = part.locator("select").nth(1);
  await owner.waitFor();
  const listed = () => owner.locator("option").allInnerTexts();
  assert.deepEqual([await owner.inputValue(), await listed()], ["u2", ["Anna (anna)", "Ben (ben) (deactivated)"]]);
  // Closed with the owner as they are.
  await part.locator("[role=switch]").first().click();
  await page.waitForFunction(() => document.querySelector("#access [role=switch]")?.getAttribute("aria-checked") === "true");
  assert.deepEqual([box.accessSaves.at(-1).policy.publicAccess, box.accessSaves.at(-1).policy.ownerId], [false, "u2"]);
  // Another one chosen and not saved yet: the one it has stays in the list.
  await owner.selectOption("u1");
  assert.deepEqual(await listed(), ["Anna (anna)", "Ben (ben) (deactivated)"]);
  await part.getByRole("button", { name: "Save app access" }).click();
  await page.waitForFunction(() => document.querySelectorAll("#access select")[1]?.options.length === 1);
  assert.equal(box.policy.ownerId, "u1");
}));

test("who may enter: a save somebody else's change came before is asked about no more", options, () => withAppSettings(async ({ box, open }) => {
  box.policy.mode = "owner";
  box.hook = (method, path) => method === "PUT" && path.endsWith("/jellyfin/access") ? gone : null;
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  const reads = () => box.calls.filter((call) => call === "GET /api/market/apps/jellyfin/access" || /^GET .*\/jellyfin\/access$/.test(call)).length;
  const settled = async () => {
    await later(1000);
    const before = reads();
    await later(1500); // (a minute and more at this pace)
    assert.equal(reads(), before);
  };
  await part.locator("select").first().selectOption("all_users");
  await part.getByRole("button", { name: "Save app access" }).click();
  await part.locator("[role=alert]").first().waitFor();
  const before = reads();
  await later(1500);
  assert.ok(reads() > before, "the box may still make it: it is looked for");
  Object.assign(box.policy, { mode: "groups", revision: box.policy.revision + 1 });
  await page.waitForFunction(() => document.querySelector("#access select")?.value === "groups");
  await settled();
  assert.deepEqual(await part.locator("[role=alert]").allInnerTexts(), [], "what is shown is theirs");
  // The switch, the same: that it was not closed stays said.
  await part.locator("[role=switch]").first().click();
  const sure = page.locator("[role=dialog] button");
  if (await sure.count()) await sure.last().click();
  await part.locator("[role=alert]").first().waitFor();
  Object.assign(box.policy, { mode: "all_users", revision: box.policy.revision + 1 });
  await page.waitForFunction(() => document.querySelector("#access select")?.value === "all_users");
  await settled();
  assert.equal(await part.locator("[role=alert]").count(), 1);
}));

test("who may enter: a save never made stays said while the form shows it, also when something else of the app changed", options, () => withAppSettings(async ({ box, open }) => {
  box.policy.mode = "owner";
  box.hook = (method, path) => method === "PUT" && path.endsWith("/jellyfin/access") ? gone : null;
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "access");
  await part.locator("select").first().selectOption("all_users");
  await part.getByRole("button", { name: "Save app access" }).click();
  await part.locator("[role=alert]").first().waitFor();
  // Stopped and started, or opened to everyone: the policy is a newer one, and who may enter is as it was.
  Object.assign(box.policy, { publicAccess: !box.policy.publicAccess, revision: box.policy.revision + 1 });
  await later(1500);
  await lookAgain(page, "access");
  await later(500);
  assert.equal(await part.locator("select").first().inputValue(), "all_users");
  assert.equal(await part.locator("[role=alert]").count(), 1);
}));

test("Revoke all says so when YouEye ID neither takes it nor tells whether there is a sign-in, also with an empty list", options, () => withAppSettings(async ({ box, open }) => {
  const both = () => [{ id: "p", permission: "drive.read", grantType: "always" }, { id: "q", permission: "drive.write", grantType: "always" }];
  let permissions = both();
  let consents = [];
  let away = false;
  box.hook = (method, path) => {
    if (path.endsWith("/consents/app/jellyfin")) return away ? no : [{ permissions: consents }];
    if (!path.endsWith("/permissions/app/jellyfin")) return null;
    if (method === "DELETE") permissions = [];
    return [{ permissions }];
  };
  const page = await openFast(open, "jellyfin?tab=access");
  const part = section(page, "permissions");
  const rows = part.getByRole("button", { name: /^Revoke: / });
  const failed = part.locator("[role=alert]").getByText("Couldn't revoke it");
  const all = async () => {
    await rows.nth(1).waitFor();
    away = true;
    await part.getByRole("button", { name: /revoke all/i }).click();
    await later(300);
    const sure = page.locator("[role=dialog] button");
    if (await sure.count()) await sure.last().click();
    await rows.first().waitFor({ state: "detached" });
    await failed.waitFor();
  };
  await all();
  await later(500);
  assert.equal(await failed.count(), 1);
  assert.equal(await part.getByText("No permissions").count(), 0, "not said to have none");
  // It answers again, and there is none: nothing failed.
  away = false;
  await failed.waitFor({ state: "detached" });
  await quiet(part);

  // There is one: it was not revoked, and is shown.
  permissions = both();
  await lookAgain(page, "access");
  await all();
  consents = [{ id: "s", permission: "identity:youeye-id:sign-in", grantType: "always" }];
  away = false;
  await rows.first().waitFor();
  await later(500);
  assert.equal(await failed.count(), 1);
}));

test("another update source: what the old one offered, or why it offered nothing, goes from the page at once", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "blocked");
  let source = "a";
  const names = { a: "Market A", b: "Market B", c: "Market C" };
  box.hook = (method, path, body) => {
    if (path.endsWith("/market/app/blocked/source")) {
      source = body.sourceId;
      Object.assign(app, { updateBlocked: null, updateAvailable: source === "b", updateInfo: source === "b" ? "1.0 → 2.0" : undefined });
      return [{ status: "ok" }];
    }
    return path.endsWith("/market/app/blocked") ? [{ app: { id: "blocked", name: "Blocked", sourceId: source, sourceName: names[source], version: "1.0" },
      variants: Object.keys(names).filter((id) => id !== source).map((id) => ({ sourceId: id, sourceName: names[id], version: "1.0" })),
      installed: { sourceId: source, sourceName: names[source], updateBlocked: app.updateBlocked } }] : null;
  };
  const page = await open("blocked?tab=updates");
  const part = section(page, "updates");
  const switchTo = async (name) => {
    await part.locator("button[aria-expanded]").click();
    await part.locator("div", { hasText: name }).last().locator("xpath=..").getByRole("button").last().click();
  };
  const blocked = part.getByText("No update source: the market this app came from is no longer on this box.");
  await blocked.waitFor();
  await switchTo("Market B");
  await blocked.waitFor({ state: "detached" });
  await part.getByText("1.0 → 2.0").waitFor();
  await switchTo("Market C");
  await part.getByText("1.0 → 2.0").waitFor({ state: "detached" });
}));

test("another update source that answers slowly: what it offers comes by itself, and the page then asks no more", options, () => withAppSettings(async ({ box, open }) => {
  const app = appOf(box, "blocked");
  let source = "a";
  const names = { a: "Market A", b: "Market B" };
  box.hook = (method, path, body) => {
    if (path.endsWith("/market/app/blocked/source")) {
      source = body.sourceId;
      Object.assign(app, { updateBlocked: null, updateAvailable: false });
      setTimeout(() => Object.assign(app, { updateAvailable: true, updateInfo: "1.0 → 2.0" }), 300);
      return [{ status: "ok", checking: true }];
    }
    return path.endsWith("/market/app/blocked") ? [{ app: { id: "blocked", name: "Blocked", sourceId: source, sourceName: names[source], version: "1.0" },
      variants: Object.keys(names).filter((id) => id !== source).map((id) => ({ sourceId: id, sourceName: names[id], version: "1.0" })),
      installed: { sourceId: source, sourceName: names[source], updateBlocked: app.updateBlocked } }] : null;
  };
  const page = await openFast(open, "blocked?tab=updates");
  const part = section(page, "updates");
  await part.locator("button[aria-expanded]").click();
  await part.locator("div", { hasText: "Market B" }).last().locator("xpath=..").getByRole("button").last().click();
  await part.getByText("1.0 → 2.0").waitFor();
  await later(1500);
  const before = box.calls.length;
  await later(1500);
  assert.equal(box.calls.length, before);
}));

test("the manifest read again says so, also while a change of the update source is still unknown", options, () => withAppSettings(async ({ box, open }) => {
  box.hook = (method, path) => {
    if (path.endsWith("/market/app/jellyfin/source")) return gone;
    if (path.endsWith("/manifest-sync")) return [{ status: "ok", sourceId: "Market A", surfaces: 2 }];
    return path.endsWith("/market/app/jellyfin") ? [{ app: { id: "jellyfin", name: "Jellyfin", sourceId: "a", sourceName: "Market A", version: "1.0" },
      variants: [{ sourceId: "b", sourceName: "Market B", version: "1.0" }], installed: { sourceId: "a", sourceName: "Market A" } }] : null;
  };
  const page = await openFast(open, "jellyfin?tab=updates");
  const part = section(page, "updates");
  await part.locator("button[aria-expanded]").click();
  await part.locator("div", { hasText: "Market B" }).last().locator("xpath=..").getByRole("button").last().click();
  await said(part);
  await part.locator("button[aria-expanded]").locator("xpath=preceding-sibling::button").click();
  await part.locator("p[role=status]").filter({ hasText: "surfaces" }).waitFor();
  assert.equal(await part.locator("p[role=status]").count(), 2);
}));

test("a revoke the box refused says so, until it is taken", options, () => withAppSettings(async ({ box, open }) => {
  const permissions = [{ id: "p", permission: "drive.read", grantType: "always" }];
  let refuse = true;
  box.hook = (method, path) => {
    if (!path.endsWith("/permissions/app/jellyfin")) return null;
    if (method !== "DELETE") return [{ permissions }];
    if (refuse) return [{ error: "no" }, 500];
    permissions.length = 0;
    return [{ success: true }];
  };
  const page = await openFast(open, "jellyfin?tab=access");
  const part = page.locator("#permissions");
  await part.getByRole("button", { name: /^Revoke: / }).click();
  await part.locator("[role=alert]").getByText("Couldn't revoke it").waitFor();
  await later(500);
  assert.equal(await part.locator("[role=alert]").count(), 1);
  refuse = false;
  await part.getByRole("button", { name: /^Revoke: / }).click();
  await part.getByRole("button", { name: /^Revoke: / }).waitFor({ state: "detached" });
  assert.equal(await part.locator("[role=alert]").count(), 0);
}));

test("a lost answer: another update source, and one not read once", options, () => withAppSettings(async ({ box, open }) => {
  let source = "a";
  let down = true;
  const names = { a: "Market A", b: "Market B" };
  box.hook = (method, path) => {
    if (path.endsWith("/market/app/jellyfin/source")) { setTimeout(() => { source = "b"; }, 800); return gone; }
    if (!path.endsWith("/market/app/jellyfin")) return null;
    return down ? no : [{ app: { id: "jellyfin", name: "Jellyfin", sourceId: source, sourceName: names[source], version: "1.0" },
      variants: Object.keys(names).filter((id) => id !== source).map((id) => ({ sourceId: id, sourceName: names[id], version: "1.0" })),
      installed: { sourceId: source, sourceName: names[source] } }];
  };
  const page = await openFast(open, "jellyfin?tab=updates");
  const part = section(page, "updates");
  await part.getByRole("button", { name: "Try again" }).waitFor();
  down = false;
  await part.getByText("Market A").waitFor();
  await part.locator("button[aria-expanded]").click();
  await part.locator("div", { hasText: "Market B" }).last().locator("xpath=..").getByRole("button").last().click();
  await said(part);
  await part.locator("[role=status]").filter({ hasText: "Market B" }).waitFor();
  await said(part, 0);
  assert.equal(await part.getByText("Market A").count(), 0);
}));

test("a lost answer: a new default password, keys and values, and a person's data set aside", options, () => withAppSettings(async ({ box, open }) => {
  let password = "old-password";
  let state = "active";
  const inputs = [{ name: "HOST", label: "Server", secret: false, set: true, value: "old", required: true }, { name: "KEY", label: "API key", secret: true, set: true, required: true }];
  const soon = (change) => { setTimeout(change, 800); return gone; };
  box.hook = (method, path, body) => {
    if (path.endsWith("/apps/jellyfin/sign-in")) return soon(() => { password = body.password; });
    if (path.endsWith("/market/credentials")) return [{ credentials: [{ label: "Its sign-in", username: "admin", password, id: "main", canChange: true, choose: { password: true, change: "restart", minLength: 8 } }] }];
    if (path.endsWith("/jellyfin/inputs")) return method === "PUT" ? soon(() => { if (body.inputs.HOST) inputs[0].value = body.inputs.HOST; }) : [{ inputs }];
    if (path.endsWith("/jellyfin/access")) return method === "PUT" ? soon(() => { state = "quarantined"; }) : [signsIn(box, false, {
      resources: [{ resourceId: "r1", state, declaration: { identityUserId: "u1", ownerId: "u1", scope: "per_user", enforcement: "platform" } }] })];
    return null;
  };
  const page = await openFast(open, "jellyfin?tab=access");
  const signIn = section(page, "default-sign-in");
  await signIn.getByRole("button", { name: /change/i }).click();
  await signIn.locator("input").last().fill("new-password-1");
  await signIn.locator("button[type=submit]").click();
  await said(signIn);
  await signIn.locator("form").waitFor({ state: "detached" });
  await said(signIn, 0);
  await signIn.getByRole("button", { name: /show/i }).first().click();
  await signIn.getByText("new-password-1").waitFor();

  const access = page.locator("#access");
  await access.locator("summary").click();
  await access.locator("details").getByRole("button").first().click();
  await access.locator("[role=alert]").waitFor();
  await access.locator("details").getByRole("button").waitFor({ state: "detached" });
  await access.locator("[role=alert]").waitFor({ state: "detached" });

  await tab(page, "advanced");
  const values = section(page, "inputs");
  await values.locator("input").first().fill("new");
  await values.locator("button[type=submit]").click();
  await said(values);
  await values.getByText("Saved.").waitFor();
  await said(values, 0);
  assert.equal(await values.locator("button[type=submit]").isDisabled(), true);
  // A secret over a saved one can't be seen: that is what is said.
  await values.locator("input").last().fill("secret");
  await values.locator("button[type=submit]").click();
  await values.getByText(/isn't known whether the new value was saved/).waitFor();
}));

test("a lost answer: a name of one's own, and a revoked permission", options, () => withAppSettings(async ({ box, open }) => {
  let permissions = [{ id: "p", permission: "drive.read", grantType: "always" }];
  box.hook = (method, path, body) => {
    if (method === "PUT" && path.includes("/branding/user/")) { setTimeout(() => { box.names.jellyfin = body.customName; }, 800); return gone; }
    if (!path.endsWith("/permissions/app/jellyfin")) return null;
    if (method === "DELETE") { setTimeout(() => { permissions = []; }, 800); return gone; }
    return [{ permissions }];
  };
  const page = await openFast(open, "jellyfin?tab=overview");
  const look = page.locator("#name-and-icon");
  await look.locator("input").first().fill("Films");
  await look.getByRole("button", { name: "Save" }).click();
  await look.getByText("Save failed").waitFor();
  await look.getByText(/^Saved/).waitFor();
  await header(page).getByText("Films").first().waitFor();
  await tab(page, "access");
  await page.locator("#permissions").getByRole("button", { name: /^Revoke: / }).click();
  await page.locator("#permissions").getByRole("button", { name: /^Revoke: / }).waitFor({ state: "detached" });
}));

test("a change the box refused stays said, and is not asked about for long", options, () => withAppSettings(async ({ box, open }) => {
  box.hook = (method, path) => path.endsWith("/jellyfin/auto-update") && method === "PATCH" ? [{ error: "The box is busy" }, 500] : null;
  const page = await open("jellyfin?tab=updates");
  await fast(page);
  await page.reload();
  await page.locator("#updates").getByRole("switch").first().click();
  await page.locator("#updates").getByText("The box is busy").waitFor();
  await later(800);
  const calls = box.calls.length;
  await later(1000);
  assert.deepEqual(box.calls.slice(calls), []);
  assert.equal(await page.locator("#updates").getByText("The box is busy").count(), 1);
}));

test("the error of a start whose answer was lost doesn't come back with the next update", options, () => withAppSettings(async ({ box, open }) => {
  const app = off(appOf(box, "jellyfin"));
  const runs = { status: "running", enabled: true, desiredState: "running", containers: [{ name: "jellyfin", status: "running" }] };
  box.hook = (method, path) => path.endsWith("/control") ? (Object.assign(app, runs), [{ error: "gateway timeout" }, 504]) : null;
  const page = await open("jellyfin?tab=overview");
  await start(page);
  app.appHealthState = "maintenance";
  await lookAgain(page, "overview");
  await header(page).getByText("updated").waitFor();
  assert.doesNotMatch(await header(page).innerText(), /gateway/);
}));

test("a section that could not be read is asked for again by itself", options, () => withAppSettings(async ({ box, open }) => {
  let away = true;
  box.hook = (method, path) => away && /\/(branding\/user\/[^/]+|bridges|jellyfin\/access|ports|credentials)$/.test(path) ? no
    : path.endsWith("/inputs") && away ? no : path.endsWith("/market/credentials") ? [{ credentials: [{ label: "Its sign-in", username: "admin", password: "x" }] }] : null;
  const pages = {};
  for (const [name, where] of Object.entries({ look: "notes?member", connections: "jellyfin?tab=connections", access: "jellyfin?tab=access", advanced: "jellyfin?tab=advanced" })) {
    pages[name] = await open(where, { wait: name !== "look" });
  }
  await pages.look.locator("#permissions").waitFor();
  await pages.connections.locator("#connections [role=alert]").waitFor();
  await pages.access.locator("#access [role=alert]").waitFor();
  assert.equal(await pages.advanced.locator("#inputs").count() + await pages.connections.locator("#inputs").count(), 0);
  away = false;
  await pages.look.locator("#name-and-icon input").first().waitFor({ timeout: 8000 });
  await pages.connections.locator("#connections [role=alert]").waitFor({ state: "detached", timeout: 8000 });
  await pages.access.locator("#access select").first().waitFor({ timeout: 8000 });
  await pages.advanced.locator("#inputs input").first().waitFor({ timeout: 8000 });
  await tab(pages.access, "overview");
  assert.equal(await pages.access.locator("#access [role=alert]").count(), 0);
}));

test("what was said of the last save or try goes when something else is typed or it is given up", options, () => withAppSettings(async ({ box, open }) => {
  box.hook = (method, path) => !path.endsWith("/jellyfin/ports") ? null : method === "PUT" ? [{ error: "Port 8096 is taken" }, 409]
    : [{ ports: [{ name: "web", description: "Its web page", protocol: "tcp", host: 8080, open: true }], containers: ["main"] }];
  const page = await open("jellyfin?tab=overview");
  const look = page.locator("#name-and-icon");
  await look.locator("input").first().fill("Films");
  await look.getByRole("button", { name: "Save" }).click();
  await look.locator("[role=status]").getByText("Saved").waitFor();
  await look.locator("input").first().fill("Films and more");
  await look.locator("[role=status]").waitFor({ state: "detached" });
  // Typed on while it saves: "Saved" would be about the name before.
  const ports_ = box.hook;
  let saved;
  box.hook = async (method, path, body) => {
    if (method === "PUT" && path.includes("/branding/user/")) await new Promise((done) => { saved = done; });
    return ports_(method, path, body);
  };
  await look.getByRole("button", { name: "Save" }).click();
  await look.locator("input").first().fill("Films and yet more");
  while (!saved) await later(20);
  saved();
  await look.locator("button:enabled", { hasText: "Save" }).waitFor();
  assert.equal(await look.locator("[role=status]").count(), 0);
  box.hook = ports_;

  for (const id of ["access", "advanced", "connections"]) {
    await tab(page, id);
    if (await page.locator("#ports").isVisible()) break;
  }
  const ports = page.locator("#ports");
  await ports.getByRole("button", { name: "Change" }).click();
  await ports.locator("input").first().fill("8096");
  await ports.getByRole("button", { name: "Save" }).click();
  await ports.locator("[role=alert]").getByText("taken").waitFor();
  await ports.getByRole("button", { name: "Cancel" }).click();
  await ports.locator("[role=alert]").waitFor({ state: "detached" });
}));

// The page's own facts: what a person gave the app, who signs people in, and whether it can use AI. The last one waits
// for the app's update to end, up to half a minute.
const read = [{ permissions: [{ id: "p", permission: "drive.read", grantType: "always" }] }];
const given = (page) => page.locator("#permissions").getByRole("button", { name: /^Revoke: / });
const unread = (page) => page.locator("#permissions").getByText("could not be read");
const noneGiven = (page) => page.locator("#permissions").getByText("You haven’t given");
const signInSwitch = (page) => page.locator("#access [role=switch]").first();
/** Opened with everything that its permissions section says from the first moment on written down. */
const openWritten = async (open, at, quick = false) => {
  const page = await open(at);
  if (quick) await fast(page);
  await page.addInitScript(() => {
    window.said = [];
    new MutationObserver(() => {
      const text = document.getElementById("permissions")?.innerText;
      if (text && window.said.at(-1) !== text) window.said.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.reload();
  await page.locator("#permissions").waitFor();
  return page;
};
const wasSaid = async (page, words) => (await page.evaluate(() => window.said)).some((text) => text.includes(words));

test("what is known of an app is shown at once, whatever the answer about AI waits for", options, () => withAppSettings(async ({ box, open }) => {
  box.hook = async (method, path) => {
    if (path.endsWith("/permissions/app/jellyfin")) return read;
    if (path.endsWith("/jellyfin/sign-in")) return [{ available: true, enabled: true }];
    if (path.endsWith("/jellyfin/ai")) { await later(4000); return [connectedAI()]; }
    return null;
  };
  const page = await openWritten(open, "jellyfin?tab=access");
  await Promise.all([given(page).waitFor({ timeout: 1000 }),
    page.getByRole("switch", { name: /YouEye ID/ }).first().waitFor({ timeout: 1000 })]);
  await tab(page, "connections");
  await page.locator("#ai [role=switch]").waitFor({ timeout: 12000 });
  assert.equal(await wasSaid(page, "could not be read"), false);
}));

test("permissions: said to be none, or not to be read, only after an answer", options, () => withAppSettings(async ({ box, open }) => {
  let answer = [{ permissions: [] }];
  let wait = 2000;
  box.hook = async (method, path) => path.endsWith("/permissions/app/jellyfin") ? (await later(wait), answer) : null;
  for (const [first, words, shown] of [[answer, "You haven’t given", noneGiven], [read, null, given], [no, "could not be read", unread]]) {
    [answer, wait] = [first, 2000];
    const page = await openWritten(open, "jellyfin?tab=access", true);
    await later(700);
    assert.equal(await unread(page).count(), 0);
    assert.equal(await noneGiven(page).count(), 0);
    assert.equal(await page.locator("#permissions .animate-spin").count(), 1);
    await shown(page).waitFor();
    for (const other of ["You haven’t given", "could not be read"]) if (other !== words) assert.equal(await wasSaid(page, other), false, `${words}: ${other}`);
    assert.equal(await page.locator("#permissions .animate-spin").count(), 0);
    if (first !== no) { await page.close(); continue; }
    [answer, wait] = [read, 0];
    await given(page).waitFor();
    assert.equal(await unread(page).count(), 0);
    await page.close();
  }
  // An answer whose end was lost on the way tells nothing either.
  const page = await open("jellyfin?tab=overview", { wait: false });
  await page.route("**/permissions/app/jellyfin", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"permissions":[' }));
  await page.reload();
  await tab(page, "access");
  await unread(page).waitFor();
  assert.equal(await page.locator("#permissions .animate-spin").count(), 0);
}));

test("permissions that could not be read are asked for again while the answer about AI is awaited, and that one is asked for once", options, () => withAppSettings(async ({ box, open }) => {
  let away = true;
  let held = [];
  box.hook = async (method, path) => {
    if (path.endsWith("/permissions/app/jellyfin")) return away ? no : read;
    if (path.endsWith("/jellyfin/ai")) { await new Promise((done) => { held.push(done); }); return no; }
    return null;
  };
  const page = await openWritten(open, "jellyfin?tab=access", true);
  // (The page before the reload has asked too.)
  await unread(page).waitFor();
  const before = asked(box, "/jellyfin/ai");
  const permissions = asked(box, "/permissions/app/jellyfin");
  await later(1000);
  assert.ok(asked(box, "/permissions/app/jellyfin") - permissions >= 3);
  away = false;
  await given(page).waitFor();
  await unread(page).waitFor({ state: "detached" });
  assert.equal(asked(box, "/jellyfin/ai"), before);
  // It fails: asked for again, and never while one is still on its way.
  held.splice(0).forEach((done) => done());
  for (let round = 1; round <= 3; round += 1) {
    while (!held.length) await later(20);
    await later(500);
    assert.equal(held.length, 1);
    assert.equal(asked(box, "/jellyfin/ai"), before + round);
    held.splice(0).forEach((done) => done());
  }
}));

test("two answers about AI in the other order than they were asked for: the later question's stays", options, () => withAppSettings(async ({ box, open }) => {
  let first = null;
  let answered = 0;
  box.hook = async (method, path) => {
    if (!path.endsWith("/jellyfin/ai")) return null;
    if (first) { answered += 1; return [connectedAI()]; }
    await new Promise((done) => { first = done; });
    return [{ supported: false, currentActorId: "u1" }];
  };
  const page = await open("jellyfin?tab=access");
  while (!first) await later(20);
  await tab(page, "connections");
  await page.locator("#ai [role=switch]").waitFor();
  assert.ok(answered);
  first();
  await later(700);
  assert.equal(await page.locator("#ai [role=switch]").count(), 1);
}));

test("a sign-in switch that was refused can be used again at once, whatever the answer about AI waits for", options, () => withAppSettings(async ({ box, open }) => {
  const held = [];
  let refuses = true;
  let on = false;
  box.hook = async (method, path, body) => {
    if (path.endsWith("/jellyfin/ai")) { await new Promise((done) => { held.push(done); }); return [connectedAI()]; }
    if (!path.endsWith("/jellyfin/sign-in")) return null;
    if (method === "PUT" && refuses) return [{ error: "Refused for a reason" }, 409];
    if (method === "PUT") on = body.enabled;
    return [{ available: true, enabled: on }];
  };
  const page = await open("jellyfin?tab=access");
  await signInSwitch(page).click({ timeout: 2000 });
  await page.locator("#access [role=alert]").getByText("Refused for a reason").waitFor({ timeout: 1000 });
  await page.locator("#access [role=switch]:enabled").first().waitFor({ timeout: 1000 });
  assert.equal(await signInSwitch(page).getAttribute("aria-checked"), "false");
  refuses = false;
  await signInSwitch(page).click();
  await page.locator("#access [role=switch][aria-checked=true]").first().waitFor({ timeout: 1000 });
  assert.equal(await page.locator("#access [role=alert]").count(), 0);
  held.forEach((done) => done());
}));

test("a restart whose answer was lost says nothing once the app is seen running after it", options, () => withAppSettings(async ({ box, open }) => {
  let down = false;
  let answer = null;
  box.hook = (method, path) => path.endsWith("/control") ? answer
    : down && /\/apps\/(unified|drawer)$/.test(path) ? no : null;
  const page = await openFast(open, "jellyfin?tab=overview");
  const alert = header(page).locator("[role=alert]");
  const restart = page.getByRole("button", { name: "Restart", exact: true });
  const clear = async () => {
    await restart.and(page.locator(":enabled")).waitFor();
    await alert.waitFor({ state: "detached" });
    await tab(page, "access");
    await tab(page, "overview");
    await later(500);
    assert.deepEqual(await alert.allInnerTexts(), []);
  };
  const drop = (route) => route.abort("connectionreset");
  await page.route("**/jellyfin/control", drop);
  await restart.click();
  await clear();
  // The lists are away too: said in the page's own words, until they can be read.
  down = true;
  await restart.click();
  await alert.getByText("Power action failed").waitFor();
  await later(500);
  assert.deepEqual(await alert.allInnerTexts(), ["Power action failed"]);
  down = false;
  await clear();
  await page.unroute("**/jellyfin/control", drop);

  for (const lost of [gone, [{}, 502]]) {
    answer = lost;
    down = false;
    await restart.click();
    await clear();
    down = true;
    await restart.click();
    await alert.getByText(lost[0].error ?? "Power action failed").waitFor();
    down = false;
    await clear();
  }

  // A list that leaves the app out for an instant, or whose end was lost on the way, doesn't show it running.
  let odd = "leaves it out";
  const lists = (route) => odd === "cut off" ? route.fulfill({ status: 200, contentType: "application/json", body: '{"apps":[' })
    : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ apps: box.apps.filter((app) => app.id !== "jellyfin") }) });
  for (odd of ["leaves it out", "cut off"]) {
    answer = [{}, 504];
    await page.route("**/apps/unified", lists);
    await restart.click();
    await alert.getByText("Power action failed").waitFor();
    await later(500);
    assert.deepEqual(await alert.allInnerTexts(), ["Power action failed"], odd);
    await page.unroute("**/apps/unified", lists);
    await clear();
  }

  // What was refused, went wrong in part or was never asked stays said.
  for (const [refusal, words] of [[[{ error: "The box is busy" }, 409], "The box is busy"], [[{ error: "It broke" }, 500], "It broke"],
    [[{ success: false, error: "A part of it is off" }, 207], "A part of it is off"]]) {
    answer = refusal;
    await restart.click();
    await alert.getByText(words).waitFor();
    await lookAgain(page, "overview");
    await later(500);
    assert.deepEqual(await alert.allInnerTexts(), [words]);
  }
  answer = null;
  await page.route("**/api/auth/csrf", drop);
  await restart.click();
  await alert.getByText("Power action failed").waitFor();
  await lookAgain(page, "overview");
  await later(500);
  assert.deepEqual(await alert.allInnerTexts(), ["Power action failed"]);
}));

test("a page left open on an app that runs asks for nothing", options, () => withAppSettings(async ({ box, open }) => {
  for (const id of ["jellyfin", "notes", "tailscale"]) {
    const page = await open(id);
    await fast(page);
    await page.reload();
    for (const one of ["access", "connections", "updates", "advanced", "overview"]) { await tab(page, one); await later(100); }
    await later(700);
    const calls = box.calls.length;
    await later(2000);
    assert.deepEqual(box.calls.slice(calls), [], id);
    await page.close();
  }
}));
});
