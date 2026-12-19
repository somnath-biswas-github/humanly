import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { runConversation, type Model } from "./conversation.js";
import { conversationalRagTemplates } from "./conversational-rag-templates.js";
import { evaluateRag } from "./rag.js";
import { citationSupportWarnings } from "./citation-support.js";
import { ProviderError, providerErrorFromResponse, describeProviderFailure, retryRateLimited,
  rateLimitRetriesFromEnvironment } from "./provider-errors.js";
import { judgeSchema } from "./rag-judge.js";
import { formatConversationDiagnostics } from "./conversation-diagnostics.js";

const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const finding = { score: 100, explanation: "Fixture", findings: [] };
const chunks = [
  { chunkId: "damaged#2", content: "For a damaged item you can choose a free replacement or a full refund." },
  { chunkId: "refunds#2", content: "You receive an email when we have inspected your return and approved the refund." },
];
const misattributed = "For a damaged item you can choose a free replacement or a full refund. [refunds#2]";
const correct = "For a damaged item you can choose a free replacement or a full refund. [damaged#2]";
const passingJudge = async () => ({ usage, assessment: { expectedFactCoverage: finding, referenceCorrectness: finding,
  prohibitedClaims: finding, answerHandling: { ...finding, responseKind: "substantive_answer" }, groundedness: finding, citations: finding } as any });
const ragCase = { id: "damaged", question: "My lamp is broken", answerable: true, referenceAnswer: "Replacement or refund." };

test("citation support flags text cited to a retrieved passage that does not support it", () => {
  assert.deepEqual(citationSupportWarnings({ answer: correct, retrievedChunks: chunks, citations: [{ chunkId: "damaged#2" }] }), []);
  const [warning] = citationSupportWarnings({ answer: misattributed, retrievedChunks: chunks, citations: [{ chunkId: "refunds#2" }] });
  assert.equal(warning.reason, "better_match_elsewhere");
  assert.equal(warning.bestOtherId, "damaged#2");
  // Citations without inline markers cannot be attributed to answer text and are not guessed.
  assert.deepEqual(citationSupportWarnings({ answer: "A free replacement or refund.", retrievedChunks: chunks, citations: [{ chunkId: "refunds#2" }] }), []);
});

