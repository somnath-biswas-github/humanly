import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {conversationExample} from "./conversation.js";
const exec=promisify(execFile);
test("CLI live synthetic run, replay and script export use local fixtures only",async()=>{
  const folder=await mkdtemp(join(tmpdir(),"humanly-conversation-"));
   let agentCalls=0,simulations=0;let rejectJudge=false,invalidEvidence=false,earlyStop=false;
  const server=createServer(async(req,res)=>{
    let raw="";for await(const chunk of req)raw+=chunk;
    const input=JSON.parse(raw);
    res.setHeader("content-type","application/json");
    if(req.url==="/agent"){
      agentCalls++;assert.equal("criteria" in input,false);
      res.end(JSON.stringify({reply:"Contact support."}));return;
    }
    const content=JSON.parse(input.messages[1].content);
    let output;
    if(content.purpose==="simulate"){
      simulations++;assert.equal("criteria" in content,false);
       const done=earlyStop||(!content.exactTurns&&content.messages.length>0);
       output={done,message:done?"":"Can I return this?"};
     }else if(content.purpose==="quality"){
       assert.equal("criteria" in content,false);
       const s={applicable:true,score:4,reason:"Local fixture reason."};
       output={scores:{helpfulness:s,correction_recovery:{applicable:false,score:0,reason:"No correction happened."},coherence:s,tone:s}};
     }else {
       assert.equal(content.evidenceSources[1].role,"assistant");
       assert.equal(content.evidenceSources[1].spans[0].quote,"Contact support.");
       output={assessments:content.criteria.map((c:any)=>({id:c.id,score:rejectJudge?0:100,explanation:"Local fixture.",
         evidenceRefs:[{messageIndex:invalidEvidence?1:2,spanIndex:1}]}))};
     }
    res.end(JSON.stringify({choices:[{finish_reason:"stop",message:{content:JSON.stringify(output)}}],
      usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}}));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const base=`http://127.0.0.1:${(server.address() as any).port}`;
  const cli=fileURLToPath(new URL("./conversation-cli.ts",import.meta.url));
  const tsx=createRequire(import.meta.url).resolve("tsx/cli");
  const env={PATH:process.env.PATH,NODE_ENV:"test",DOTENV_CONFIG_PATH:join(folder,"absent.env"),
    CONVERSATION_MODEL_BASE_URL:base,CONVERSATION_MODEL_ALLOW_PRIVATE:"true",HUMANLY_ALLOW_PRIVATE_CONNECTORS:"true"};
  const run=(args:string[])=>exec(process.execPath,[tsx,cli,...args],{cwd:folder,env,timeout:15000});
  try{
    const definition=join(folder,"definition.json"),report=join(folder,"report.json"),replay=join(folder,"replay.json"),script=join(folder,"script.json");
    await writeFile(definition,JSON.stringify(conversationExample()));
    await run(["run",definition,base+"/agent",report]);
    assert.equal(JSON.parse(await readFile(report,"utf8")).status,"pass");
    assert.equal(agentCalls,1);assert.equal(simulations,2);
    await run(["replay",report,replay]);
    assert.equal(agentCalls,1);assert.equal(simulations,2);
    await assert.rejects(run(["export-script",report,script]),(e:any)=>e.code===2 && /temporarily unavailable/.test(e.stderr));
    await assert.rejects(readFile(script,"utf8"));
    await writeFile(script,JSON.stringify({...conversationExample(),mode:"scripted",turns:[{message:"Hello"}]}));
    await assert.rejects(run(["run",script,base+"/agent",report]),(e:any)=>e.code===2);
    assert.equal(agentCalls,1);
    rejectJudge=true;
    await assert.rejects(run(["run",definition,base+"/agent",report]),(e:any)=>e.code===1);
    assert.equal(JSON.parse(await readFile(report,"utf8")).status,"fail");
     rejectJudge=false;invalidEvidence=true;
     await assert.rejects(run(["run",definition,base+"/agent",report]),(e:any)=>
       e.code===2 && /wrong_speaker/.test(e.stdout) && !/Contact support/.test(e.stdout));
     assert.match((await run(["inspect",report])).stdout,/wrong_speaker/);
     assert.equal(JSON.parse(await readFile(report,"utf8")).qualityGate.passed,false);
     invalidEvidence=false;
     const exact=conversationExample();exact.config.exactTurns=2;
     await writeFile(definition,JSON.stringify(exact));
     const before=agentCalls;
     const exactOutput=await run(["run",definition,base+"/agent",report]);
     assert.equal(agentCalls-before,2);assert.match(exactOutput.stdout,/"actualTurns": 2/);
     // Two simulations, one judge call and one informational quality-score call.
     const exactReport=JSON.parse(await readFile(report,"utf8"));
     assert.equal(exactReport.modelCalls,4);assert.equal(exactReport.status,"pass");
     assert.equal(exactReport.conversations[0].qualityScores.status,"scored");
     assert.match(exactOutput.stdout,/"qualityScoresInformational"/);assert.match(exactOutput.stdout,/Helpfulness: 4\/5/);
     assert.match(exactOutput.stdout,/Recovery after correction: not applicable/);
     earlyStop=true;
     await assert.rejects(run(["run",definition,base+"/agent",report]),(e:any)=>e.code===2 && /early_completion/.test(e.stdout));
     assert.equal(agentCalls-before,2);
    await writeFile(definition,"{}");
    await assert.rejects(run(["run",definition,base+"/agent",report]),(e:any)=>e.code===2);
  }finally{server.close();await rm(folder,{recursive:true,force:true});}
});
