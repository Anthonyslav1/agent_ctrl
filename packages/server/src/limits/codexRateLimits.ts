import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentLimitWindow } from "@acs/shared";
import { findBinary } from "../adapters/processUtils.js";
import type { LimitSignal } from "./limitStatus.js";

interface JsonRpcResponse {
  id?: string | number;
  result?: unknown;
  error?: {
    message?: string;
  };
}

interface RateLimitWindowPayload {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

interface RateLimitSnapshotPayload {
  limitId?: unknown;
  limitName?: unknown;
  planType?: unknown;
  rateLimitReachedType?: unknown;
  primary?: RateLimitWindowPayload | null;
  secondary?: RateLimitWindowPayload | null;
  individualLimit?: {
    remainingPercent?: unknown;
    resetsAt?: unknown;
  } | null;
}

interface AccountRateLimitsResponse {
  rateLimits?: RateLimitSnapshotPayload;
  rateLimitsByLimitId?: Record<string, RateLimitSnapshotPayload | undefined> | null;
}

const DEFAULT_CODEX_RPC_TIMEOUT_MS = 7000;
const DIRECT_CODEX_RELATIVE_PATH = ["OpenAI", "Codex", "bin"];

export async function probeCodexRateLimits(binaryPath?: string): Promise<LimitSignal | undefined> {
  const command = await resolveCodexBinaryPath(binaryPath);
  if (!command) {
    return undefined;
  }

  const response = await requestAccountRateLimits(command, readRpcTimeoutMs());
  return normalizeCodexRateLimits(response);
}

export function normalizeCodexRateLimits(response: unknown): LimitSignal | undefined {
  if (!isRecord(response)) {
    return undefined;
  }

  const payload = response as AccountRateLimitsResponse;
  const snapshot =
    payload.rateLimitsByLimitId?.codex ??
    findCodexLimit(payload.rateLimitsByLimitId) ??
    payload.rateLimits;

  if (!snapshot || !isRecord(snapshot)) {
    return undefined;
  }

  const snapshotPayload = snapshot as RateLimitSnapshotPayload;
  const primary = normalizeWindow("primary", snapshotPayload.primary);
  const secondary = normalizeWindow("secondary", snapshotPayload.secondary);
  // The account can be used only while every window has usage left, so the figure reported is the window
  // closest to its limit. A weekly window at 100% used blocks the account even when the 5-hour window is fresh.
  const selected = limitingWindow(primary, secondary);
  const individualLimit = isRecord(snapshotPayload.individualLimit) ? snapshotPayload.individualLimit : undefined;
  const individualRemaining = readPercent(individualLimit?.remainingPercent);
  const remainingPercent = selected?.remainingPercent ?? individualRemaining;
  const usedPercent =
    selected?.usedPercent ?? (individualRemaining !== undefined ? clampPercent(100 - individualRemaining) : undefined);
  const resetAt = selected?.resetAt ?? epochSecondsToIso(readNumber(individualLimit?.resetsAt));

  if (remainingPercent === undefined && usedPercent === undefined) {
    return undefined;
  }

  const limitId = readString(snapshotPayload.limitId);
  const limitName = readString(snapshotPayload.limitName);
  const planType = readString(snapshotPayload.planType);
  const rateLimitReachedType = readString(snapshotPayload.rateLimitReachedType);
  const window = selected ? windowLabel(selected.windowDurationMins) : undefined;

  return {
    remainingPercent,
    usedPercent,
    resetAt,
    window,
    provider: {
      limitId,
      limitName,
      planType,
      rateLimitReachedType,
      primary,
      secondary,
    },
    message:
      remainingPercent !== undefined
        ? `Codex has ${remainingPercent}% remaining on the ${window ? lowerFirst(window) : "account limit"}.`
        : "Codex account quota was read from the local app-server.",
    details:
      `Read via Codex app-server account/rateLimits/read` +
      (limitName || limitId ? ` (${limitName ?? limitId})` : "") +
      ".",
  };
}

async function requestAccountRateLimits(command: string, timeoutMs: number): Promise<unknown> {
  const initId = "acs-init";
  const limitsId = "acs-rate-limits";
  const child = spawn(command, ["app-server", "--listen", "stdio://"], {
    stdio: "pipe",
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    const responses = new Map<string | number, JsonRpcResponse>();
    let stdoutBuffer = "";
    let stderr = "";
    let settled = false;

    const timeout = setTimeout(() => {
      finish(undefined);
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.stdin.on("error", () => {
      // The app-server may exit before timeout when Codex is not initialized.
    });

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      for (const message of takeJsonMessages()) {
        if (message.id !== undefined) {
          responses.set(message.id, message);
        }

        const initResponse = responses.get(initId);
        if (initResponse) {
          responses.delete(initId);
          if (initResponse.error) {
            finish(undefined);
            return;
          }
          writeMessage(child, { method: "initialized" });
          writeMessage(child, { id: limitsId, method: "account/rateLimits/read" });
        }

        const limitsResponse = responses.get(limitsId);
        if (limitsResponse) {
          if (limitsResponse.error) {
            rejectOnce(new Error(limitsResponse.error.message ?? "Codex rate-limit request failed."));
            return;
          }
          finish(limitsResponse.result);
        }
      }
    });

    child.on("error", (error) => rejectOnce(error));
    child.on("exit", () => {
      if (!settled) {
        rejectOnce(new Error(stderr.trim() || "Codex app-server exited before returning rate limits."));
      }
    });

    writeMessage(child, {
      id: initId,
      method: "initialize",
      params: {
        clientInfo: {
          name: "agent-control-system",
          title: "Agent Control",
          version: "0.1.0",
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          optOutNotificationMethods: [],
        },
      },
    });

    function takeJsonMessages(): JsonRpcResponse[] {
      const messages: JsonRpcResponse[] = [];
      let newlineIndex = stdoutBuffer.indexOf("\n");

      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (line.length > 0) {
          try {
            messages.push(JSON.parse(line) as JsonRpcResponse);
          } catch {
            // Ignore non-JSON startup noise; protocol errors surface by timeout.
          }
        }
        newlineIndex = stdoutBuffer.indexOf("\n");
      }

      return messages;
    }

    function finish(value: unknown): void {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);
      child.kill("SIGKILL");
      resolve(value);
    }

    function rejectOnce(error: Error): void {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);
      child.kill("SIGKILL");
      reject(error);
    }
  });
}

