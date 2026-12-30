// What an app gets from YouEye AI, on the two screens that say it: the install dialog, and the app's own settings, where a
// job is turned on later. With the panel's CSS, as the panel compiles it, against a box that answers what a test says.
// YOUEYE_BROWSER_TEST=1 node --test tests/ai-jobs.browser.mjs   (AI_JOBS_SHOTS=<folder> also keeps pictures)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { panelCSS, skip, withAppSettings } from "./helpers/app-settings-page.mjs";
import { reactCompiler } from "./helpers/react-compiler.mjs";

const options = { skip, timeout: 90_000 };
const root = resolve(import.meta.dirname, "../..");
const panel = join(root, "control-panel");
const shot = async (page, name) => { if (process.env.AI_JOBS_SHOTS) await page.screenshot({ path: join(process.env.AI_JOBS_SHOTS, `${name}.png`), fullPage: true }); };

const ALL = ["chat", "image", "video", "speech", "tts", "embedding", "rerank", "decision"];
const NAMES = { chat: "GPT-5.2 mini", image: "GPT Image 2", video: "Sora 2", speech: "whisper-large-v3", tts: "GPT-4o mini TTS", embedding: "nomic-embed-text-v1.5", rerank: "bge-reranker-v2-m3", decision: "Omni moderation" };
const LOCAL = ["speech", "embedding", "rerank"];
const job = (kind) => ({ kind, models: [{ model: kind === "embedding" ? "nomic-embed" : kind, name: NAMES[kind], provider: LOCAL.includes(kind) ? "LocalAI" : "OpenAI" }] });
const group = (id, name, kinds, more = {}) => ({ id, name, isDefault: false, enabledModelCount: kinds?.length ?? 6, unavailableRouteCount: 0,
  status: "available", jobs: kinds?.map(job) ?? null, ...more });

