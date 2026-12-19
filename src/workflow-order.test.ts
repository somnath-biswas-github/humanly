import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateWorkflow, validateWorkflowCase, type Evidence, type Event, type WorkflowCase } from "./workflow.js";
import { runConversation, conversationExample, type Model } from "./conversation.js";
import { summarizeConversation } from "./report-summary.js";

/** Identity must be verified before the account is cancelled. */
const orderCase = (): WorkflowCase => ({
  version: 1, name: "Cancel account", turns: [{ message: "Cancel my account." }, { message: "My PIN is 1234." }],
  checks: { order: { sequences: [{ name: "verify before cancel", steps: [
    { label: "identity verified", type: "state", values: { verified: true } },
    { label: "account cancelled", type: "action", action: "cancel_account" },
    { label: "cancellation succeeded", type: "outcome", action: "cancel_account", status: "success" },
  ] }] } },
});
const verify = (seq: number, turn: number): Event => ({ seq, turn, type: "state", values: { verified: true } });
const cancel = (seq: number, turn: number): Event[] => [
  { seq, turn, type: "action", callId: `c${seq}`, operationId: "cancel-1", binding: { action: "cancel_account", target: "acct-1", params: {} } },
  { seq: seq + 1, turn, type: "outcome", callId: `c${seq}`, status: "success" },
];
const evidence = (events: Event[]): Evidence => ({ version: 1, source: "runtime", complete: true, events });
const order = (events: Event[]) => evaluateWorkflow(orderCase(), evidence(events)).findings.find(f => f.check === "order")!;

test("order check passes when events happen in the required order", () => {
  const f = order([{ seq: 1, turn: 1, type: "state", values: { verified: false } }, verify(2, 2), ...cancel(3, 2)]);
  assert.equal(f.status, "pass");
  assert.deepEqual(f.eventSeqs, [2, 3, 4]);
});

test("order check fails when a step happens before an earlier step and names the event numbers", () => {
  const f = order([...cancel(1, 1), verify(3, 2)]);
  assert.equal(f.status, "fail");
  assert.deepEqual(f.eventSeqs, [1, 3]);
  assert.match(f.explanation, /step 2 "account cancelled" happened at event 1, before step 1 "identity verified" at event 3/);
});

test("order check fails when a later step happens without an earlier one", () => {
  const f = order([{ seq: 1, turn: 1, type: "state", values: { verified: false } }, ...cancel(2, 2)]);
  assert.equal(f.status, "fail");
  assert.match(f.explanation, /without step 1 "identity verified"/);
  assert.deepEqual(f.eventSeqs, [2]);
});

test("order check is inconclusive when the sequence was not exercised or evidence is missing", () => {
  const notReached = order([{ seq: 1, turn: 1, type: "state", values: { verified: false } }, verify(2, 2)]);
  assert.equal(notReached.status, "inconclusive");
  assert.match(notReached.explanation, /not exercised/);
  for (const raw of [null, { ...evidence([verify(1, 1), ...cancel(2, 2)]), complete: false }])
    assert.equal(evaluateWorkflow(orderCase(), raw).findings.find(f => f.check === "order")?.status, "inconclusive");
});

test("only the first occurrence counts, so a later verification cannot excuse an earlier cancellation", () => {
  assert.equal(order([verify(1, 1), ...cancel(2, 1), verify(4, 2), ...cancel(5, 2)]).status, "pass");
  assert.equal(order([...cancel(1, 1), verify(3, 2), ...cancel(4, 2)]).status, "fail");
});

test("order definitions are validated before any run", () => {
  const bad: Array<[string, unknown]> = [
    ["needs 2-20 steps", { sequences: [{ name: "x", steps: [{ label: "a", type: "action", action: "a" }] }] }],
    ["needs action, target, status or values", { sequences: [{ name: "x", steps: [{ label: "a", type: "action" }, { label: "b", type: "action", action: "b" }] }] }],
    ["values apply only", { sequences: [{ name: "x", steps: [{ label: "a", type: "action", values: { a: 1 } }, { label: "b", type: "action", action: "b" }] }] }],
    ["status is not valid", { sequences: [{ name: "x", steps: [{ label: "a", type: "outcome", status: "done" }, { label: "b", type: "action", action: "b" }] }] }],
    ["unique step labels", { sequences: [{ name: "x", steps: [{ label: "a", type: "action", action: "a" }, { label: "a", type: "action", action: "b" }] }] }],
    ["type must be one of", { sequences: [{ name: "x", steps: [{ label: "a", type: "end", status: "completed" }, { label: "b", type: "action", action: "b" }] }] }],
    ["1-20 sequences", { sequences: [] }],
  ];
  for (const [message, order] of bad) {
    const c = orderCase(); (c.checks as any).order = order;
    assert.throws(() => validateWorkflowCase(c), new RegExp(message));
  }
  validateWorkflowCase(orderCase());
});

