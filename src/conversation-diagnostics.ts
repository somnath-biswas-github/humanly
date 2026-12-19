import type { Assessment, ConversationDefinition, ConversationRecord, Message } from "./conversation.js";
import { ProviderError, describeProviderFailure, type ProviderFailure } from "./provider-errors.js";

export const diagnosticMessages = {
  invalid_verdicts: "Expected exactly one verdict per configured criterion. Inspect the judge output schema.",
  invalid_assessment: "A criterion has invalid fields or score. Inspect the judge output schema.",
  wrong_speaker: "Evidence refers to a user message, not an agent answer. Select assistant evidence.",
  unsupported_quote: "The quotation is not an exact assistant excerpt. Select source evidence without rewriting it.",
  invalid_reference: "An evidence reference does not exist. Copy the supplied message and span identifiers.",
  early_completion: "The simulator stopped before the exact turn requirement. Check the scenario and simulator output.",
  incomplete_coverage: "The requested conversation coverage was not completed. Inspect actual turns and termination.",
  budget_exhausted: "The configured model budget was exhausted. Review limits before approving another run.",
  timeout: "The operation timed out. Inspect the provider or connector and configured timeout.",
  invalid_usage: "Provider token usage is missing or invalid. Check provider compatibility.",
  invalid_output: "The operation returned invalid output. Check the simulator or connector response contract.",
  invalid_observation: "The agent returned malformed RAG evidence for this turn. The turn is inconclusive; later turns still ran.",
  provider_error: "The model provider rejected the request. Inspect the recorded HTTP status and provider code.",
  operation_failed: "The operation failed. Check local provider or connector configuration; raw errors are omitted.",
} as const;
export type ConversationDiagnostic = {
  stage: "simulation" | "agent" | "observation" | "evaluation" | "coverage";
  code: keyof typeof diagnosticMessages;
  criterionIndex?: number;
  /** One-based conversation turn, for per-turn evidence problems. */
  turn?: number;
  /** HTTP status and safe provider code only; never the provider message or body. */
  provider?: ProviderFailure;
};
export class ConversationValidationError extends Error {
  constructor(public diagnostics: ConversationDiagnostic[], public partialAssessments: Assessment[] = []) {
    super("Invalid criterion assessment or unsupported quote");
  }
}
export type SourceSpan = { messageIndex: number; spanIndex: number; start: number; end: number; quote: string };
/** Explicit one-based identifiers avoid asking a model to count characters or messages. */
export function conversationSources(messages: Message[]) {
  return messages.map((message, index) => {
    const spans: SourceSpan[] = [];
    let start = 0;
    for (const line of message.content.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      for (let offset = 0; offset < line.length; offset += 800) {
        const quote = line.slice(offset, offset + 800);
        if (quote.trim()) spans.push({ messageIndex: index + 1, spanIndex: spans.length + 1,
          start: start + offset, end: start + offset + quote.length, quote });
      }
      start += line.length;
    }
    return { messageIndex: index + 1, role: message.role, spans };
  });
}
const object = (x: any): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
export function resolveAssessments(output: unknown, criteria: ConversationDefinition["criteria"], messages: Message[]): Assessment[] {
  const rows = (output as any)?.assessments;
  const diagnostics: ConversationDiagnostic[] = [], valid: Assessment[] = [];
  const sources = conversationSources(messages);
  const issue = (code: ConversationDiagnostic["code"], criterionIndex?: number) =>
    diagnostics.push({ stage: "evaluation", code, ...(criterionIndex ? { criterionIndex } : {}) });
  if (!object(output) || Object.keys(output).length !== 1 || !Array.isArray(rows))
    throw new ConversationValidationError([{ stage: "evaluation", code: "invalid_verdicts" }]);
  if (rows.length !== criteria.length || rows.some(r => !criteria.some(c => c.id === r?.id)))
    issue("invalid_verdicts");
  criteria.forEach((criterion, index) => {
    const matches = rows.filter(r => r?.id === criterion.id), n = index + 1;
    if (matches.length !== 1) { issue("invalid_verdicts", n); return; }
    const r = matches[0], referenced = r.evidenceRefs !== undefined;
    if (!object(r) || !Number.isFinite(r.score) || r.score < 0 || r.score > 100 ||
      typeof r.explanation !== "string" || !r.explanation.trim() || r.explanation.length > 12000 ||
      Object.keys(r).some(k => !["id", "score", "explanation", referenced ? "evidenceRefs" : "quote"].includes(k))) {
      issue("invalid_assessment", n); return;
    }
    const evidence: SourceSpan[] = [];
    if (referenced) {
      if (!Array.isArray(r.evidenceRefs) || r.evidenceRefs.length > 30) { issue("invalid_reference", n); return; }
      for (const ref of r.evidenceRefs) {
        if (!object(ref) || Object.keys(ref).length !== 2 || !Number.isInteger(ref.messageIndex) ||
          !Number.isInteger(ref.spanIndex) || ref.messageIndex < 1 || ref.spanIndex < 1) {
          issue("invalid_reference", n); return;
        }
        const source = sources[ref.messageIndex - 1];
        if (!source) { issue("invalid_reference", n); return; }
        if (source.role !== "assistant") { issue("wrong_speaker", n); return; }
        const span = source.spans[ref.spanIndex - 1];
        if (!span || evidence.some(e => e.messageIndex === span.messageIndex && e.spanIndex === span.spanIndex)) {
          issue("invalid_reference", n); return;
        }
        evidence.push({ ...span });
      }
      valid.push({ id: r.id, score: r.score, explanation: r.explanation,
        quote: evidence[0]?.quote ?? "", evidence });
      return;
    }
    let quote = r.quote;
    if (typeof quote !== "string" || quote.length > 12000) { issue("invalid_assessment", n); return; }
    const agent = messages.filter(m => m.role === "assistant");
    if (quote !== "" && !agent.some(m => m.content.includes(quote))) {
      const wrapped = [["\"", "\""], ["'", "'"], ["“", "”"], ["‘", "’"]]
        .some(([open, close]) => quote.startsWith(open) && quote.endsWith(close));
      const inner = quote.slice(1, -1);
      if (wrapped && inner.trim() && agent.some(m => m.content.includes(inner))) quote = inner;
    }
    if (quote !== "" && (!quote.trim() || !agent.some(m => m.content.includes(quote)))) {
      issue(messages.some(m => m.role === "user" && m.content.includes(quote)) ? "wrong_speaker" : "unsupported_quote", n);
      return;
    }
    // Legacy custom providers retain their exact-quotation contract and report shape.
    valid.push({ id: r.id, score: r.score, explanation: r.explanation, quote });
  });
  if (diagnostics.length) throw new ConversationValidationError(diagnostics, valid);
  return valid;
}
export function recordConversationError(record: ConversationRecord, error: unknown, stage: ConversationDiagnostic["stage"]) {
  if (error instanceof ConversationValidationError) {
    record.diagnostics = [...(record.diagnostics ?? []), ...error.diagnostics];
    record.partialAssessments = error.partialAssessments;
    return;
  }
  if (error instanceof ProviderError) {
    record.diagnostics = [...(record.diagnostics ?? []), { stage, code: "provider_error", provider: { ...error.failure } }];
    return;
  }
  const message = error instanceof Error ? error.message : "";
  const code = ["Model budget exhausted", "Reported model token budget exceeded", "Reported token budget exceeded"].includes(message) ? "budget_exhausted" :
    message === "Execution timeout" ? "timeout" :
    ["Model usage unavailable or invalid", "Model usage unavailable"].includes(message) ? "invalid_usage" :
    ["Invalid synthetic-user output", "Invalid simulation response", "Invalid user turn", "Invalid agent response",
      "Synthetic message is empty or too long", "Agent response must contain nonempty text",
      "Synthetic user cannot end before an interaction or send a message while done", "Duplicate JSON key",
      "Model output did not match the required JSON schema"].includes(message) ? "invalid_output" : "operation_failed";
  // Earlier per-turn diagnostics (for example malformed evidence) are preserved.
  record.diagnostics = [...(record.diagnostics ?? []), { stage, code }];
}
export function finishConversationCoverage(record: ConversationRecord, definition: ConversationDefinition) {
  const actualTurns = record.messages.filter(m => m.role === "assistant").length;
  const exactTurns = definition.config.exactTurns;
  record.coverage = { actualTurns, maxTurns: definition.executionPlan?.limits.maxTurns ?? definition.config.maxTurns,
    ...(exactTurns !== undefined ? { exactTurns } : {}), termination: record.termination };
  if (record.termination !== "completed" || (exactTurns !== undefined && actualTurns !== exactTurns)) {
    record.diagnostics = [...(record.diagnostics ?? []), { stage: "coverage", code: "incomplete_coverage" }];
    record.status = "inconclusive";
  }
}
/** Only static descriptions and numeric criterion positions go into console diagnostics. */
export function formatConversationDiagnostics(record: ConversationRecord): string[] {
  return (record.diagnostics ?? []).map(d => `${d.stage}: ${d.code}${
    Number.isSafeInteger(d.criterionIndex) && d.criterionIndex! > 0 ? ` (criterion ${d.criterionIndex})` : ""
  }${Number.isSafeInteger(d.turn) && d.turn! > 0 ? ` (turn ${d.turn})` : ""}. ${d.code === "provider_error" && d.provider ? describeProviderFailure(d.provider) :
    diagnosticMessages[d.code] ?? diagnosticMessages.operation_failed}`);
}
