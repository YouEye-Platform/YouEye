// The graphical installer's own page in a real browser against a stand-in for its server: the keys, the focus and what
// is typed while networks, a refusal or a cable arrive.
//   node --test tests/saved/wifi-networks/installer-page.browser.mjs
// Requires the Control Panel's Playwright browser.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const web = join(root, "installer/internal/installer/web");
const { chromium } = createRequire(join(root, "control-panel/package.json"))("@playwright/test");
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".html": "text/html" };

const REFUSED = { state: "refused", text: "This ISO is newer than the newest Stable release.", channel: "beta" };
const AIR = [["Harbour", "WPA2/WPA3", -48], ["Orchard House", "WPA2", -66], ["Lantern", "WPA3", -71]]
  .map(([ssid, security, signal]) => ({ ssid, security, signal }));

/** The installer's server, as far as the page asks it. */
function machine(options) {
  const box = { cable: true, air: AIR, text: "", release: {}, releaseTakes: 0, scanTakes: 0, joinError: "", scans: [], joins: [], installs: [], ...options };
  const adapters = () => [{ name: "enp1s0", mac: "00:00:5e:00:53:01", cable: box.cable }];
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  box.answer = async (path, body) => {
    if (path === "/api/state") {
      return {
        phase: "choose", wifi: true, source_tree: "a".repeat(40), minimum_size: "64 GiB", recommended_size: "128 GiB",
        disks: [{ path: "/dev/sda", size: "476.9 GiB", model: "Example 512", serial: "EX4MPLE", contents: [] }], default_disk: "/dev/sda",
        adapters: adapters(), console: { summary: "Not set", root_password: false, password_ssh: false }, official_channels: ["stable", "beta"],
      };
    }
    if (path === "/api/network") return { adapters: adapters() };
    if (path === "/api/release") {
      await wait(box.releaseTakes);
      return box.release[body.channel] || {};
    }
    if (path === "/api/install") box.installs.push(body);
    if (path === "/api/wifi" && body.action === "scan") {
      box.scans.push(body.chosen?.ssid || "");
      const { air, text } = box;
      await wait(box.scanTakes);
      if (box.scanTakes) return { state: air.length ? "ready" : "no-networks", networks: air, text };
      return { state: box.air.length ? "ready" : "no-networks", networks: box.air, text: box.text };
    }
    if (path === "/api/wifi" && body.action === "join") {
      box.joins.push(body.credentials.ssid);
      await wait(400);
      if (box.joinError) return { error: box.joinError };
    }
    return {};
  };
  return box;
}

