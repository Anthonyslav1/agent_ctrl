import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { UpdateNotice } from "@acs/shared";

/**
 * The check for a newer version.
 *
 * At most once a day the service asks one address for the latest released version and compares it with
 * its own. When a newer one exists the cockpit shows a notice with a link to the download page. Nothing
 * is downloaded and nothing is installed. The request names no user and no machine: it is a plain GET
 * with no cookie, no token and no version of its own. A check that fails or is slow changes nothing and
 * says nothing, and still counts as the day's check.
 */
export const DEFAULT_UPDATE_URL = "https://api.github.com/repos/Anthonyslav1/agent_ctrl/releases/latest";
/** Where the notice sends the user when the answer names no page of its own that can be trusted. */
export const RELEASES_PAGE = "https://github.com/Anthonyslav1/agent_ctrl/releases";

const DAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_ANSWER_BYTES = 256 * 1024;

interface CheckRecord {
  checkedAt: string;
  latestVersion?: string;
  downloadUrl?: string;
}

export interface UpdateCheckerOptions {
  /** The address asked. `AGENT_CONTROL_UPDATE_URL` overrides the default; this option overrides both. */
  url?: string;
  currentVersion: string;
  /** The file that remembers when the last check was made, so that a restart does not check again. */
  recordPath: string;
  clock?: () => number;
}

export class UpdateChecker {
  private readonly url: string | undefined;
  private readonly currentVersion: string;
  private readonly recordPath: string;
  private readonly clock: () => number;
  private record: CheckRecord | undefined;
  private running: Promise<boolean> | undefined;

  constructor(options: UpdateCheckerOptions) {
    this.url = usableAddress(options.url ?? process.env.AGENT_CONTROL_UPDATE_URL ?? DEFAULT_UPDATE_URL);
    this.currentVersion = options.currentVersion;
    this.recordPath = options.recordPath;
    this.clock = options.clock ?? Date.now;
    this.record = readRecord(this.recordPath);
  }

  /** The newer version found by the last check, if there is one. An installed update makes it go away. */
  notice(): UpdateNotice | undefined {
    const record = this.record;
    if (!record?.latestVersion || !record.downloadUrl) return undefined;
    if (!isNewerVersion(record.latestVersion, this.currentVersion)) return undefined;
    return { latestVersion: record.latestVersion, downloadUrl: record.downloadUrl, checkedAt: record.checkedAt };
  }

  /** True when a day has passed since the last check, answered or not. */
  due(): boolean {
    if (!this.url) return false;
    const last = this.record ? new Date(this.record.checkedAt).getTime() : Number.NaN;
    return !Number.isFinite(last) || this.clock() - last >= DAY_MS || this.clock() < last;
  }

  /**
   * Asks the address when a check is due. Resolves to true when the notice changed. It never rejects:
   * a check that fails is silent.
   */
  checkIfDue(): Promise<boolean> {
    if (this.running) return this.running;
    if (!this.due()) return Promise.resolve(false);
    const before = this.notice()?.latestVersion;
    // The time is written before the request, so a check that fails or hangs is not repeated until tomorrow.
    this.remember({ ...this.record, checkedAt: new Date(this.clock()).toISOString() });
    this.running = this.ask()
      .then((release) => {
        if (!release) return false;
        this.remember({ checkedAt: this.record!.checkedAt, latestVersion: release.version, downloadUrl: release.page });
        return this.notice()?.latestVersion !== before;
      })
      .catch(() => false)
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async ask(): Promise<{ version: string; page: string } | undefined> {
    const address = this.url;
    if (!address) return undefined;
    const response = await fetch(address, {
      method: "GET",
      headers: { Accept: "application/vnd.github+json, application/json", "User-Agent": "agent_ctrl" },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    if (text.length > MAX_ANSWER_BYTES) return undefined;
    return readRelease(JSON.parse(text), address);
  }

  private remember(record: CheckRecord): void {
    this.record = record;
    try {
      mkdirSync(dirname(this.recordPath), { recursive: true });
      writeFileSync(this.recordPath, JSON.stringify(record, null, 2));
    } catch {
      // Without the file the check is remembered for as long as the service runs.
    }
  }
}

/** The version and download page an answer names. An answer in any other shape names nothing. */
export function readRelease(answer: unknown, askedAddress: string): { version: string; page: string } | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const fields = answer as Record<string, unknown>;
  const named = typeof fields.tag_name === "string" ? fields.tag_name : typeof fields.version === "string" ? fields.version : undefined;
  const version = named?.trim().replace(/^v/i, "");
  if (!version || !parseVersion(version)) return undefined;
  const page = typeof fields.html_url === "string" && trustedPage(fields.html_url, askedAddress) ? fields.html_url : RELEASES_PAGE;
  return { version, page };
}

/** True when `candidate` is a later release than `current`. Text that is not a version is never later. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseVersion(candidate);
  const now = parseVersion(current);
  if (!next || !now) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next.numbers[index]! !== now.numbers[index]!) return next.numbers[index]! > now.numbers[index]!;
  }
  // The numbers are equal. A release is later than a pre-release of the same numbers, and nothing else is.
  return now.preRelease && !next.preRelease;
}

function parseVersion(text: string): { numbers: [number, number, number]; preRelease: boolean } | undefined {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]{1,40})?(\+[0-9A-Za-z.-]{1,40})?$/.exec(text.trim());
  if (!match) return undefined;
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], preRelease: Boolean(match[4]) };
}

/**
 * The page offered to the user is the project's own release page, or a page on the host that was asked.
 * Anything else in the answer is ignored and the project's release page is offered instead.
 */
function trustedPage(page: string, askedAddress: string): boolean {
  try {
    const url = new URL(page);
    if (url.username || url.password) return false;
    if (url.protocol === "https:" && (page === RELEASES_PAGE || page.startsWith(`${RELEASES_PAGE}/`))) return true;
    const asked = new URL(askedAddress);
    return askedAddress !== DEFAULT_UPDATE_URL && url.protocol === asked.protocol && url.host === asked.host;
  } catch {
    return false;
  }
}

/** An address is asked only over HTTPS, or over HTTP on this computer, which is how a stand-in is reached. */
function usableAddress(address: string): string | undefined {
  try {
    const url = new URL(address.trim());
    if (url.username || url.password) return undefined;
    if (url.protocol === "https:") return url.toString();
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    return url.protocol === "http:" && local ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function readRecord(path: string): CheckRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CheckRecord>;
    if (typeof parsed.checkedAt !== "string" || Number.isNaN(new Date(parsed.checkedAt).getTime())) return undefined;
    return {
      checkedAt: parsed.checkedAt,
      latestVersion: typeof parsed.latestVersion === "string" ? parsed.latestVersion : undefined,
      downloadUrl: typeof parsed.downloadUrl === "string" && /^https?:\/\//i.test(parsed.downloadUrl) ? parsed.downloadUrl : undefined,
    };
  } catch {
    return undefined;
  }
}
