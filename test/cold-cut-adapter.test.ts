// @ts-nocheck
import { readFileSync } from 'node:fs';
import { test, expect } from 'vitest';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { coldCutStream,COLD_CUT_REASON } from '../src/cold-cut';
import { harness } from './budget-fixture';

test.each(['normal','warm','rewrite','mutable','early-error','response-error','combined','late-rewrite','no-response'])('adapter: %s', async mode=>{
 const h=await harness({at:'tool',host:100,systemTokens:800,fresh:2000,keepRecent:2000,complete:80000,persist:true,
  limits:{contextWindow:131072,maxTokens:16384},reserveTokens:16384,cutAtDefault:true,modelApi:'openai-completions',
  lean:{kept:3000,growth:0,replies:9,cached:true},compaction:{requestReserve:undefined,cacheSensitiveModels:['openai-codex/gpt-6.1-sol']}});
 try {
  const original=h.session.agent.streamFunction;
  const trace:string[]=[], wire:any[]=[];
  let count=0;
  const marker='PRESERVE_THIS_CONSTRAINT';
  const native=(m,c,o)=>{
   const num=++count;
   if(num===1){
    void o?.onProviderStreamEvent?.({timings:{prompt_n:1,cache_n:1}},m);
    return original(m,c,o);
   }
   const ret=streamSimple({...m,baseUrl:'https://local.invalid/v1'},c,{...o,apiKey:'stub',maxRetries:0,
    fetch:async(_url,req)=>{
     const body=JSON.parse(req.body);
     trace.push('send'+num);
     wire.push({num,marked:JSON.stringify(body).includes(marker),progress:!!body.return_progress});
     if(num===3&&mode==='no-response')throw Error('stub transport failed before headers');
     const events:any[]=[];
     if(body.return_progress)events.push({prompt_progress:{total:80000,cache:mode==='warm'?80000:0},choices:mode==='combined'?[{index:0,delta:{content:'first text'},finish_reason:null}]:[]});
     events.push({choices:[{index:0,delta:{role:'assistant',content:'finished'},finish_reason:'stop'}],usage:{prompt_tokens:num===2?80000:5000,completion_tokens:2,total_tokens:num===2?80002:5002}});
     return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
   trace.push('returned'+num);
   return ret;
  };
  const wrap=coldCutStream(native,h.compactionHandle().coldArm,h.compactionHandle().coldMark);
  h.session.agent.streamFunction=(m,c,o)=>wrap(m,c,{...o,
    onPayload:async(p,model)=>{
      const n=count;
      trace.push('payload'+n);
      await Promise.resolve();
      const body=(await o?.onPayload?.(p,model))??p;
      if(n===3 && mode==='early-error')throw Error('replacement preparation failed');
      if((n===2 && (mode==='rewrite'||mode==='mutable'))||(n===3&&mode==='late-rewrite')){
       const q=mode==='mutable'?body:structuredClone(body);
       q.messages.unshift({role:'system',content:marker});
       return q;
      }
      return body;
    },
    onResponse:async(r,model)=>{trace.push('response'+count);if(count===3 && mode==='response-error')throw Error('after response');return o?.onResponse?.(r,model);}
  });
  const result=await h.run();
  const cold=e=>e.type==='compaction' && e.details?.diagnosticReceipt?.reason===COLD_CUT_REASON;
  const saved=readFileSync(h.manager.getSessionFile()!,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(cold).length;
  const branch=h.manager.getBranch().filter(cold).length;
  console.warn(JSON.stringify({mode,trace,wire,branch,saved,stop:result.last?.stopReason,err:result.last?.errorMessage?.slice(-95),faults:result.faults.length}));
  const success=mode==='normal'||mode==='response-error';
  expect(wire.length).toBe(success||mode==='no-response'?2:1);
  expect([branch,saved]).toEqual(success?[1,1]:[0,0]);
  if(mode==='rewrite'||mode==='mutable') expect(wire.at(-1).marked).toBe(true);
  expect(result.last?.stopReason).toBe(mode.endsWith('error')||mode==='late-rewrite'||mode==='no-response'?'error':'stop');
 } finally {await h.cleanup();}
});
