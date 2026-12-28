import * as http from "node:http";
import * as https from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import type { AgentLimitBucket, AgentLimitGroup } from "@acs/shared";
import { runCommand } from "../adapters/processUtils.js";
import type { LimitSignal } from "./limitStatus.js";

interface LocalRequest {
  protocol: "http:" | "https:";
  port: number;
  path: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

interface LocalResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface ProbeOptions {
  listeningPorts?: number[];
  requestText?: (request: LocalRequest) => Promise<LocalResponse>;
  timeoutMs?: number;
}

interface AntigravitySidecar {
  port: number;
  csrfToken: string;
}

interface AntigravityQuotaResponse {
  response?: unknown;
  groups?: unknown;
  description?: unknown;
}

interface AntigravityQuotaGroupPayload {
  displayName?: unknown;
  description?: unknown;
  buckets?: unknown;
}

interface AntigravityQuotaBucketPayload {
  bucketId?: unknown;
  displayName?: unknown;
  description?: unknown;
  window?: unknown;
  remainingFraction?: unknown;
  resetTime?: unknown;
  disabled?: unknown;
}

interface GroupAvailability {
  group: AgentLimitGroup;
  bucket: AgentLimitBucket;
}

const QUOTA_RPC_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const DEFAULT_TIMEOUT_MS = 1500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export async function probeAntigravityRateLimits(options: ProbeOptions = {}): Promise<LimitSignal | undefined> {
  const timeoutMs = options.timeoutMs ?? readTimeoutMs();
  const requestText = options.requestText ?? requestLocalText;
  const listeningPorts = options.listeningPorts ?? (await readLoopbackListeningPorts());
  const sidecar = await findAntigravitySidecar({ listeningPorts, requestText, timeoutMs });

  if (!sidecar) {
    return undefined;
  }

  const languageServerPorts = buildLanguageServerCandidates(sidecar.port, listeningPorts);
  const quotaResponse = await requestQuotaSummary({
    csrfToken: sidecar.csrfToken,
    languageServerPorts,
    requestText,
    timeoutMs,
  });

  return quotaResponse ? normalizeAntigravityQuotaSummary(quotaResponse) : undefined;
}

export function normalizeAntigravityQuotaSummary(payload: unknown): LimitSignal | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }

  const quotaPayload = (isRecord((payload as AntigravityQuotaResponse).response)
    ? (payload as AntigravityQuotaResponse).response
    : payload) as AntigravityQuotaResponse;
  const groupsRaw = Array.isArray(quotaPayload.groups) ? quotaPayload.groups : [];
  const groups = groupsRaw.map(normalizeGroup).filter((group): group is AgentLimitGroup => group !== undefined);

  if (groups.length === 0) {
    return undefined;
  }

  const groupAvailability = groups
    .map(readGroupAvailability)
    .filter((availability): availability is GroupAvailability => availability !== undefined);
  const availableGroups = groupAvailability.filter((availability) => availability.bucket.remainingPercent > 0);
  const exhaustedGroups = groupAvailability.filter((availability) => availability.bucket.remainingPercent <= 0);
  const selected =
    availableGroups.reduce<GroupAvailability | undefined>((current, candidate) => {
      if (!current || candidate.bucket.remainingPercent > current.bucket.remainingPercent) {
        return candidate;
      }

      return current;
    }, undefined) ??
    groupAvailability.reduce<GroupAvailability | undefined>((current, candidate) => {
      if (!current || candidate.bucket.remainingPercent < current.bucket.remainingPercent) {
        return candidate;
      }

      return current;
    }, undefined);

  const description = readString(quotaPayload.description);
  const provider = {
    limitName: "Antigravity",
    groups,
  };

  if (!selected) {
    return {
      provider,
      message: "Antigravity quota groups were read, but no active bucket is currently applicable.",
      details: quotaDetails(description),
    };
  }

  const bucketName = [selected.group.label, selected.bucket.label].filter(Boolean).join(" ");

  return {
    remainingPercent: selected.bucket.remainingPercent,
    usedPercent: selected.bucket.usedPercent,
    resetAt: selected.bucket.resetAt,
    window: selected.bucket.window ?? selected.bucket.label,
    provider,
    message: buildGroupedQuotaMessage(selected, availableGroups, exhaustedGroups, bucketName),
    details: quotaDetails(description),
  };
}

