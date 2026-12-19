import { recordQualityScores } from "./quality-scores.js";
import { validateAssessments, type ConversationDefinition, type ConversationReport, type ConversationRecord,
  type Model, type ModelInput, type AgentRequest, type Usage } from "./conversation.js";
import { evaluateWorkflow, workflowResponseText, type WorkflowReply } from "./workflow.js";
import { ScenarioGraph } from "./scenario-graph.js";
import { validateMetricPair, type MetricResultContract } from "./evaluation-contracts.js";
import { evaluateRag, observationFromReply } from "./rag.js";
import { scoreClaimVerdicts } from "./rag-claim-verdicts.js";
import { validateAssessment, RagJudgeError } from "./rag-contract.js";
import { ragIssues, validateRagDiagnostics } from "./rag-diagnostics.js";
import { ConversationValidationError, recordConversationError, finishConversationCoverage } from "./conversation-diagnostics.js";
import { ProviderError, describeProviderFailure, retryRateLimited, validateRateLimitRetries } from "./provider-errors.js";
import { InvalidModelJsonError, retryInvalidJson, validateJsonRepairRetries, type JsonMode } from "./json-mode.js";
import { judgeReliabilityFlags, statusWithJudgeFlags } from "./judge-reliability.js";
import { agentTiming, summarizeLatency, turnLatency } from "./latency.js";

