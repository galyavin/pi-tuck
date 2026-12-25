// @ts-nocheck
import { readFileSync } from "node:fs";
import { test, expect } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { coldCutStream, COLD_CUT_REASON } from "../src/cold-cut";
import { harness } from "./budget-fixture";
test.each([false,true])("cold replacement with observer failure %s",async inject=>{
 let measuring=false, thrown=0;
 const h=await harness({at:'tool',host:100,systemTokens:800,fresh:2000,keepRecent:2000,complete:80000,persist:true,
  limits:{contextWindow:131072,maxTokens:16384},reserveTokens:16384,cutAtDefault:true,modelApi:'openai-completions',
  lean:{kept:3000,growth:0,replies:9,cached:true},compaction:{observeBudget:()=>{if(measuring && inject){thrown++;throw Error('scripted observation failure')}} ,requestReserve:undefined,cacheSensitiveModels:['openai-codex/gpt-6.1-sol']}});
 try {
  const original=h.session.agent.streamFunction;
  const attempts=[];
  const native=(m,c,o)=>{
   const num=attempts.length+1;
   attempts.push({num,messages:c.messages.length});
   const output=createAssistantMessageEventStream();
   void (async()=>{
    if(num===1) await o?.onProviderStreamEvent?.({timings:{prompt_n:1,cache_n:1}},m);
    if(num===2){
     const payload=await o?.onPayload?.({stream:true},m);
     if(payload?.return_progress) {
      await o.onResponse?.({status:200} as any,m);
      measuring=true;
      try { await o.onProviderStreamEvent({prompt_progress:{total:80000,cache:0}},m); }
      finally { measuring=false; }
     }
     if(o.signal?.aborted){
      output.push({type:'error',reason:'aborted',error:{role:'assistant',stopReason:'aborted',content:[]}});
      output.end();return;
     }
    }
    if(num===3){
     await o?.onPayload?.({stream:true},m);
     await o.onResponse?.({status:200} as any,m);
    }
    for await(const e of await original(m,c,o)) output.push(e);
    output.end();
   })().catch(e=>{console.error(e);output.end()});
   return output;
  };
  h.session.agent.streamFunction=coldCutStream(native,h.compactionHandle().coldArm,h.compactionHandle().coldMark);
  const r=await h.run();
  const cold = e=>e.type==='compaction' && e.details?.diagnosticReceipt?.reason===COLD_CUT_REASON;
  const persisted=readFileSync(h.manager.getSessionFile()!,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(cold).length;
  const branch=h.manager.getBranch().filter(cold).length;
  console.warn({inject,thrown,attempts,branch,persisted,faults:r.faults.map(String)});
  expect(thrown).toBe(Number(inject));
  expect(attempts.length).toBe(inject?2:3);
  expect({branch,persisted}).toEqual({branch:Number(!inject),persisted:Number(!inject)});
 } finally {await h.cleanup();}
});
