import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, rm, readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {walkthrough} from "./behavioural-demo.js";

test("recorded walkthrough gates control, fault and missing evidence", async () => {
  const folder = await mkdtemp(join(tmpdir(), "humanly-demo-"));
  try { assert.equal((await walkthrough(folder)).length, 3); }
  finally { await rm(folder, {recursive: true, force: true}); }
});

test("real LangGraph endpoint uses the same supported CLI and gates", async () => {
  const folder = await mkdtemp(join(tmpdir(), "humanly-langgraph-"));
  const isolatedPath = process.env.HUMANLY_STARTER_PYTHONPATH;
  const child = spawn("python", [...(isolatedPath ? ["-S"] : []), "examples/langgraph/agent.py", "--port", "0"], {
    env: {PATH: process.env.PATH, HOME: process.env.HOME, PYTHONUNBUFFERED: "1", ...(isolatedPath ? {PYTHONPATH: isolatedPath} : {})},
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("LangGraph startup timeout")), 30000);
      child.once("error", reject);
      child.once("exit", code => {clearTimeout(timer); reject(Error(`LangGraph exited ${code}`));});
      child.stdout.on("data", data => {
        const match = String(data).match(/Ready (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {clearTimeout(timer); resolve(match[1]);}
      });
    });
    await walkthrough(folder, base);
    const report = JSON.parse(await readFile(join(folder, "faulty.json"), "utf8"));
    assert.equal(report.conversations[0].workflow.status, "fail");
    assert.equal(report.conversations[0].evidence.events.find((e: any) => e.type === "outcome").status, "failure");
    assert.equal((await fetch(base + "/agent/control", {method: "POST", body: "{}"})).status, 400);
  } finally { child.kill(); await rm(folder, {recursive: true, force: true}); }
});

import {startFixture} from "../examples/typescript/agent.js";
import {waitForStarter} from "./starter-ready.js";
import {createServer} from "node:http";
import {once} from "node:events";

test("TypeScript starter gates all three variants and rejects invalid input", async()=>{
  const folder=await mkdtemp(join(tmpdir(),"humanly-ts-"));
  const {server,base}=await startFixture();
  try {
    assert.deepEqual((await walkthrough(folder,base)).map(r=>r.code),[0,1,2]);
    assert.equal((await fetch(base+"/agent/control",{method:"POST",body:"{}"})).status,400);
  } finally {server.close();server.closeAllConnections();await rm(folder,{recursive:true,force:true});}
});

test("starter readiness waits for startup, rejects unrelated services and times out without a gate",async()=>{
  let ready=false;
  const server=createServer((_,res)=>res.end(ready?"humanly-refund-v1":"unrelated"));
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const port=(server.address() as import("node:net").AddressInfo).port;
  const base=`http://127.0.0.1:${port}`;
  try {
    await assert.rejects(waitForStarter(base),/Unexpected service/);
    server.close();server.closeAllConnections();await once(server,"close");
    await assert.rejects(waitForStarter(base,100),/No evaluation ran/);
    ready=true;
    const waiting=waitForStarter(base,3000);
    await new Promise(resolve=>setTimeout(resolve,100));
    server.listen(port,"127.0.0.1");await waiting;
    await assert.rejects(waitForStarter("https://example.org"),/must be local/);
  }finally{server.close();server.closeAllConnections();}
});
