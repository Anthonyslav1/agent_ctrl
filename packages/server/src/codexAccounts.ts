import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { HANDOVER_RESERVE, type AgentProfile, type AgentSession } from "@acs/shared";
import type { AgentAdapter } from "./adapters/AgentAdapter.js";
import { CodexAppServerAdapter, codexEnvironment, type CodexReading } from "./adapters/CodexAppServerAdapter.js";
import { resolveCodexBinaryPath } from "./limits/codexRateLimits.js";
import { resolveLimitStatus } from "./limits/limitStatus.js";
import { InputError } from "./utils.js";

export type AccountAdapter = AgentAdapter & { inspectAccount(): Promise<CodexReading>; expectedIdentity?: string; accountIssue?: string; onReserve?: () => void };
export const accountId = (slot: number) => slot === 1 ? "codex/default" : "codex/account/" + slot;
export const slotOf = (profileId?: string) => Number(/^codex\/account\/([2-5])$/.exec(profileId ?? "")?.[1] ?? 1);
export const accountHome = (slot: number) => resolve(homedir(), ".agent_ctrl", "codex-accounts", String(slot));

function hasRoom(limits: AgentProfile["limits"]) {
  if (limits.latestReadUnanswered || limits.source !== "provider") return false;
  const windows = [limits.provider?.primary, limits.provider?.secondary];
  return [300, 10080].every(mins => windows.some(w => w?.windowDurationMins === mins &&
    Number.isFinite(w.remainingPercent) && w.remainingPercent > HANDOVER_RESERVE &&
    (!w.resetAt || Date.parse(w.resetAt) > Date.now())));
}

export function nextAccounts(profiles: AgentProfile[], from: string | undefined) {
  const start = slotOf(from);
  const distance = (p: AgentProfile) => (slotOf(p.id) - start + 5) % 5;
  return profiles.filter(p => p.adapterId === "codex" && p.codexAccount?.state === "ready" &&
      p.enabled && p.health === "ready" && p.authStatus === "authenticated" && p.executionMode === "managed" &&
      hasRoom(p.limits) && distance(p) > 0)
    .sort((a, b) => distance(a) - distance(b));
}

export class CodexAccounts {
  private readonly extra = new Map<number, AccountAdapter>();
  private login?: ChildProcess;
  private closed = false;

  constructor(private readonly primary: AgentAdapter, private readonly factory?: (slot: number) => AccountAdapter,
    private readonly onReserve?: () => void) {}

  hasSavedHome(slot: number) {
    return !!this.factory || existsSync(accountHome(slot));
  }

  private client(slot: number): AccountAdapter {
    if (this.factory) {
      if (!this.extra.has(slot)) this.extra.set(slot, this.factory(slot));
      return this.extra.get(slot)!;
    }
    if (slot === 1) return this.primary as AccountAdapter;
    if (!this.extra.has(slot)) this.extra.set(slot, new CodexAppServerAdapter(accountHome(slot)));
    return this.extra.get(slot)!;
  }

  forSession(session: AgentSession): AgentAdapter | undefined {
    const slot = slotOf(session.profileId);
    return this.extra.get(slot) ?? (slot === 1 && !this.factory ? this.primary : undefined);
  }

  // The native CLI owns the browser flow and all credential storage. Never capture its output.
  async signIn(slot: number, done: (ok: boolean) => void) {
    if (this.login) throw new InputError("Finish the current Codex sign-in first.");
    const binary = await resolveCodexBinaryPath();
    if (!binary) throw new InputError("Install Codex before connecting an account.");
    const home = accountHome(slot);
    await mkdir(home, { recursive: true, mode: 0o700 });
    await this.drop(slot);
    if (this.login || this.closed) throw new InputError("A sign-in is already in progress.");
    const child = spawn(binary, ["login"], { cwd: home, env: codexEnvironment(home), windowsHide: true, stdio: "ignore", shell: false });
    this.login = child;
    const timer = setTimeout(() => child.kill(), 180000);
    child.once("error", () => { /* close also fires on spawn failure */ });
    child.once("close", code => {
      clearTimeout(timer);
      this.login = undefined;
      if (!this.closed) done(code === 0);
    });
  }

  async drop(slot: number) {
    const adapter = this.extra.get(slot);
    this.extra.delete(slot);
    await adapter?.dispose?.();
  }

  close() {
    this.closed = true;
    this.login?.kill();
    for (const slot of this.extra.keys()) void this.drop(slot);
  }

  async read(slots: number[], allowed: boolean) {
    const readings = await Promise.all([1, ...slots].map(async slot => {
      const client = allowed ? this.client(slot) : undefined;
      if (client) client.onReserve = this.onReserve;
      const reading = await client?.inspectAccount?.().catch(() => undefined);
      return { slot, reading, issue: !reading ? client?.accountIssue : undefined };
    }));
    const seen = new Set<string>();
    return readings.map(({ slot, reading, issue }) => {
      const identity = reading?.identity;
      const duplicate = !!identity && seen.has(identity);
      if (identity) seen.add(identity);
      if (allowed) this.client(slot).expectedIdentity = identity;
      const limits = resolveLimitStatus({
        adapterId: "codex", label: "Codex " + slot, providerLimit: reading?.signal, providerOnly: true,
      });
      const windows = [limits.provider?.primary, limits.provider?.secondary];
      const valid = windows.filter(w => w && Number.isFinite(w.remainingPercent) &&
        (!w.resetAt || Date.parse(w.resetAt) > Date.now()));
      const ready = hasRoom(limits);
      const low = valid.some(w => w && w.remainingPercent <= HANDOVER_RESERVE);
      const state: NonNullable<AgentProfile["codexAccount"]>["state"] =
        !reading ? "unavailable" : !identity ? "signed_out" : duplicate ? "duplicate" :
        limits.latestReadUnanswered ? "unknown" : low ? "reserve" : ready ? "ready" : "unknown";
      return { slot, limits, state, issue };
    });
  }

  resetPrimary() {
    if (this.primary instanceof CodexAppServerAdapter) {
      this.primary.expectedIdentity = undefined;
      this.primary.onReserve = undefined;
    }
  }
}

export function withAccountProfiles(profiles: AgentProfile[], pool: Awaited<ReturnType<CodexAccounts["read"]>>, names?: string[]) {
  const base = profiles.find(p => p.id === accountId(1));
  if (!base || !pool.length) return profiles;
  const accounts = pool.map(({ slot, limits, state, issue }): AgentProfile => ({
    ...base, id: accountId(slot), label: names ? limits.label + " · " + names[slot - 1] : limits.label,
    limits, codexAccount: { slot, state, profile: names?.[slot - 1], issue: names ? issue : undefined },
    enabled: slot === 1 ? base.enabled : state === "ready" || state === "reserve",
    authStatus: state === "signed_out" ? "unauthenticated" : state === "unavailable" ? "unknown" : "authenticated",
  }));
  return [...accounts, ...profiles.filter(p => p.id !== base.id && !p.id.startsWith("codex/account/"))];
}