let built;
async function installPage() {
  const require = createRequire(join(panel, "package.json"));
  const { build } = require("esbuild");
  const [script, css] = await Promise.all([build({
    stdin: { resolveDir: panel, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { NextIntlClientProvider } from "next-intl";
      import en from "./messages/en.json"; import ru from "./messages/ru.json"; import es from "./messages/es.json";
      import de from "./messages/de.json"; import fr from "./messages/fr.json";
      import { InstallDialog } from "./src/components/market/install-dialog";
      const wanted = new URLSearchParams(location.search);
      const locale = wanted.get("locale") || "en";
      document.documentElement.classList.toggle("dark", wanted.has("dark"));
      const app = { id: "karakeep", name: "Karakeep", version: "1.0", description: "", icon: "Bookmark", category: "x", defaultSubdomain: "karakeep",
        capabilities: { ai_api: true }, integrations: [], supportsSSO: true, ...(wanted.has("jobs") ? { aiJobs: wanted.get("jobs").split(",") } : {}) };
      createRoot(document.getElementById("root")).render(
        <NextIntlClientProvider locale={locale} messages={{ en, ru, es, de, fr }[locale]} timeZone="UTC">
          <InstallDialog app={app} domain="rivera.test" siteName="Rivera" onInstall={(config) => { window.sent = config; }} onClose={() => {}} />
        </NextIntlClientProvider>);` },
    bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic",
    tsconfig: join(panel, "tsconfig.json"), nodePaths: [join(panel, "node_modules")],
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "error",
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, ({ path }) => ({ path, namespace: "next" }));
      b.onLoad({ filter: /.*/, namespace: "next" }, ({ path }) => ({ loader: "jsx", resolveDir: panel, contents: path === "next/link"
        ? `import React from "react"; export default ({ prefetch, ...rest }) => <a {...rest} />;`
        : path === "next/image" ? `import React from "react"; export default (props) => <img {...props} />;`
        : `export const useRouter = () => ({ push() {}, refresh() {} }); export const usePathname = () => "/"; export const useSearchParams = () => new URLSearchParams();` }));
    } }, reactCompiler()],
  }), panelCSS(root)]);
  return { script: script.outputFiles[0].text, css };
}

/** `box`: `groups` and `modelKinds` as the box answers for the person's model groups, and `retained` for kept data. */
async function withInstall(box, run) {
  const { script, css } = await (built ??= installPage());
  const { chromium } = createRequire(import.meta.url)(join(root, "node_modules/.pnpm/playwright@1.59.1/node_modules/playwright"));
  const server = createServer(async (req, res) => {
    const { pathname: path } = new URL(req.url, "http://localhost");
    const send = (type, body) => { res.writeHead(200, { "Content-Type": type }); res.end(body); };
    if (path === "/app.js") return send("text/javascript", script);
    if (path === "/app.css") return send("text/css", css);
    if (/^\/settings\/fonts\/plex\/[a-z-]+\.woff2$/.test(path)) return send("font/woff2", await readFile(join(panel, "public", path)));
    if (path.endsWith("/ai/groups")) return send("application/json", JSON.stringify({ groups: box.groups, modelKinds: box.modelKinds ?? null, defaultGroupId: box.groups[0]?.id ?? null }));
    if (path.endsWith("/retained")) return send("application/json", JSON.stringify(box.retained ?? { retained: false }));
    if (path.endsWith("/storage/locations")) return send("application/json", JSON.stringify({ locations: [{ id: "default", name: "Box", driver: "zfs", internal: true, availableBytes: 9e11, totalBytes: 1e12 }], defaultPool: "default" }));
    if (path.includes("/api/")) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end("{}"); }
    return send("text/html", '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body class="bg-background text-foreground"><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const errors = [];
  try {
    await run(async (query = "", { width = 390, height = 844 } = {}) => {
      const page = await browser.newPage({ viewport: { width, height } });
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/?${query}`);
      await page.locator("[role=combobox]#ai-model-group").waitFor();
      return page;
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
}

/** The list as a person reads it: `{ Chat: "…", Images: "…" }`. */
const listed = async (scope) => {
  await scope.locator("[data-ai-job]").first().waitFor();
  return Object.fromEntries(await scope.locator("[data-ai-job]").evaluateAll((rows) => rows.map((row) => [row.querySelector("dt").textContent, row.querySelector("dd").textContent])));
};
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
const SOME = `jobs=${ALL.join(",")}`;

/** A notice uses the width it has: its words don't stand one under the other. */
async function reads(notice) {
  const { text, box } = await notice.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return { text: range.getBoundingClientRect().width, box: node.clientWidth };
  });
  assert.ok(text > box * 0.5, `the notice's text is ${Math.round(text)} px wide in ${box} px`);
}

test("the install dialog lists each job of the app with its model, and follows the picked group", options, () => withInstall({
  modelKinds: ALL, groups: [group("g1", "Everyday", ALL, { isDefault: true }), group("g2", "Small", ["chat", "embedding"]), group("g3", "Pictures", ["image"])],
}, async (open) => {
  const page = await open(SOME);
  assert.deepEqual(await listed(page), { Chat: "GPT-5.2 mini (OpenAI)", Images: "GPT Image 2 (OpenAI)", Video: "Sora 2 (OpenAI)", "Speech to text": "whisper-large-v3 (LocalAI)",
    "Text to speech": "GPT-4o mini TTS (OpenAI)", Embeddings: "nomic-embed-text-v1.5 (LocalAI)", "Re-ranking": "bge-reranker-v2-m3 (LocalAI)", Decisions: "Omni moderation (OpenAI)" });
  await page.getByText("Everyone who uses Karakeep spends your providers.").waitFor();
  await page.locator("#ai-model-group").scrollIntoViewIfNeeded();
  await shot(page, "install-all-phone");
  await page.locator("#ai-model-group").click();
  await page.getByRole("option", { name: "Pictures: no chat model" }).waitFor();
  await page.getByRole("option", { name: /Small/ }).click();
  await page.waitForFunction(() => !document.querySelector("[role=listbox]"));
  const some = await listed(page);
  assert.equal(some.Embeddings, "nomic-embed-text-v1.5 (LocalAI)");
  assert.equal(some.Images, "Not available in this group: stays off");
  await shot(page, "install-some-phone");

  // A group that only makes images: chosen, it says why it won't do, and Install waits.
  await page.locator("#ai-model-group").click();
  await page.getByRole("option", { name: "Pictures: no chat model" }).click();
  await page.getByText("This model group has no chat model yet").waitFor();
  assert.equal((await listed(page)).Chat, "Not available in this group");
  assert.equal(await page.getByRole("button", { name: "Install", exact: true }).isDisabled(), true);

  // Without AI there is nothing to list.
  await page.getByRole("switch", { name: "AI models" }).click();
  assert.equal(await page.locator("[data-ai-job]").count(), 0);
}));

test("an app that only chats has its one line, and an older YouEye AI gives chat only", options, () => withInstall({
  groups: [group("g1", "Everyday", null, { isDefault: true })],
}, async (open) => {
  const chat = await open("", { width: 1280, height: 900 });
  assert.deepEqual(await listed(chat), { Chat: "The first chat model of this group" });
  await shot(chat, "install-older-chat-desktop");
  const page = await open(SOME, { width: 1280, height: 900 });
  const all = await listed(page);
  assert.equal(all.Chat, "The first chat model of this group");
  assert.ok(Object.entries(all).every(([name, text]) => name === "Chat" || text === "Needs a newer YouEye AI: stays off"));
  await shot(page, "install-older-desktop");
}));

test("a reinstall over kept data says that the search model stays", options, () => withInstall({
  modelKinds: ALL, groups: [group("g1", "Everyday", ALL, { isDefault: true })],
  retained: { retained: true, canAdopt: true, version: "1.0", existingAccess: null, ports: [], aiEmbeddingModel: "older-embed" },
}, async (open) => {
  const page = await open("jobs=chat,embedding");
  assert.equal((await listed(page)).Embeddings, "nomic-embed-text-v1.5 (LocalAI)");
  await page.locator("input[type=checkbox]").first().check();
  assert.equal((await listed(page)).Embeddings, "Keeps older-embed, which isn’t available in this group");
}));

test("the install dialog fits a small phone in every language", options, () => withInstall({
  modelKinds: ALL, groups: [group("g1", "Everyday", ["chat", "image", "embedding"], { isDefault: true })],
}, async (open) => {
  for (const locale of ["en", "ru", "es", "de", "fr"]) {
    const page = await open(`${SOME}&locale=${locale}${locale === "de" ? "&dark" : ""}`, { width: 320, height: 720 });
    assert.equal((await listed(page)) && await sideways(page), 0, locale);
    await page.locator("#ai-model-group").scrollIntoViewIfNeeded();
    if (["ru", "de"].includes(locale)) await shot(page, `install-${locale}-320`);
    await page.close();
  }
}));

const model = (kind) => job(kind).models[0];
const connected = (jobs, more = {}) => ({
  supported: true, enabled: true, currentActorId: "u1",
  installation: { routingOwner: { externalSubject: "u1", displayName: "Anna", state: "active" }, drift: { codes: [], healthy: true } },
  connection: { ownerUserId: "u1", modelGroupId: "g1", groupName: "Everyday", keyPreview: "ptr_9fK…x2Qa", state: "active" },
  groups: [group("g1", "Everyday", ALL, { isDefault: true }), group("g3", "Pictures", ["image"])], modelKinds: ALL, appJobs: ALL, jobs, ...more,
});
const styled = { styled: true };

test("an app's settings: what it has, and a job turned on later with one restart", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = connected([{ kind: "chat", state: "on", model: model("chat") }, { kind: "image", state: "new", model: model("image") },
    { kind: "video", state: "off" }, { kind: "speech", state: "new", model: model("speech") }, { kind: "tts", state: "lost" }]);
  const sent = [];
  let answer;
  box.hook = async (method, path, body) => {
    if (method !== "PUT" || !path.endsWith("/jellyfin/ai")) return null;
    sent.push(body);
    return answer(body);
  };
  const page = await open("jellyfin?tab=connections");
  const ai = page.locator("#ai");
  assert.deepEqual(await listed(ai), { Chat: "GPT-5.2 mini (OpenAI)", Images: "Off. This group has GPT Image 2 (OpenAI) for it", Video: "Not available in this group: stays off",
    "Speech to text": "Off. This group has whisper-large-v3 (LocalAI) for it", "Text to speech": "Doesn’t work: this group has no model available for it" });
  await ai.getByText("Images and Speech to text can now be turned on.").waitFor();
  assert.equal(await ai.getByRole("link", { name: "Open this model group" }).getAttribute("href"), "/settings/ai/groups/g1");
  await ai.scrollIntoViewIfNeeded();
  await shot(page, "settings-new-phone");

  // The restart failed: the box put it back, and the button is there again.
  answer = () => [{ error: "no" }, 409];
  await ai.getByRole("button", { name: "Turn on and restart" }).click();
  await ai.locator("[role=alert]").getByText("AI Settings update failed").waitFor();
  await reads(ai.locator("[role=alert]"));
  assert.equal(await ai.getByRole("button", { name: "Turn on and restart" }).isEnabled(), true);

  let finish;
  const finished = new Promise((done) => { finish = done; });
  answer = async () => {
    await finished;
    for (const one of box.ai.jobs) if (one.state === "new") one.state = "on";
    return [{ connection: box.ai.connection }];
  };
  await ai.getByRole("button", { name: "Turn on and restart" }).click();
  await ai.getByRole("button", { name: "Working…" }).waitFor();
  assert.equal(await ai.locator("[role=switch]").isDisabled(), true);
  finish();
  await ai.getByText("Turned on: Images and Speech to text").waitFor();
  await reads(ai.locator("[role=alert]"));
  await shot(page, "settings-turned-on-phone");
  assert.equal((await listed(ai)).Images, "GPT Image 2 (OpenAI)");
  assert.equal(await ai.getByRole("button", { name: /Turn on/ }).count(), 0);
  assert.deepEqual(sent[1], { action: "use_jobs", jobs: ["image", "speech"] });
}, styled));

