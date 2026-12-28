import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { CodexAppServerAdapter } from "./adapters/CodexAppServerAdapter.js";
import type { AccountAdapter } from "./codexAccounts.js";

export interface CodexExtraPool {
  profiles: string[];
  client(slot: number): AccountAdapter;
}

type Provider = {
  matchesBinding(db: DatabaseSync, root: string, profile: string): boolean;
  localIdentity(root: string, profile: string): { email: string; key: string } | null;
};

export function profileNames(config: unknown): string[] {
  const { version, profiles } = (config ?? {}) as { version?: number; profiles?: unknown };
  if (version !== 1 || !Array.isArray(profiles) || profiles.length < 2 || profiles.length > 5 ||
      !profiles.every(name => typeof name === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(name)) ||
      new Set(profiles).size !== profiles.length) {
    throw new Error("Choose 2 to 5 different Codex Extra profile names in codex-extra.json.");
  }
  return profiles;
}

// Only the application entry points opt in. Never load profile configuration from
// an agent's project, an imported backup, a task or a browser request.
export async function connectCodexExtra(configPath: string, stateDir: string) {
  const config = process.env.AGENT_CONTROL_CODEX_EXTRA_CONFIG || configPath;
  if (!process.env.AGENT_CONTROL_CODEX_EXTRA_CONFIG && !existsSync(config)) return;
  const profiles = profileNames(JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, "")));
  const installation = resolve(process.env.CODEX_EXTRA_INSTALL ?? join(homedir(), "Documents", "CodexExtra"));
  const base = resolve(process.env.CODEX_EXTRA_DATA ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "CodexExtra"));
  const providerFile = join(installation, "provider.mjs");
  const provider: Provider = await import(pathToFileURL(providerFile).href);
  const platform = process.platform;
  const target = platform === "win32" ? "pc-windows-msvc" : platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  const architecture = process.arch === "arm64" ? "aarch64" : "x86_64";
  const manifest = createRequire(providerFile).resolve("@openai/codex-" + platform + "-" + process.arch + "/package.json");
  const binary = join(dirname(manifest), "vendor", architecture + "-" + target, "bin", platform === "win32" ? "codex.exe" : "codex");
  if (!existsSync(binary)) throw new Error("Reinstall the native CLI in Codex Extra.");

  const accounts = profiles.map(name => {
    const home = join(base, "profiles", name);
    let binding: string | undefined;
    const verify = () => {
      const unavailable = () => new Error("Check this account in Codex Extra and refresh accounts.");
      if (!existsSync(home) || lstatSync(home).isSymbolicLink()) throw unavailable();
      const db = new DatabaseSync(join(base, "jobs.sqlite"), { readOnly: true });
      try {
        const row = db.prepare(`SELECT p.hold FROM profiles p JOIN budgets b ON b.profile=p.name
          LEFT JOIN loginHolds h ON h.profile=p.name WHERE p.name=? AND h.profile IS NULL`).get(name);
        if (!row || row.hold || !provider.matchesBinding(db, base, name)) throw unavailable();
        const local = provider.localIdentity(base, name);
        if (!local?.email || !local.key || (binding && binding !== local.key)) throw unavailable();
        binding = local.key;
        return createHash("sha256").update(local.email.trim().toLowerCase()).digest("hex");
      } finally {
        db.close();
      }
    };
    const adapter = new CodexAppServerAdapter(home, { binary, stateDir: join(stateDir, name), verify });
    return { name, home, verify, adapter };
  });
  return {
    profiles, binary, accounts,
    client(slot: number) {
      const entry = accounts[slot - 1];
      if (!entry) throw new Error("Unknown Codex Extra account slot.");
      return entry.adapter;
    },
  } satisfies CodexExtraPool & { binary: string; accounts: typeof accounts };
}
