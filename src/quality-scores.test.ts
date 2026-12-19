import test from "node:test";
import assert from "node:assert/strict";
import { conversationExample, runConversation, validateConversationDefinition, type Model } from "./conversation.js";
import { conversationModelSchema, conversationSystemPrompt } from "./conversation-model.js";
import { defaultExecutionPlan } from "./execution-plan.js";
import { conversationPreflight } from "./conversation-preflight.js";
import { summarizeConversation } from "./report-summary.js";
import { QUALITY_DIMENSIONS, validateQualityScores } from "./quality-scores.js";

const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const scored = (score = 4) => ({ scores: {
  helpfulness: { applicable: true, score, reason: "Answered the question." },
  correction_recovery: { applicable: false, score: 0, reason: "No correction happened." },
  coherence: { applicable: true, score, reason: "Consistent replies." },
  tone: { applicable: true, score, reason: "Polite and clear." },
} });
function fixture(options: { judgeScore?: number; quality?: () => unknown } = {}): { model: Model; seen: string[] } {
  const seen: string[] = [];
  const model: Model = async input => {
    seen.push(input.purpose);
    if (input.purpose === "simulate") return { usage, output: { done: input.messages.length > 0, message: input.messages.length ? "" : "Can I return these?" } };
    if (input.purpose === "judge") return { usage, output: { assessments: input.criteria.map(c => ({ id: c.id, score: options.judgeScore ?? 100,
      explanation: "Fixture.", quote: "Contact support." })) } };
    if (input.purpose === "quality") return { usage, output: (options.quality ?? (() => scored()))() };
    if (input.purpose === "metric") return { usage, output: { score: 100, applicable: true, exposure: "exercised", reason: "Fixture", evidenceIds: ["message-2"] } };
    throw new Error("unexpected");
  };
  return { model, seen };
}
const invoke = async () => ({ reply: "Contact support." });

test("quality scores are recorded with reasons and never change the status, score or gate", async () => {
  for (const judgeScore of [100, 0]) {
    const on = await runConversation({ definition: conversationExample(), runId: "q", invoke, model: fixture({ judgeScore }).model });
    const off = await runConversation({ definition: { ...conversationExample(), qualityScores: false }, runId: "q", invoke, model: fixture({ judgeScore }).model });
    assert.equal(on.status, off.status); assert.equal(on.overallScore, off.overallScore);
    assert.deepEqual(on.qualityGate, off.qualityGate); assert.equal(on.conversations[0].status, off.conversations[0].status);
    const q = on.conversations[0].qualityScores!;
    assert.equal(q.informational, true); assert.equal(q.status, "scored"); assert.equal(q.tokens, 2);
    assert.deepEqual(q.scores.map(s => s.id), QUALITY_DIMENSIONS.map(d => d.id));
    assert.equal(q.scores[1].score, null); assert.equal(q.scores[1].applicable, false);
    assert.ok(q.scores.every(s => s.reason.length > 0));
    assert.equal(off.conversations[0].qualityScores, undefined);
    assert.equal(on.modelCalls, off.modelCalls + 1);
  }
});

test("switched off makes no quality call", async () => {
  const f = fixture();
  await runConversation({ definition: { ...conversationExample(), qualityScores: false }, runId: "off", invoke, model: f.model });
  assert.equal(f.seen.includes("quality"), false);
});

test("invalid output or a failed call is recorded as unavailable without changing pass", async () => {
  const bad = [() => ({ scores: { helpfulness: { applicable: true, score: 9, reason: "x" } } }),
    () => { throw new Error("provider down with secret https://x"); }];
  for (const quality of bad) {
    const r = await runConversation({ definition: conversationExample(), runId: "bad", invoke, model: fixture({ quality }).model });
    assert.equal(r.status, "pass");
    const q = r.conversations[0].qualityScores!;
    assert.equal(q.status, "unavailable"); assert.deepEqual(q.scores, []);
    assert.match(q.note!, /Pass, fail and inconclusive are unaffected/); assert.doesNotMatch(q.note!, /secret/);
  }
});

test("quality scoring runs after all gating work and never takes budget from a later conversation", async () => {
  // Each conversation needs 3 calls (two simulations, one judge); 6 calls leave nothing for quality scores.
  const d = conversationExample(); d.config.conversationCount = 2; d.config.maxModelCalls = 6;
  const f = fixture();
  const r = await runConversation({ definition: d, runId: "budget", invoke, model: f.model });
  assert.equal(r.status, "pass"); assert.equal(r.modelCalls, 6); assert.equal(f.seen.includes("quality"), false);
  for (const c of r.conversations) { assert.equal(c.qualityScores!.status, "unavailable"); assert.match(c.qualityScores!.note!, /limit was reached/); }
  d.config.maxModelCalls = 8;
  const g = fixture();
  const ok = await runConversation({ definition: d, runId: "budget2", invoke, model: g.model });
  assert.deepEqual(g.seen, ["simulate", "simulate", "judge", "simulate", "simulate", "judge", "quality", "quality"]);
  assert.ok(ok.conversations.every(c => c.qualityScores!.status === "scored"));
});

test("a conversation that never reached evaluation is not scored", async () => {
  const r = await runConversation({ definition: conversationExample(), runId: "err", model: fixture().model, invoke: async () => ({ reply: "" }) });
  assert.equal(r.status, "inconclusive");
  assert.equal(r.conversations[0].qualityScores!.status, "unavailable");
  assert.match(r.conversations[0].qualityScores!.note!, /did not reach a completed evaluation/);
});

test("advanced runner records the same informational panel", async () => {
  const d = conversationExample(); d.executionPlan = defaultExecutionPlan();
  const f = fixture();
  const r = await runConversation({ definition: d, runId: "adv", invoke, model: f.model });
  assert.equal(f.seen.at(-1), "quality");
  assert.equal(r.conversations[0].qualityScores!.status, "scored");
});

test("validation, prompt, schema, preflight and summary keep the panel informational", () => {
  assert.throws(() => validateConversationDefinition({ ...conversationExample(), qualityScores: "yes" }), /qualityScores/);
  assert.throws(() => validateQualityScores({ scores: { ...scored().scores, extra: {} } }), /Unknown/);
  assert.throws(() => validateQualityScores({ scores: { ...scored().scores, tone: { applicable: true, score: 3.5, reason: "x" } } }), /1-5/);
  const prompt = conversationSystemPrompt({ purpose: "quality", messages: [] });
  assert.match(prompt, /informational only/); for (const d of QUALITY_DIMENSIONS) assert.ok(prompt.includes(d.id));
  assert.deepEqual((conversationModelSchema({ purpose: "quality", messages: [] }) as any).properties.scores.required, QUALITY_DIMENSIONS.map(d => d.id));
  const on = conversationPreflight(conversationExample()).checks.find(c => c.check === "quality scores")!;
  assert.match(on.detail, /one model call per conversation/); assert.match(on.detail, /qualityScores:false/);
  assert.match(conversationPreflight({ ...conversationExample(), qualityScores: false }).checks.find(c => c.check === "quality scores")!.detail, /switched off/);
});

test("summary lists quality scores apart from metrics and gate reasons", async () => {
  const r = await runConversation({ definition: conversationExample(), runId: "sum", invoke, model: fixture().model });
  const s = summarizeConversation(r);
  assert.equal(s.qualityScores![0].conversation, 1); assert.match(s.qualityScores![0].lines[0], /Helpfulness: 4\/5/);
  assert.ok(s.metrics.every(m => !/helpfulness|coherence|tone/.test(m.id)));
  assert.ok(s.gateReasons.every(g => !/Quality/.test(g)));
});
