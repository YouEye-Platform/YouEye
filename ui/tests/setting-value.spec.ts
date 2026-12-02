// Run: node --import tsx --test tests/setting-value.spec.ts
// A setting's value comes back as it was saved: postgres.js decodes jsonb once, and the column must not decode a
// string again (a server name that is itself JSON text, `"Quoted"` or `2024`, came back changed).
import assert from "node:assert/strict";
import test from "node:test";
import { systemSettings } from "../src/db/schema";

const column = systemSettings.value;
/** What postgres.js hands drizzle for a jsonb value stored as the given JSON text. */
const fromDatabase = (stored: string) => column.mapFromDriverValue(JSON.parse(stored));

test("a server name comes back from system_settings as it was saved", () => {
  const names = ["Bob's Box", '"Quoted"', "Back\\slash \\n", "$(id) `id`", "2024", "true", "null", "[1]", '{"a":1}', "x".repeat(64)];
  for (const name of names) {
    const stored = column.mapToDriverValue(name) as string;
    assert.equal(stored, JSON.stringify(name), `${name}: written as one JSON string`);
    assert.equal(fromDatabase(stored), name, `${name}: read back unchanged`);
  }
});

test("objects and other values keep their shape", () => {
  for (const value of [{ mytitle: { name: '"Quoted"' }, showHeaderLogo: true }, ["en"], 42, false, null]) {
    assert.deepEqual(fromDatabase(column.mapToDriverValue(value) as string), value);
  }
  assert.equal(column.getSQLType(), "jsonb");
});
