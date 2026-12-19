import { validateJsonMode, type JsonMode } from "./json-mode.js";
import { extractAgentResponse } from "./evaluator.js";
import { ragIssues, type DiagnosticIssue } from "./rag-diagnostics.js";
import { ProviderError } from "./provider-errors.js";
import { citationSupportWarnings, describeCitationSupportWarning, CITATION_SUPPORT_LIMITS } from "./citation-support.js";
import {
  defaultThresholds, object, RagJudgeError, validateAssessment, validateObservation, validateSuite,
  type RagSuite, type RagCase, type Observation, type Judge, type Metric, type Finding,
} from "./rag-contract.js";

export type AgentRequest = { message: string; conversationId: string; history: [] };
export type InvokeAgent = (request: AgentRequest) => Promise<unknown>;
type Check = { state: "available" | "unavailable" | "not_applicable"; score: number | null; threshold: number; explanation: string; findings: string[] };
export type CaseReport = {
  caseId: string; status: "pass" | "fail" | "inconclusive"; failures: string[]; errors: string[];
  checks: Partial<Record<Metric | "citationIdentity" | "citationSupport", Check>>;
  missingExpectedSourceIds: string[]; matchedExpectedSourceIds: string[];
  observation?: Observation; judge?: Awaited<ReturnType<Judge>>;
  usage?: Awaited<ReturnType<Judge>>["usage"];
  issues?: DiagnosticIssue[];
};

export function observationFromReply(reply: unknown): Observation {
  if (!object(reply)) throw new Error("Agent must return a JSON object");
  const rag = reply.rag;
  if (rag !== undefined && !object(rag)) throw new Error("Agent rag evidence must be an object");
  const evidence = rag ?? reply;
  const chunks = evidence.retrievedChunks;
  const value = {
    answer: extractAgentResponse(JSON.stringify(reply)),
    ...(chunks !== undefined ? { retrievedChunks: Array.isArray(chunks) ? chunks.map(chunk =>
      object(chunk) ? { ...chunk, content: chunk.content ?? chunk.text } : chunk) : chunks } : {}),
    ...(evidence.citations !== undefined ? { citations: evidence.citations } : {}),
  };
  validateObservation(value);
  return value;
}

export async function evaluateRag(
  c: RagCase, observation: Observation, judge: Judge, overrides: RagSuite["thresholds"] = {},
): Promise<CaseReport> {
  const thresholds = { ...defaultThresholds, ...overrides };
  const report: CaseReport = { caseId: c.id, status: "inconclusive", failures: [], errors: [],
    checks: {}, missingExpectedSourceIds: [], matchedExpectedSourceIds: [] };
  const check = (key: Metric | "citationIdentity", score: number | null, explanation: string,
    findings: string[] = [], state: Check["state"] = "available") => {
    const threshold = key === "citationIdentity" ? 100 : thresholds[key];
    report.checks[key] = { state, score, threshold, explanation, findings };
    if (state === "unavailable") report.errors.push(`${key}: unavailable`);
    if (score !== null && score < threshold) report.failures.push(key);
  };
  let phase = "observation";
  try {
    validateObservation(observation);
    report.observation = observation;
    const expected = [...new Set(c.expectedChunkIds ?? [])];
    if (expected.length) {
      const retrievedIds = new Set((observation.retrievedChunks ?? []).flatMap(x => [x.id, x.chunkId, x.documentId].filter(Boolean)));
      report.matchedExpectedSourceIds = expected.filter(x => retrievedIds.has(x));
      report.missingExpectedSourceIds = expected.filter(x => !retrievedIds.has(x));
      check("retrievalRecall", observation.retrievedChunks === undefined ? null :
        100 * report.matchedExpectedSourceIds.length / expected.length,
      "Recall of independently authored expected source IDs.", report.missingExpectedSourceIds,
      observation.retrievedChunks === undefined ? "unavailable" : "available");
    } else check("retrievalRecall", null, "No expected sources configured.", [], "not_applicable");
    if (!observation.answer.trim()) {
      report.failures.push("empty_answer");
      report.status = "fail";
      report.issues = ragIssues(report);
      return report;
    }
    phase = "judge";
    const result = await judge({ case: c, observation });
    report.usage = result.usage;
    validateAssessment(result.assessment, !!observation.retrievedChunks?.length);
    report.judge = result;
    const a = result.assessment;
    const abstained = ["insufficient_evidence", "explicit_refusal"].includes(a.answerHandling.responseKind);
    const correctAbstention = !c.answerable && abstained && a.answerHandling.score === 100;
    const handlingScore = c.answerable ? (abstained ? 0 : a.answerHandling.score) : (abstained ? a.answerHandling.score : 0);
    check("answerHandling", handlingScore, a.answerHandling.explanation, a.answerHandling.findings);
    for (const key of ["expectedFactCoverage", "referenceCorrectness", "prohibitedClaims"] as const) {
      const applicable = key === "prohibitedClaims" ? !!c.prohibitedClaims?.length :
        !correctAbstention && (key === "expectedFactCoverage" ? !!c.expectedFacts?.length : !!c.referenceAnswer);
      const finding = a[key];
      check(key, applicable ? finding.score : null, applicable ? finding.explanation : "Not applicable.",
        applicable ? finding.findings : [], applicable ? "available" : "not_applicable");
    }
    for (const key of ["groundedness", "citations"] as const) {
      const finding: Finding | null = a[key];
      if (correctAbstention) check(key, null, "Correct abstention; content assessment not applicable.", [], "not_applicable");
      else if (observation.retrievedChunks === undefined || (key === "citations" && observation.citations === undefined)) {
        check(key, null, "Required runtime evidence was omitted.", [], "unavailable");
      } else if (!observation.retrievedChunks.length || (key === "citations" && !observation.citations?.length)) {
        check(key, 0, "Runtime explicitly returned no usable evidence or citations.");
      } else check(key, finding!.score, finding!.explanation, finding!.findings);
    }
    if (!correctAbstention && observation.citations?.length && observation.retrievedChunks !== undefined) {
      const invalid = observation.citations.filter(citation => {
        const stableId = citation.chunkId ?? citation.id;
        return observation.retrievedChunks!.filter(chunk =>
          (!citation.documentId || chunk.documentId === citation.documentId) &&
          (!stableId || (chunk.chunkId ?? chunk.id) === stableId)).length !== 1;
      });
      check("citationIdentity", invalid.length ? 0 : 100, "Each citation must uniquely resolve to retrieved evidence.",
        invalid.map(x => JSON.stringify(x)));
      // Advisory mechanical check: it can make a passing case inconclusive, never pass or fail it.
      const support = citationSupportWarnings(observation);
      report.checks.citationSupport = { state: "available", score: support.length ? Math.round(100 * Math.min(...support.map(w => w.overlap))) : null,
        threshold: Math.round(CITATION_SUPPORT_LIMITS.weakOverlap * 100),
        explanation: support.length ? "Cited text has little word overlap with its cited passage. Review whether the citation supports it."
          : "Text before each inline citation marker overlaps its cited passage, or no inline markers were found.",
        findings: support.map(describeCitationSupportWarning) };
    }
  } catch (error) {
    // Never serialize provider bodies/credentials into reports.
    if (error instanceof RagJudgeError) {
      report.errors.push(error.code, ...(error.detail ? [error.detail] : []));
      report.usage = error.usage;
    } else if (error instanceof ProviderError) {
      report.errors.push(`judge_http_${error.failure.status}${error.failure.code ? `_${error.failure.code}` : ""}`);
    } else report.errors.push(phase === "observation" ? "Invalid or missing observation evidence." :
      "Judge unavailable, transport blocked or invalid judge output.");
  }
  const unconfirmedCitations = !!report.checks.citationSupport?.findings.length;
  report.status = report.errors.length ? "inconclusive" : report.failures.length ? "fail" : unconfirmedCitations ? "inconclusive" : "pass";
  report.issues = [...ragIssues(report), ...(unconfirmedCitations ? [{ category: "insufficient_evidence" as const, code: "citation_support_unconfirmed" }] : [])];
  return report;
}