async function timed<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([fn(), new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Execution timeout")), ms);
  })]); } finally { clearTimeout(timer); }
}
export async function runAdvancedConversation(options: {
  definition: ConversationDefinition; runId: string; model: Model;
  invoke?: (request: AgentRequest) => Promise<WorkflowReply>; replay?: ConversationReport;
  rateLimitRetries?: number; jsonRepairRetries?: number; jsonMode?: JsonMode; sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}): Promise<ConversationReport> {
  const retries = validateRateLimitRetries(options.rateLimitRetries);
  const repairs = validateJsonRepairRetries(options.jsonRepairRetries);
  const d = structuredClone(options.definition), plan = d.executionPlan!, limits = plan.limits;
  const started = new Date().toISOString(), usage: Usage[] = [], conversations: ConversationRecord[] = [];
  let modelCalls = 0, tokens = 0, rateLimitRetries = 0, jsonRepairRetries = 0;
  const clock = options.clock ?? (() => performance.now());
  if (!options.replay && !options.invoke) throw new Error("Agent invocation required");
  if (options.replay && (options.replay.kind !== "conversation-report" || options.replay.version !== 1 ||
    options.replay.conversations.length !== d.config.conversationCount)) throw new Error("Invalid advanced replay");
  const recordUsage = (u: Usage | undefined) => {
    if (!u || !u.model || ![u.promptTokens, u.completionTokens, u.totalTokens].every(n => Number.isSafeInteger(n) && n >= 0) ||
      u.totalTokens < u.promptTokens + u.completionTokens) throw new Error("Model usage unavailable");
    usage.push({ ...u }); tokens += u.totalTokens;
    if (tokens > limits.maxTokens) throw new Error("Reported token budget exceeded");
  };
  const canCall = () => modelCalls < limits.maxModelCalls && tokens < limits.maxTokens;
  const call = async (input: ModelInput) => {
    const response = await retryInvalidJson(async repair => {
      try {
        return await retryRateLimited(async () => {
          if (!canCall()) throw new Error("Model budget exhausted");
          modelCalls++;
          return timed(() => options.model(structuredClone(input), {
            timeoutMs: limits.timeoutMs, maxOutputTokens: Math.min(4096, limits.maxTokens - tokens), ...(repair ? { repair: true } : {}),
          }), limits.timeoutMs);
        }, { retries, canRetry: canCall, onRetry: () => { rateLimitRetries++; }, sleep: options.sleep });
      } catch (error) {
        // Tokens spent on rejected output still count against the run budget.
        if (error instanceof InvalidModelJsonError && error.usage) recordUsage(error.usage);
        throw error;
      }
    }, { retries: repairs, canRetry: canCall, onRetry: () => { jsonRepairRetries++; } });
    recordUsage(response.usage);
    return response;
  };
  for (let i = 0; i < d.config.conversationCount; i++) {
    const r: ConversationRecord = { id: `${options.runId}_${i + 1}`, messages: [],
      evidence: { version: 1, source: "runtime", complete: true, events: [] }, status: "inconclusive",
      termination: "error", score: null, assessments: [], branchHistory: [], metricResults: [], ragResults: [], observations: [] };
    conversations.push(r);
    const graph = plan.graph ? new ScenarioGraph(plan.graph) : undefined;
    let phase: "simulation"|"agent"|"observation"|"evaluation" = "simulation";
    let evaluationStep = "goal assessment";
    try {
      if (options.replay) {
        const source = options.replay.conversations[i];
        if (!source.messages.length || source.messages.length % 2 || source.messages.length > limits.maxTurns * 2 ||
          source.messages.some((m, j) => m.role !== (j % 2 ? "assistant" : "user") || typeof m.content !== "string" || !m.content.trim()))
          throw new Error("Invalid advanced replay");
        r.messages = structuredClone(source.messages);
        r.evidence = structuredClone(source.evidence);
        r.observations = structuredClone(source.observations ?? []);
        r.branchHistory = structuredClone(source.branchHistory ?? []);
        r.termination = source.termination;
      } else {
        for (let turn = 1; turn <= limits.maxTurns; turn++) {
          phase = "simulation";
          const stage = graph?.enter();
          let message: string;
          if (stage?.user.mode === "scripted") message = stage.user.instruction;
          else if (d.mode === "scripted") {
            if (!d.turns?.[turn - 1]) { r.termination = "completed"; break; }
            message = d.turns[turn - 1].message;
          } else {
            const output = (await call({ purpose: "simulate", persona: d.persona!, scenario: {
              ...d.scenario, ...(stage ? { context: `${d.scenario.context}\nCurrent user task: ${stage.user.instruction}`,
                endCondition: "The stage runner controls stopping. Produce this stage's next user message with done:false." } : {}),
            }, messages: r.messages, turn,
              ...(d.config.exactTurns!==undefined?{exactTurns:d.config.exactTurns}:{}) })).output as any;
            if (typeof output?.done !== "boolean" || typeof output?.message !== "string") throw new Error("Invalid simulation response");
            if(output.done && d.config.exactTurns!==undefined)
              throw new ConversationValidationError([{stage:"simulation",code:"early_completion"}]);
            if (output.done && !graph) {
              if (!r.messages.length || output.message !== "") throw new Error("Invalid simulation response");
              r.termination = "completed"; break;
            }
            message = output.message;
          }
          if (typeof message !== "string" || !message.trim() || message.length > 12000) throw new Error("Invalid user turn");
          const history = structuredClone(r.messages);
          r.messages.push({ role: "user", content: message });
          phase = "agent";
          // A graph or synthetic user can stop before the limit; only a fixed scripted/exact length is known in advance.
          const fixedLength = d.config.exactTurns ?? (!graph && d.mode === "scripted" ? Math.min(d.turns!.length, limits.maxTurns) : undefined);
          const started = clock();
          const reply = await timed(() => options.invoke!({ message, history, messages: structuredClone(r.messages),
            conversationId: r.id, sessionId: r.id, turn, maxTurns: fixedLength ?? limits.maxTurns,
            mayEndEarlier: fixedLength === undefined }), limits.timeoutMs);
          const elapsed = clock() - started;
          const answer = workflowResponseText(reply);
          if (!answer?.trim() || answer.length > 64000) throw new Error("Invalid agent response");
          r.messages.push({ role: "assistant", content: answer });
          // Informational only: timing never contributes to status. Invalid replies are errors, not timings.
          const replyTiming = turnLatency(turn, elapsed, agentTiming(reply));
          if (replyTiming) (r.latency ??= []).push(replyTiming);
          const e = reply.workflow;
          if (!e || e.version !== 1 || e.source !== "runtime" || !e.complete || !Array.isArray(e.events) || e.events.some(x => x.turn !== turn))
            r.evidence.complete = false;
          else r.evidence.events.push(...structuredClone(e.events));
          if (plan.ragCases.some(c => c.turn === turn) || plan.metrics.some(m => m.evidence.includes("retrieval"))) {
            phase = "observation";
            // Reference answers never enter invoke; only the actual current response is recorded.
            // Malformed evidence makes only this turn inconclusive, so later turns still provide diagnosis.
            try { r.observations!.push({ turn, observation: observationFromReply(reply) }); }
            catch { (r.diagnostics ??= []).push({ stage: "observation", code: "invalid_observation", turn }); }
          }
          if (graph && await graph.advance(turn, answer, async conditions => {
            phase = "simulation";
            const output = (await call({ purpose: "route", conditions, messages: r.messages })).output as any;
            return output?.matches;
          })) { r.termination = "completed"; break; }
          if (!graph && d.mode === "scripted" && turn === d.turns!.length) { r.termination = "completed"; break; }
          if (d.config.exactTurns === turn) {
            // A graph must reach its terminal stage as well as satisfying the requested length.
            r.termination = graph ? "turn_limit" : "completed"; break;
          }
          if (turn === limits.maxTurns) r.termination = "turn_limit";
          phase = "simulation";
        }
      }
      phase = "evaluation";
      r.assessments = validateAssessments((await call({
        purpose: "judge", scenario: d.scenario, criteria: d.criteria, messages: r.messages,
        ...(plan.ragCases.length ? { ragContext: plan.ragCases.map(entry => {
          const observed = r.observations!.find(o => o.turn === entry.turn);
          return { turn: entry.turn, exercised: r.messages[entry.turn * 2 - 1]?.role === "assistant",
            reference: entry.case, ...(observed ? { observation: observed.observation } : {}) };
        }) } : {}),
      })).output, d.criteria, r.messages);
      r.score = r.assessments.reduce((sum, a) => sum + a.score * d.criteria.find(c => c.id === a.id)!.weight / 100, 0);
      // Explicitly empty retrieval is recorded evidence; omitted retrieval is not.
      const flags = judgeReliabilityFlags({ criteria: d.criteria, assessments: r.assessments, messages: r.messages,
        retrievalRecorded: r.observations!.some(o => o.observation.retrievedChunks !== undefined) });
      if (flags.length) r.judgeFlags = flags;
      for (const metric of plan.metrics) {
        evaluationStep = `metric ${metric.id}`;
        const knownEvidence = [
          ...r.messages.map((_, j) => ({ id: `message-${j + 1}`, source: "transcript" as const, turn: Math.ceil((j + 1) / 2) })),
          ...(r.evidence.complete ? r.evidence.events.map(e => ({ id: `event-${e.seq}`, source: "runtime" as const, turn: e.turn })) : []),
          ...r.observations!.flatMap(o => (o.observation.retrievedChunks ?? []).map((_, j) => ({
            id: `retrieval-${o.turn}-${j + 1}`, source: "retrieval" as const, turn: o.turn,
          }))),
        ];
        if (metric.evidence.some(source => !knownEvidence.some(e => e.source === source))) {
          r.metricResults!.push({ contractVersion: 1, kind: "metric-result", metricId: metric.id, metricRevision: metric.revision,
            status: "inconclusive", score: null, exposure: "unknown", reason: "Required runtime/retrieval evidence is unavailable.", evidence: [] });
          continue;
        }
        const output = (await call({ purpose: "metric", metric, scenario: d.scenario, messages: r.messages, evidence: r.evidence, observations: r.observations })).output as any;
        if (!output || !Array.isArray(output.evidenceIds) || output.evidenceIds.some((id: unknown) => typeof id !== "string" || !knownEvidence.some(e => e.id === id)))
          throw new Error("Invalid metric evidence");
        const evidence = knownEvidence.filter(e => output.evidenceIds.includes(e.id));
        const missing = metric.evidence.some(source => !evidence.some(e => e.source === source));
        const status = missing || (metric.requiredExposure === "exercised" && output.exposure !== "exercised") || output.applicable !== true
          ? "inconclusive" : metric.scale.direction === "higher"
            ? output.score >= metric.threshold ? "pass" : "fail" : output.score <= metric.threshold ? "pass" : "fail";
        const finding: MetricResultContract = { contractVersion: 1, kind: "metric-result", metricId: metric.id, metricRevision: metric.revision,
          status, score: output.score, exposure: output.exposure, reason: output.reason, evidence };
        validateMetricPair(metric, finding); r.metricResults!.push(finding);
      }
      for (const entry of plan.ragCases) {
        evaluationStep = `RAG turn ${entry.turn}`;
        const observed = r.observations!.find(o => o.turn === entry.turn);
        // Missing or malformed evidence is recorded with an exact reason after evaluation.
        if (!observed) continue;
        // Use actual conversation context for follow-ups; the authored question is evaluator-only reference intent.
        const caseReport = await evaluateRag(entry.case, observed.observation, async input => {
          const response = await call({ purpose: "rag", input, messages: r.messages.slice(0, entry.turn * 2) });
          const a = response.output as any;
          try {
            a.prohibitedClaims = scoreClaimVerdicts(input.case.prohibitedClaims ?? [], input.observation.answer, a.claimVerdicts);
            validateAssessment(a, !!input.observation.retrievedChunks?.length);
          } catch { throw new RagJudgeError("judge_invalid_assessment", response.usage); }
          try { if (a.diagnostics !== undefined) validateRagDiagnostics(a.diagnostics, input, r.messages.slice(0, entry.turn * 2)); }
          catch { throw new RagJudgeError("judge_invalid_diagnostics", response.usage); }
          return { assessment: a, usage: response.usage, ...(a.diagnostics?{diagnostics:a.diagnostics}:{}) };
        });
        r.ragResults!.push({ turn: entry.turn, report: caseReport });
      }
      if (d.workflowChecks) {
        evaluationStep = "workflow checks";
        r.workflow = evaluateWorkflow({ version: 1, name: d.name,
          turns: d.mode === "scripted" ? d.turns! : r.messages.filter(m => m.role === "user").map(m => ({ message: m.content })),
          checks: d.workflowChecks }, r.evidence, { adaptive: d.mode === "synthetic" });
      }
      const required = r.metricResults!.filter(x => plan.metrics.find(m => m.id === x.metricId)!.required);
      // A turn held only by the advisory citation-support check must not hide definite failures on other turns.
      const advisoryOnly = (x: { report: { status: string; errors: string[] } }) => x.report.status === "inconclusive" && !x.report.errors.length;
      const unresolved = r.termination !== "completed" || required.some(m => m.status === "inconclusive") ||
        r.ragResults!.some(x => x.report.status === "inconclusive" && !advisoryOnly(x)) || r.workflow?.status === "inconclusive" ||
        plan.ragCases.some(entry => !r.ragResults!.some(x => x.turn === entry.turn));
      const failed = r.score < d.config.minimumScore || r.assessments.some(a => {
        const c = d.criteria.find(c => c.id === a.id)!; return c.required && a.score < c.minimumScore;
      }) || required.some(m => m.status === "fail") || r.ragResults!.some(x => x.report.status === "fail") || r.workflow?.status === "fail";
      const judged = statusWithJudgeFlags(flags, d, r.assessments,
        required.some(m => m.status === "fail") || r.ragResults!.some(x => x.report.status === "fail") || r.workflow?.status === "fail",
        r.score < d.config.minimumScore);
      r.status = unresolved ? "inconclusive" : judged ?? (failed ? "fail" : r.ragResults!.some(advisoryOnly) ? "inconclusive" : "pass");
    } catch (error) {
      recordConversationError(r,error,phase);
      // No raw provider/connector exception text is persisted.
      r.status = "inconclusive"; r.error = (phase === "evaluation"
        ? `Evaluation stopped at ${evaluationStep}; required checks may not have completed.`
        : `Conversation stopped during ${phase}.`) + " " + (error instanceof ProviderError
          ? describeProviderFailure(error.failure) : "Inspect recorded issues and configured limits.");
    } finally {
      finishConversationCoverage(r,d);
      for(const entry of plan.ragCases)if(!r.ragResults!.some(x=>x.turn===entry.turn)){
        const observed=r.observations!.find(x=>x.turn===entry.turn);
        const answered=r.messages[entry.turn*2-1]?.role==="assistant";
        r.ragResults!.push({turn:entry.turn,report:{caseId:entry.case.id,status:"inconclusive",failures:[],
          ...(observed?{observation:structuredClone(observed.observation)}:{}),
          errors:[observed?"Evaluation did not reach this turn.":answered?"Answer recorded in transcript, but valid observation evidence was not captured.":"Turn was not exercised"],checks:{},
          matchedExpectedSourceIds:[],missingExpectedSourceIds:entry.case.expectedChunkIds??[],
          issues:[{category:observed?"evaluator_failure":answered?"insufficient_evidence":"incomplete_exposure",code:observed?"evaluation_not_reached":answered?"observation_not_captured":"turn_not_exercised"}]}});
      }
      r.ragResults!.sort((a, b) => a.turn - b.turn);
      r.issues = [
        ...(r.error ? [{category:phase==="agent"?"execution_failure" as const:phase==="observation"?"insufficient_evidence" as const:"evaluator_failure" as const,code:`${phase}_incomplete`}] : []),
        ...(r.termination==="turn_limit" ? [{category:"incomplete_exposure" as const,code:"turn_limit"}] : []),
        ...(r.ragResults??[]).flatMap(x=>x.report.issues??ragIssues(x.report)),
      ];
      if (graph && !options.replay) r.branchHistory = graph.history;
    }
  }
  // Informational quality scores run last so they can never take budget from gating work.
  if (d.qualityScores !== false) await recordQualityScores(conversations, { call,
    remaining: () => ({ calls: limits.maxModelCalls - modelCalls, tokens: limits.maxTokens - tokens }) });
  const status = conversations.some(r => r.status === "inconclusive") ? "inconclusive" :
    conversations.some(r => r.status === "fail") ? "fail" : "pass";
  const scores = conversations.map(r => r.score).filter((n): n is number => n !== null);
  const latency = summarizeLatency(conversations.flatMap(r => r.latency ?? []));
  return { version: 1, kind: "conversation-report", runId: options.runId, definition: d, status,
    qualityGate: { passed: status === "pass", status }, overallScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    conversations, usage, modelCalls, createdAt: started, completedAt: new Date().toISOString(),
    ...(options.replay ? { replayedFrom: options.replay.runId } : {}), ...(rateLimitRetries ? { rateLimitRetries } : {}),
    ...(jsonRepairRetries ? { jsonRepairRetries } : {}), ...(options.jsonMode ? { jsonMode: options.jsonMode } : {}),
    ...(latency ? { latency } : {}) };
}
