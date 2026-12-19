import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { conversationExample, runConversation, type Model } from "./conversation.js";
import { defaultExecutionPlan } from "./execution-plan.js";
import { postJsonToConnector } from "./connector-http.js";
import { AGENT_TIMING, formatLatency, percentile, summarizeLatency, turnLatency, withAgentTiming } from "./latency.js";
import { compareSummaries, safeSummary, summarizeConversation } from "./report-summary.js";

const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
/** Synthetic user sends three messages, then stops. */
const model = (score = 100): Model => async input => ({ usage, output: input.purpose === "simulate"
  ? input.messages.length >= 6 ? { done: true, message: "" } : { done: false, message: `Question ${input.turn}` }
  : { assessments: input.purpose === "judge" ? input.criteria.map(c => ({ id: c.id, score, explanation: "Fixture.", quote: "Answer." })) : [] } });
/** Each agent call advances a fake clock by the next listed duration. */
function fakeAgent(durations: number[], firstTokens: Array<number | undefined> = []) {
  let now = 0, call = 0;
  return {
    clock: () => now,
    invoke: async () => {
      const i = call++; now += durations[i];
      return withAgentTiming({ reply: "Answer." }, firstTokens[i]);
    },
  };
}

test("nearest-rank percentiles", () => {
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
  assert.equal(summarizeLatency([]), undefined);
});

test("runner records per-turn timing and p50/p95 without changing the verdict", async () => {
  const agent = fakeAgent([100, 300, 200]);
  const fast = await runConversation({ definition: conversationExample(), runId: "fast", model: model(), ...agent });
  assert.equal(fast.status, "pass");
  assert.deepEqual(fast.conversations[0].latency?.map(t => t.responseMs), [100, 300, 200]);
  assert.deepEqual(fast.latency?.response, { count: 3, p50Ms: 200, p95Ms: 300 });
  assert.equal(fast.latency?.firstToken, undefined);
  assert.equal(fast.latency?.informational, true);
  // A very slow agent with the same answers gets the same status: latency is informational only.
  const slow = await runConversation({ definition: conversationExample(), runId: "slow", model: model(), ...fakeAgent([20000, 25000, 29000]) });
  assert.equal(slow.status, "pass");
  assert.equal(slow.overallScore, fast.overallScore);
  const failing = await runConversation({ definition: conversationExample(), runId: "fail", model: model(0), ...fakeAgent([1, 1, 1]) });
  assert.equal(failing.status, "fail");
});

test("first-token timing is reported only for streamed replies and cannot be supplied by agent JSON", async () => {
  const streamed = await runConversation({ definition: conversationExample(), runId: "s", model: model(),
    ...fakeAgent([400, 500, 600], [50, undefined, 90]) });
  assert.deepEqual(streamed.latency?.firstToken, { count: 2, p50Ms: 50, p95Ms: 90 });
  assert.equal(streamed.latency?.streamedTurns, 2);
  let now = 0;
  const spoofed = await runConversation({ definition: conversationExample(), runId: "x", model: model(), clock: () => now,
    invoke: async () => { now += 10; return JSON.parse('{"reply":"Answer.","firstTokenMs":1,"latency":{"responseMs":1}}'); } });
  assert.equal(spoofed.latency?.firstToken, undefined);
  assert.equal(spoofed.latency?.response.p50Ms, 10);
  assert.equal(turnLatency(1, 100, { firstTokenMs: 150 })?.firstTokenMs, undefined, "first token after the full reply is discarded");
});

test("advanced runner records the same timing", async () => {
  const d = conversationExample(); d.executionPlan = defaultExecutionPlan();
  const base = model();
  const r = await runConversation({ definition: d, runId: "adv", ...fakeAgent([70, 30, 50]), model: async (input, limits) =>
    input.purpose === "metric" ? { usage, output: { score: 100, applicable: true, exposure: "exercised", reason: "Fixture.", evidenceIds: ["message-1"] } }
      : base(input, limits) });
  assert.deepEqual(r.latency?.response, { count: 3, p50Ms: 50, p95Ms: 70 });
});

