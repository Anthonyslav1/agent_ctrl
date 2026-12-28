import { CliError, UsageError } from "./errors.js";

export const DEFAULT_SERVICE_URL = "http://127.0.0.1:4317";
export const TOKEN_HEADER = "x-agent-ctrl-token";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The service answered with an error. Carries the `error` and `recoveryAction` it sent. */
export class ApiError extends CliError {
  constructor(
    message: string,
    public readonly status: number,
    code?: string,
    recoveryAction?: string,
  ) {
    super(message, recoveryAction, code);
  }
}

/** Nothing answered at the service address. */
export class ConnectionError extends CliError {
  constructor(url: string) {
    super(
      `Could not reach the agent_ctrl service at ${url}.`,
      "Add --serve to run the service inside this command, or start one with npm start. The desktop app cannot be reached from the command line: it keeps its address and its secret to its own window.",
      "SERVICE_UNREACHABLE",
    );
  }
}

/**
 * The service listens on this computer only, and the session secret is sent to
 * whatever address is given here. An address on another machine is refused.
 */
export function normalizeServiceUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.includes("://") ? input : `http://${input}`);
  } catch {
    throw new UsageError(`"${input}" is not a service address. Use one such as ${DEFAULT_SERVICE_URL}.`);
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new UsageError(
      `agent_ctrl only talks to a service on this computer. Use an address such as ${DEFAULT_SERVICE_URL}.`,
    );
  }
  return url.origin;
}

export class ApiClient {
  readonly #token?: string;

  constructor(
    public readonly baseUrl: string,
    token?: string,
  ) {
    this.#token = token && token.length > 0 ? token : undefined;
  }

  /** Whether a session secret is being sent. The secret itself is never exposed. */
  get sendsToken(): boolean {
    return this.#token !== undefined;
  }

  get eventsUrl(): string {
    return `${this.baseUrl.replace(/^http/, "ws")}/api/events`;
  }

  authHeaders(): Record<string, string> {
    return this.#token ? { [TOKEN_HEADER]: this.#token } : {};
  }

  get<T>(path: string): Promise<T> {
    return this.json<T>("GET", path);
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.json<T>("POST", path, body);
  }

  patch<T>(path: string, body: unknown): Promise<T> {
    return this.json<T>("PATCH", path, body);
  }

  async text(path: string): Promise<string> {
    return (await this.send("GET", path)).text();
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, body);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ConnectionError(this.baseUrl);
    }
    if (response.ok) return response;

    const payload = (await response.json().catch(() => undefined)) as
      | { error?: string; code?: string; recoveryAction?: string }
      | undefined;
    const recoveryAction =
      payload?.recoveryAction ??
      (payload?.code === "SESSION_REQUIRED"
        ? "This service asks for its session secret. If you started it with one, set AGENT_CONTROL_SESSION_TOKEN to the same value, or keep it in a file and pass --token-file <path>. The desktop app's secret is not available: use --serve instead."
        : undefined);
    throw new ApiError(
      payload?.error ?? `The service answered ${response.status} ${response.statusText}.`,
      response.status,
      payload?.code,
      recoveryAction,
    );
  }
}