export function parseNetstatListeningPorts(output: string): number[] {
  const ports = new Set<number>();

  for (const line of output.split(/\r?\n/)) {
    if (!/\bLISTEN(?:ING)?\b/i.test(line)) {
      continue;
    }

    for (const token of line.trim().split(/\s+/)) {
      const port = extractLoopbackPort(token);
      if (port !== undefined) {
        ports.add(port);
        break;
      }
    }
  }

  return [...ports].sort((left, right) => left - right);
}

async function findAntigravitySidecar(input: {
  listeningPorts: number[];
  requestText: (request: LocalRequest) => Promise<LocalResponse>;
  timeoutMs: number;
}): Promise<AntigravitySidecar | undefined> {
  const configuredPort = readPortEnv("AGENT_CONTROL_ANTIGRAVITY_SIDECAR_PORT");
  const ports = configuredPort ? [configuredPort] : input.listeningPorts;

  for (const port of ports) {
    const health = await safeRequest(input.requestText, {
      protocol: "http:",
      port,
      path: "/healthz",
      timeoutMs: input.timeoutMs,
    });
    if (!isAntigravityHealth(health)) {
      continue;
    }

    const root = await safeRequest(input.requestText, {
      protocol: "http:",
      port,
      path: "/",
      timeoutMs: input.timeoutMs,
    });
    const csrfToken = root ? extractCsrfToken(root.body) : undefined;
    if (root?.statusCode === 200 && csrfToken && isAntigravityRoot(root.body)) {
      return { port, csrfToken };
    }
  }

  return undefined;
}

async function requestQuotaSummary(input: {
  csrfToken: string;
  languageServerPorts: number[];
  requestText: (request: LocalRequest) => Promise<LocalResponse>;
  timeoutMs: number;
}): Promise<unknown | undefined> {
  const body = JSON.stringify({ forceRefresh: false });

  for (const port of input.languageServerPorts) {
    const response = await safeRequest(input.requestText, {
      protocol: "https:",
      port,
      path: QUOTA_RPC_PATH,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-codeium-csrf-token": input.csrfToken,
      },
      body,
      timeoutMs: input.timeoutMs,
    });

    if (response?.statusCode !== 200) {
      continue;
    }

    const parsed = parseJson(response.body);
    if (parsed) {
      return parsed;
    }
  }

  return undefined;
}

async function readLoopbackListeningPorts(): Promise<number[]> {
  const result = await runCommand("netstat", ["-an"], { timeoutMs: 2500 });
  return result.code === 0 ? parseNetstatListeningPorts(result.stdout) : [];
}

function buildLanguageServerCandidates(sidecarPort: number, listeningPorts: number[]): number[] {
  const configuredPort = readPortEnv("AGENT_CONTROL_ANTIGRAVITY_LS_PORT");
  if (configuredPort) {
    return [configuredPort];
  }

  const nearby = [-1, 1, -2, 2, -3, 3, -4, 4, -5, 5]
    .map((offset) => sidecarPort + offset)
    .filter((port) => port > 0 && port <= 65535);

  return uniqueNumbers([...nearby, ...listeningPorts.filter((port) => port !== sidecarPort)]);
}

async function safeRequest(
  requestText: (request: LocalRequest) => Promise<LocalResponse>,
  request: LocalRequest,
): Promise<LocalResponse | undefined> {
  try {
    return await requestText(request);
  } catch {
    return undefined;
  }
}

