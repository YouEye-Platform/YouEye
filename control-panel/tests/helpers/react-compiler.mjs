import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const panel = resolve(import.meta.dirname, "../..");
const ours = [join(panel, "src"), resolve(panel, "../packages")].map((folder) => `${folder}/`);

/**
 * esbuild plugin for the `*.browser.mjs` tests that bundle real components: puts them through the React Compiler, as
 * the Control Panel is built (`reactCompiler` in next.config.ts). Compiled, a component is drawn again only for what
 * the compiler sees it use, so a page can work here without this and stand still on a server.
 */
export function reactCompiler() {
  const require = createRequire(join(panel, "package.json"));
  const babel = require("next/dist/compiled/babel/core");
  const compiler = require("babel-plugin-react-compiler");
  return {
    name: "react-compiler",
    setup(build) {
      build.onLoad({ filter: /\.tsx$/ }, async ({ path: filename }) => {
        if (filename.includes("/node_modules/") || !ours.some((folder) => filename.startsWith(folder))) return undefined;
        const { code } = await babel.transformAsync(await readFile(filename, "utf8"), {
          filename, configFile: false, babelrc: false, parserOpts: { plugins: ["typescript", "jsx"] }, plugins: [[compiler, { target: "19" }]],
        });
        return { contents: code, loader: "tsx", resolveDir: dirname(filename) };
      });
    },
  };
}