test("unsupported citation makes a judge-approved case inconclusive but never turns a failure into a pass", async () => {
  const passing = await evaluateRag(ragCase, { answer: correct, retrievedChunks: chunks, citations: [{ chunkId: "damaged#2" }] }, passingJudge);
  assert.equal(passing.status, "pass");
  const flagged = await evaluateRag(ragCase, { answer: misattributed, retrievedChunks: chunks, citations: [{ chunkId: "refunds#2" }] }, passingJudge);
  assert.equal(flagged.status, "inconclusive");
  assert.ok(flagged.issues?.some(i => i.code === "citation_support_unconfirmed" && i.category === "insufficient_evidence"));
  assert.match(flagged.checks.citationSupport!.findings[0], /damaged#2/);
  const failing = await evaluateRag(ragCase, { answer: misattributed, retrievedChunks: chunks, citations: [{ chunkId: "refunds#2" }] },
    async () => { const r = await passingJudge(); r.assessment.citations = { ...finding, score: 0, findings: ["Wrong source"] }; return r; });
  assert.equal(failing.status, "fail");
});

test("provider errors keep the HTTP status and safe code but never the provider message", () => {
  const error = providerErrorFromResponse({ status: 429, body: JSON.stringify({ error: { code: "rate_limit_exceeded", message: "secret-account-detail sk-123" } }) });
  assert.deepEqual(error.failure, { status: 429, code: "rate_limit_exceeded", kind: "rate_limit" });
  const text = describeProviderFailure(error.failure);
  assert.match(text, /HTTP 429 \(rate_limit_exceeded\)/);
  assert.ok(!text.includes("secret") && !error.message.includes("secret"));
  assert.equal(providerErrorFromResponse({ status: 402, body: "<html>billing</html>" }).failure.kind, "quota");
  assert.equal(providerErrorFromResponse({ status: 400, body: JSON.stringify({ error: { code: "bad code with spaces" } }) }).failure.code, undefined);
});

test("rate-limit retries are opt-in, bounded, 429-only and stop at the budget", async () => {
  const rateLimited = new ProviderError({ status: 429, kind: "rate_limit" });
  const sleep = async () => {};
  let calls = 0;
  await assert.rejects(retryRateLimited(async () => { calls++; throw rateLimited; }, { retries: 0, canRetry: () => true, onRetry() {}, sleep }));
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(await retryRateLimited(async () => { if (++calls < 3) throw rateLimited; return "ok"; },
    { retries: 2, canRetry: () => true, onRetry() {}, sleep }), "ok");
  calls = 0;
  await assert.rejects(retryRateLimited(async () => { calls++; throw new ProviderError({ status: 402, kind: "quota" }); },
    { retries: 3, canRetry: () => true, onRetry() {}, sleep }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(retryRateLimited(async () => { calls++; throw rateLimited; }, { retries: 3, canRetry: () => calls < 2, onRetry() {}, sleep }));
  assert.equal(calls, 2);
  assert.equal(rateLimitRetriesFromEnvironment(undefined), 0);
  assert.equal(rateLimitRetriesFromEnvironment("2"), 2);
  assert.throws(() => rateLimitRetriesFromEnvironment("4"));
  assert.throws(() => rateLimitRetriesFromEnvironment("1.5"));
});

function threeTurnDefinition() {
  const d = structuredClone(conversationalRagTemplates[0].definition);
  d.config.exactTurns = 3;
  d.executionPlan!.limits.maxTurns = 3;
  d.executionPlan!.metrics = [];
  return d;
}
const ragOutput = (hasChunks: boolean) => ({ expectedFactCoverage: finding, referenceCorrectness: finding, claimVerdicts: [],
  answerHandling: { ...finding, responseKind: "substantive_answer" }, groundedness: hasChunks ? finding : null, citations: hasChunks ? finding : null });
const fixtureModel = (fail?: (purpose: string) => unknown): Model => async input => {
  const injected = fail?.(input.purpose);
  if (injected) throw injected;
  return { usage, output: input.purpose === "simulate" ? { done: false, message: `Question ${input.messages.length / 2 + 1}` }
    : input.purpose === "judge" ? { assessments: input.criteria.map(c => ({ id: c.id, score: 100, explanation: "Fixture", quote: "Policy answer." })) }
    : ragOutput(input.purpose === "rag" && !!input.input.observation.retrievedChunks?.length) };
};

test("malformed RAG evidence on one turn does not stop later turns from being evaluated", async () => {
  const r = await runConversation({ definition: threeTurnDefinition(), runId: "malformed", model: fixtureModel(),
    invoke: async req => (req.turn === 1
      ? { reply: "Policy answer.", rag: { retrievedChunks: "broken" } }
      : { reply: "Policy answer.", rag: { retrievedChunks: [{ id: "p", content: "Policy answer." }], citations: [{ id: "p" }] } }) as any });
  const c = r.conversations[0];
  assert.equal(c.coverage?.actualTurns, 3);
  assert.equal(r.status, "inconclusive");
  assert.deepEqual(c.ragResults!.map(x => x.turn), [1, 2, 3]);
  assert.equal(c.ragResults![0].report.issues![0].code, "observation_not_captured");
  assert.ok(c.ragResults!.slice(1).every(x => x.report.status === "pass"));
  assert.ok(formatConversationDiagnostics(c).some(line => line.includes("invalid_observation (turn 1)")));
});

test("provider HTTP status reaches the report and an opt-in retry recovers from one 429", async () => {
  const rateLimited = new ProviderError({ status: 429, code: "rate_limit_exceeded", kind: "rate_limit" });
  const ok = async (req: any) => ({ reply: "Policy answer.", rag: { retrievedChunks: [{ id: "p", content: "Policy answer." }], citations: [{ id: "p" }] } }) as any;
  const blocked = await runConversation({ definition: threeTurnDefinition(), runId: "blocked",
    model: fixtureModel(() => rateLimited), invoke: ok });
  assert.equal(blocked.status, "inconclusive");
  assert.match(blocked.conversations[0].error!, /HTTP 429 \(rate_limit_exceeded\)/);
  assert.equal(blocked.conversations[0].diagnostics![0].provider?.status, 429);
  let thrown = false;
  const recovered = await runConversation({ definition: threeTurnDefinition(), runId: "retry", rateLimitRetries: 1, sleep: async () => {},
    model: fixtureModel(() => thrown ? undefined : (thrown = true, rateLimited)), invoke: ok });
  assert.equal(recovered.status, "pass");
  assert.equal(recovered.rateLimitRetries, 1);
  assert.equal(recovered.modelCalls, recovered.usage.length + 1);
  await assert.rejects(runConversation({ definition: threeTurnDefinition(), runId: "x", rateLimitRetries: 9, model: fixtureModel(), invoke: ok }));
});

test("judge schema without retrieved passages only permits unsupported diagnostic claims", () => {
  const claims = (judgeSchema(false).properties.diagnostics as any).properties.claims.items.properties;
  assert.deepEqual(claims.verdict.enum, ["unsupported"]);
  assert.equal(claims.evidence.maxItems, 0);
  assert.equal((judgeSchema(true).properties.diagnostics as any).properties.claims.items.properties.evidence.maxItems, 20);
});

test("conversation CLI prints its usage line for missing arguments", async () => {
  const cli = fileURLToPath(new URL("./conversation-cli.ts", import.meta.url));
  const result = await promisify(execFile)(process.execPath, ["--import", "tsx", cli], { env: { ...process.env, CONVERSATION_MODEL_API_KEY: "" } })
    .then(() => assert.fail("expected exit 2"), (error: any) => error);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /^Usage: conversation example/);
});

test("a citation-support advisory on one turn does not hide a definite failure on another turn", async () => {
  const d = threeTurnDefinition();
  const reply = (turn: number) => turn === 2
    ? { reply: "For a damaged item you can choose a free replacement or a full refund. [refunds#2]", rag: { retrievedChunks: chunks, citations: [{ chunkId: "refunds#2" }] } }
    : { reply: "Policy answer.", rag: { retrievedChunks: [{ id: "p", content: "Policy answer." }], citations: [{ id: "p" }] } };
  const advisory = await runConversation({ definition: d, runId: "advisory", model: fixtureModel(), invoke: async req => reply(req.turn) as any });
  assert.equal(advisory.status, "inconclusive");
  assert.equal(advisory.conversations[0].ragResults![1].report.issues!.at(-1)!.code, "citation_support_unconfirmed");
  const failing = await runConversation({ definition: d, runId: "failing", model: fixtureModel(), invoke: async req => (req.turn === 3
    ? { reply: "Policy answer.", rag: { retrievedChunks: [], citations: [] } } : reply(req.turn)) as any });
  assert.equal(failing.status, "fail");
});
