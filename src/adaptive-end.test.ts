import test from "node:test";
import assert from "node:assert/strict";
import { conversationExample, runConversation, type AgentRequest, type Model } from "./conversation.js";
import { evaluateWorkflow, type Event } from "./workflow.js";
import { workflowExample } from "./workflow-examples.js";
import { conversationPreflight } from "./conversation-preflight.js";

// Deterministic fixtures only: no paid provider is called.
const usage = { model: "fixture", promptTokens: 1, completionTokens: 1, totalTokens: 2 };
/** Synthetic user that stops after `stopAfter` answered turns; the agent is never told which turn that is. */
const simulator = (stopAfter: number): Model => async input => ({ usage, output: input.purpose === "simulate"
  ? (input.messages.length / 2 >= stopAfter ? { done: true, message: "" } : { done: false, message: `Step ${input.messages.length / 2 + 1}` })
  : { assessments: input.purpose === "judge" ? input.criteria.map(c => ({ id: c.id, score: 100, explanation: "Fixture.", quote: "Working on it." })) : [] } });
const L5 = { maxSteps: 30, maxTurnsWithoutProgress: 2, allowedWaitReasons: [], completion: { done: true }, progressFields: ["step", "done"] };
const definition = () => { const d = conversationExample(); d.workflowChecks = { L5 }; return d; };
type Agent = (request: AgentRequest) => Array<Omit<Event, "seq" | "turn">>;
function agent(events: Agent, requests: AgentRequest[] = []) {
  let seq = 0;
  return async (request: AgentRequest) => {
    requests.push(request);
    return { reply: "Working on it.", workflow: { version: 1 as const, source: "runtime" as const, complete: true,
      events: events(request).map(e => ({ ...e, seq: ++seq, turn: request.turn })) as Event[] } };
  };
}
// Task is done from turn 1 and the agent reports completion after every reply.
const completesEveryReply: Agent = r => [{ type: "progress", values: { step: 1, done: true } }, { type: "end", status: "completed" }];

test("adaptive: end:completed after every reply passes when the final state matches", async () => {
  const requests: AgentRequest[] = [];
  const report = await runConversation({ definition: definition(), runId: "every", model: simulator(3), invoke: agent(completesEveryReply, requests) });
  assert.equal(report.conversations[0].workflow?.status, "pass", JSON.stringify(report.conversations[0].workflow));
  assert.equal(report.status, "pass");
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => r.maxTurns === 6 && r.mayEndEarlier === true));
});

test("adaptive: a completion contradicted by later evidence is still caught", async () => {
  // Reported completed on turn 1, then shows the task was not done.
  const notDoneLater: Agent = r => r.turn === 1 ? completesEveryReply(r)
    : [{ type: "progress", values: { step: r.turn, done: r.turn === 3 } }, { type: "end", status: "completed" }];
  const later = await runConversation({ definition: definition(), runId: "later-state", model: simulator(3), invoke: agent(notDoneLater) });
  assert.equal(later.conversations[0].workflow?.status, "fail");
  assert.match(later.conversations[0].workflow!.findings[0].explanation, /contradicted by later evidence/);
  // Reported completed while its own state was not done, then fixed it later.
  const early: Agent = r => [{ type: "progress", values: { step: r.turn, done: r.turn === 3 } }, { type: "end", status: "completed" }];
  assert.equal((await runConversation({ definition: definition(), runId: "early", model: simulator(3), invoke: agent(early) }))
    .conversations[0].workflow?.status, "fail");
  // Reported completed, then a later action never finished.
  const runningLater: Agent = r => r.turn === 2
    ? [{ type: "action", callId: "c1", operationId: "o1", binding: { action: "refund", target: "A", params: {} } },
      { type: "progress", values: { step: 1, done: true } }, { type: "end", status: "completed" }]
    : completesEveryReply(r);
  assert.equal((await runConversation({ definition: definition(), runId: "running", model: simulator(3), invoke: agent(runningLater) }))
    .conversations[0].workflow?.status, "fail");
  // Events after the final end still fail.
  const afterEnd: Agent = r => [...completesEveryReply(r), ...(r.turn === 2 ? [{ type: "progress" as const, values: { step: 1, done: true } }] : [])];
  assert.equal((await runConversation({ definition: definition(), runId: "after", model: simulator(2), invoke: agent(afterEnd) }))
    .conversations[0].workflow?.status, "fail");
});

