/**
 * esbuild plugin for the `*.browser.mjs` tests that bundle real components: `@/…` is the source folder of the part
 * that imports it. esbuild looks the file up itself (.tsx, .ts, a folder's index), so it needs no loader's help.
 *
 * `sourceOf(importer)` answers that folder's absolute path.
 */
export function sourceAlias(sourceOf) {
  return {
    name: "source-alias",
    setup(build) {
      build.onResolve({ filter: /^@\// }, ({ path, importer, kind }) =>
        build.resolve(`./${path.slice(2)}`, { resolveDir: sourceOf(importer), importer, kind }));
    },
  };
}
