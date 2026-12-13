import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("../", import.meta.url));
// Use the monorepo's installed tooling; the package has no runtime dependency of its own.
export const requireTools = createRequire(new URL("../../../control-panel/package.json", import.meta.url));
export const { buildSync } = requireTools("esbuild");

/** Bundle the package's main entry, in memory, and load it (a fresh copy each call, so module state is fresh). */
export function loadMotion() {
  const { outputFiles } = buildSync({
    entryPoints: [`${packageRoot}index.ts`],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const result = { exports: {} };
  new Function("require", "module", "exports", outputFiles[0].text)(requireTools, result, result.exports);
  return result.exports;
}

/** A frame clock the test advances by hand. */
export function fakeFrames(start = 0) {
  let time = start, next = 1;
  const queue = new Map();
  return {
    request(callback) { const id = next++; queue.set(id, callback); return id; },
    cancel(id) { queue.delete(id); },
    now: () => time,
    /** Runs one frame `ms` later; returns whether anything was waiting for it. */
    tick(ms = 16) {
      time += ms;
      const callbacks = [...queue.values()];
      queue.clear();
      for (const callback of callbacks) callback(time);
      return callbacks.length > 0;
    },
    get waiting() { return queue.size; },
  };
}
