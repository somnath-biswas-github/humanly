/**
 * Safe model-provider failure details. Only the HTTP status and an allowlisted-format
 * provider error code are retained; response messages, URLs and credentials never are.
 */
export type ProviderFailureKind = "authentication" | "quota" | "rate_limit" | "invalid_request" | "unavailable";
export type ProviderFailure = {
  status: number; code?: string; kind: ProviderFailureKind;
  /** The provider rejected strict JSON-schema output. Only this flag is kept, never the provider's text. */
  structuredOutputUnsupported?: boolean;
  /** Setting that enables json_object mode for this request, shown as a hint when strict output was rejected. */
  jsonModeSetting?: string;
};

const SAFE_SETTING = /^[A-Z][A-Z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export class ProviderError extends Error {
  constructor(public readonly failure: ProviderFailure) {
    super("Model provider request failed");
  }
}

function providerCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body);
    const error = parsed?.error;
    for (const candidate of [error?.code, error?.type, parsed?.code]) {
      if (typeof candidate === "string" && SAFE_CODE.test(candidate)) return candidate;
    }
  } catch { /* Non-JSON bodies are omitted. */ }
  return undefined;
}

export function classifyProviderFailure(status: number, code?: string): ProviderFailureKind {
  if (status === 402 || /insufficient_quota|billing|credit/i.test(code ?? "")) return "quota";
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate_limit";
  if (status >= 400 && status < 500) return "invalid_request";
  return "unavailable";
}

/**
 * `jsonModeSetting` is supplied only for strict json_schema requests. A 4xx body mentioning response_format,
 * json_schema or structured output then sets a boolean flag; the body text itself is discarded.
 */
export function providerErrorFromResponse(response: { status: number; body: string }, jsonModeSetting?: string): ProviderError {
  const code = providerCode(response.body);
  const unsupported = !!jsonModeSetting && response.status >= 400 && response.status < 500 && ![401, 402, 403, 429].includes(response.status) &&
    /response_format|json_schema|structured[ _-]?output/i.test(response.body.slice(0, 20000));
  return new ProviderError({ status: response.status, ...(code ? { code } : {}), kind: classifyProviderFailure(response.status, code),
    ...(unsupported ? { structuredOutputUnsupported: true, jsonModeSetting } : {}) });
}

const advice: Record<ProviderFailureKind, string> = {
  authentication: "check the provider API key and model access",
  quota: "the provider account has no remaining credit or quota",
  rate_limit: "the provider rate limit was reached; wait, lower request rate or enable bounded rate-limit retries",
  invalid_request: "the provider rejected the request; check the model name, endpoint and structured-output support",
  unavailable: "the provider was unavailable; try again later",
};

export function describeProviderFailure(failure: ProviderFailure): string {
  const hint = failure.structuredOutputUnsupported
    ? ` The provider appears not to support strict JSON-schema output; if it supports JSON object mode, set ${
      failure.jsonModeSetting && SAFE_SETTING.test(failure.jsonModeSetting) ? failure.jsonModeSetting : "CONVERSATION_MODEL_JSON_MODE"}=json_object.` : "";
  return `Model provider returned HTTP ${failure.status}${failure.code ? ` (${failure.code})` : ""}: ${advice[failure.kind]}.${hint}`;
}

/** A provider-reported rate limit is the only retryable failure; quota exhaustion is not. */
export function isRetryableRateLimit(error: unknown): boolean {
  return error instanceof ProviderError && error.failure.kind === "rate_limit";
}

export const MAX_RATE_LIMIT_RETRIES = 3;
export function validateRateLimitRetries(value: unknown): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_RATE_LIMIT_RETRIES)
    throw new Error(`Rate-limit retries must be an integer from 0 to ${MAX_RATE_LIMIT_RETRIES}`);
  return value as number;
}
export function rateLimitRetriesFromEnvironment(value = process.env.CONVERSATION_MODEL_RATE_LIMIT_RETRIES): number {
  if (value === undefined || value === "") return 0;
  if (!/^\d+$/.test(value)) throw new Error(`CONVERSATION_MODEL_RATE_LIMIT_RETRIES must be an integer from 0 to ${MAX_RATE_LIMIT_RETRIES}`);
  return validateRateLimitRetries(Number(value));
}
/** Exponential backoff: 5 s, 10 s, 20 s. */
export function rateLimitBackoffMs(attempt: number): number {
  return Math.min(60000, 5000 * 2 ** attempt);
}

export type RateLimitRetryOptions = {
  /** Additional attempts after an HTTP 429; 0 (default) disables retries. */
  retries: number;
  /** Return false when another attempt would exceed the run's model-call or token budget. */
  canRetry: () => boolean;
  onRetry: () => void;
  sleep?: (ms: number) => Promise<void>;
};
const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** Bounded opt-in retry for provider rate limits. Each attempt is counted by the caller's run(). */
export async function retryRateLimited<T>(run: () => Promise<T>, options: RateLimitRetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (attempt >= options.retries || !isRetryableRateLimit(error) || !options.canRetry()) throw error;
      options.onRetry();
      await (options.sleep ?? defaultSleep)(rateLimitBackoffMs(attempt));
    }
  }
}