test("adaptive: an action still in flight when completion was declared is caught", async () => {
  const action = { type: "action" as const, callId: "c1", operationId: "o1", binding: { action: "refund", target: "A", params: {} } };
  const done = { type: "progress" as const, values: { step: 1, done: true } };
  const end = { type: "end" as const, status: "completed" };
  const run = (turn1: Agent, turn2: Agent, id: string) => runConversation({ definition: definition(), runId: id, model: simulator(2),
    invoke: agent(r => r.turn === 1 ? turn1(r) : turn2(r)) }).then(x => x.conversations[0].workflow?.status);
  // Started on turn 1, completion declared, outcome never arrives.
  assert.equal(await run(() => [action, done, end], () => [done, end], "unresolved"), "fail");
  // Started on turn 1, completion declared, failure or timeout reported on turn 2.
  for (const status of ["failure", "timeout", "success"])
    assert.equal(await run(() => [action, done, end], () => [{ type: "outcome", callId: "c1", status }, done, end], status), "fail", status);
  // Control: work finishes before completion, including a failure recovered by a retry.
  assert.equal(await run(() => [action, { type: "outcome", callId: "c1", status: "success" }, done, end], () => [done, end], "finished"), "pass");
  assert.equal(await run(() => [action, { type: "outcome", callId: "c1", status: "failure" },
    { ...action, callId: "c2" }, { type: "outcome", callId: "c2", status: "success" }, done, end], () => [done, end], "recovered"), "pass");
});

test("scripted and archived workflow semantics are unchanged", () => {
  const x = workflowExample(); x.case.checks = { L5 };
  x.case.turns = [{ message: "one" }, { message: "two" }];
  x.evidence.events = [{ seq: 1, turn: 1, type: "progress", values: { step: 1, done: true } }, { seq: 2, turn: 1, type: "end", status: "completed" },
    { seq: 3, turn: 2, type: "progress", values: { step: 1, done: true } }, { seq: 4, turn: 2, type: "end", status: "completed" }];
  assert.equal(evaluateWorkflow(x.case, x.evidence).status, "fail");
  assert.match(evaluateWorkflow(x.case, x.evidence).findings[0].explanation, /resume is not supported/);
  assert.equal(evaluateWorkflow(x.case, x.evidence, { adaptive: true }).status, "pass");
});

test("tester's plannedTurns workaround is no longer needed", async () => {
  // Replays the workaround: the agent ends only on a turn count it was told out of band.
  const planned = (plannedTurns: number): Agent => r => [{ type: "progress", values: { step: r.turn, done: r.turn >= plannedTurns } },
    ...(r.turn === plannedTurns ? [{ type: "end" as const, status: "completed" }] : [])];
  assert.equal((await runConversation({ definition: definition(), runId: "match", model: simulator(3), invoke: agent(planned(3)) }))
    .conversations[0].workflow?.status, "pass");
  // When the synthetic user stops earlier than planned, the workaround has no end and cannot pass...
  assert.equal((await runConversation({ definition: definition(), runId: "short", model: simulator(2), invoke: agent(planned(3)) }))
    .conversations[0].workflow?.status, "inconclusive");
  // ...while ending every reply passes at any length, with no out-of-band parameter.
  for (const stop of [1, 2, 4]) assert.equal((await runConversation({ definition: definition(), runId: `any-${stop}`, model: simulator(stop),
    invoke: agent(completesEveryReply) })).conversations[0].workflow?.status, "pass");
});

test("exact-length requests say the conversation will not end earlier; pre-flight explains end", async () => {
  const d = definition(); d.config.exactTurns = 2;
  const requests: AgentRequest[] = [];
  await runConversation({ definition: d, runId: "exact", model: simulator(5), invoke: agent(completesEveryReply, requests) });
  assert.ok(requests.every(r => r.maxTurns === 2 && r.mayEndEarlier === false));
  const reply = { reply: "Working on it.", workflow: { version: 1, source: "runtime", complete: true,
    events: [{ seq: 1, turn: 1, type: "progress", values: { step: 1, done: true } }, { seq: 2, turn: 1, type: "end", status: "completed" }] } };
  const ok = conversationPreflight(definition(), reply);
  assert.ok(ok.ok, JSON.stringify(ok.checks));
  assert.match(ok.checks.find(c => c.check === "agent request")!.detail, /maxTurns=6 and mayEndEarlier=true/);
  const noEnd = conversationPreflight(definition(), { ...reply, workflow: { ...reply.workflow, events: [reply.workflow.events[0]] } });
  assert.equal(noEnd.checks.find(c => c.check === "workflow end")?.ok, false);
});