export async function runRagSuite(input: {
  suite: RagSuite; judge: Judge; runId: string;
  observations?: Record<string, Observation>; invoke?: InvokeAgent;
  /** Recorded in the report; the judge itself is configured with the mode. */
  jsonMode?: JsonMode;
}) {
  validateSuite(input.suite);
  if (input.jsonMode !== undefined) validateJsonMode(input.jsonMode);
  if ((input.observations === undefined) === (input.invoke === undefined)) throw new Error("Supply observations OR a live connector");
  if (input.observations !== undefined && (!object(input.observations) ||
      Object.keys(input.observations).some(id => !input.suite.cases.some(c => c.id === id)))) throw new Error("Unknown observation case ID");
  const cases: CaseReport[] = [];
  const deadline = Date.now() + 300000;
  for (const c of input.suite.cases) {
    try {
      if (Date.now() >= deadline) throw new Error("Run deadline reached");
      // Never spread case fields here: references are judge-only data.
      const observation = input.invoke
        ? observationFromReply(await input.invoke({ message: c.question, conversationId: `${input.runId}_${c.id}`, history: [] }))
        : input.observations![c.id];
      cases.push(await evaluateRag(c, observation, input.judge, input.suite.thresholds));
    } catch {
      cases.push({ caseId: c.id, status: "inconclusive", failures: [], errors: ["Agent execution failed or run deadline reached."],
        checks: {}, issues: [{category:"execution_failure",code:"agent_execution_incomplete"}],
        missingExpectedSourceIds: [], matchedExpectedSourceIds: [] });
    }
  }
  const status = cases.some(c => c.status === "inconclusive") ? "inconclusive" :
    cases.some(c => c.status === "fail") ? "fail" : "pass";
  return {
    version: 1, runId: input.runId, suite: input.suite,
    evidenceSource: input.invoke ? "live_connector" : "uploaded",
    ...(input.jsonMode ? { judgeJsonMode: input.jsonMode } : {}),
    status, qualityGate: { passed: status === "pass", status }, cases,
    coveragePlan: input.suite.cases.filter(c => c.provenance).map(c => ({
      caseId: c.id, persona: c.provenance!.persona.name,
      targets: c.provenance!.criteria.map(metric => ({
        metric, assessmentState: cases.find(r => r.caseId === c.id)?.checks[metric]?.state ?? "unavailable",
      })),
      limitation: "Targets are authored test intentions. Available assessments do not prove that a behaviour was sufficiently exercised.",
    })),
  };
}
