// Settings → Keys and access → Connect an agent in a real browser: the dialog waits while the agent sets itself up,
// and says when it is connected: a new agent, or one allowed again, but not an unrelated edit and not a failed read.
// It reads only while it is open and the tab is seen, and Details opens that agent's row.
// YOUEYE_BROWSER_TEST=1 node --test tests/agent-connect.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const root = resolve(import.meta.dirname, "..");
const messages = JSON.parse(readFileSync(join(root, "messages/en.json"), "utf8")).agentAccess;
const POLL_MS = 3_000;
const ADDRESS = "https://home.example/mcp";
const said = (key, values) => Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), messages[key]);

const agent = (n, name, more = {}) => ({
  id: `3f1c2b9a-0000-4000-8000-00000000000${n}`, kind: "agent", name, software: null, clientId: `client-${n}`, prefix: null,
  scopes: ["apps:read"], apps: {}, timeline: null, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  signedInAt: "2026-12-01T10:00:00.000Z", lastUsedAt: null, expiresAt: null, ...more,
});

async function withSection(run, first = {}) {
  const require = createRequire(join(root, "package.json"));
  const { build } = require("esbuild");
  const { chromium } = require("@playwright/test");
  const compiled = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { NextIntlClientProvider } from "next-intl";
      import messages from "./messages/en.json";
      import { AgentsSection } from "./src/components/keys-access/agents-section";
      createRoot(document.getElementById("root")).render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><AgentsSection /></NextIntlClientProvider>);
    ` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, alias: { "@": join(root, "src") },
  });
  // The box as the page sees it: its agents, whether reads fail, and how often the list was read.
  const box = { agents: [agent(1, "Codex")], certificate: { kind: "public" }, down: false, reads: 0, ...first };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(compiled.outputFiles[0].text); }
    if (url.pathname === "/settings/api/agents") {
      box.reads += 1;
      res.setHeader("Content-Type", "application/json");
      if (box.down) { res.statusCode = 503; return res.end("{}"); }
      return res.end(JSON.stringify({
        address: ADDRESS, siteName: "Smith home", certificate: box.certificate, admin: false, server: null, scopes: ["apps:read"],
        keyScopes: ["apps:read"], keyDays: [30], agents: box.agents, keys: [], apps: [],
      }));
    }
    if (url.pathname.startsWith("/settings/api/")) { res.setHeader("Content-Type", "application/json"); return res.end('{"activity":[],"more":false,"requests":[]}'); }
    res.setHeader("Content-Type", "text/html");
    return res.end('<!doctype html><html lang="en"><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    // The page's timers go only when the test says so: waiting for a poll takes no time, and none comes in between.
    await page.clock.install();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByRole("button", { name: messages.connect }).and(page.locator(":enabled")).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    /** The next read of the dialog, answered and shown. */
    const poll = async () => {
      const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/settings/api/agents");
      await page.clock.runFor(POLL_MS);
      await (await answered).finished();
      await page.evaluate(() => new Promise((done) => queueMicrotask(done)));
    };
    /** No read comes, however long one waits. */
    const quiet = async () => {
      const before = box.reads;
      await page.clock.runFor(4 * POLL_MS);
      await new Promise((done) => setTimeout(done, 200));
      assert.equal(box.reads, before, "nothing is read");
    };
    await page.waitForFunction((text) => document.querySelector("[role=dialog] [role=status]")?.textContent.includes(text), messages.waiting);
    await run({ page, box, dialog, poll, quiet });
  } finally {
    await browser.close();
    server.close();
  }
}

test("a new agent: waiting, a failed read keeps waiting, then connected, and Details opens its row", { skip }, async () => {
  await withSection(async ({ page, box, dialog, poll, quiet }) => {
    await poll();
    box.down = true;
    await poll();
    await dialog.getByText(messages.waiting).waitFor();
    assert.equal(await dialog.getByRole("alert").count(), 0);
    box.down = false;
    // Allowed, but the agent has not fetched its sign-in yet: still waiting.
    box.agents = [agent(1, "Codex"), agent(2, "Claude Code", { signedInAt: null })];
    await poll();
    await dialog.getByText(messages.waiting).waitFor();
    box.agents = [agent(1, "Codex"), agent(2, "Claude Code", { signedInAt: "2026-12-02T10:00:00.000Z" })];
    await poll();
    await dialog.getByText(said("connected", { name: "Claude Code" })).waitFor({ timeout: 5000 });
    assert.equal(await dialog.getByText(messages.newSession).count(), 1, "it has not called yet");
    // The agent's first call: the hint about a new session is no longer needed.
    box.agents = [agent(1, "Codex"), agent(2, "Claude Code", { signedInAt: "2026-12-02T10:00:00.000Z", lastUsedAt: "2026-12-02T10:05:00.000Z" })];
    await poll();
    await dialog.getByText(messages.newSession).waitFor({ state: "detached", timeout: 5000 });
    const readsAtConnect = box.reads;
    await dialog.getByRole("button", { name: messages.details }).click();
    await dialog.waitFor({ state: "detached" });
    // The list behind the dialog already holds the new agent, and its row is open and has the focus.
    const toggle = page.locator('[aria-controls="agent-details-3f1c2b9a-0000-4000-8000-000000000002"]');
    assert.equal(box.reads, readsAtConnect, "the page has it from the dialog's own read");
    await page.waitForFunction((id) => document.activeElement?.getAttribute("aria-controls") === id, "agent-details-3f1c2b9a-0000-4000-8000-000000000002");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator('[aria-expanded="true"]').count(), 1);
    await quiet();
  });
});

test("an agent allowed again counts, an edit of another does not", { skip }, async () => {
  await withSection(async ({ box, dialog, poll }) => {
    await poll();
    box.agents = [agent(1, "Codex", { scopes: [], updatedAt: "2026-12-03T10:00:00.000Z", lastUsedAt: "2026-12-03T10:00:00.000Z" })];
    await poll();
    await dialog.getByText(messages.waiting).waitFor();
    box.agents = [agent(1, "Codex", { signedInAt: "2026-12-03T11:00:00.000Z" })];
    await poll();
    await dialog.getByText(said("connected", { name: "Codex" })).waitFor({ timeout: 5000 });
  });
});

test("an agent that signed in while the dialog was closed is told at once, and only once", { skip }, async () => {
  await withSection(async ({ page, box, dialog, poll }) => {
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    box.agents = [agent(1, "Codex"), agent(2, "Claude Code", { signedInAt: "2026-12-02T10:00:00.000Z" })];
    const connect = page.getByRole("button", { name: messages.connect });
    await connect.click();
    await dialog.getByText(said("connected", { name: "Claude Code" })).waitFor();
    await page.keyboard.press("Escape");
    await connect.click();
    await poll();
    await dialog.getByText(messages.waiting).waitFor();
  });
});

test("it reads only while it is open and the tab is seen", { skip }, async () => {
  await withSection(async ({ page, box, dialog, poll, quiet }) => {
    await poll();
    const show = (hidden) => page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await show(true);
    await quiet();
    // Seen again: read at once, without waiting for the next turn.
    box.agents = [...box.agents, agent(2, "Claude Code", { signedInAt: "2026-12-02T10:00:00.000Z" })];
    await show(false);
    await dialog.getByText(said("connected", { name: "Claude Code" })).waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await quiet();
  });
});

test("the box's own certificate: the trust step is open for a first agent, stays open when it connects, and a system's command follows its tab", { skip }, async () => {
  const certificate = { kind: "own", sha256: "AB:CD:EF", address: "192.0.2.10" };
  await withSection(async ({ dialog, box, poll }) => {
    await dialog.getByRole("link", { name: messages.trustDownload }).waitFor();
    assert.equal(await dialog.getByRole("link", { name: messages.trustDownload }).getAttribute("href"), "/settings/api/setup/ca-cert");
    await dialog.getByRole("tab", { name: "Mac" }).click();
    await dialog.getByText("sudo security add-trusted-cert", { exact: false }).waitFor();
    await dialog.getByRole("tab", { name: "Linux" }).click();
    await dialog.getByText("update-ca-certificates", { exact: false }).waitFor();
    // By the arrow keys too, round from the last to the first, and the row is one stop for the Tab key.
    await dialog.getByRole("tab", { name: "Linux" }).press("ArrowRight");
    await dialog.getByText("certutil", { exact: false }).waitFor();
    assert.equal(await dialog.getByRole("tab", { name: "Windows" }).evaluate((tab) => tab === document.activeElement && tab.tabIndex === 0), true);
    assert.equal(await dialog.getByRole("tablist", { name: messages.trustSystems }).locator("[tabindex='0']").count(), 1);
    await dialog.getByRole("tab", { name: "Windows" }).press("End");
    await dialog.getByText("update-ca-certificates", { exact: false }).waitFor();
    box.agents = [agent(2, "Claude Code", { signedInAt: "2026-12-02T10:00:00.000Z" })];
    await poll();
    await dialog.getByText(said("connected", { name: "Claude Code" })).waitFor();
    assert.ok(await dialog.getByRole("link", { name: messages.trustDownload }).isVisible(), "not folded away");
    // Folded by the person, it stays folded at the next answer.
    await dialog.getByText(said("trustTitle", { site: "Smith home" })).click();
    await poll();
    assert.equal(await dialog.getByRole("link", { name: messages.trustDownload }).isVisible(), false);
  }, { certificate, agents: [] });
});
