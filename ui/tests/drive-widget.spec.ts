// Run: node --import tsx --test tests/drive-widget.spec.ts
// The dashboard's Drive widget: where Drive is (from the Control Panel's Drive keeper), what it reads back from Drive, and how it
// writes the space.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { formatDriveBytes, isDriveUsage } from "../src/lib/drive-address";
import { drivePagesFromStored, driveUrlFor } from "../src/lib/drive-pages";
import { phoneWidgetSizes } from "../src/lib/phone-home";

test("Drive's address comes from the keeper, for people on its list only", () => {
  const pages = drivePagesFromStored({ origin: "https://drive.example.com", subjects: ["anna"], keySha256: "a".repeat(64) });
  assert.equal(driveUrlFor(pages, "anna"), "https://drive.example.com");
  assert.equal(driveUrlFor(pages, "tom"), null, "a person off the list");
  assert.equal(driveUrlFor(pages, null), null);
  assert.equal(driveUrlFor(null, "anna"), null, "no Drive");
  assert.equal(driveUrlFor(drivePagesFromStored(undefined), "anna"), null, "never heard from the keeper");
  const route = readFileSync(new URL("../src/app/api/v1/drive/route.ts", import.meta.url), "utf8");
  assert.match(route, /driveUrlFor\(pages, session\.identityId\)/);
  assert.doesNotMatch(route, /IDENTITY_URL/, "no guess from YouEye ID's address");
});

test("only Drive's usage shape is read back", () => {
  assert.ok(isDriveUsage({ used_bytes: 1, limit_bytes: 2 }));
  assert.ok(isDriveUsage({ used_bytes: null, limit_bytes: null }), "a Home not there yet");
  assert.ok(!isDriveUsage({ error: "sign_in" }));
  assert.ok(!isDriveUsage({ used_bytes: -1, limit_bytes: 2 }));
  assert.ok(!isDriveUsage({ used_bytes: "1", limit_bytes: 2 }));
  assert.ok(!isDriveUsage(null));
});

test("space reads in disk units", () => {
  assert.equal(formatDriveBytes(0, "en"), "0 kB");
  assert.equal(formatDriveBytes(400, "en"), "0.4 kB");
  assert.equal(formatDriveBytes(12_400_000_000, "en"), "12 GB");
  assert.equal(formatDriveBytes(1_450_000_000, "en"), "1.5 GB");
  assert.equal(formatDriveBytes(50_000_000_000_000, "en"), "50 TB");
  assert.match(formatDriveBytes(1_450_000_000, "de"), /^1,5\sGB$/);
});

test("the widget is in the gallery, with phone sizes, drawn as the person's own Drive there", () => {
  const catalog = readFileSync(new URL("../src/components/widgets/index.ts", import.meta.url), "utf8");
  assert.match(catalog, /id: "drive",[\s\S]*component: DriveWidget/);
  assert.deepEqual(phoneWidgetSizes("drive"), ["2x2", "4x1", "4x2"]);
  const grid = readFileSync(new URL("../src/components/dashboard/widget-grid.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(grid, /sample: true/);
  const widget = readFileSync(new URL("../src/components/widgets/drive-widget.tsx", import.meta.url), "utf8");
  assert.match(widget, /credentials: "include"/, "Drive's own sign-in, never the dashboard's");
  assert.match(widget, /res\.status >= 500\) throw/, "Drive restarting or unable to check the sign-in is not signed out: the numbers stay");
});

test("the widget shows Drive's own icon, as the app drawer does", () => {
  const widget = readFileSync(new URL("../src/components/widgets/drive-widget.tsx", import.meta.url), "utf8");
  assert.match(widget, /src=\{DRIVE_APP_ICON\}/);
  assert.doesNotMatch(widget, /HardDrive/);
});