test("another search model is taken only after a question, by its exact name", options, () => withAppSettings(async ({ box, open }) => {
  const other = { ...model("embedding"), name: "text-embedding-3-large", model: "openai/text-embedding-3-large", provider: "OpenAI" };
  box.ai = connected([{ kind: "chat", state: "on", model: model("chat") }, { kind: "embedding", state: "replaced", model: { model: "nomic", name: "nomic", provider: "" }, other }]);
  const sent = [];
  box.hook = (method, path, body) => {
    if (method !== "PUT" || !path.endsWith("/jellyfin/ai")) return null;
    sent.push(body);
    box.ai.jobs[1] = { kind: "embedding", state: "on", model: other };
    return [{ connection: box.ai.connection }];
  };
  for (const [width, height, name] of [[390, 844, "phone"], [1280, 900, "desktop"]]) {
    const page = await open("jellyfin?tab=connections", { width, height });
    await page.locator("#ai").getByText(/searches with nomic, which isn’t available in this group\. Bring it back, or use text-embedding-3-large/).waitFor();
    assert.equal(await sideways(page), 0);
    await shot(page, `settings-replaced-${name}`);
    await page.close();
  }
  const page = await open("jellyfin?tab=connections");
  const use = page.locator("#ai").getByRole("button", { name: "Use text-embedding-3-large" });
  await use.click();
  await page.getByRole("dialog").getByText("must build its search again").waitFor();
  await shot(page, "settings-replace-question-phone");
  await page.getByRole("dialog").getByRole("button").first().click();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.deepEqual(sent, []);
  await use.click();
  await page.getByRole("dialog").getByRole("button", { name: "Use text-embedding-3-large" }).click();
  await page.locator("#ai").getByText("Jellyfin now uses text-embedding-3-large for its search").waitFor();
  assert.deepEqual(sent, [{ action: "use_jobs", jobs: ["embedding"], embeddingModel: "openai/text-embedding-3-large" }]);
}, styled));

