// @ts-nocheck
import { test, expect, vi } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { coldCutStream } from "../src/cold-cut";
import { harness } from "./budget-fixture";
import { installRunPolicy } from "../src/run-policy";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression expectations for the two ownership defects. Run in isolation, as described in REVIEW.md.
test.each(["changed","unchanged","warm"])("later handler and cold resend %s",async mode=>{
 const h=await harness({at:'tool',host:100,systemTokens:800,fresh:2000,keepRecent:2000,complete:80000,persist:true,
  limits:{contextWindow:131072,maxTokens:16384},reserveTokens:16384,cutAtDefault:true,modelApi:'openai-completions',
  lean:{kept:3000,growth:0,replies:9,cached:true},compaction:{requestReserve:undefined,cacheSensitiveModels:['openai-codex/gpt-6.1-sol']}});
 try {
  const marker='STUB ADDITION AT SECOND REQUEST';
  let calls=0;
  h.observeExtension(pi=>pi.on('context_with_system',event=>{
    if(++calls!==2 || mode==='unchanged') return;
    const messages=structuredClone(event.messages);
    const m=messages.findLast((x,i)=>x.role==='user' && i<messages.length-1);
    if(!m) throw Error('fixture needs user message');
    if(typeof m.content==='string') m.content+=' '+marker;
    else m.content.push({type:'text',text:marker});
    return {messages};
  }));
  const original=h.session.agent.streamFunction;
  const attempts=[];
  const native=(m,c,o)=>{
   const num=attempts.length+1;
   attempts.push({num,marker:JSON.stringify(c).includes(marker)});
   const output=createAssistantMessageEventStream();
   void (async()=>{
    if(num===1) await o?.onProviderStreamEvent?.({timings:{prompt_n:1,cache_n:1}},m);
    if(num===2){
     const payload=await o?.onPayload?.({stream:true},m);
     if(payload?.return_progress) { await o.onResponse?.({status:200} as any,m); await o.onProviderStreamEvent({prompt_progress:{total:80000,cache:mode==='warm'?80000:0}},m); }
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
  console.warn({mode,attempts,cuts:r.cuts,faults:r.faults.map(String)});
  expect(attempts[1].marker).toBe(mode!=='unchanged');
  expect(r.faults).toHaveLength(0);
  if(mode==='unchanged') expect(r.cuts).toBe(1);
  if(mode!=='unchanged') {
   expect(attempts.at(-1).marker,'last request must retain the added instruction').toBe(true);
   expect(r.cuts).toBe(0);
  }
 } finally {await h.cleanup();}
});
test.each([false,true])("second host shutdown %s",async shutdown=>{
 const dir=mkdtempSync(join(tmpdir(),"softjob-advisor-"));
 vi.stubEnv("TMPDIR",dir); vi.stubEnv("PI_SOFTJOB_DEADLINE_S","0.05"); vi.stubEnv('PI_RUN_POLICY','0');
 const host=()=>{
  const hooks: any={},notices: any[]=[];let tool: any;
  installRunPolicy({on:(name,fn)=>{hooks[name]=fn},registerTool:t=>tool=t,sendMessage:m=>notices.push(m.details)} as any);
  hooks.session_start({},{mode:'rpc'});
  return {tool,notices,shutdown:()=>hooks.session_shutdown({reason:'quit'})};
 };
 try {
  const a=host(),b=host();
  const result=await a.tool!.execute("job-a",{command:'sleep 0.45 && printf "complete\n"'},undefined,undefined,undefined);
  expect(result.content[0].text).toContain("Still running");
  if(shutdown) b.shutdown();
  await vi.waitFor(()=>expect(a.notices.length).toBe(1),{timeout:3000,interval:50});
  console.warn({aNotices:a.notices.map(({code,signal})=>({code,signal})),bNotices:b.notices.length});
  expect(a.notices[0]).toMatchObject({code:0,signal:null});
  expect(b.notices).toHaveLength(0);
 } finally {vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});}
});