function withPage(options, run) {
  return async () => {
    const box = machine(options);
    const server = createServer(async (request, response) => {
      if (request.url.startsWith("/api/progress")) return response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (request.url.startsWith("/api/")) {
        let data = "";
        for await (const part of request) data += part;
        const answer = await box.answer(request.url, data ? JSON.parse(data) : {});
        response.writeHead(answer.error ? 422 : 200, { "Content-Type": "application/json" });
        return response.end(JSON.stringify(answer));
      }
      try {
        const file = join(web, request.url === "/" ? "index.html" : request.url);
        // The networks refresh every 0.4 s here instead of every 10.
        const content = await readFile(file, extname(file) === ".js" ? "utf8" : null);
        response.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream" });
        response.end(typeof content === "string" ? content.replace("SCAN_AGAIN = 10000", "SCAN_AGAIN = 400") : content);
      } catch {
        response.writeHead(404).end();
      }
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const browser = await chromium.launch({ args: ["--no-sandbox"] });
    const errors = [];
    try {
      const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await run({
        page, box,
        press: async (...keys) => { for (const key of keys) await page.keyboard.press(key); },
        screen: (name) => page.waitForSelector(`body[data-screen=${name}]`),
        network: (value) => page.waitForSelector(`input[value="${value}"]`),
        networks: () => page.$$eval("#wifi-list input", (all) => all.map((input) => input.value)),
        focus: () => page.evaluate(() => { const at = document.activeElement; return at.name === "wifi" ? at.value : at.id; }),
      });
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      server.closeAllConnections();
      server.close();
    }
  };
}
const toWiFi = async ({ press, screen }) => { await screen("welcome"); await press("Enter"); await screen("disk"); await press("Enter"); await screen("wifi"); };
const toReview = async ({ press, screen }) => { await screen("welcome"); await press("Enter"); await screen("disk"); await press("Enter"); await screen("review"); };
const options = { timeout: 60_000 };

test("the list changes under the focus, and the choice stays", options, withPage({ cable: false }, async (at) => {
  const { page, box, press, network, networks, focus } = at;
  await toWiFi(at);
  await network("WPA2 Orchard House");
  assert.equal(await focus(), "WPA2/WPA3 Harbour");
  await press("ArrowDown", "ArrowDown");
  assert.equal(await focus(), "WPA3 Lantern");
  box.air = [{ ssid: 'New <b>= "x"', security: "WPA2", signal: -40 }, AIR[2], AIR[0]];
  await page.waitForFunction(() => document.querySelectorAll("#wifi-list input")[0].value.startsWith("WPA2 New"));
  assert.deepEqual(await networks(), ['WPA2 New <b>= "x"', "WPA3 Lantern", "WPA2/WPA3 Harbour", "hidden"]);
  assert.equal(await focus(), "WPA3 Lantern");
  assert.equal(await page.$eval("#wifi-list input:checked", (input) => input.value), "WPA3 Lantern");
  await press("ArrowUp");
  await page.waitForTimeout(900);
  assert.equal(await focus(), 'WPA2 New <b>= "x"');
}));

test("the first networks are chosen as they appear; without any, Enter asks for a name", options, withPage({ cable: false, air: [], text: "Still looking…" }, async (at) => {
  const { page, box, press, screen, network, focus } = at;
  await toWiFi(at);
  await page.waitForSelector("text=Still looking");
  assert.equal(await focus(), "hidden");
  Object.assign(box, { air: AIR.slice(0, 2), text: "" });
  await network("WPA2 Orchard House");
  // A newcomer moves none of the others, and no row is cut.
  const places = () => page.$$eval("#wifi-list .option", (rows) => rows.slice(0, 2).map((row) => {
    const box = row.getBoundingClientRect(), text = row.querySelector(".option-body").getBoundingClientRect();
    return [Math.round(box.left), Math.round(box.width), box.bottom - text.bottom > 8];
  }));
  const before = await places();
  assert.ok(before.every(([, , whole]) => whole), JSON.stringify(before));
  box.air = AIR;
  await network("WPA3 Lantern");
  assert.deepEqual(await places(), before);
  assert.equal(await focus(), "WPA2/WPA3 Harbour");
  await press("Escape");
  await screen("disk");
  await press("Enter");
  await screen("wifi");
  await press("ArrowUp", "Enter");
  assert.equal(await focus(), "wifi-name");
  await page.keyboard.type("Attic");
  await press("Enter");
  await page.keyboard.type("fixture-only");
  await press("Enter");
  await screen("review");
  assert.deepEqual(box.joins, ["Attic"]);
}));

test("after a joined hidden network, another one is looked for; a stopped or failed join keeps the name", options, withPage({ cable: false, air: [], text: "Still looking…", joinError: "The network did not answer." }, async (at) => {
  const { page, box, press, screen, network } = at;
  const join = async () => { await page.focus("#wifi-password"); await page.keyboard.type("fixture-only"); await press("Enter"); };
  await toWiFi(at);
  await page.waitForSelector("text=Still looking");
  await press("Enter");
  await page.keyboard.type("Attic");
  await join();
  await page.waitForSelector("text=The network did not answer.");
  assert.equal(await page.inputValue("#wifi-name"), "Attic");
  box.joinError = "";
  await join();
  await page.waitForSelector("text=Joining the Wi-Fi");
  await press("Escape");
  await page.waitForSelector("#wifi-password");
  assert.equal(await page.inputValue("#wifi-name"), "Attic");
  await join();
  await screen("review");
  await press("Escape");
  await screen("wifi");
  Object.assign(box, { air: AIR, text: "" });
  await page.click("#wifi-other");
  await network("WPA2 Orchard House");
  assert.equal(await page.locator("#wifi-name").count(), 0);
  assert.equal(await page.$eval("#wifi-list input:checked", (input) => input.value), "WPA2/WPA3 Harbour");
}));

test("after a joined network the first one is chosen at once, before the next look ends", options, withPage({ cable: false }, async (at) => {
  const { page, box, press, screen, network, focus } = at;
  await toWiFi(at);
  await network("WPA3 Lantern");
  await press("Enter");
  await page.keyboard.type("fixture-only");
  await press("Enter");
  await screen("review");
  await press("Escape");
  await screen("wifi");
  box.scanTakes = 3000;
  await page.click("#wifi-other");
  await page.waitForSelector("#wifi-list");
  await press("Enter");
  assert.equal(await page.locator("#wifi-name").count(), 0);
  assert.equal(await page.$eval("#wifi-list input:checked", (input) => input.value), "WPA2/WPA3 Harbour");
  assert.equal(await focus(), "wifi-password");
}));

const joinHidden = async ({ page, press, screen }) => {
  await page.waitForSelector("text=Still looking");
  await press("Enter");
  await page.keyboard.type("Attic");
  await page.focus("#wifi-password");
  await page.keyboard.type("fixture-only");
  await press("Enter");
  await screen("review");
};
const looksAgain = async ({ page, box, network, networks }) => {
  Object.assign(box, { air: AIR.slice(0, 2), text: "" });
  await network("WPA2 Orchard House");
  assert.deepEqual(await networks(), ["WPA2/WPA3 Harbour", "WPA2 Orchard House", "hidden"]);
  assert.equal(await page.$eval("#wifi-list input:checked", (input) => input.value), "WPA2/WPA3 Harbour");
  assert.equal(await page.locator("#wifi-name").count(), 0);
};

test("a joined hidden network left by going on without Wi-Fi is done with", options, withPage({ cable: false, air: [], text: "Still looking…" }, async (at) => {
  const { page, press, screen } = at;
  await toWiFi(at);
  await joinHidden(at);
  await press("Escape");
  await screen("wifi");
  await page.click("#without");
  await screen("review");
  await press("Escape");
  await screen("wifi");
  await looksAgain(at);
}));

test("a joined hidden network left for a cable in Advanced options is done with", options, withPage({ air: [], text: "Still looking…" }, async (at) => {
  const { page, press, screen } = at;
  const toNetwork = async () => { await page.getByRole("button", { name: "Advanced options" }).click(); await screen("options"); await page.click("#option-network"); await screen("network"); };
  const useWiFi = async () => { await page.click('input[name="network"][value="wifi"]'); await page.click("#next"); await screen("wifi"); };
  await toReview(at);
  await toNetwork();
  await useWiFi();
  await page.waitForSelector("text=Still looking");
  await press("Enter");
  await page.keyboard.type("Attic");
  await page.focus("#wifi-password");
  await page.keyboard.type("fixture-only");
  await press("Enter");
  await screen("options");
  await page.click("#option-network");
  await screen("network");
  await page.click('input[name="network"][value="dhcp"]');
  await page.click("#next");
  await screen("options");
  await page.click("#option-network");
  await screen("network");
  await useWiFi();
  await looksAgain(at);
}));

test("nothing is looked for or lost while a password is typed, and a wrong one is asked again", options, withPage({ cable: false, joinError: "The password is not right." }, async (at) => {
  const { page, box, press, screen, network, focus } = at;
  await toWiFi(at);
  await network("WPA2 Orchard House");
  await press("Enter");
  assert.equal(await focus(), "wifi-password");
  const before = box.scans.length;
  for (const character of "fixture-only") {
    await page.keyboard.type(character);
    await page.waitForTimeout(100);
  }
  assert.equal(box.scans.length, before);
  assert.equal(await page.inputValue("#wifi-password"), "fixture-only");
  await press("Enter");
  await page.waitForSelector("text=Joining the Wi-Fi");
  await page.waitForSelector("text=The password is not right.");
  box.joinError = "";
  await page.focus("#wifi-password");
  await page.keyboard.type("fixture-better");
  await press("Enter");
  await screen("review");
  assert.match(await page.textContent("dl.review"), /Wi-Fi \(Harbour\)/);
  const after = box.scans.length;
  await page.waitForTimeout(900);
  assert.equal(box.scans.length, after);
}));

test("a late refusal leaves the erase page, and Enter leads to the channel that works", options, withPage({ releaseTakes: 700, release: { stable: REFUSED } }, async (at) => {
  const { page, box, press, screen, focus } = at;
  await toReview(at);
  await press("Enter");
  await screen("erase");
  await page.waitForSelector("#use-channel");
  assert.equal(await focus(), "next");
  await press("Enter");
  await page.waitForFunction(() => document.activeElement.id === "use-channel");
  assert.equal(box.installs.length, 0);
  await press("Enter");
  await page.waitForSelector("#use-channel", { state: "detached" });
  assert.match(await page.textContent("dl.review"), /Beta/);
  assert.equal(await focus(), "next");
  await press("Enter");
  await screen("erase");
  await press("Tab", "Enter");
  await screen("progress");
  assert.equal(box.installs[0].choices.channel, "beta");
}));

test("Advanced options by keyboard, while the cable is pulled", options, withPage({}, async (at) => {
  const { page, box, press, screen, focus } = at;
  await toReview(at);
  await press("ArrowLeft", "Enter");
  await screen("options");
  // The ring's lower edge lies over the next row, not under it.
  assert.equal(await page.evaluate(() => {
    const row = document.activeElement, box = row.getBoundingClientRect();
    const [mine, next] = [row, row.nextElementSibling].map((item) => Number(getComputedStyle(item).zIndex) || 0);
    return box.height > 0 && mine > next;
  }), true);
  await press("ArrowDown", "Enter");
  await screen("ssh");
  await press("ArrowDown", "Tab");
  assert.equal(await focus(), "ssh-key");
  await page.keyboard.type("ssh-ed25519 AAAA x");
  await press("Escape");
  assert.equal(await focus(), "option-ssh");
  assert.match(await page.textContent("#option-ssh"), /None/);
  box.cable = false;
  await page.waitForFunction(() => /Set up later/.test(document.getElementById("option-network").textContent));
  assert.equal(await focus(), "option-ssh");
  await press("Escape");
  await screen("review");
}));
