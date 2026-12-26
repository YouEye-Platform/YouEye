import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

// A shared package whose package.json comes only with the sources gets no node_modules, and its code then does
// not find React when the application is type-checked.
for (const app of ["control-panel", "ui"]) {
  test(`the ${app} Docker build installs with every shared package in place`, () => {
    const dockerfile = readFileSync(join(root, app, "Dockerfile"), "utf8");
    const beforeInstall = dockerfile.split("RUN pnpm install --frozen-lockfile")[0];
    assert.notEqual(beforeInstall, dockerfile);
    assert.ok(packages.length > 0);
    for (const name of packages) {
      const manifest = `packages/${name}/package.json`;
      assert.ok(beforeInstall.includes(`\nCOPY ${manifest} ./${manifest}\n`), `${manifest} is copied before the install`);
    }
  });
}
