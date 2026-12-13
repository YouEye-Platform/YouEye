import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("../", import.meta.url));
// The monorepo's installed tooling and React; the package has no runtime dependency of its own.
export const requireTools = createRequire(new URL("../../../control-panel/package.json", import.meta.url));
const { buildSync } = requireTools("esbuild");

/** Bundle the package in memory and load it (React and the icons come from the Control Panel's install). */
export function loadAccount() {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `export * from "./index"; export * from "./messages";`,
      resolveDir: packageRoot,
      sourcefile: "account-test-entry.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime", "lucide-react"],
    logLevel: "silent",
  });
  const result = { exports: {} };
  new Function("require", "module", "exports", outputFiles[0].text)(requireTools, result, result.exports);
  return result.exports;
}

const React = requireTools("react");
const { renderToStaticMarkup } = requireTools("react-dom/server");

/** Render an element of the package inside its locale provider. */
export function render(account, element, locale = "en") {
  return renderToStaticMarkup(React.createElement(account.AccountLocaleProvider, { locale }, element));
}

export const h = React.createElement;
