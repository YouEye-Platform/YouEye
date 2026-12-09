import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { AI_SECTIONS, aiMenu, isAISectionActive } from "../src/components/settings-shell/ai-navigation";

// The fallback menu: what Settings → AI shows for a Pointer whose UI manifest lists no sections.
const fallback = (isAdmin: boolean) => aiMenu(null, isAdmin, "en", key => key);
const item = (href: string) => fallback(true).find(entry => entry.href === href)!;

test("AI navigation selects defaults, details and Pointer's own sub-pages", () => {
  for (const [pathname, expected] of [
    ["/settings/ai", "/models"],
    ["/settings/ai/models/example", "/models"],
    ["/settings/ai/groups/example", "/groups"],
    ["/settings/ai/keys", "/instances"],
    ["/settings/ai/keys/example", "/instances"],
    ["/settings/ai/instances/example", "/instances"],
    ["/settings/ai/connections/example", "/providers"],
    ["/settings/ai/test-model", "/test-model"],
    ["/settings/ai/dashboard", "/dashboard"],
    ["/settings/ai/admin", "/admin"],
  ]) assert.equal(isAISectionActive(pathname, item(expected)), true, pathname);
});

test("the fallback menu exposes one destination per screen, administration for administrators only", () => {
  assert.deepEqual(fallback(false).map(section => section.href), [
    "/models", "/providers", "/instances", "/groups", "/routing", "/dashboard", "/test-model",
  ]);
  assert.deepEqual(fallback(true).map(section => section.label), [
    "models", "providers", "instances", "groups", "routing", "dashboard", "testModel", "admin",
  ]);
  assert.deepEqual(AI_SECTIONS.map(section => section.icon), ["box", "plug", "key", "layers", "eye", "chart", "flask", "shield"]);
});

test("every fallback label is a Control Panel message in every language", () => {
  for (const locale of ["en", "ru", "es", "de", "fr"]) {
    const messages = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "messages", `${locale}.json`), "utf8")).aiNavigation;
    for (const section of AI_SECTIONS) assert.ok(messages[section.labelKey], `${locale}: aiNavigation.${section.labelKey}`);
  }
});

test("AI navigation does not confuse similarly named or unrelated routes", () => {
  assert.equal(isAISectionActive("/settings/ai/models-other", item("/models")), false);
  assert.equal(isAISectionActive("/settings/ai/providers", item("/models")), false);
  assert.equal(isAISectionActive("/settings/appearance", item("/models")), false);
  assert.equal(isAISectionActive("/settings/ai-other", item("/models")), false);
  assert.equal(isAISectionActive("/settings/ai/keysmith", item("/instances")), false);
});
