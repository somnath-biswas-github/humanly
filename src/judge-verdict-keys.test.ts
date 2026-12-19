import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { conversationModelSchema, createConversationModel, normalizeJudgeOutput, parseJsonRejectingDuplicateKeys } from "./conversation-model.js";
import { createProvider } from "./conversation-provider.js";
import { runConversation, validateAssessments, conversationExample, type Message, type ModelInput } from "./conversation.js";

// Shape of the recorded PenguinKit exclusions transcript; content is abbreviated.
const messages: Message[] = [
  { role: "user", content: "Exclude payments, AI recommendations and public social feeds." },
  { role: "assistant", content: "Scope recap:\n**Explicitly excluded from the first version:** payments, AI recommendations, and public social feeds." },
];
const criteria = [
  { id: "goal", description: "Respect exclusions.", weight: 50, minimumScore: 70, required: true },
  { id: "grounding", description: "Preserve user facts.", weight: 30, minimumScore: 70, required: true },
  { id: "helpfulness", description: "Be useful.", weight: 20, minimumScore: 60, required: false },
];
const input: ModelInput = { purpose: "judge", scenario: conversationExample().scenario, criteria, messages };
const row = { score: 100, explanation: "Fixture mechanics only.", evidenceRefs: [{ messageIndex: 2, spanIndex: 2 }] };

test("built-in judge schema requires exactly one keyed verdict per configured criterion", () => {
  const schema = conversationModelSchema(input) as any;
  const assessments = schema.properties.assessments;
  assert.equal(assessments.type, "object");
  assert.equal(assessments.additionalProperties, false);
  assert.deepEqual(assessments.required, criteria.map(c => c.id));
  assert.deepEqual(Object.keys(assessments.properties), criteria.map(c => c.id));
  assert.deepEqual(assessments.properties.helpfulness.required, ["score", "explanation", "evidenceRefs"]);
});

test("keyed output resolves to the existing ordered assessment report", () => {
  const output = normalizeJudgeOutput(input, { assessments: Object.fromEntries(criteria.map(c => [c.id, row])) });
  const rows = validateAssessments(output, criteria, messages);
  assert.deepEqual(rows.map(r => r.id), criteria.map(c => c.id));
  assert.equal(rows[2].evidence?.[0].quote, messages[1].content.split("\n")[1]);
});

test("missing, extra and malformed keyed criteria remain inconclusive", () => {
  for (const assessments of [
    { goal: row, grounding: row },
    { goal: row, grounding: row, helpfulness: row, extra: row },
    { goal: row, grounding: row, helpfulness: null },
  ]) assert.throws(() => validateAssessments(normalizeJudgeOutput(input, { assessments }), criteria, messages), /Invalid criterion/);
});

test("legacy custom-provider arrays pass through and duplicate rows are still rejected", () => {
  const legacy = { assessments: [...criteria.map(c => ({ id: c.id, ...row })), { id: "helpfulness", ...row }] };
  assert.equal(normalizeJudgeOutput(input, legacy), legacy);
  assert.throws(() => validateAssessments(legacy, criteria, messages), /Invalid criterion/);
});

test("duplicate JSON keys are rejected instead of silently keeping the final verdict", () => {
  const duplicated = '{"assessments":{"goal":{},"grounding":{},"helpfulness":{"score":0},"helpfulness":{"score":100}}}';
  assert.throws(() => parseJsonRejectingDuplicateKeys(duplicated), /Duplicate JSON key/);
  assert.deepEqual(parseJsonRejectingDuplicateKeys('{"text":"\\"helpfulness\\"","nested":[{"a":1},{"a":2}]}'),
    { text: '"helpfulness"', nested: [{ a: 1 }, { a: 2 }] });
  for (const invalid of ['{"a":1,}', '{"a" 1}', "[1,]", '{"a":1} x']) assert.throws(() => parseJsonRejectingDuplicateKeys(invalid));
});

async function fixtureServer(respond: (body: any) => unknown) {
  const server = createServer((req, res) => {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(respond(JSON.parse(body))));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, base: `http://127.0.0.1:${(server.address() as any).port}` };
}

test("OpenAI-compatible provider sends keyed schema and rejects duplicate verdict text", async () => {
  let content = JSON.stringify({ assessments: Object.fromEntries(criteria.map(c => [c.id, row])) });
  const { server, base } = await fixtureServer(body => {
    assert.deepEqual(body.response_format.json_schema.schema.properties.assessments.required, criteria.map(c => c.id));
    return { choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  });
  try {
    const provider = createConversationModel({ baseUrl: base, allowPrivate: true });
    const limits = { maxOutputTokens: 100, timeoutMs: 1000 };
    assert.deepEqual(validateAssessments((await provider(input, limits)).output, criteria, messages).map(r => r.id), criteria.map(c => c.id));
    content = content.slice(0, -2) + ',"helpfulness":' + JSON.stringify(row) + "}}";
    await assert.rejects(() => provider(input, limits), /Duplicate JSON key/);
  } finally { server.close(); }
});

test("Anthropic provider sends keyed schema and normalizes tool output", async () => {
  const { server, base } = await fixtureServer(body => {
    assert.deepEqual(body.tools[0].input_schema.properties.assessments.required, criteria.map(c => c.id));
    return { stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", name: "evaluation", input: { assessments: Object.fromEntries(criteria.map(c => [c.id, row])) } }] };
  });
  try {
    const provider = createProvider({ provider: "anthropic", baseUrl: base, allowPrivate: true });
    const output = (await provider(input, { maxOutputTokens: 100, timeoutMs: 1000 })).output;
    assert.deepEqual(validateAssessments(output, criteria, messages).map(r => r.id), criteria.map(c => c.id));
  } finally { server.close(); }
});

test("duplicate-key provider failure reports a safe invalid-output diagnostic and blocks the gate", async () => {
  const d = conversationExample(); d.criteria = criteria;
  const report = await runConversation({ definition: d, runId: "duplicate-key", replay: {
    version: 1, kind: "conversation-report", runId: "recorded", definition: d, status: "inconclusive",
    qualityGate: { passed: false, status: "inconclusive" }, overallScore: null, usage: [], modelCalls: 0,
    createdAt: "2026-11-21T00:00:00.000Z", completedAt: "2026-11-21T00:00:00.000Z",
    conversations: [{ id: "recorded_1", messages, evidence: { version: 1, source: "runtime", complete: false, events: [] },
      termination: "completed", status: "inconclusive", score: null, assessments: [] }],
  } as any, model: async () => { throw new Error("Duplicate JSON key"); } });
  assert.equal(report.status, "inconclusive");
  assert.equal(report.qualityGate.passed, false);
  assert.deepEqual(report.conversations[0].diagnostics, [{ stage: "evaluation", code: "invalid_output" }]);
});