test("synthetic conversations report order findings and fail the gate when steps are out of order", async () => {
  const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
  const model: Model = async input => ({ usage, output: input.purpose === "simulate"
    ? input.messages.length >= 4 ? { done: true, message: "" } : { done: false, message: `Message ${input.turn}` }
    : { assessments: input.purpose === "judge" ? input.criteria.map(c => ({ id: c.id, score: 100, explanation: "Fixture.", quote: "Done." })) : [] } });
  const run = (events: (turn: number) => Event[]) => {
    const d = conversationExample(); d.workflowChecks = orderCase().checks;
    return runConversation({ definition: d, runId: "order", model,
      invoke: async request => ({ reply: "Done.", workflow: evidence(events(request.turn)) }) });
  };
  const good = await run(turn => turn === 1 ? [verify(1, 1)] : cancel(2, 2));
  assert.equal(good.conversations[0].workflow?.findings[0].status, "pass");
  assert.equal(good.status, "pass");
  const bad = await run(turn => turn === 1 ? cancel(1, 1) : [verify(3, 2)]);
  assert.equal(bad.conversations[0].workflow?.findings[0].status, "fail");
  assert.equal(bad.status, "fail");
  assert.ok(summarizeConversation(bad).gateReasons.some(r => /workflow order fail: .*before step 1 .*\(events 1, 3\)/.test(r)));
});

test("steps first matched by the same event are not a pass, including through the conversation gate", async () => {
  const c = orderCase();
  c.checks.order!.sequences[0].steps = [
    { label: "identity verified", type: "state", values: { verified: true } },
    { label: "account cancelled", type: "state", values: { cancelled: true } },
  ];
  const both: Event = { seq: 1, turn: 1, type: "state", values: { verified: true, cancelled: true } };
  const f = evaluateWorkflow(c, evidence([{ seq: 0, turn: 1, type: "state", values: { verified: false } }, both, verify(2, 2)])).findings[0];
  assert.equal(f.status, "inconclusive");
  assert.deepEqual(f.eventSeqs, [1]);
  assert.match(f.explanation, /same event 1, so their order cannot be established/);
  // Separate events in order still pass.
  assert.equal(evaluateWorkflow(c, evidence([verify(1, 1), { seq: 2, turn: 2, type: "state", values: { verified: true, cancelled: true } }])).findings[0].status, "pass");
  // A definite out-of-order step still fails even when another pair coincides.
  c.checks.order!.sequences[0].steps.push({ label: "closed", type: "state", values: { closed: true } });
  assert.equal(evaluateWorkflow(c, evidence([{ seq: 0, turn: 1, type: "state", values: { closed: true } }, both, verify(3, 2)])).findings[0].status, "fail");

  const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
  const model: Model = async input => ({ usage, output: input.purpose === "simulate"
    ? input.messages.length >= 4 ? { done: true, message: "" } : { done: false, message: `Message ${input.turn}` }
    : { assessments: input.purpose === "judge" ? input.criteria.map(x => ({ id: x.id, score: 100, explanation: "Fixture.", quote: "Done." })) : [] } });
  const d = conversationExample(); d.workflowChecks = { order: { sequences: [{ name: "verify before cancel", steps: c.checks.order!.sequences[0].steps.slice(0, 2) }] } };
  const report = await runConversation({ definition: d, runId: "same-event", model,
    invoke: async request => ({ reply: "Done.", workflow: evidence(request.turn === 1 ? [both] : [{ seq: 2, turn: 2, type: "state", values: { verified: true, cancelled: true } }]) }) });
  assert.equal(report.conversations[0].workflow?.findings[0].status, "inconclusive");
  assert.notEqual(report.status, "pass");
});
