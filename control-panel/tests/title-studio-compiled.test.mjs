import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire, Module } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const babel = require("next/dist/compiled/babel/core");
const compiler = require("babel-plugin-react-compiler");
const esbuild = require("esbuild");

test("production-compiled Title Studio and its icon page render with real React", async () => {
  const compiledFiles = [];
  const result = await esbuild.build({
    stdin: {
      contents: `
        import React from "react";
        import { renderToString } from "react-dom/server";
        import TitleBuilder from "./packages/branding/creative/TitleBuilder";
        import { IconPick } from "./packages/branding/creative/IconPick";
        import { defaultDesign } from "./packages/branding/lib/design";
        export function render() {
          const props = {d: defaultDesign, theme: "light", kind: "title",
            onChange() {}, onMark() {}, onColours() {}, onDetails() {}};
          return renderToString(<><TitleBuilder {...props}/><IconPick {...props}/></>);
        }
      `,
      resolveDir: root,
      loader: "tsx",
    },
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    write: false,
    loader: { ".css": "empty" },
    plugins: [{
      name: "actual-react-production-compiler",
      setup(build) {
        build.onLoad({ filter: /packages\/branding\/.*\.tsx$/ }, async ({ path: filename }) => {
          const output = babel.transformSync(fs.readFileSync(filename, "utf8"), {
            filename, configFile: false, babelrc: false,
            parserOpts: { plugins: ["typescript", "jsx"] },
            plugins: [[compiler, { target: "19" }]],
          });
          compiledFiles.push(filename);
          return { contents: output.code, loader: "tsx", resolveDir: path.dirname(filename) };
        });
      },
    }],
  });
  const mod = new Module(import.meta.filename);
  mod.filename = import.meta.filename;
  mod.paths = require.resolve.paths("react");
  mod._compile(result.outputFiles[0].text, import.meta.filename);
  const html = mod.exports.render();
  assert.ok(compiledFiles.some((file) => file.endsWith("/IconParts.tsx")));
  assert.ok(compiledFiles.some((file) => file.endsWith("/Rows.tsx")));
  assert.match(html, /Make a name for yourself/);
  const icons = html.match(/role="radio"[^>]*>/g) ?? [];
  assert.equal(icons.length, 8);
  assert.deepEqual(icons.map((icon) => /aria-checked="true"/.test(icon)), [true, ...Array(7).fill(false)]);
  assert.equal(new Set(icons.map((icon) => icon.match(/aria-label="([^"]*)"/)[1])).size, 8, "each icon has its own name");
});
