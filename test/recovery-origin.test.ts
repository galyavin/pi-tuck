import { completionsFixture } from './model-fixture';
import {expect, test} from 'vitest';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {ACT_NOW, ACT_NOW_MAX_TOKENS} from '../src/compaction';
import {RECOVERY_TYPE, RECOVERY_HISTORY} from '../src/recovery';
import {tuck, tuckRecall} from '../src/tuck';
import {harness} from './budget-fixture';
import {call, cut, reply, say} from './fork-fixture';

test('automatic recovery expires after one reply and retains its source across reload, recall and copy', async () => {
 const wires: string[] = [];
 const h = await harness({at:'prompt', complete:0, persist:true, noHistory:true, noOpening:true, host:200, systemTokens:800,
  limits:{contextWindow:65536, maxTokens:32768}, reserveTokens:16384, piRequestPath:true,
  compaction:{requestReserve:undefined}, thinkingOnlyLength:n=>n===1, replyTokens:()=>2000,
  onWire:c=>wires.push(JSON.stringify(c))});
 try {
  await h.session.prompt('Summarize one paragraph.');
  expect(wires[1]).toContain(ACT_NOW);
  await h.coldResume();
  await h.session.prompt('Review another paragraph.');
  expect(wires[2]).not.toContain(ACT_NOW);
  expect(wires[2]).toContain(RECOVERY_HISTORY);
  const m = h.manager;
  const source = m.getBranch().find(e=>e.type==='custom_message' && e.customType===RECOVERY_TYPE)!;
  for(let i=0;i<6;i++){
   call(m,'mock'+i,'fixture '+i,'sample data\n'.repeat(2000));
   reply(m,'Reviewed '+i);
  }
  say(m,'Report only.'); reply(m,'Report delivered.');
  const original = SessionManager.open(m.getSessionFile()!,m.getSessionDir());
  const copy = SessionManager.open(original.createBranchedSession(m.getLeafId()!)!,m.getSessionDir());
  for(const session of [m,copy]){
   const result = cut(session);
   expect(result.summary).not.toContain(ACT_NOW);
   const recalled = tuckRecall(tuck,session.getEntries(),session.getBranch(),{entryId:source.id});
   expect(recalled).toMatchObject({entries:[{role:'custom',text:ACT_NOW}]});
  }
 } finally { await h.cleanup(); }
});

test('identical operator text never earns the automatic cap', async()=>{
 const h=await harness({at:'prompt',complete:0,noHistory:true,noOpening:true,host:200,systemTokens:800,
  model:await completionsFixture(),limits:{contextWindow:131072,maxTokens:32768},reserveTokens:16384,piRequestPath:true});
 try {
  await h.session.prompt(ACT_NOW);
  expect(h.state.requestOptions[0]!.maxTokens).toBeGreaterThan(ACT_NOW_MAX_TOKENS);
 } finally { await h.cleanup(); }
});
