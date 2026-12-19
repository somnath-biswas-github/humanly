/**
 * JSON output modes for OpenAI-compatible providers.
 *
 * json_schema (default): the provider enforces the schema (`response_format: json_schema`, strict).
 * json_object (opt-in): for providers that support only `response_format: json_object`, such as
 * DeepSeek. The schema is sent in the instructions and every reply is validated locally against the
 * same schema. Invalid output is an error, never a pass. There is no automatic downgrade between modes.
 */
export type JsonMode = "json_schema" | "json_object";
export const JSON_MODES: readonly JsonMode[] = ["json_schema", "json_object"];

export function jsonModeFromEnvironment(name: string, value = process.env[name]): JsonMode {
  if (value === undefined || value === "") return "json_schema";
  if ((JSON_MODES as readonly string[]).includes(value)) return value as JsonMode;
  throw new Error(`${name} must be json_schema (default) or json_object`);
}
export function validateJsonMode(value: unknown): JsonMode {
  if (value === undefined) return "json_schema";
  if (typeof value === "string" && (JSON_MODES as readonly string[]).includes(value)) return value as JsonMode;
  throw new Error("JSON mode must be json_schema or json_object");
}

export function responseFormat(mode: JsonMode, name: string, schema: unknown) {
  return mode === "json_object" ? { type: "json_object" } : { type: "json_schema", json_schema: { name, strict: true, schema } };
}

/** json_object providers (DeepSeek) require the word "json" in the prompt; the schema is stated explicitly. */
export function schemaInstructions(mode: JsonMode, schema: unknown, repair = false): string {
  if (mode !== "json_object") return "";
  return `\n\nOutput format: return exactly one json object and nothing else (no markdown, no code fences).` +
    ` It must validate against this JSON schema: every required property present, no other properties, enum values exact.` +
    `\nJSON schema: ${JSON.stringify(schema)}` +
    (repair ? `\nYour previous reply was not valid JSON for this schema. Return only a corrected JSON object.` : "");
}

/** Model output that was not valid JSON or did not match the required schema. Message is fixed and safe. */
export class InvalidModelJsonError extends Error {
  constructor(public readonly usage?: { model: string; promptTokens: number; completionTokens: number; totalTokens: number }) {
    super("Model output did not match the required JSON schema");
  }
}

/**
 * Minimal JSON-schema validator for the schema subset Humanly emits: type (including "null"), properties,
 * required, additionalProperties:false, enum, items, minItems and maxItems. Returns true when valid.
 */
export function matchesSchema(value: unknown, schema: any): boolean {
  if (!schema || typeof schema !== "object") return false;
  const type = schema.type;
  const ok = type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value) :
    type === "array" ? Array.isArray(value) :
    type === "string" ? typeof value === "string" :
    type === "number" ? typeof value === "number" && Number.isFinite(value) :
    type === "integer" ? Number.isSafeInteger(value) :
    type === "boolean" ? typeof value === "boolean" :
    type === "null" ? value === null : false;
  if (!ok) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (type === "array") {
    const items = value as unknown[];
    if (Number.isInteger(schema.minItems) && items.length < schema.minItems) return false;
    if (Number.isInteger(schema.maxItems) && items.length > schema.maxItems) return false;
    return !schema.items || items.every(item => matchesSchema(item, schema.items));
  }
  if (type === "object") {
    const obj = value as Record<string, unknown>, properties = schema.properties ?? {};
    if ((schema.required ?? []).some((key: string) => !Object.hasOwn(obj, key))) return false;
    for (const [key, child] of Object.entries(obj)) {
      if (Object.hasOwn(properties, key)) { if (!matchesSchema(child, properties[key])) return false; }
      else if (schema.additionalProperties === false) return false;
    }
  }
  return true;
}

export const MAX_JSON_REPAIR_RETRIES = 2;
export function validateJsonRepairRetries(value: unknown): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_JSON_REPAIR_RETRIES)
    throw new Error(`JSON repair retries must be an integer from 0 to ${MAX_JSON_REPAIR_RETRIES}`);
  return value as number;
}
export function jsonRepairRetriesFromEnvironment(value = process.env.CONVERSATION_MODEL_JSON_REPAIR_RETRIES): number {
  if (value === undefined || value === "") return 0;
  if (!/^\d+$/.test(value)) throw new Error(`CONVERSATION_MODEL_JSON_REPAIR_RETRIES must be an integer from 0 to ${MAX_JSON_REPAIR_RETRIES}`);
  return validateJsonRepairRetries(Number(value));
}

/** Bounded opt-in retry for invalid model JSON. Each attempt is counted by the caller's run(). */
export async function retryInvalidJson<T>(run: (repair: boolean) => Promise<T>,
  options: { retries: number; canRetry: () => boolean; onRetry: () => void }): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run(attempt > 0); }
    catch (error) {
      if (attempt >= options.retries || !(error instanceof InvalidModelJsonError) || !options.canRetry()) throw error;
      options.onRetry();
    }
  }
}
