import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { connectCodexExtra } from "../codexExtra.js";

afterEach(() => vi.unstubAllEnvs());

it("uses only the configured profiles and checks the binding and holds again at each read", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex extra "));
  vi.stubEnv("CODEX_EXTRA_INSTALL", root);
  vi.stubEnv("CODEX_EXTRA_DATA", root);
  vi.stubEnv("AGENT_CONTROL_CODEX_EXTRA_CONFIG", "");
  const config = join(root, "codex-extra.json");
  expect(await connectCodexExtra(config, root)).toBeUndefined();
  writeFileSync(config, JSON.stringify({ version: 1, profiles: ["team-a", "team-b"] }));
  writeFileSync(join(root, "provider.mjs"), `
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    export const matchesBinding = (db, root, name) => name === "team-a";
    export const localIdentity = (root, name) => ({
      email: name + "@example.invalid",
      key: readFileSync(join(root,"binding"),"utf8")
    });
  `);
  const platform = process.platform;
  const pkg = join(root, "node_modules", "@openai", "codex-" + platform + "-" + process.arch);
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  const target = platform === "win32" ? "pc-windows-msvc" : platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  const binary = join(pkg, "vendor", cpu + "-" + target, "bin", platform === "win32" ? "codex.exe" : "codex");
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(join(pkg, "package.json"), "{}");
  writeFileSync(binary, "never executed");
  for (const name of ["team-a", "team-b"]) mkdirSync(join(root, "profiles", name), { recursive: true });
  writeFileSync(join(root, "binding"), "original");
  const db = new DatabaseSync(join(root, "jobs.sqlite"));
  try {
    db.exec(`
      CREATE TABLE profiles(name TEXT, hold TEXT);
      CREATE TABLE budgets(profile TEXT);
      CREATE TABLE loginHolds(profile TEXT);
      INSERT INTO profiles VALUES ('team-a',NULL),('team-b',NULL),('other',NULL);
      INSERT INTO budgets VALUES ('team-a'),('team-b'),('other');
    `);
    const pool = (await connectCodexExtra(config, join(root, "states")))!;
    expect(pool.profiles).toEqual(["team-a", "team-b"]);
    expect(pool.client(1)).toBe(pool.accounts[0].adapter);
    expect(pool.accounts[0].home).toBe(join(root, "profiles", "team-a"));
    expect(() => pool.client(3)).toThrow("Unknown");
    const verify = pool.accounts[0].verify;
    expect(verify()).toMatch(/^[a-f0-9]{64}$/);
    expect(pool.accounts[1].verify).toThrow("Check this account");
    db.exec("UPDATE profiles SET hold='quota' WHERE name='team-a'");
    expect(verify).toThrow();
    db.exec("UPDATE profiles SET hold=NULL; INSERT INTO loginHolds VALUES ('team-a')");
    expect(verify).toThrow();
    db.exec("DELETE FROM loginHolds; DELETE FROM budgets WHERE profile='team-a'");
    expect(verify).toThrow();
    db.exec("INSERT INTO budgets VALUES ('team-a')");
    expect(verify).not.toThrow();
    writeFileSync(join(root, "binding"), "different-workspace");
    await expect(pool.client(1).inspectAccount()).rejects.toThrow("Check this account");
    expect(pool.client(1).accountIssue).not.toContain("@");
  } finally {
    db.close();
  }
});
