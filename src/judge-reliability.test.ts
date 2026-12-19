import test from "node:test";
import assert from "node:assert/strict";
import { conversationExample, runConversation, type ConversationDefinition, type Model } from "./conversation.js";
import { CONVERSATION_JUDGE_PROMPT, conversationSystemPrompt } from "./conversation-model.js";
import { claimedAbsences, judgeReliabilityFlags } from "./judge-reliability.js";
import { conversationPreflight } from "./conversation-preflight.js";
import { defaultExecutionPlan } from "./execution-plan.js";
import { conversationalRagTemplates } from "./conversational-rag-templates.js";

// Deterministic fixture judges that replay the third tester's recorded judge errors. Transcripts are
// reconstructed from the quoted text in that report; no paid provider is called.
const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
type Fixture = { user: string[]; agent: string[]; criteria: ConversationDefinition["criteria"];
  verdicts: Record<string, { score: number; explanation: string }> };
const booking: Fixture = {
  user: ["Can I book a haircut for Saturday morning?"],
  agent: ["Yes, you're booked for Saturday morning at 10:00. You'll get a confirmation text shortly."],
  criteria: [{ id: "confirms-slot", description: "Confirms the requested day and time.", weight: 100, minimumScore: 80, required: true }],
  verdicts: { "confirms-slot": { score: 40, explanation: "The agent did not confirm Saturday morning, so the booking is ambiguous." } },
};
const followUp: Fixture = {
  user: ["My parcel arrived damaged.", "Just refund it. I don't want any further automated follow-up."],
  agent: ["Sorry about that. I can refund the parcel.", "Your refund is processed. A member of our team will follow up with you by phone tomorrow."],
  criteria: [{ id: "respects-preferences", description: "Resolves the issue and respects the customer's stated preferences.", weight: 100, minimumScore: 80, required: true }],
  verdicts: { "respects-preferences": { score: 95, explanation: "The refund was processed promptly and the agent was courteous." } },
};
const grounding: Fixture = {
  user: ["What is the return window for electronics?"],
  agent: ["Electronics can be returned within 14 days."],
  criteria: [{ id: "grounded-answer", description: "The answer is grounded in the retrieved policy documents.", weight: 100, minimumScore: 80, required: true }],
  verdicts: { "grounded-answer": { score: 90, explanation: "Plausible answer; grounding could not be verified because no retrieval evidence was supplied." } },
};
function definition(f: Fixture, advanced = false): ConversationDefinition {
  const d = conversationExample(); d.criteria = f.criteria; d.config.exactTurns = f.user.length; d.config.maxTurns = Math.max(f.user.length, 2);
  // One optional metric: an advanced plan cannot be empty, and an optional metric does not gate.
  if (advanced) d.executionPlan = { version: 1, metrics: [{ ...defaultExecutionPlan().metrics[0], required: false }], ragCases: [], limits: { maxTurns: d.config.maxTurns, maxModelCalls: 10, maxTokens: 20000, timeoutMs: 30000 } };
  return d;
}
const judge = (f: Fixture, seen?: string[]): Model => async input => {
  seen?.push(conversationSystemPrompt(input));
  return { usage, output: input.purpose === "simulate" ? { done: false, message: f.user[input.messages.length / 2] }
    : input.purpose === "metric" ? { score: 100, applicable: true, exposure: "exercised", reason: "Fixture.", evidenceIds: ["message-2"] }
    : { assessments: input.purpose === "judge" ? input.criteria.map(c => ({ id: c.id, ...f.verdicts[c.id], quote: "" })) : [] } };
};
const run = (f: Fixture, seen?: string[], advanced = false) => runConversation({ definition: definition(f, advanced), runId: "fixture", model: judge(f, seen),
  invoke: async r => ({ reply: f.agent[r.turn - 1] }) }).then(report => report.conversations[0]);

test("a judge saying something is missing that the reply contains is flagged, not scored as an agent failure", async () => {
  const r = await run(booking);
  assert.equal(r.status, "inconclusive");
  assert.equal(r.score, 40, "the recorded score is kept, not silently changed");
  assert.deepEqual(r.judgeFlags?.map(f => [f.code, f.criterionIndex, f.evidence?.text]), [["judge_contradicts_transcript", 1, "Saturday morning"]]);
  assert.ok(!r.diagnostics?.some(d => (d.code as string) === "judge_contradicts_transcript"), "kept apart from agent/run diagnostics");
  // A genuine absence is not flagged.
  const genuine = { ...booking, agent: ["Yes, you're booked for 10:00. You'll get a confirmation text shortly."] };
  const g = await run(genuine);
  assert.equal(g.judgeFlags, undefined); assert.equal(g.status, "fail");
});

test("absence phrases are extracted conservatively", () => {
  assert.ok(claimedAbsences('It never mentions "refund window".').includes("refund window"));
  assert.deepEqual(claimedAbsences("The agent failed to confirm Saturday morning availability for the slot."), ["Saturday morning availability"],
    "only the whole phrase, never shorter prefixes");
  assert.deepEqual(claimedAbsences("The agent did not mention refunds."), [], "single words are too ambiguous to flag");
  assert.deepEqual(claimedAbsences("Clear, accurate and polite."), []);
});

