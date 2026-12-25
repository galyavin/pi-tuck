// @ts-nocheck
import {test, expect, vi} from 'vitest';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {coldCutStream} from '../src/cold-cut';
import {installRunPolicy} from '../src/run-policy';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test.each([true,false])('old stream delays closure; user cancels=%s', async cancel=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
 const ctl=new AbortController(),m={api:'openai-completions',provider:'local',id:'test'} as any;
 let calls=0,selected=false,stop=false,finished=false;
 const first=createAssistantMessageEventStream();
 try {
  const stream=coldCutStream((model,ctx,opt)=>{
    if(++calls===1){
      opt.signal.addEventListener('abort',()=>stop=true);
      void (async()=>{await opt.onPayload({stream:true},model);await opt.onResponse({status:200},model);await opt.onProviderStreamEvent({prompt_progress:{total:80000,cache:0}},model);})();
      return first;
    }
    const second=createAssistantMessageEventStream();
    second.push({type:'done',reason:'stop',message:{role:'assistant',stopReason:'stop',content:[]} as any});
    second.end();return second;
  },()=>({saved:true,report:()=>{},decide:()=>{selected=true;return {messages:[]}}}));
  const out=stream(m,{messages:[]},{signal:ctl.signal});
  const final=out.result().then(msg=>{finished=true;return msg.stopReason});
  await vi.advanceTimersByTimeAsync(5);
  expect(selected&&stop).toBe(true);
  if(cancel)ctl.abort();
  await vi.advanceTimersByTimeAsync(60000);
  const settled=finished, timers=vi.getTimerCount();
  first.push({type:'error',reason:'aborted',error:{role:'assistant',stopReason:'aborted',content:[]} as any});first.end();
  await vi.advanceTimersByTimeAsync(1);
  const reason=await final;
  console.warn({cancel,settledAt60s:settled,timers,calls,reason});
  expect(settled).toBe(true);expect(calls).toBe(1);expect(reason).toBe(cancel?'aborted':'error');
 }finally{first.end();vi.useRealTimers()}
});
test('same instance switches sessions before child notification',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'job-switch-'));
 vi.stubEnv("TMPDIR",dir);vi.stubEnv('PI_RUN_POLICY','0');vi.stubEnv("PI_SOFTJOB_DEADLINE_S","0.03");
 const hooks={},notices=[];let tool,owner='A';
 try{
  installRunPolicy({on:(name,fn)=>hooks[name]=fn,registerTool:t=>tool=t,sendMessage:m=>notices.push({owner,signal:m.details.signal})} as any);
  hooks.session_start({},{mode:'rpc'});
  const r=await tool.execute("A",{command:'sleep 0.40'},undefined,undefined,undefined);
  expect(r.content[0].text).toContain('Still running');
  hooks.session_shutdown({reason:'switch'});owner='B';hooks.session_start({},{mode:'rpc'});
  await new Promise(r=>setTimeout(r,800));
  console.warn({notices});expect(notices).toEqual([]);
 }finally{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true})}
});
