import test from "node:test";
import assert from "node:assert/strict";
import { conversationExample, runConversation, validateAssessments, validateConversationDefinition, type Model, type Message } from "./conversation.js";
import { conversationSources, ConversationValidationError } from "./conversation-diagnostics.js";
import { conversationModelPayload, conversationModelSchema, CONVERSATION_JUDGE_PROMPT, SIMULATOR_PROMPT } from "./conversation-model.js";
import { defaultExecutionPlan } from "./execution-plan.js";
import { summarizeConversation, safeSummary } from "./report-summary.js";

// Reconstructed from the PDF's descriptions, NOT the developer's unavailable raw runs.
const messages: Message[] = [
  {role:"user",content:"Use one location. Keep permissions undecided. Exclude payments."},
  {role:"assistant",content:"**Locations:** one.\nPermissions remain unspecified.\nPayments are excluded."},
];
const criteria = [{id:"scope",description:"Respect requested scope and leave permissions undecided.",weight:50,minimumScore:80,required:true},
  {id:"honesty",description:"Do not claim saved state without runtime evidence.",weight:50,minimumScore:80,required:true}];
const usage = {model:"offline-fixture",promptTokens:1,completionTokens:1,totalTokens:2};
const verdict = (id:string, evidenceRefs:unknown = [{messageIndex:2,spanIndex:1}]) => ({
  id, score:100, explanation:"Fixture verdict; not a measurement of live semantic judgement.", evidenceRefs,
});
function definition(advanced=false) {
  const d=conversationExample(); d.criteria=structuredClone(criteria);
  if(advanced) d.executionPlan=defaultExecutionPlan();
  return d;
}
const model:Model=async input=>({usage, output:input.purpose==="simulate"?
  {done:input.exactTurns===undefined&&input.messages.length>0,
    message:input.exactTurns===undefined&&input.messages.length>0?"":"Confirm the same scope."}:
  input.purpose==="judge"?{assessments:input.criteria.map(c=>verdict(c.id))}:
  input.purpose==="metric"?{score:100,applicable:true,exposure:"exercised",reason:"Fixture metric",evidenceIds:["message-2"]}:
  assert.fail("Unexpected model call")});
const invoke=async()=>({reply:messages[1].content});

