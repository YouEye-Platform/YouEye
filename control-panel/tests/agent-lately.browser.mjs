// Settings → Keys and access, an agent's or key's Lately in a real browser: the newest lines, and Show older until
// the oldest, so a timeline read followed by many other calls is still found, with its entries. A page that fails to
// load keeps the lines shown, says so, and can be asked for again.
// YOUEYE_BROWSER_TEST=1 node --test tests/agent-lately.browser.mjs   (skips without it)
// Requires the lockfile-pinned Playwright browser. This is not installed acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const skip = process.env.YOUEYE_BROWSER_TEST !== "1";
const root = resolve(import.meta.dirname, "..");
const GRANT = "3f1c2b9a-0000-4000-8000-000000000001";
const messages = JSON.parse(readFileSync(join(root, "messages/en.json"), "utf8")).agentAccess;

async function withLately(lines, run) {
  const require = createRequire(join(root, "package.json"));
  const { build } = require("esbuild");
  const { chromium } = require("@playwright/test");
  const compiled = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { NextIntlClientProvider } from "next-intl";
      import messages from "./messages/en.json";
      import { Lately } from "./src/components/keys-access/agent-access-shared";
      createRoot(document.getElementById("root")).render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><Lately grantId="${GRANT}" /></NextIntlClientProvider>);
    ` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' }, alias: { "@": join(root, "src") },
  });
  const box = { down: false, asked: [] };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/app.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(compiled.outputFiles[0].text); }
    if (url.pathname === `/settings/api/agents/${GRANT}/activity`) {
      box.asked.push(url.search);
      res.setHeader("Content-Type", "application/json");
      if (box.down) { res.statusCode = 503; return res.end("{}"); }
      const before = url.searchParams.get("before");
      const from = before ? lines.findIndex((line) => line.id === before) + 1 : 0;
      const page = before ? 50 : 20;
      return res.end(JSON.stringify({ activity: lines.slice(from, from + page), more: lines.length > from + page }));
    }
    res.setHeader("Content-Type", "text/html");
    return res.end('<!doctype html><html lang="en"><body><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await run(page, box);
  } finally {
    await browser.close();
    server.close();
  }
}

const line = (id, tool, entries = null) => ({ id, grantId: GRANT, tool, app: null, action: null, outcome: "ok", detail: null, entries, at: "2026-12-01T10:00:00.000Z" });

test("a timeline read under many other calls is reached with Show older", { skip }, async () => {
  const read = line("read", "list_my_timeline", [{ id: "e1", part: "history", added: "2026-11-30T10:00:00.000Z" }]);
  const lines = [...Array.from({ length: 80 }, (_, n) => line(`call-${n}`, "list_my_apps")), read];
  await withLately(lines, async (page, box) => {
    const older = page.getByRole("button", { name: messages.activityOlder });
    await older.waitFor({ timeout: 5000 });
    assert.equal(await page.locator("section > ul > li").count(), 20);
    box.down = true;
    await older.click();
    await page.getByText(messages.latelyFailed).waitFor({ timeout: 5000 });
    assert.equal(await page.locator("section > ul > li").count(), 20, "the lines shown stay");
    box.down = false;
    await older.click();
    await page.waitForFunction(() => document.querySelectorAll("section > ul > li").length === 70);
    assert.equal(await page.getByText(messages.latelyFailed).count(), 0);
    await older.click();
    await page.getByText("list_my_timeline").waitFor({ timeout: 5000 });
    assert.equal(await page.locator("section > ul > li").count(), 81);
    assert.equal(await page.getByText("1 timeline entry").count(), 1);
    assert.equal(await older.count(), 0, "nothing older");
    assert.deepEqual(box.asked, ["", "?before=call-19", "?before=call-19", "?before=call-69"]);
  });
});

test("few lines show no Show older", { skip }, async () => {
  await withLately([line("a", "whoami")], async (page) => {
    await page.getByText("whoami").waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole("button").count(), 0);
  });
});