function requestLocalText(request: LocalRequest): Promise<LocalResponse> {
  const method = request.method ?? "GET";
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers = request.body
    ? {
        ...request.headers,
        "Content-Length": Buffer.byteLength(request.body).toString(),
      }
    : request.headers;

  return new Promise((resolve, reject) => {
    const onResponse = (response: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let receivedBytes = 0;

      response.on("data", (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_RESPONSE_BYTES) {
          reject(new Error("Antigravity local response exceeded the maximum size."));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        resolve({
          statusCode: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    };

    const clientRequest =
      request.protocol === "https:"
        ? https.request(
            {
              hostname: "127.0.0.1",
              port: request.port,
              path: request.path,
              method,
              headers,
              rejectUnauthorized: false,
              timeout: timeoutMs,
            },
            onResponse,
          )
        : http.request(
            {
              hostname: "127.0.0.1",
              port: request.port,
              path: request.path,
              method,
              headers,
              timeout: timeoutMs,
            },
            onResponse,
          );

    clientRequest.on("error", reject);
    clientRequest.on("timeout", () => {
      clientRequest.destroy(new Error("Antigravity local request timed out."));
    });
    if (request.body) {
      clientRequest.write(request.body);
    }
    clientRequest.end();
  });
}

function normalizeGroup(group: unknown): AgentLimitGroup | undefined {
  if (!isRecord(group)) {
    return undefined;
  }

  const payload = group as AntigravityQuotaGroupPayload;
  const label = readString(payload.displayName);
  const bucketsRaw = Array.isArray(payload.buckets) ? payload.buckets : [];
  const buckets = bucketsRaw.map(normalizeBucket).filter((bucket): bucket is AgentLimitBucket => bucket !== undefined);

  if (!label || buckets.length === 0) {
    return undefined;
  }

  return {
    label,
    description: readString(payload.description),
    buckets,
  };
}

function normalizeBucket(bucket: unknown): AgentLimitBucket | undefined {
  if (!isRecord(bucket)) {
    return undefined;
  }

  const payload = bucket as AntigravityQuotaBucketPayload;
  const remainingPercent = readFractionPercent(payload.remainingFraction);
  const label = readString(payload.displayName);

  if (remainingPercent === undefined || !label) {
    return undefined;
  }

  return {
    id: readString(payload.bucketId),
    label,
    window: readString(payload.window),
    remainingPercent,
    usedPercent: roundPercent(100 - remainingPercent),
    resetAt: normalizeResetTime(payload.resetTime),
    disabled: payload.disabled === true ? true : undefined,
    details: readString(payload.description),
  };
}

function readGroupAvailability(group: AgentLimitGroup): GroupAvailability | undefined {
  const activeBuckets = group.buckets.filter((bucket) => !bucket.disabled);

  if (activeBuckets.length === 0) {
    return undefined;
  }

  const limitingBucket = activeBuckets.reduce((current, candidate) =>
    candidate.remainingPercent < current.remainingPercent ? candidate : current,
  );

  return {
    group,
    bucket: limitingBucket,
  };
}

function buildGroupedQuotaMessage(
  selected: GroupAvailability,
  availableGroups: GroupAvailability[],
  exhaustedGroups: GroupAvailability[],
  bucketName: string,
): string {
  if (availableGroups.length === 0) {
    return `Antigravity model quota is exhausted for ${bucketName}.`;
  }

  const parts = [
    `Antigravity model quota is mixed: ${selected.group.label} available (${formatPercent(
      selected.bucket.remainingPercent,
    )}% limiting quota)`,
  ];

  if (exhaustedGroups.length > 0) {
    parts.push(`${exhaustedGroups.map((availability) => availability.group.label).join(", ")} exhausted`);
  }

  return `${parts.join("; ")}.`;
}

function isAntigravityHealth(response: LocalResponse | undefined): boolean {
  if (response?.statusCode !== 200) {
    return false;
  }

  const body = parseJson(response.body);
  return isRecord(body) && body.status === "ok";
}

function isAntigravityRoot(body: string): boolean {
  return /productName["']?\s*:\s*["']antigravity["']/i.test(body) || /<title>\s*Antigravity\s*<\/title>/i.test(body);
}

function extractCsrfToken(body: string): string | undefined {
  const match = body.match(/csrfToken["']?\s*:\s*["']([^"']+)["']/);
  return match?.[1];
}

function extractLoopbackPort(token: string): number | undefined {
  const normalized = token.replace(/^\[/, "").replace(/\]$/, "");
  const isLoopback =
    normalized.includes("127.0.0.1") ||
    normalized.includes("localhost") ||
    normalized.startsWith("::1") ||
    normalized.includes("[::1]");

  if (!isLoopback) {
    return undefined;
  }

  const match = normalized.match(/[:.](\d+)$/);
  if (!match) {
    return undefined;
  }

  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function normalizeResetTime(value: unknown): string | undefined {
  const raw = readString(value);
  if (!raw) {
    return undefined;
  }

  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function quotaDetails(description: string | undefined): string {
  return [
    "Read via Antigravity local language-server RetrieveUserQuotaSummary.",
    description,
  ]
    .filter(Boolean)
    .join(" ");
}

function readPortEnv(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : undefined;
}

function readTimeoutMs(): number {
  const value = Number(process.env.AGENT_CONTROL_ANTIGRAVITY_RPC_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

function readFractionPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }

  return roundPercent(value <= 1 ? value * 100 : value);
}

function roundPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parseJson(value: string): unknown | undefined {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