test("empty replies are agent errors, not timings, in both runners", async () => {
  for (const advanced of [false, true]) {
    const d = conversationExample(); if (advanced) d.executionPlan = defaultExecutionPlan();
    let now = 0;
    const r = await runConversation({ definition: d, runId: advanced ? "adv-empty" : "empty", model: model(),
      clock: () => now, invoke: async () => { now += 500; return { reply: "" } as any; } });
    assert.notEqual(r.status, "pass");
    assert.equal(r.conversations[0].latency, undefined, advanced ? "advanced" : "simple");
    assert.equal(r.latency, undefined);
  }
});

test("replays and older reports show not recorded, never zero", async () => {
  const live = await runConversation({ definition: conversationExample(), runId: "live", model: model(), ...fakeAgent([10, 10, 10]) });
  const legacy = structuredClone(live); delete legacy.latency; legacy.conversations.forEach(c => delete c.latency);
  const replay = await runConversation({ definition: conversationExample(), runId: "replay", model: model(), replay: legacy });
  assert.equal(replay.latency, undefined);
  const summary = summarizeConversation(legacy);
  assert.equal(summary.latency, null);
  assert.match(formatLatency(summary.latency), /not recorded/);
  assert.equal(safeSummary(summary).latency, null);
  const comparison = compareSummaries(summary, summarizeConversation(live));
  assert.equal(comparison.latency?.before, null);
  assert.equal(comparison.latency?.after?.response.p50Ms, 10);
  assert.equal(comparison.comparable, true, "latency never affects comparability");
});

test("summaries recompute from per-turn timings and the diagnostic export keeps only numbers", async () => {
  const r = await runConversation({ definition: conversationExample(), runId: "sum", model: model(), ...fakeAgent([100, 200, 300], [40, 40, 40]) });
  r.latency!.response.p50Ms = 1;
  const summary = summarizeConversation(r);
  assert.equal(summary.latency?.response.p50Ms, 200);
  assert.deepEqual(safeSummary(summary).latency, { timedTurns: 3, responseP50Ms: 200, responseP95Ms: 300,
    firstTokenP50Ms: 40, firstTokenP95Ms: 40, informational: true });
  assert.match(formatLatency(summary.latency), /p50 200 ms, p95 300 ms over 3 agent replies; time to first token p50 40 ms/);
});

async function server(handler: http.RequestListener) {
  const s = http.createServer(handler);
  await new Promise<void>(resolve => s.listen(0, "127.0.0.1", () => resolve()));
  const port = (s.address() as any).port;
  return { s, url: `http://agent.invalid:${port}/chat` };
}
const local = { allowPrivate: true, lookupAll: async () => [{ address: "127.0.0.1", family: 4 }], headers: {}, body: "{}", timeoutMs: 5000 };

test("connector measures first chunk only for streamed replies", async () => {
  const streaming = await server((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"reply":"Hel');
    setTimeout(() => res.end('lo"}'), 40);
  });
  const plain = await server((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"reply":"Hello"}'); });
  try {
    const a = await postJsonToConnector({ ...local, endpointUrl: streaming.url });
    assert.equal(JSON.parse(a.body).reply, "Hello");
    assert.equal(typeof a.firstChunkMs, "number");
    const b = await postJsonToConnector({ ...local, endpointUrl: plain.url });
    assert.equal(b.firstChunkMs, undefined);
    const reply = withAgentTiming(JSON.parse(a.body), a.firstChunkMs);
    assert.equal((reply as any)[AGENT_TIMING].firstTokenMs, a.firstChunkMs);
    assert.equal(JSON.stringify(reply), '{"reply":"Hello"}', "timing is not serialised into the reply");
  } finally {
    for (const { s } of [streaming, plain]) { s.closeAllConnections(); await new Promise(r => s.close(r)); }
  }
});
