import { completionsFixture } from './model-fixture';
import { afterEach, expect, test } from 'vitest';
import { ACT_NOW, ACT_NOW_MAX_TOKENS, actNowPayload } from '../src/compaction';
import { lowestEffort, serverEfforts, serverEffortsKey } from '../src/config-check';
import { harness } from './budget-fixture';

const MAC_STUDIO = ['xlow', 'low', 'medium', 'xmedium', 'high', 'xhigh'];
afterEach(() => serverEfforts.clear());

test('the lowest ranked effort a server lists; none or off are never picked', () => {
 expect(lowestEffort(MAC_STUDIO)).toBe('xlow');
 expect(lowestEffort(['none', 'high', 'low'])).toBe('low');
 expect(lowestEffort(['turbo'])).toBeUndefined();
 expect(lowestEffort(undefined)).toBeUndefined();
});

test('only the act-now request is rewritten: lowest effort, top level and in template kwargs, and a smaller cap', () => {
 const user = (content: unknown) => ({ model: 'm', messages: [{ role: 'system', content: 's' }, { role: 'user', content }], max_tokens: 32_768,
  reasoning_effort: 'high', chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'high' } });
 for (const content of [ACT_NOW, [{ type: 'text', text: ACT_NOW }]]) {
  const out = actNowPayload(user(content), 'xlow')!;
  expect(out.cap).toBe(ACT_NOW_MAX_TOKENS);
  expect(out.payload).toMatchObject({ max_tokens: ACT_NOW_MAX_TOKENS, reasoning_effort: 'xlow', chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'xlow' } });
 }
 expect(actNowPayload(user('Do the task'), 'xlow')).toBeUndefined();
 expect(actNowPayload({ messages: [{ role: 'user', content: ACT_NOW }, { role: 'tool', content: 'r' }], max_tokens: 9 }, 'xlow')).toBeUndefined();
 // A smaller cap is kept; no known effort leaves the effort alone; no kwargs effort adds none.
 const small = actNowPayload({ messages: [{ role: 'user', content: ACT_NOW }], max_completion_tokens: 4_096, reasoning_effort: 'high' }, undefined)!;
 expect(small).toEqual({ payload: { messages: [{ role: 'user', content: ACT_NOW }], max_completion_tokens: 4_096, reasoning_effort: 'high' }, cap: 4_096 });
 expect(actNowPayload({ messages: [{ role: 'user', content: ACT_NOW }], max_tokens: 50_000, chat_template_kwargs: { enable_thinking: true } }, 'low')!.payload.chat_template_kwargs).toEqual({ enable_thinking: true });
});

const run = async (stalls: number) => {
 const h = await harness({ at: 'prompt', complete: 0, noHistory: true, noOpening: true, host: 200, systemTokens: 800,
  model: await completionsFixture(), limits: { contextWindow: 131_072, maxTokens: 32_768 }, reserveTokens: 16_384, piRequestPath: true,
  compaction: { requestReserve: undefined }, thinkingOnlyLength: n => n <= stalls });
 serverEfforts.set(serverEffortsKey(`${h.session.model!.provider}/${h.session.model!.id}`, h.session.model!.baseUrl ?? ''), MAC_STUDIO);
 return h;
};

test('a full-cap stall: the act-now request goes out at the lowest server effort with the act-now cap; later requests do not', async () => {
 const h = await run(1);
 try {
  expect(h.session.model!.api).toBe('openai-completions');
  await h.session.prompt('Initial task');
  await h.session.prompt('Next task');
  expect(h.state.answers.map(a => a.stopReason)).toEqual(['length', 'stop', 'stop']);
  const [first, actNow, next] = h.state.requestOptions;
  expect(first!.maxTokens).toBe(32_768);
  expect(actNow!.maxTokens).toBe(ACT_NOW_MAX_TOKENS);
  expect(actNow!.reasoningEffort).toBe('xlow');
  expect(next!.maxTokens).toBe(32_768);
  expect(next!.reasoningEffort).not.toBe('xlow');
  expect(h.faults).toEqual([]);
 } finally { await h.cleanup(); }
});

test('an act-now reply that stalls at the act-now cap is a full-cap stop: no length retry, the second act-now follows', async () => {
 const h = await run(2);
 try {
  await h.session.prompt('Initial task');
  expect(h.state.answers.map(a => [a.stopReason, a.usage.output])).toEqual([['length', 32_768], ['length', ACT_NOW_MAX_TOKENS], ['stop', expect.any(Number)]]);
  expect(h.manager.getBranch().some(e => e.type === 'custom' && e.customType === 'pi-tuck-capacity' && (e.data as { kind?: string }).kind === 'retry')).toBe(false);
  expect(h.state.requestOptions.slice(1).map(r => r.maxTokens)).toEqual([ACT_NOW_MAX_TOKENS, ACT_NOW_MAX_TOKENS]);
  expect(h.faults).toEqual([]);
 } finally { await h.cleanup(); }
});
