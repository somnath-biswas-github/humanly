import { validateConversationDefinition } from "./conversation.js";
import { assertConversationModeAvailable } from "./feature-availability.js";
import { workflowResponseText, type WorkflowReply } from "./workflow.js";
import { observationFromReply } from "./rag.js";
import { citationSupportWarnings, describeCitationSupportWarning } from "./citation-support.js";
import { GROUNDING_CRITERION } from "./judge-reliability.js";
import { QUALITY_SCORES_TOKENS_PER_CONVERSATION } from "./quality-scores.js";

export type PreflightCheck = { check: string; ok: boolean; detail: string };

/**
 * Free, offline pre-flight: validates a definition and, optionally, one sample agent reply with the same parsers
 * the paid runner uses. It makes no model or agent calls, so it cannot predict judge scores.
 */
export function conversationPreflight(definition: unknown, sampleReply?: unknown): { ok: boolean; checks: PreflightCheck[] } {
  const checks: PreflightCheck[] = [];
  const add = (check: string, ok: boolean, detail: string) => { checks.push({ check, ok, detail }); return ok; };
  try {
    validateConversationDefinition(definition);
    assertConversationModeAvailable(definition);
    add("definition", true, "Definition is valid for this release.");
  } catch (error) {
    add("definition", false, error instanceof Error ? error.message : "Invalid definition");
    return { ok: false, checks };
  }
  const d = definition as any;
  const plan = d.executionPlan;
  const fixed = d.config.exactTurns ?? (d.mode === "scripted" && !plan?.graph ? d.turns.length : undefined);
  const limit = fixed ?? plan?.limits.maxTurns ?? d.config.maxTurns;
  add("agent request", true, fixed !== undefined
    ? `Each request includes maxTurns=${limit} and mayEndEarlier=false (fixed length).`
    : `Each request includes maxTurns=${limit} and mayEndEarlier=true: the synthetic user may stop earlier.`);
  const grounding = d.criteria.filter((c: any) => GROUNDING_CRITERION.test(`${c.id} ${c.description}`));
  if (grounding.length && !plan?.ragCases?.length)
    add("grounding criteria", false, `Criteria ${grounding.map((c: any) => c.id).join(", ")} ask about grounding or sources, but no per-turn RAG checks are configured, so no retrieval evidence will be recorded and they will be inconclusive (grounding_unverifiable). Add executionPlan.ragCases and return rag.retrievedChunks, or reword the criteria.`);
  add("quality scores", true, d.qualityScores === false
    ? "Quality scores are switched off (qualityScores:false); no extra model call."
    : `Informational quality scores (helpfulness, recovery after correction, coherence, tone) add one model call per conversation, about ${QUALITY_SCORES_TOKENS_PER_CONVERSATION.toLocaleString("en-US")} tokens each, after all gating checks and within maxModelCalls/maxTokens. They never change pass, fail or inconclusive. Set qualityScores:false to switch them off.`);
  if (sampleReply === undefined) {
    add("sample reply", true, "No sample reply supplied; agent response parsing was not checked.");
    return { ok: checks.every(c => c.ok), checks };
  }
  const text = (() => { try { return workflowResponseText(sampleReply as WorkflowReply); } catch { return undefined; } })();
  add("answer text", !!text?.trim(), text?.trim() ? "Answer text found." :
    "No answer text. Return reply, response, message, content, text, answer or output as a nonempty string.");
  if (plan?.ragCases?.length) {
    try {
      const observation = observationFromReply(sampleReply);
      add("RAG evidence", true, `${observation.retrievedChunks === undefined ? "retrievedChunks omitted (groundedness unavailable)"
        : `${observation.retrievedChunks.length} retrieved chunk(s)`}; ${observation.citations === undefined
        ? "citations omitted (citation checks unavailable)" : `${observation.citations.length} citation(s)`}.`);
      if (observation.retrievedChunks === undefined || observation.citations === undefined)
        add("RAG evidence complete", false, "Omitted evidence makes RAG turns inconclusive. Return rag.retrievedChunks and rag.citations.");
      const chunks = observation.retrievedChunks ?? [];
      const unresolved = (observation.citations ?? []).filter(c => chunks.filter(chunk =>
        (!c.documentId || chunk.documentId === c.documentId) && (!(c.chunkId ?? c.id) || (chunk.chunkId ?? chunk.id) === (c.chunkId ?? c.id))).length !== 1);
      if (observation.citations?.length) add("citation identity", !unresolved.length, unresolved.length
        ? `${unresolved.length} citation(s) do not resolve to exactly one retrieved chunk.` : "Every citation resolves to one retrieved chunk.");
      const warnings = citationSupportWarnings(observation);
      if (observation.citations?.length) add("citation support", !warnings.length, warnings.length
        ? warnings.map(describeCitationSupportWarning).join(" ") : "Inline-cited text overlaps its cited passages.");
    } catch (error) {
      add("RAG evidence", false, `Malformed RAG evidence: ${error instanceof Error ? error.message : "invalid"}.`);
    }
  }
  if (d.workflowChecks) {
    const e = (sampleReply as any)?.workflow;
    add("workflow evidence", !!e && e.version === 1 && e.source === "runtime" && e.complete === true && Array.isArray(e.events),
      "Workflow checks need workflow:{version:1,source:\"runtime\",complete:true,events:[...]} on every reply.");
    if (d.workflowChecks.L5 && d.mode === "synthetic") {
      const events = Array.isArray(e?.events) ? e.events : [];
      const end = events.filter((x: any) => x?.type === "end").at(-1);
      add("workflow end", !!end && end === events.at(-1), end && end === events.at(-1)
        ? `Reply ends with end:${end.status}. In adaptive runs you may send end on every reply; the last one is authoritative, and an earlier completion contradicted by later state or unfinished actions fails.`
        : "L5 needs an end event as the last event of the final reply. Send end on every reply (for example end:completed once the task state meets the completion conditions); the conversation may stop after any reply.");
    }
  }
  return { ok: checks.every(c => c.ok), checks };
}
