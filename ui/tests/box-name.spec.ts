// Run: node --import tsx --test tests/box-name.spec.ts
// The box's own name in the dashboard's titles: the name the household gave it, never the product's; and a title that
// can be read on the page in light and in dark.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { boxName, headerTitle } from "@youeye/branding/page-title";
import { defaultDesign } from "@youeye/branding";
import { loadRoute } from "./support/load-module";

(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }) => void> })._extensions[".css"] = (m) => { m.exports = {}; };
const messages = (locale: string) => JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), "utf8"));
const plain = { fontFamily: "Inter", fontSize: "1.5rem", fontWeight: 700, letterSpacing: "0", color: "#d32f2f",
  gradient: null, textShadow: "none", textTransform: "none" };

test("the product's name is not a box's own", () => {
  assert.deepEqual(["YouEye", " youeye ", "", null, undefined, "Anna's box", " Kitchen ", "YouEye at home"].map(boxName),
    ["", "", "", "", "", "Anna's box", "Kitchen", "YouEye at home"]);
});

test("a studio title keeps its artwork for the page's word when its font can write it", () => {
  const design = { ...defaultDesign, name: "YouEye", font: "bungee" as const };
  const style = { ...plain, mytitle: design };
  assert.deepEqual(headerTitle("Kitchen", style, "Home"), { name: "Kitchen", style });
  assert.deepEqual(headerTitle("YouEye", style, "Home"), { name: "Home", style });
  assert.deepEqual(headerTitle("YouEye", style, "Главная"), { name: "Главная", style: { ...plain, mytitle: undefined } });
  assert.deepEqual(headerTitle("YouEye", null, "Home"), { name: "Home", style: null });
});

async function brand(site_name: string, style: object | null, locale = "en") {
  const { HeaderBrand } = await import("../src/components/layout/header-brand");
  return renderToStaticMarkup(createElement(NextIntlClientProvider,
    { locale, messages: messages(locale), timeZone: "UTC" } as Parameters<typeof NextIntlClientProvider>[0],
    createElement(HeaderBrand, { initial: { site_name, site_name_style: style as never, logo_url: null } })));
}

test("the dashboard's header says the box's name, or Home on a box nobody named", async () => {
  assert.match(await brand("Kitchen", plain), />Kitchen</);
  const unnamed = await brand("YouEye", plain);
  assert.match(unnamed, />Home</);
  assert.doesNotMatch(unnamed, /youeye/i);
  assert.match(await brand("youeye", null, "ru"), />Главная</);
});

test("the header's title can be read in light and dark; a colour that can be read stays", async () => {
  const at = (html: string, name: string) => html.match(new RegExp(`${name}:([^;"]+)`))?.[1];
  const white = await brand("Kitchen", { ...plain, color: "#ffffff" });
  assert.match(white, /class="ye-title-ink"/);
  assert.equal(at(white, "--ye-title-light"), "var(--foreground)");
  assert.equal(at(white, "--ye-title-dark"), "#ffffff");
  assert.doesNotMatch(white, /[";]color:/, "no colour of its own beside the stylesheet's");
  const ink = await brand("Kitchen", { ...plain, color: "#111827" });
  assert.equal(at(ink, "--ye-title-light"), "#111827");
  assert.equal(at(ink, "--ye-title-dark"), "var(--foreground)");
  const outlined = await brand("Kitchen", { ...plain, color: "transparent", textStroke: "2px #ffffff" });
  assert.equal(at(outlined, "--ye-title-light"), "var(--foreground)", "a white outline is lost on white");
  assert.equal(at(outlined, "--ye-title-dark"), "transparent");
  // The outline is painted over the letters, so it changes with them, and only there.
  const outline = (html: string) => [at(html, "--ye-title-light-outline"), at(html, "--ye-title-dark-outline"), at(html, "-webkit-text-stroke")];
  assert.deepEqual(outline(outlined), ["var(--foreground)", "#ffffff", "2px var(--ye-title-outline)"]);
  const inked = await brand("Kitchen", { ...plain, color: "transparent", textStroke: "2px rgba(17, 24, 39, 1)" });
  assert.deepEqual(outline(inked), ["rgba(17, 24, 39, 1)", "var(--foreground)", "2px var(--ye-title-outline)"]);
  const filled = await brand("Kitchen", { ...plain, color: "#ffffff", textStroke: "2px #ffffff" });
  assert.deepEqual(outline(filled), ["var(--foreground)", "#ffffff", "2px var(--ye-title-outline)"]);
  assert.equal(at(white, "--ye-title-light-outline"), undefined, "no outline where there was none");
  const colour = await brand("Kitchen", plain);
  assert.doesNotMatch(colour, /ye-title/);
  assert.match(colour, /[";]color:#d32f2f/);
});

/** What a page's metadata or the manifest says on a box named `name`, in `locale`. */
async function titleOf(file: string, name: string, locale = "en") {
  const catalogue = messages(locale);
  const mocks: Record<string, unknown> = {
    "next-intl/server": { getTranslations: async (namespace: string) => createTranslator({ locale, messages: catalogue, namespace }) },
    "@/lib/site-config": { getSiteName: async () => name },
    "@/lib/db/queries/branding": { getBranding: async () => ({ site_name: name }) },
    "@youeye/branding/page-title": { boxName },
  };
  const source = readFileSync(new URL(`../src/app/${file}`, import.meta.url), "utf8");
  for (const [, from] of source.matchAll(/^import (?:type )?(?:.* from )?"([^"]+)";$/gm)) mocks[from] ??= {};
  const page = loadRoute(new URL(`../src/app/${file}`, import.meta.url), mocks) as unknown as Record<string, () => Promise<any>>;
  return (page.generateMetadata ?? page.default)();
}

test("tab titles, the home-screen name and the installed app's name follow the same rule", async () => {
  const root = await titleOf("layout.tsx", "YouEye");
  assert.deepEqual([root.title, root.appleWebApp.title], ["Home", "Home"]);
  assert.equal((await titleOf("layout.tsx", "Kitchen")).title, "Kitchen");
  assert.equal((await titleOf("layout.tsx", "YouEye", "de")).title, "Start");
  assert.equal((await titleOf("timeline/page.tsx", "YouEye")).title, "Timeline");
  assert.equal((await titleOf("notifications/page.tsx", "YouEye", "ru")).title, "Уведомления");
  assert.equal((await titleOf("notifications/page.tsx", "Kitchen")).title, "Kitchen");
  const unnamed = await titleOf("manifest.ts", "YouEye");
  assert.deepEqual([unnamed.name, unnamed.short_name], ["Home", "Home"]);
  const named = await titleOf("manifest.ts", "Kitchen");
  assert.deepEqual([named.name, named.short_name], ["Kitchen", "Kitchen"]);
});
