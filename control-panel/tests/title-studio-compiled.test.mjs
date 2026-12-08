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

test("production-compiled Title Studio and Icon studio render with real React", async () => {
  const compiledFiles = [];
  const result = await esbuild.build({
    stdin: {
      contents: `
        import React from "react";
        import { renderToString } from "react-dom/server";
        import TitleBuilder from "./packages/branding/creative/TitleBuilder";
        import IconStudio from "./packages/branding/creative/IconStudio";
        import { defaultDesign } from "./packages/branding/lib/design";
        export const background = defaultDesign.icon.background;
        export function render() {
          const props = {d: defaultDesign, theme: "light", kind: "title",
            onChange() {}, onMark() {}, onColours() {}, onDetails() {}};
          return renderToString(<><TitleBuilder {...props}/><IconStudio {...props} kind="icon"/></>);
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
  assert.ok(compiledFiles.some((file) => file.endsWith("/IconStudio.tsx")));
  assert.ok(compiledFiles.some((file) => file.endsWith("/Rows.tsx")));
  assert.match(html, /Make a name for yourself/);
  assert.match(html, /Now give it an icon/);
  assert.match(html, /At its real size/);
  // The Picture row shows the picture on its own background (a bare one vanished on a tile of the same lightness).
  const picture = html.match(/data-part="picture"[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.ok(picture.includes("<svg"), "the Picture row has its artwork");
  assert.ok(picture.toLowerCase().includes(`<g fill="${mod.exports.background.toLowerCase()}">`),
    "the Picture row paints the icon's background behind the picture");
});
