// Run: node --import tsx --test tests/drive-pages.spec.ts
// Drive's pages as the dashboard knows them (the Control Panel's push), and Drive's server's key for the header.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { claimsDrive, driveCaller, drivePagesFromStored, parseDrivePagesPush, type DrivePages } from "../src/lib/drive-pages";

const KEY = "k".repeat(43);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const pages: DrivePages = { origin: "https://drive.example.com", subjects: ["anna", "tom"], keySha256: sha(KEY) };

function headers(values: Record<string, string>) {
  return new Headers(values);
}

test("the keeper's push: set up, or no Drive", () => {
  const set = parseDrivePagesPush({ origin: "https://drive.example.com", subjects: ["tom", "anna", "anna"], key_sha256: sha(KEY) });
  assert.deepEqual(set, { ok: true, pages: { origin: "https://drive.example.com", subjects: ["anna", "tom"], keySha256: sha(KEY) } });
  assert.deepEqual(parseDrivePagesPush({ origin: null }), { ok: true, pages: null });
  for (const bad of [
    null, "x", {},
    { origin: "http://drive.example.com", subjects: [], key_sha256: sha(KEY) },
    { origin: "https://files.example.com", subjects: [], key_sha256: sha(KEY) },
    { origin: "https://drive.example.com/x", subjects: [], key_sha256: sha(KEY) },
    { origin: "https://drive.example.com:8443", subjects: [], key_sha256: sha(KEY) },
    { origin: "https://drive.example.com", subjects: [], key_sha256: "nope" },
    { origin: "https://drive.example.com", subjects: ["a b"], key_sha256: sha(KEY) },
    { origin: "https://drive.example.com", subjects: "anna", key_sha256: sha(KEY) },
  ]) assert.equal(parseDrivePagesPush(bad).ok, false, JSON.stringify(bad));
});

test("a dashboard that has never heard from the keeper, or holds a broken record, has no Drive", () => {
  assert.equal(drivePagesFromStored(undefined), null);
  assert.equal(drivePagesFromStored({ origin: null }), null);
  assert.equal(drivePagesFromStored({ origin: "https://drive.example.com", subjects: ["anna"] }), null);
  assert.deepEqual(drivePagesFromStored(pages), pages);
});

test("Drive's server reads a person's header only with its key, for a person on the list", () => {
  const drive = { "x-youeye-app": "drive", authorization: `Bearer ${KEY}` };
  assert.deepEqual(driveCaller(headers({ ...drive, "x-youeye-user": "anna" }), pages), { subject: "anna" });
  assert.equal(driveCaller(headers({ ...drive, "x-youeye-user": "mia" }), pages), null, "a person off the list");
  assert.equal(driveCaller(headers({ ...drive }), pages), null, "no person");
  assert.equal(driveCaller(headers({ ...drive, "x-youeye-user": "anna" }), null), null, "no Drive");
  assert.equal(driveCaller(headers({ ...drive, authorization: `Bearer ${"x".repeat(43)}`, "x-youeye-user": "anna" }), pages), null,
    "another key (a native app's token)");
  assert.equal(driveCaller(headers({ "x-youeye-app": "notes", authorization: `Bearer ${KEY}`, "x-youeye-user": "anna" }), pages), null,
    "Drive's key is Drive's only");
  assert.equal(driveCaller(headers({ ...drive, "x-youeye-user": "anna", "x-ui-bridge-token": "t" }), pages), null);
  assert.equal(driveCaller(headers({ ...drive, "x-youeye-user": "anna", authorization: KEY }), pages), null, "not a bearer");
  assert.equal(claimsDrive(headers({ "x-youeye-app": "drive" })), true);
  assert.equal(claimsDrive(headers({ "x-youeye-app": "ye-notes" })), false);
});
