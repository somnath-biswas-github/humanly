import "dotenv/config";
import {readFile,writeFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {conversationExample,exportConversationScript,runConversation} from "./conversation.js";
import {configuredConversationModel} from "./conversation-model.js";
import {postJsonToConnector} from "./connector-http.js";
import { createProvider } from "./conversation-provider.js";
import { summarizeConversation, compareSummaries, safeSummary } from "./report-summary.js";
import { generateCandidate, approveCandidate } from "./candidate-tests.js";
import { withLocalMetrics } from "./local-metrics.js";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { conversationalRagTemplates } from "./conversational-rag-templates.js";
import { compareRagReports } from "./rag-report-comparison.js";
import {assertScriptedTestsAvailable,assertConversationModeAvailable,SCRIPTED_TESTS_UNAVAILABLE} from "./feature-availability.js";
import { formatConversationDiagnostics } from "./conversation-diagnostics.js";
import { formatJudgeFlags } from "./judge-reliability.js";
import { rateLimitRetriesFromEnvironment } from "./provider-errors.js";
import { jsonModeFromEnvironment, jsonRepairRetriesFromEnvironment, type JsonMode } from "./json-mode.js";
import { conversationPreflight } from "./conversation-preflight.js";
import { formatLatency, withAgentTiming } from "./latency.js";
import { formatQualityScores } from "./quality-scores.js";

const CONVERSATION_USAGE = "Usage: conversation example | check definition.json [sample-reply.json] | run definition.json https://agent/chat [report.json] | replay report.json [replay.json] | export-script report.json [definition.json]";
class CliUsageError extends Error {}
/** Usage and configuration messages are static text and safe to print; other errors stay generic. */
function conversationCliErrorMessage(error: unknown): string {
  if (error instanceof CliUsageError || (error instanceof Error && error.message === SCRIPTED_TESTS_UNAVAILABLE)) return error.message;
  return "Conversation command failed. Check arguments, JSON, provider configuration and local file permissions. No successful gate was established.";
}

async function main(){
  const [command,path,target,output]=process.argv.slice(2);
  if(command==="rag-template"){
    const selected=conversationalRagTemplates.find(t=>t.id===path);
    if(!path){console.log(JSON.stringify(conversationalRagTemplates.map(({id,name,description})=>({id,name,description})),null,2));return;}
    if(!selected)throw new CliUsageError("Unknown RAG template. Run 'conversation rag-template' to list template IDs.");
    console.log(JSON.stringify(selected.definition,null,2));return;
  }
  if(command==="compare-rag"&&path&&target){
    console.log(JSON.stringify(compareRagReports(JSON.parse(await readFile(path,"utf8")),JSON.parse(await readFile(target,"utf8"))),null,2));return;
  }
  if(command==="export-script") assertScriptedTestsAvailable();
  if(command==="check"&&path){
    // Free pre-flight: no model or agent calls.
    const result=conversationPreflight(JSON.parse(await readFile(path,"utf8")),target?JSON.parse(await readFile(target,"utf8")):undefined);
    console.log(JSON.stringify(result,null,2));process.exitCode=result.ok?0:2;return;
  }
  if(command==="example"){console.log(JSON.stringify(conversationExample(),null,2));return;}
  if(command==="generate"&&path){
    console.log(JSON.stringify(generateCandidate(await readFile(path,"utf8")),null,2));return;
  }
  if(command==="approve"&&path){
    console.log(JSON.stringify(approveCandidate(JSON.parse(await readFile(path,"utf8"))),null,2));return;
  }
  if(command==="inspect"&&path){console.log(JSON.stringify(summarizeConversation(JSON.parse(await readFile(path,"utf8"))),null,2));return;}
  if(command==="diagnostic"&&path){console.log(JSON.stringify(safeSummary(summarizeConversation(JSON.parse(await readFile(path,"utf8")))),null,2));return;}
  if(command==="compare"&&path&&target){
    const comparison=compareSummaries(summarizeConversation(JSON.parse(await readFile(path,"utf8"))),summarizeConversation(JSON.parse(await readFile(target,"utf8"))));
    console.log(JSON.stringify(comparison,null,2));process.exitCode=comparison.comparable?0:2;return;
  }
  if(!path||!["run","replay","export-script"].includes(command)||command==="run"&&!target)
    throw new CliUsageError(CONVERSATION_USAGE);
  const input=JSON.parse(await readFile(path,"utf8"));
  if(command==="export-script"){
    await writeFile(target??"scripted-conversation.json",JSON.stringify(exportConversationScript(input),null,2));
    console.log("Scripted candidate exported. Review before using as a regression baseline.");return;
  }
  const definition=command==="replay"?input.definition:input;
  let rateLimitRetries:number,jsonRepairRetries:number,jsonMode:JsonMode;
  try{
    rateLimitRetries=rateLimitRetriesFromEnvironment();
    jsonRepairRetries=jsonRepairRetriesFromEnvironment();
    jsonMode=jsonModeFromEnvironment("CONVERSATION_MODEL_JSON_MODE");
  }catch(error){throw new CliUsageError((error as Error).message);}
  const anthropic=definition.executionPlan?.provider==="anthropic";
  assertConversationModeAvailable(definition);
  let model=anthropic
    ?createProvider({provider:"anthropic",apiKey:process.env.CONVERSATION_MODEL_API_KEY,model:process.env.CONVERSATION_MODEL})
    :configuredConversationModel();
  // An explicitly supplied local module is trusted operator code, not sandboxed.
  // Never load plugin paths from untrusted JSON configurations or an HTTP request.
  if(process.env.HUMANLY_LOCAL_METRICS){
    const plugin=await import(pathToFileURL(resolve(process.env.HUMANLY_LOCAL_METRICS)).href);
    if(!plugin.metrics||typeof plugin.metrics!=="object"||Object.values(plugin.metrics).some(x=>typeof x!=="function"))throw new Error("Invalid local metric module");
    model=withLocalMetrics(model,plugin.metrics);
  }
  const result=await runConversation({
    definition,runId:randomUUID(),model,rateLimitRetries,jsonRepairRetries,...(anthropic?{}:{jsonMode}),
    ...(command==="replay"?{replay:input}:{invoke:async(request)=>{
      const response=await postJsonToConnector({endpointUrl:target,
        body:JSON.stringify(request),headers:{"content-type":"application/json",
          ...(process.env.CONVERSATION_AGENT_TOKEN?{authorization:`Bearer ${process.env.CONVERSATION_AGENT_TOKEN}`}:{})},
        timeoutMs:input.config.timeoutMs,allowPrivate:process.env.HUMANLY_ALLOW_PRIVATE_CONNECTORS==="true"});
      if(!response.ok)throw new Error("Agent request failed");
      return withAgentTiming(JSON.parse(response.body),response.firstChunkMs);
    }}),
  });
  await writeFile((command==="replay"?target:output)??"conversation-report.json",JSON.stringify(result,null,2));
  console.log(JSON.stringify({runId:result.runId,status:result.status,overallScore:result.overallScore,modelCalls:result.modelCalls,
    ...(result.jsonMode?{jsonMode:result.jsonMode}:{}),
    ...(result.rateLimitRetries?{rateLimitRetries:result.rateLimitRetries}:{}),
    ...(result.jsonRepairRetries?{jsonRepairRetries:result.jsonRepairRetries}:{}),
    responseSpeed:formatLatency(result.latency),
    conversations:result.conversations.map((r,index)=>({conversation:index+1,status:r.status,coverage:r.coverage,
      ...(r.error?{error:r.error}:{}),
      diagnostics:formatConversationDiagnostics(r),
      ...(r.workflow?{workflowFindings:r.workflow.findings.map(f=>`${f.check} ${f.status}: ${f.explanation}${f.eventSeqs.length?` (events ${f.eventSeqs.join(", ")})`:""}`)}:{}),
      // Evaluator reliability, reported apart from agent failures and diagnostics.
      ...(r.judgeFlags?.length?{judgeReliabilityFlags:formatJudgeFlags(r.judgeFlags)}:{}),
      // Informational only; never part of status.
      ...(r.qualityScores?{qualityScoresInformational:formatQualityScores(r.qualityScores)}:{}),partialAssessmentCount:r.partialAssessments?.length??0}))},null,2));
  process.exitCode=result.status==="pass"?0:result.status==="fail"?1:2;
}
main().catch(error=>{console.error(conversationCliErrorMessage(error));process.exitCode=2;});
