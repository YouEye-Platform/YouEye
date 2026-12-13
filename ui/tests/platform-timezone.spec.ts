import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { platformTimezone, timezoneBridgePut, validTimeZone } from "../src/lib/platform-timezone";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the platform answer gives the stored box zone, and UTC only when none was ever handed over", () => {
  assert.equal(platformTimezone("Europe/Berlin"), "Europe/Berlin");
  assert.equal(platformTimezone("Australia/Melbourne"), "Australia/Melbourne");
  assert.equal(platformTimezone(null), "UTC");
  assert.equal(platformTimezone(undefined), "UTC");
  assert.equal(platformTimezone("Not/AZone"), "UTC");
  assert.equal(platformTimezone(42), "UTC");
});

test("the bridge takes only time zone names", () => {
  for (const zone of ["UTC", "Etc/UTC", "Europe/Berlin", "America/Argentina/Buenos_Aires"]) assert.equal(validTimeZone(zone), true);
  for (const zone of ["", "Mars/Olympus", "../etc/passwd", "x".repeat(65), null, {}]) assert.equal(validTimeZone(zone), false);
});

test("the platform route answers the stored zone and language, never the container's /etc/timezone", () => {
  const route = read("../src/app/api/apps/v1/platform/route.ts");
  assert.doesNotMatch(route, /\/etc\/timezone/);
  assert.match(route, /getSystemTimezone\(\)/);
  assert.match(route, /timezone: platformTimezone\(timezone\)/);
  // The language the Control Panel pushes is stored as site_language (getSystemLanguage), never as "language".
  assert.match(route, /getSystemLanguage\(\)/);
  assert.doesNotMatch(route, /getSystemSetting\("language"\)/);
});

test("PUT /api/ui-bridge/timezone: 401 without the bridge token, 400 for anything but a zone, else stored", async () => {
  const saved: string[] = [];
  const save = async (zone: string) => { saved.push(zone); };
  assert.deepEqual(await timezoneBridgePut(false, { timezone: "Europe/Berlin" }, save), { status: 401, body: { error: "Unauthorized" } });
  for (const body of [null, "Europe/Berlin", {}, { timezone: "Mars/Olympus" }, { timezone: 3 }]) {
    assert.equal((await timezoneBridgePut(true, body, save)).status, 400);
  }
  assert.deepEqual(saved, []);
  assert.deepEqual(await timezoneBridgePut(true, { timezone: "Europe/Berlin" }, save), { status: 200, body: { timezone: "Europe/Berlin" } });
  assert.deepEqual(saved, ["Europe/Berlin"]);
  const failed = await timezoneBridgePut(true, { timezone: "UTC" }, async () => { throw new Error("db down"); });
  assert.deepEqual(failed, { status: 500, body: { error: "Failed to save the time zone" } });
});

test("the timezone bridge route checks the token on both methods and stores through setSystemTimezone", () => {
  const route = read("../src/app/api/ui-bridge/timezone/route.ts");
  assert.match(route, /const authorized = verifyBridgeToken\(request\);[\s\S]*timezoneBridgePut\(authorized, body, setSystemTimezone\)/);
  assert.match(route, /export async function GET[\s\S]*if \(!verifyBridgeToken\(request\)\)/);
  const settings = read("../src/lib/db/queries/settings.ts");
  assert.match(settings, /eq\(systemSettings\.key, "timezone"\)/);
  assert.match(settings, /if \(existing\?\.value === zone\) return;/);
});
