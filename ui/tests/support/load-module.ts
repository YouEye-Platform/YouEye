import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

/** A route or page module with its imports replaced by `mocks`; anything not mocked is the real package. */
export function loadRoute(file: URL, mocks: Record<string, unknown>) {
  const real = createRequire(file);
  const loaded = { exports: {} as Record<string, (...args: unknown[]) => Promise<Response>> };
  const code = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  new Function("module", "exports", "require", code)(loaded, loaded.exports,
    (name: string) => (name in mocks ? mocks[name] : real(name)));
  return loaded.exports;
}
