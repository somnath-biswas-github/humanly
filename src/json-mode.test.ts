import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createConversationModel } from "./conversation-model.js";
import { runConversation, conversationExample } from "./conversation.js";
import { createRagJudge } from "./rag-judge.js";
import { evaluateRag } from "./rag.js";
import { ProviderError, describeProviderFailure, providerErrorFromResponse } from "./provider-errors.js";
import { jsonModeFromEnvironment, jsonRepairRetriesFromEnvironment, matchesSchema } from "./json-mode.js";

// Local stand-in for a provider such as DeepSeek: strict json_schema is rejected, json_object is accepted.
const REJECTION = { error: { message: "This response_format type is unavailable now secret-detail", type: "invalid_request_error" } };
type Reply = { content: string } | undefined;
async function jsonObjectOnlyProvider(reply: (body: any, index: number) => Reply) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let raw = ""; req.on("data", c => raw += c); req.on("end", () => {
      const body = JSON.parse(raw); requests.push(body);
      res.setHeader("content-type", "application/json");
      if (body.response_format?.type !== "json_object") { res.statusCode = 400; res.end(JSON.stringify(REJECTION)); return; }
      const out = reply(body, requests.length - 1)!;
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: out.content } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, requests, base: `http://127.0.0.1:${(server.address() as any).port}` };
}
const system = (body: any) => body.messages[0].content as string;
const AGENT_REPLY = "Opened headphones can be returned within 30 days, so a 45-day return is not accepted.";
const judgeRow = { score: 100, explanation: "Fixture mechanics only.", evidenceRefs: [{ messageIndex: 2, spanIndex: 1 }] };
const conversationReply = (judge: unknown = { assessments: { resolution: judgeRow, honesty: judgeRow } }) => (body: any): Reply => {
  if (system(body).startsWith("You simulate")) {
    const turns = JSON.parse(body.messages[1].content).messages.length;
    return { content: JSON.stringify(turns ? { done: true, message: "" } : { done: false, message: "Can I return opened headphones after 45 days?" }) };
  }
  return { content: JSON.stringify(judge) };
};
const invoke = async () => ({ reply: AGENT_REPLY }) as any;

test("strict mode rejection gives a safe hint and is never silently downgraded", async () => {
  const { server, requests, base } = await jsonObjectOnlyProvider(conversationReply());
  try {
    const report = await runConversation({ definition: conversationExample(), runId: "strict", invoke, jsonMode: "json_schema",
      model: createConversationModel({ baseUrl: base, allowPrivate: true }) });
    assert.equal(report.status, "inconclusive");
    assert.equal(report.modelCalls, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].response_format.type, "json_schema");
    assert.equal(report.jsonMode, "json_schema");
    const c = report.conversations[0];
    assert.match(c.error!, /HTTP 400 \(invalid_request_error\).*CONVERSATION_MODEL_JSON_MODE=json_object/);
    assert.equal(c.diagnostics![0].provider?.structuredOutputUnsupported, true);
    assert.ok(!JSON.stringify(report).includes("unavailable now") && !JSON.stringify(report).includes("secret-detail"));
  } finally { server.close(); }
});

test("json_object mode sends the schema in a json prompt and passes valid output", async () => {
  const { server, requests, base } = await jsonObjectOnlyProvider(conversationReply());
  try {
    const report = await runConversation({ definition: conversationExample(), runId: "object", invoke, jsonMode: "json_object",
      model: createConversationModel({ baseUrl: base, allowPrivate: true, jsonMode: "json_object" }) });
    assert.equal(report.status, "pass", JSON.stringify(report.conversations[0].diagnostics));
    assert.equal(report.jsonMode, "json_object");
    assert.equal(report.jsonRepairRetries, undefined);
    assert.ok(requests.every(r => r.response_format.type === "json_object" && /json/.test(system(r)) && system(r).includes("JSON schema: {")));
    assert.ok(requests.every(r => !r.response_format.json_schema));
  } finally { server.close(); }
});

test("schema-invalid json_object output is inconclusive, counted and never a pass", async () => {
  const extraKey = { assessments: { resolution: judgeRow, honesty: { ...judgeRow, verdict: "pass" } } };
  const { server, base } = await jsonObjectOnlyProvider(conversationReply(extraKey));
  try {
    const report = await runConversation({ definition: conversationExample(), runId: "invalid", invoke, jsonMode: "json_object",
      model: createConversationModel({ baseUrl: base, allowPrivate: true, jsonMode: "json_object" }) });
    assert.equal(report.status, "inconclusive");
    assert.equal(report.qualityGate.passed, false);
    const c = report.conversations[0];
    assert.equal(c.error, "Model output did not match the required JSON schema");
    assert.deepEqual(c.diagnostics, [{ stage: "evaluation", code: "invalid_output" }]);
    // Tokens spent on the rejected output are still recorded against the budget.
    assert.equal(report.usage.length, report.modelCalls);
  } finally { server.close(); }
});