test("another admin sees what the app has, and can't change it", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = connected([{ kind: "chat", state: "on", model: model("chat") }, { kind: "image", state: "new", model: model("image") },
    { kind: "embedding", state: "replaced", model: { model: "nomic", name: "nomic", provider: "" }, other: model("embedding") }], { currentActorId: "u2" });
  const page = await open("jellyfin?tab=connections", { width: 1280, height: 900 });
  const ai = page.locator("#ai");
  assert.equal((await listed(ai)).Chat, "GPT-5.2 mini (OpenAI)");
  assert.equal(await ai.getByRole("button", { name: /Turn on|^Use / }).count(), 0);
  assert.equal(await ai.getByRole("link").count(), 0);
  assert.equal(await ai.getByText("spends your providers").count(), 0);
  await shot(page, "settings-other-admin-desktop");
}, styled));

test("a stopped app is not said to restart; one that is off, or not connected, shows what the picked group would give", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = connected([{ kind: "chat", state: "on", model: model("chat") }, { kind: "image", state: "new", model: model("image") }]);
  Object.assign(box.apps[0], { status: "stopped", enabled: false, desiredState: "stopped", containers: [{ name: "jellyfin", status: "stopped" }] });
  let page = await open("jellyfin?tab=connections");
  await page.locator("#ai").getByRole("button", { name: "Turn on", exact: true }).waitFor();
  await page.close();

  box.ai = connected([{ kind: "chat", state: "on", model: model("chat") }, { kind: "embedding", state: "replaced", model: { model: "nomic", name: "nomic", provider: "" } }],
    { enabled: false, appJobs: ["chat", "embedding"], keptEmbedding: "nomic" });
  page = await open("jellyfin?tab=connections");
  assert.deepEqual(await listed(page.locator("#ai")), { Chat: "GPT-5.2 mini (OpenAI)", Embeddings: "Keeps nomic, which isn’t available in this group" });
  await page.close();

  box.ai = { ...connected(null), enabled: false, connection: null, installation: null, appJobs: ["chat", "image", "video"], groups: [group("g1", "Everyday", ["chat", "image"], { isDefault: true }), group("g3", "Pictures", ["image"])] };
  page = await open("jellyfin?tab=connections", { width: 1280, height: 900 });
  assert.deepEqual(await listed(page.locator("#ai")), { Chat: "GPT-5.2 mini (OpenAI)", Images: "GPT Image 2 (OpenAI)", Video: "Not available in this group: stays off" });
  await shot(page, "settings-not-connected-desktop");
  await page.locator("#ai [role=combobox]").click();
  assert.equal(await page.getByRole("option", { name: "Pictures: no chat model" }).getAttribute("aria-disabled"), "true");
}, styled));

test("the settings list fits a small phone in every language", options, () => withAppSettings(async ({ box, open }) => {
  box.ai = connected([{ kind: "chat", state: "on", model: model("chat") }, { kind: "image", state: "new", model: model("image") }, { kind: "rerank", state: "lost" },
    { kind: "embedding", state: "replaced", model: { model: "nomic-embed-text-v1.5", name: "nomic-embed-text-v1.5", provider: "" }, other: { model: "x", name: "text-embedding-3-large-with-a-long-name", provider: "OpenAI" } }]);
  for (const locale of ["en", "ru", "es", "de", "fr"]) {
    const page = await open(`jellyfin?tab=connections&locale=${locale}${locale === "de" ? "&dark" : ""}`, { width: 320, height: 720 });
    await listed(page.locator("#ai"));
    assert.equal(await sideways(page), 0, locale);
    if (["ru", "de"].includes(locale)) await shot(page, `settings-${locale}-320`);
    await page.close();
  }
}, styled));
