// Builds the package that goes to npm, in dist/npm.
//
// The workspace package runs TypeScript in place and depends on its sibling
// packages, so it cannot be published as it is. This compiles the CLI and the
// local service it starts for --serve into plain JavaScript, and writes a
// manifest that lists only what that JavaScript needs at run time.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(packageDir, "dist", "npm");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

const workspace = readJson(join(packageDir, "package.json"));
const service = readJson(join(packageDir, "..", "server", "package.json"));
const template = readJson(join(packageDir, "npm", "package.template.json"));

// Third-party modules stay outside the bundle and are installed by npm.
const runtimeDependencies = {
  express: service.dependencies.express,
  ws: workspace.dependencies.ws,
};

const declared = /export const VERSION = "([^"]+)"/.exec(readFileSync(join(packageDir, "src", "cli.ts"), "utf8"))?.[1];
if (declared !== workspace.version) {
  fail(`src/cli.ts reports version ${declared}, and package.json says ${workspace.version}. Make them the same.`);
}
for (const field of ["name", "license", "description"]) {
  if (typeof template[field] !== "string" || template[field].trim() === "") {
    fail(`npm/package.template.json needs a "${field}".`);
  }
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const result = await build({
  entryPoints: { main: join(packageDir, "src", "main.ts") },
  outdir: outDir,
  bundle: true,
  // The service is loaded only for --serve, so it goes into its own chunk.
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  format: "esm",
  platform: "node",
  target: "node22",
  outExtension: { ".js": ".mjs" },
  external: Object.keys(runtimeDependencies),
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
});

// Anything bundled from node_modules is a dependency nobody declared. It would
// ship as a frozen copy, so it is refused here and listed above instead.
const undeclared = Object.keys(result.metafile.inputs).filter((input) => input.includes("node_modules/"));
if (undeclared.length) {
  fail(`These modules were bundled without being declared as run-time dependencies:\n  ${undeclared.join("\n  ")}`);
}

writeFileSync(join(outDir, "agent-ctrl.mjs"), '#!/usr/bin/env node\nimport "./main.mjs";\n');
writeFileSync(
  join(outDir, "package.json"),
  `${JSON.stringify({ ...template, version: workspace.version, dependencies: runtimeDependencies }, null, 2)}\n`,
);
copyFileSync(join(packageDir, "README.md"), join(outDir, "README.md"));

const files = Object.entries(result.metafile.outputs).map(([path, output]) => `${path.split("/").slice(-2).join("/")} (${Math.round(output.bytes / 1024)} kB)`);
console.log(`Built ${template.name}@${workspace.version} in ${outDir}`);
for (const file of files) console.log(`  ${file}`);
console.log(`License: ${template.license}`);

function fail(message) {
  console.error(message);
  process.exit(1);
}
