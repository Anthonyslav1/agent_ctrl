import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestService, type TestService } from "./harness.js";

const run = promisify(execFile);
const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(packageDir, "dist", "npm");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

describe("the package built for npm", () => {
  let service: TestService;

  beforeAll(async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    vi.stubEnv("AGENT_CONTROL_LIVE_AGENTS", "0");
    vi.stubEnv("AGENT_CONTROL_SESSION_TOKEN", undefined);
    await run(process.execPath, [join(packageDir, "scripts", "build-npm.mjs")], { cwd: packageDir });
    service = await startTestService();
  }, 60_000);

  afterAll(async () => {
    await service?.close();
    vi.unstubAllEnvs();
  });

  it("has a manifest that npm can publish and install on its own", () => {
    const manifest = readJson(join(outDir, "package.json"));
    const template = readJson(join(packageDir, "npm", "package.template.json"));
    const workspace = readJson(join(packageDir, "package.json"));

    expect(manifest.name).toBe(template.name);
    expect(manifest.license).toBe(template.license);
    expect(manifest.version).toBe(workspace.version);
    expect(manifest.private).toBeUndefined();
    // Only modules that exist on npm. The workspace packages are compiled in.
    expect(Object.keys(manifest.dependencies as object).sort()).toEqual(["express", "ws"]);
    expect(existsSync(join(outDir, (manifest.bin as Record<string, string>)["agent-ctrl"]))).toBe(true);
    for (const entry of manifest.files as string[]) expect(existsSync(join(outDir, entry))).toBe(true);
  });

  it("carries no reference to the workspace packages or to TypeScript sources", () => {
    const files = ["agent-ctrl.mjs", "main.mjs", ...readdirSync(join(outDir, "chunks")).map((name) => join("chunks", name))];
    for (const file of files) {
      const code = readFileSync(join(outDir, file), "utf8");
      expect(code).not.toMatch(/from\s*"@acs\/|import\("@acs\//);
      expect(code).not.toMatch(/from\s*"[^"]+\.ts"/);
      expect(code).not.toContain("tsx/esm");
    }
    expect(readFileSync(join(outDir, "agent-ctrl.mjs"), "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("runs as plain JavaScript against a service", async () => {
    const bin = join(outDir, "agent-ctrl.mjs");
    expect((await run(process.execPath, [bin, "--version"])).stdout.trim()).toBe(String(readJson(join(packageDir, "package.json")).version));

    const { stdout } = await run(process.execPath, [bin, "status", "--json", "--url", service.url]);
    expect(JSON.parse(stdout)).toMatchObject({ mode: "safe", service: { url: service.url, inProcess: false } });

    // No terminal is attached here, so the built CLI refuses to allow anything, as the source does.
    const refused = await run(process.execPath, [bin, "approval", "allow", "apr_none", "--url", service.url]).catch(
      (error: { code: number; stderr: string }) => error,
    );
    expect(refused).toMatchObject({ code: 2 });
    expect((refused as { stderr: string }).stderr).toContain("asks a person to confirm");
  }, 30_000);

  it("includes the service for --serve, and the service loads", async () => {
    const chunks = readdirSync(join(outDir, "chunks")).filter((name) => name.startsWith("app-"));
    expect(chunks).toHaveLength(1);
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(join(outDir, "chunks", chunks[0])).href)) as Record<string, unknown>;
    expect(Object.values(loaded).some((value) => typeof value === "function")).toBe(true);
  });
});
