import type { AgentKind } from "@acs/shared";
import { probeAntigravityRateLimits } from "./antigravityRateLimits.js";
import { probeCodexRateLimits } from "./codexRateLimits.js";
import { KEEP_UNANSWERED_FIGURE_MS } from "./freshness.js";
import type { LimitSignal } from "./limitStatus.js";

export interface LimitReadInput {
  adapterId: AgentKind;
  label: string;
  binaryPath?: string;
}

export type LimitReader = (input: LimitReadInput) => Promise<LimitSignal | undefined>;

/**
 * Wraps a usage read so that one unanswered read does not turn a known figure into "unknown".
 *
 * Each Codex read starts Codex and has it ask its own service, which usually takes about a second and
 * now and then is slow or never answers. A missed read used to leave the agent with no figure, so an
 * account with nothing left was planned for as if it might have usage. The last figure is now kept:
 * for ten minutes when usage was left, and until the reset time when none was, since usage does not
 * come back before the reset.
 */
export function rememberingLastFigure(read: LimitReader, clock: () => number = Date.now): LimitReader {
  const last = new Map<AgentKind, { signal: LimitSignal; readAt: number }>();
  return async (input) => {
    const fresh = await read(input).catch(() => undefined);
    if (fresh) {
      last.set(input.adapterId, { signal: fresh, readAt: clock() });
      return fresh;
    }
    const kept = last.get(input.adapterId);
    if (!kept) return undefined;
    const now = clock();
    const resetAt = kept.signal.resetAt ? new Date(kept.signal.resetAt).getTime() : Number.NaN;
    const nothingLeft = kept.signal.remainingPercent !== undefined && kept.signal.remainingPercent <= 0;
    const stillHolds = nothingLeft && Number.isFinite(resetAt) ? now < resetAt : now - kept.readAt <= KEEP_UNANSWERED_FIGURE_MS;
    if (!stillHolds) {
      last.delete(input.adapterId);
      return undefined;
    }
    const note = `The latest read was not answered, so this is the figure read at ${new Date(kept.readAt).toISOString()}.`;
    return {
      ...kept.signal,
      details: kept.signal.details ? `${kept.signal.details} ${note}` : note,
      keptFrom: new Date(kept.readAt).toISOString(),
    };
  };
}

async function readProviderLimitSignal(input: LimitReadInput): Promise<LimitSignal | undefined> {
  if (input.adapterId === "codex") {
    return probeCodexRateLimits(input.binaryPath);
  }

  if (input.adapterId === "antigravity") {
    return probeAntigravityRateLimits();
  }

  return undefined;
}

export const probeProviderLimitSignal: LimitReader = rememberingLastFigure(readProviderLimitSignal);

export function parseLimitSignal(_text: string): LimitSignal | undefined {
  return undefined;
}
