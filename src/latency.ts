/**
 * Agent response speed. Informational only: nothing here may change a pass, fail or inconclusive result.
 * Timing is measured by Humanly around each agent call; agent-supplied timing fields are never trusted.
 */
export type TurnLatency = {
  turn: number;
  /** Milliseconds from sending the agent request until its complete reply was received. */
  responseMs: number;
  /** Milliseconds until the first body bytes of a streamed reply. Absent when the reply was not streamed. */
  firstTokenMs?: number;
};
export type LatencyStats = { count: number; p50Ms: number; p95Ms: number };
export type LatencySummary = {
  informational: true;
  method: "nearest-rank";
  /** Agent replies that were timed. Failed or timed-out agent calls are reported as errors, not timings. */
  timedTurns: number;
  response: LatencyStats;
  /** Present only when at least one reply was streamed. */
  firstToken?: LatencyStats;
  streamedTurns: number;
};

/**
 * Set by a connector on the reply object it returns. A symbol key cannot be supplied by agent JSON,
 * so an agent cannot report its own speed.
 */
export const AGENT_TIMING = Symbol.for("humanly.agentTiming");
export type AgentTiming = { firstTokenMs?: number };

const validMs = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 86_400_000;

/** Nearest-rank percentile of non-empty values. */
export function percentile(values: number[], p: number): number {
  if (!values.length) throw new Error("percentile requires values");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1];
}

export function latencyStats(values: number[]): LatencyStats | undefined {
  const usable = values.filter(validMs);
  if (!usable.length) return undefined;
  return { count: usable.length, p50Ms: Math.round(percentile(usable, 50)), p95Ms: Math.round(percentile(usable, 95)) };
}

/** Build one turn timing; a first-token time later than the full reply is discarded as inconsistent. */
export function turnLatency(turn: number, responseMs: number, timing?: AgentTiming): TurnLatency | undefined {
  if (!validMs(responseMs)) return undefined;
  const result: TurnLatency = { turn, responseMs: Math.round(responseMs) };
  if (validMs(timing?.firstTokenMs) && timing!.firstTokenMs! <= responseMs) result.firstTokenMs = Math.round(timing!.firstTokenMs!);
  return result;
}

/** Read connector timing without trusting string-keyed fields from agent JSON. */
export function agentTiming(reply: unknown): AgentTiming | undefined {
  if (!reply || typeof reply !== "object") return undefined;
  const timing = (reply as Record<symbol, unknown>)[AGENT_TIMING] as AgentTiming | undefined;
  return timing && typeof timing === "object" && validMs(timing.firstTokenMs) ? { firstTokenMs: timing.firstTokenMs } : undefined;
}

/** Returns undefined when no reply was timed, so callers show "not recorded" rather than zero. */
export function summarizeLatency(turns: TurnLatency[]): LatencySummary | undefined {
  const response = latencyStats(turns.map(t => t.responseMs));
  if (!response) return undefined;
  const streamed = turns.map(t => t.firstTokenMs).filter(validMs);
  const firstToken = latencyStats(streamed);
  return { informational: true, method: "nearest-rank", timedTurns: response.count, response,
    ...(firstToken ? { firstToken } : {}), streamedTurns: streamed.length };
}

/** Plain-language line for CLI and summaries. */
export function formatLatency(summary: LatencySummary | undefined | null): string {
  if (!summary) return "Response speed: not recorded (informational; does not affect pass/fail).";
  const first = summary.firstToken
    ? `time to first token p50 ${summary.firstToken.p50Ms} ms, p95 ${summary.firstToken.p95Ms} ms (${summary.streamedTurns} streamed)`
    : "time to first token not recorded (replies were not streamed)";
  return `Response speed (informational; does not affect pass/fail): p50 ${summary.response.p50Ms} ms, ` +
    `p95 ${summary.response.p95Ms} ms over ${summary.timedTurns} agent replies; ${first}.`;
}

/** Attach connector-measured timing to a parsed agent reply. Non-object replies are returned unchanged. */
export function withAgentTiming<T>(reply: T, firstTokenMs: number | undefined): T {
  if (reply && typeof reply === "object" && validMs(firstTokenMs))
    Object.defineProperty(reply, AGENT_TIMING, { value: { firstTokenMs }, enumerable: false });
  return reply;
}