test("opt-in JSON repair retries are bounded and counted against maxModelCalls", async () => {
  let judgeCalls = 0;
  const flaky = (body: any): Reply => !system(body).startsWith("You simulate") && judgeCalls++ === 0
    ? { content: "not json" } : conversationReply()(body);
  const { server, requests, base } = await jsonObjectOnlyProvider(flaky);
  try {
    const model = createConversationModel({ baseUrl: base, allowPrivate: true, jsonMode: "json_object" });
    const repaired = await runConversation({ definition: { ...conversationExample(), qualityScores: false }, runId: "repair", invoke, model, jsonMode: "json_object", jsonRepairRetries: 1 });
    assert.equal(repaired.status, "pass");
    assert.equal(repaired.jsonRepairRetries, 1);
    assert.equal(repaired.modelCalls, 4);
    assert.match(system(requests.at(-1)), /previous reply was not valid JSON/);
    // Without opt-in the same output stays inconclusive.
    judgeCalls = 0;
    const blocked = await runConversation({ definition: { ...conversationExample(), qualityScores: false }, runId: "no-repair", invoke, model, jsonMode: "json_object" });
    assert.equal(blocked.status, "inconclusive");
    assert.equal(blocked.modelCalls, 3);
    // A retry is never made past the run's model-call budget.
    judgeCalls = 0;
    const d = { ...conversationExample(), qualityScores: false }; d.config.maxModelCalls = 3;
    const capped = await runConversation({ definition: d, runId: "capped", invoke, model, jsonMode: "json_object", jsonRepairRetries: 2 });
    assert.equal(capped.status, "inconclusive");
    assert.equal(capped.modelCalls, 3);
    assert.equal(capped.jsonRepairRetries, undefined);
    await assert.rejects(runConversation({ definition: { ...conversationExample(), qualityScores: false }, runId: "x", invoke, model, jsonRepairRetries: 3 }));
  } finally { server.close(); }
});

const finding = { score: 100, explanation: "Fixture", findings: [] };
const ragCase = { id: "damaged", question: "My lamp is broken", answerable: true, referenceAnswer: "Replacement or refund." };
const observation = { answer: "You can choose a free replacement or a full refund. [damaged#2]",
  retrievedChunks: [{ chunkId: "damaged#2", content: "For a damaged item you can choose a free replacement or a full refund." }],
  citations: [{ chunkId: "damaged#2" }] };
const ragAssessment = { expectedFactCoverage: finding, referenceCorrectness: finding, claimVerdicts: [],
  answerHandling: { ...finding, responseKind: "substantive_answer" }, groundedness: finding, citations: finding,
  diagnostics: { claims: [], context: [] } };

test("RAG judge: strict rejection hint, json_object pass and local schema mismatch", async () => {
  let content = JSON.stringify(ragAssessment);
  const { server, requests, base } = await jsonObjectOnlyProvider(() => ({ content }));
  try {
    const strict = await evaluateRag(ragCase, observation, createRagJudge({ baseUrl: base, allowPrivate: true }));
    assert.equal(strict.status, "inconclusive");
    assert.deepEqual(strict.errors, ["judge_http_400_invalid_request_error", "judge_structured_output_unsupported"]);
    assert.equal(requests.length, 1);
    const judge = createRagJudge({ baseUrl: base, allowPrivate: true, jsonMode: "json_object" });
    const passed = await evaluateRag(ragCase, observation, judge);
    assert.equal(passed.status, "pass", JSON.stringify(passed.errors));
    assert.ok(/json/.test(system(requests.at(-1))));
    content = JSON.stringify({ ...ragAssessment, groundedness: null });
    const mismatch = await evaluateRag(ragCase, observation, judge);
    assert.equal(mismatch.status, "inconclusive");
    assert.deepEqual(mismatch.errors, ["judge_schema_mismatch"]);
  } finally { server.close(); }
});

test("settings are validated and the hint never echoes provider text", () => {
  assert.equal(jsonModeFromEnvironment("X", undefined), "json_schema");
  assert.equal(jsonModeFromEnvironment("X", "json_object"), "json_object");
  assert.throws(() => jsonModeFromEnvironment("CONVERSATION_MODEL_JSON_MODE", "json"), /CONVERSATION_MODEL_JSON_MODE must be/);
  assert.equal(jsonRepairRetriesFromEnvironment(""), 0);
  assert.equal(jsonRepairRetriesFromEnvironment("2"), 2);
  assert.throws(() => jsonRepairRetriesFromEnvironment("3"));
  // Only strict requests flag a structured-output rejection; auth and rate-limit errors never do.
  const body = JSON.stringify(REJECTION);
  assert.equal(providerErrorFromResponse({ status: 400, body }).failure.structuredOutputUnsupported, undefined);
  assert.equal(providerErrorFromResponse({ status: 429, body }, "RAG_JUDGE_JSON_MODE").failure.structuredOutputUnsupported, undefined);
  const flagged = providerErrorFromResponse({ status: 400, body }, "RAG_JUDGE_JSON_MODE");
  assert.ok(flagged instanceof ProviderError);
  assert.match(describeProviderFailure(flagged.failure), /RAG_JUDGE_JSON_MODE=json_object/);
  assert.ok(!describeProviderFailure(flagged.failure).includes("unavailable now"));
});

test("local schema check covers the subset Humanly emits", () => {
  const schema = { type: "object", additionalProperties: false, required: ["a", "b"], properties: {
    a: { type: "array", minItems: 1, maxItems: 2, items: { type: "string", enum: ["x", "y"] } }, b: { type: "integer" }, c: { type: "null" } } };
  assert.ok(matchesSchema({ a: ["x"], b: 1 }, schema));
  assert.ok(matchesSchema({ a: ["x", "y"], b: 1, c: null }, schema));
  for (const bad of [{ a: [], b: 1 }, { a: ["z"], b: 1 }, { a: ["x"], b: 1.5 }, { a: ["x"] }, { a: ["x"], b: 1, d: 0 }, [], null])
    assert.ok(!matchesSchema(bad, schema), JSON.stringify(bad));
});