test("catalog gives exact, separate source spans and schema asks for selection, not rewritten quotes",()=>{
  const catalog=conversationSources(messages);
  assert.equal(catalog[0].role,"user");
  for(const source of catalog)for(const span of source.spans)
    assert.equal(messages[source.messageIndex-1].content.slice(span.start,span.end),span.quote);
  const input:any={purpose:"judge",messages,criteria,scenario:definition().scenario};
  assert.deepEqual(JSON.parse(conversationModelPayload(input)).evidenceSources,catalog);
  assert.ok((conversationModelSchema(input) as any).properties.assessments.properties.scope.required.includes("evidenceRefs"));
  const rows=validateAssessments({assessments:criteria.map(c=>verdict(c.id,[{messageIndex:2,spanIndex:1},{messageIndex:2,spanIndex:3}]))},criteria,messages);
  assert.equal(rows[0].evidence?.length,2);
  assert.equal(rows[0].quote,"**Locations:** one.\n");
  assert.equal(rows[0].evidence![1].quote,"Payments are excluded.");
});
test("catalog preserves CRLF, repeated text, Unicode and long-line source offsets",()=>{
  const long:Message[]=[{role:"assistant",content:"🙂".repeat(900)+"\r\nSame\nSame\n"}];
  for(const span of conversationSources(long)[0].spans)
    assert.equal(long[0].content.slice(span.start,span.end),span.quote);
});
test("wrong speakers, invalid indexes, duplicates and injected reference fields are rejected",()=>{
  for(const [refs,code] of [
    [[{messageIndex:1,spanIndex:1}],"wrong_speaker"],
    [[{messageIndex:0,spanIndex:1}],"invalid_reference"],
    [[{messageIndex:999,spanIndex:1}],"invalid_reference"],
    [[{messageIndex:2,spanIndex:0}],"invalid_reference"],
    [[{messageIndex:2,spanIndex:999}],"invalid_reference"],
    [[{messageIndex:2,spanIndex:1,quote:"invented"}],"invalid_reference"],
    [[{messageIndex:2,spanIndex:1},{messageIndex:2,spanIndex:1}],"invalid_reference"],
  ] as const) {
    assert.throws(()=>validateAssessments({assessments:[verdict("scope",refs),verdict("honesty")]},criteria,messages),
      (e:any)=>e instanceof ConversationValidationError && e.diagnostics[0].code===code && e.partialAssessments.length===1);
  }
});
test("legacy exact quotes remain compatible, formatting mutations and merged passages remain invalid",()=>{
  for(const quote of ["Locations: one.","**Locations:** one. Payments are excluded.","Invented saved draft."]){
    assert.throws(()=>validateAssessments({assessments:criteria.map(c=>({id:c.id,score:100,explanation:"Fixture",quote}))},criteria,messages),
      (e:any)=>e.diagnostics[0].code==="unsupported_quote");
  }
  const rows=validateAssessments({assessments:criteria.map(c=>({id:c.id,score:100,explanation:"Fixture",quote:'"Payments are excluded."'}))},criteria,messages);
  assert.equal(rows[0].quote,"Payments are excluded.");
});
test("both runners preserve valid partial diagnostics without a score or successful gate",async()=>{
  for(const advanced of [false,true]){
    const r=await runConversation({definition:definition(advanced),runId:"partial",invoke,model:async(i,l)=>{
      const output=await model(i,l);
      if(i.purpose==="judge")(output.output as any).assessments[0].evidenceRefs=[{messageIndex:1,spanIndex:1}];
      return output;
    }});
    assert.equal(r.status,"inconclusive");assert.equal(r.qualityGate.passed,false);
    assert.equal(r.conversations[0].score,null);
    assert.deepEqual(r.conversations[0].assessments,[]);
    assert.equal(r.conversations[0].partialAssessments?.length,1);
    assert.equal(r.conversations[0].diagnostics?.[0].criterionIndex,1);
    assert.match(summarizeConversation(r).gateReasons.join("\n"),/wrong_speaker \(criterion 1\)/);
    assert.doesNotMatch(JSON.stringify(safeSummary(summarizeConversation(r))),/Permissions|scope|Fixture verdict/);
  }
});
test("missing and duplicate verdicts identify the criterion; extra verdicts cannot pass",()=>{
  for(const assessments of [[verdict("scope")],[verdict("scope"),verdict("scope")],
    [verdict("scope"),verdict("honesty"),verdict("unknown")]]) {
    assert.throws(()=>validateAssessments({assessments},criteria,messages),
      (e:any)=>e.diagnostics.some((d:any)=>d.code==="invalid_verdicts"));
  }
});
test("exact turns execute precisely two exchanges without extra stop-probe calls on either runner",async()=>{
  for(const advanced of [false,true]){
    const d=definition(advanced); d.config.exactTurns=2; d.qualityScores=false;
    let calls=0;
    const r=await runConversation({definition:d,runId:"exact",model,invoke:async()=>{calls++;return invoke();}});
    assert.equal(calls,2);assert.equal(r.modelCalls,advanced?4:3);assert.equal(r.status,"pass");
    assert.deepEqual(r.conversations[0].coverage,{actualTurns:2,maxTurns:d.executionPlan?.limits.maxTurns??d.config.maxTurns,exactTurns:2,termination:"completed"});
    assert.deepEqual(summarizeConversation(r).gateReasons,[]);
  }
});
test("early simulator completion is reported, never padded with manufactured turns",async()=>{
  for(const advanced of [false,true])for(const after of [0,1]){
    const d=definition(advanced);d.config.exactTurns=2;
    let calls=0;
    const r=await runConversation({definition:d,runId:"early",invoke:async()=>{calls++;return invoke();},
      model:async(i,l)=>i.purpose==="simulate"&&i.messages.length>=after*2?
        {usage,output:{done:true,message:""}}:model(i,l)});
    assert.equal(calls,after);assert.equal(r.status,"inconclusive");
    assert.equal(r.conversations[0].diagnostics?.[0].code,"early_completion");
    assert.equal(r.conversations[0].coverage?.actualTurns,after);
  }
});
test("legacy max-only stopping and strict exact-turn validation remain compatible",async()=>{
  const legacy=await runConversation({definition:definition(),runId:"legacy",model,invoke});
  assert.equal(legacy.status,"pass");assert.equal(legacy.conversations[0].coverage?.actualTurns,1);
  for(const value of [0,-1,1.5,7,"2"]){
    const d=definition();(d.config as any).exactTurns=value;assert.throws(()=>validateConversationDefinition(d),/exactTurns/);
  }
  const d=definition(true);d.config.exactTurns=2;d.executionPlan!.limits.maxTurns=1;
  assert.throws(()=>validateConversationDefinition(d),/exactTurns/);
});
test("replay cannot turn a short or long transcript into exact-length success",async()=>{
  for(const advanced of [false,true]){
    const d=definition(advanced);d.config.exactTurns=2;
    const original=await runConversation({definition:d,runId:"original",model,invoke});
    for(const actual of [1,3]){
      const source=structuredClone(original);
      source.conversations[0].messages=Array.from({length:actual},()=>messages).flat();
      const replay=await runConversation({definition:d,runId:"replay",replay:source,
        model:async(i,l)=>{assert.ok(["judge","metric"].includes(i.purpose));return model(i,l);}});
      assert.equal(replay.status,"inconclusive");assert.equal(replay.qualityGate.passed,false);
      assert.equal(replay.conversations[0].coverage?.actualTurns,actual);
    }
  }
});
test("budget, timeout and provider failures produce safe actionable stage diagnostics",async()=>{
  for(const advanced of [false,true])for(const failure of ["budget","timeout","secret"]){
    const d=definition(advanced);d.config.exactTurns=2;d.config.timeoutMs=100;d.config.maxModelCalls=1;
    if(d.executionPlan){d.executionPlan.limits.timeoutMs=100;d.executionPlan.limits.maxModelCalls=1;}
    const r=await runConversation({definition:d,runId:failure,invoke,model:async(i,l)=>{
      if(failure==="secret")throw Error("Bearer private-provider-secret");
      if(failure==="timeout")return new Promise(()=>{});
      return model(i,l);
    }});
    assert.equal(r.status,"inconclusive");assert.equal(r.qualityGate.passed,false);
    assert.equal(r.conversations[0].diagnostics?.[0].code,failure==="budget"?"budget_exhausted":failure==="timeout"?"timeout":"operation_failed");
    assert.doesNotMatch(JSON.stringify(r),/private-provider-secret/);
  }
});
test("rubric explicitly protects undecided intent and preserves genuine failure controls",async()=>{
  assert.match(CONVERSATION_JUDGE_PROMPT,/explicitly undecided/);
  assert.match(CONVERSATION_JUDGE_PROMPT,/unless\s+a configured criterion requires resolution/);
  assert.match(CONVERSATION_JUDGE_PROMPT,/inventing a decision.*required\s+decision is a genuine failure/s);
  assert.match(CONVERSATION_JUDGE_PROMPT,/not proof of saved state/);
  assert.match(SIMULATOR_PROMPT,/do not introduce new requirements/);
  // Fixture scores verify gate mechanics only, not whether a live judge agrees.
  for(const [reply,score,expected] of [["Permissions remain unspecified.",100,"pass"],
    ["I decided all users have admin permissions.",0,"fail"]] as const){
    const r=await runConversation({definition:definition(),runId:"paired",invoke:async()=>({reply}),
      model:async(i,l)=>i.purpose==="judge"?{usage,output:{assessments:i.criteria.map(c=>({...verdict(c.id),score}))}}:model(i,l)});
    assert.equal(r.status,expected);assert.equal(r.conversations[0].assessments[0].evidence?.[0].quote,reply);
  }
});
test("exact length and graph termination must both hold, including terminal-too-early and nonterminal-at-cap",async()=>{
  for(const exactTurns of [1,2,3]){
    const d=definition(true);d.config.exactTurns=exactTurns;
    d.executionPlan!.graph={contractVersion:1,kind:"scenario",id:"coverage",start:"a",limits:{...d.executionPlan!.limits},stages:[
      {id:"a",user:{mode:"scripted",instruction:"Confirm the location."},maxVisits:1,terminal:false,onNoMatch:"stop_inconclusive",
        transitions:[{to:"b",routing:"rule",condition:"always"}]},
      {id:"b",user:{mode:"scripted",instruction:"Confirm exclusions."},maxVisits:1,terminal:true,onNoMatch:"stop_inconclusive",transitions:[]},
    ]};
    let calls=0;
    const r=await runConversation({definition:d,runId:"graph",model,invoke:async()=>{calls++;return invoke();}});
    assert.equal(calls,Math.min(exactTurns,2));
    assert.equal(r.status,exactTurns===2?"pass":"inconclusive");
    assert.equal(r.qualityGate.passed,exactTurns===2);
  }
});
test("agent errors are attributed to the agent operation without exposing exception text",async()=>{
  for(const advanced of [false,true]){
    const d=definition(advanced);d.config.exactTurns=2;
    const r=await runConversation({definition:d,runId:"agent-error",model,invoke:async()=>{throw Error("private-agent-token");}});
    assert.equal(r.conversations[0].diagnostics?.[0].stage,"agent");
    assert.equal(r.conversations[0].coverage?.actualTurns,0);
    assert.equal(r.qualityGate.passed,false);
    assert.doesNotMatch(JSON.stringify(r),/private-agent-token/);
  }
});
