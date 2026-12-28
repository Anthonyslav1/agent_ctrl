import { build } from "esbuild";

await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: "dist/main.mjs",
  external: ["electron", "node:sqlite"],
  sourcemap: true,
  // Bundled CJS deps (express) call require() at runtime; esbuild's ESM
  // output stubs dynamic require with a throw, so provide a real one.
  banner: {
    js: 'import { createRequire as __acsCreateRequire } from "node:module"; const require = __acsCreateRequire(import.meta.url);',
  },
});