function writeMessage(child: ChildProcessWithoutNullStreams, message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

export async function resolveCodexBinaryPath(detectedBinary?: string): Promise<string | undefined> {
  const configured = process.env.AGENT_CONTROL_CODEX_BINARY;
  if (configured && existsSync(configured)) {
    return configured;
  }

  const direct = await findDirectCodexBinary();
  if (direct) {
    return direct;
  }

  if (detectedBinary && existsSync(detectedBinary)) {
    return detectedBinary;
  }

  return findBinary("codex");
}

async function findDirectCodexBinary(): Promise<string | undefined> {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    return undefined;
  }

  const binDir = join(localAppData, ...DIRECT_CODEX_RELATIVE_PATH);
  const rootBinary = join(binDir, "codex.exe");
  const candidates: Array<{ path: string; mtimeMs: number }> = [];

  await maybeAddCandidate(candidates, rootBinary);

  try {
    const entries = await readdir(binDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      await maybeAddCandidate(candidates, join(binDir, entry.name, "codex.exe"));
    }
  } catch {
    return candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)[0]?.path;
  }

  return candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)[0]?.path;
}

async function maybeAddCandidate(candidates: Array<{ path: string; mtimeMs: number }>, path: string): Promise<void> {
  try {
    const metadata = await stat(path);
    if (metadata.isFile()) {
      candidates.push({ path, mtimeMs: metadata.mtimeMs });
    }
  } catch {
    // Missing candidates are expected across Codex install surfaces.
  }
}

function normalizeWindow(name: "primary" | "secondary", window: RateLimitWindowPayload | null | undefined): AgentLimitWindow | undefined {
  if (!window || !isRecord(window)) {
    return undefined;
  }

  const usedPercent = readPercent(window.usedPercent);
  if (usedPercent === undefined) {
    return undefined;
  }

  return {
    name,
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    resetAt: epochSecondsToIso(readNumber(window.resetsAt)),
    windowDurationMins: readNumber(window.windowDurationMins),
  };
}

function limitingWindow(primary: AgentLimitWindow | undefined, secondary: AgentLimitWindow | undefined): AgentLimitWindow | undefined {
  if (!primary || !secondary) {
    return primary ?? secondary;
  }
  if (primary.remainingPercent !== secondary.remainingPercent) {
    return primary.remainingPercent < secondary.remainingPercent ? primary : secondary;
  }
  // Equally used: the account is held back until the later of the two resets.
  const primaryReset = primary.resetAt ? new Date(primary.resetAt).getTime() : 0;
  const secondaryReset = secondary.resetAt ? new Date(secondary.resetAt).getTime() : 0;
  return secondaryReset > primaryReset ? secondary : primary;
}

/** Names a usage window by its length, in the words the cockpit shows: "5-hour limit", "Weekly limit". */
export function windowLabel(durationMins: number | undefined): string {
  if (durationMins === undefined || durationMins <= 0) return "Usage limit";
  if (durationMins === 10080) return "Weekly limit";
  if (durationMins === 1440) return "Daily limit";
  if (durationMins % 1440 === 0) return `${durationMins / 1440}-day limit`;
  if (durationMins % 60 === 0) return `${durationMins / 60}-hour limit`;
  return `${durationMins}-minute limit`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function findCodexLimit(limitsById: Record<string, RateLimitSnapshotPayload | undefined> | null | undefined): RateLimitSnapshotPayload | undefined {
  if (!limitsById) {
    return undefined;
  }

  const key = Object.keys(limitsById).find((candidate) => candidate.toLowerCase().includes("codex"));
  return key ? limitsById[key] : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readPercent(value: unknown): number | undefined {
  const number = readNumber(value);
  return number === undefined ? undefined : clampPercent(number);
}

function epochSecondsToIso(value: number | undefined): string | undefined {
  if (value === undefined || value <= 0) {
    return undefined;
  }

  const millis = value > 10_000_000_000 ? value : value * 1000;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 1000) / 1000));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readRpcTimeoutMs(): number {
  const value = Number(process.env.AGENT_CONTROL_CODEX_RPC_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CODEX_RPC_TIMEOUT_MS;
}