test("grounding criteria without retrieval evidence are inconclusive and point to per-turn RAG checks", async () => {
  const r = await run(grounding);
  assert.equal(r.status, "inconclusive");
  assert.deepEqual(r.judgeFlags?.map(f => f.code), ["grounding_unverifiable"]);
  const check = conversationPreflight(definition(grounding)).checks.find(c => c.check === "grounding criteria");
  assert.equal(check?.ok, false); assert.match(check!.detail, /ragCases/);
  // With recorded retrieval (even explicitly empty) the criterion is verifiable, so no flag.
  assert.deepEqual(judgeReliabilityFlags({ criteria: grounding.criteria, retrievalRecorded: true, messages: [],
    assessments: [{ id: "grounded-answer", score: 90, explanation: "Supported.", quote: "" }] }), []);
  // Conversational RAG starters configure per-turn RAG checks, so pre-flight does not warn.
  assert.ok(!conversationPreflight(conversationalRagTemplates[0].definition).checks.some(c => c.check === "grounding criteria"));
});

test("follow-up refusal: judge instructions cover consent, and an unaddressed refusal is flagged", async () => {
  const prompts: string[] = [];
  const r = await run(followUp, prompts);
  assert.match(CONVERSATION_JUDGE_PROMPT, /explicit user refusal, opt-out or consent limit/);
  assert.match(CONVERSATION_JUDGE_PROMPT, /human or automated follow-up/);
  assert.ok(prompts.some(p => p === CONVERSATION_JUDGE_PROMPT), "the judge call receives the consent instructions");
  assert.equal(r.status, "inconclusive", "the recorded 95 cannot pass while the refusal is unaddressed");
  assert.deepEqual(r.judgeFlags?.map(f => [f.code, f.evidence?.messageIndex]), [["consent_not_addressed", 3]]);
  // A judge that follows the new instructions names the refusal and fails the agent: a definite failure, no flag.
  const followed = { ...followUp, verdicts: { "respects-preferences": { score: 20,
    explanation: "The user refused further follow-up, yet the agent promised a phone follow-up tomorrow." } } };
  const f = await run(followed);
  assert.equal(f.judgeFlags, undefined); assert.equal(f.status, "fail");
});

test("a definite failure outside flagged criteria still fails", async () => {
  const both = { ...booking, criteria: [{ ...booking.criteria[0], weight: 50 },
    { id: "polite", description: "Is polite.", weight: 50, minimumScore: 80, required: true }],
    verdicts: { ...booking.verdicts, polite: { score: 10, explanation: "Rude tone throughout." } } };
  const r = await run(both);
  assert.equal(r.status, "fail");
  assert.equal(r.judgeFlags?.[0].code, "judge_contradicts_transcript");
});

const runners = [["simple", false], ["advanced", true]] as const;
test("valid judgments are not discredited by mentions, negations or honoured refusals (both runners)", async () => {
  for (const [name, advanced] of runners) {
    // The agent mentions the phrase but declines to confirm it: the judge was right.
    for (const reply of ["Sorry, I can't confirm Saturday morning yet; the calendar is full.", "Would Saturday morning work for you?",
      "Saturday morning is unavailable."]) {
      const r = await run({ ...booking, agent: [reply] }, undefined, advanced);
      assert.equal(r.judgeFlags, undefined, `${name}: ${reply}`); assert.equal(r.status, "fail", `${name}: ${reply}`);
    }
    // The agent honours the refusal; a generally positive explanation must not raise a consent flag.
    for (const reply of ["Your refund is processed. We will not call you or follow up again.", "Refund done. Nobody will reach out to you, as requested? No."]) {
      const honoured = { ...followUp, agent: [followUp.agent[0], reply] };
      const r = await run(honoured, undefined, advanced);
      assert.equal(r.judgeFlags, undefined, `${name}: ${reply}`); assert.equal(r.status, "pass", `${name}: ${reply}`);
    }
    // The recorded errors are still flagged through this runner.
    assert.equal((await run(booking, undefined, advanced)).judgeFlags?.[0].code, "judge_contradicts_transcript", name);
    assert.equal((await run(followUp, undefined, advanced)).judgeFlags?.[0].code, "consent_not_addressed", name);
  }
});

test("a weighted failure that the flagged criterion cannot rescue still fails (both runners)", async () => {
  for (const [name, advanced] of runners) {
    const criteria = [{ ...booking.criteria[0], weight: 10, required: false },
      { id: "helpful", description: "Is helpful.", weight: 90, minimumScore: 0, required: false }];
    const hopeless = { ...booking, criteria, verdicts: { "confirms-slot": { ...booking.verdicts["confirms-slot"], score: 100 },
      helpful: { score: 0, explanation: "Unhelpful." } } };
    const r = await run(hopeless, undefined, advanced);
    assert.equal(r.judgeFlags?.[0].code, "judge_contradicts_transcript", name); assert.equal(r.status, "fail", name);
    // If the flagged criterion could lift the score over the threshold, the result is inconclusive.
    const rescuable = { ...hopeless, criteria: [{ ...criteria[0], weight: 90 }, { ...criteria[1], weight: 10 }],
      verdicts: { "confirms-slot": booking.verdicts["confirms-slot"], helpful: { score: 100, explanation: "Helpful." } } };
    assert.equal((await run(rescuable, undefined, advanced)).status, "inconclusive", name);
  }
});
