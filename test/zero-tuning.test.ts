import { completionsFixture } from './model-fixture';
import { afterEach, expect, test } from 'vitest';
import { ACT_NOW_MAX_TOKENS, AUTO_CAP_FLOOR, autoReplyCap, zeroTuningPayload } from '../src/compaction';
import { serverEfforts } from '../src/config-check';
import { harness } from './budget-fixture';

afterEach(() => serverEfforts.clear());

const MODEL = { provider: 'p', api: 'openai-completions', id: 'm' };
const reply = (output: number, stopReason: string, model = MODEL) => ({ type: 'message', message: { role: 'assistant', stopReason, provider: model.provider, api: model.api, model: model.id, usage: { output } } });

test('the auto cap is twice the largest reply of this model on the branch, finished or length-stopped, at least 32,768', () => {
 expect(autoReplyCap([], MODEL)).toBe(AUTO_CAP_FLOOR);
 expect(autoReplyCap([reply(18_600, 'stop'), reply(9_000, 'toolUse')] as never, MODEL)).toBe(37_200);
 expect(autoReplyCap([reply(32_768, 'length')] as never, MODEL)).toBe(65_536);
 // Errors, aborts and other models are no evidence.
 expect(autoReplyCap([reply(50_000, 'error'), reply(50_000, 'aborted'), reply(50_000, 'stop', { ...MODEL, id: 'other' })] as never, MODEL)).toBe(AUTO_CAP_FLOOR);
});

test('the payload cap only lowers; the effort mirror copies a template-only effort when the server listed efforts', () => {
 const body = { messages: [], max_tokens: 131_072, chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'high' } };
 expect(zeroTuningPayload(body, 32_768, true)).toEqual({ payload: { ...body, max_tokens: 32_768, reasoning_effort: 'high' }, cap: 32_768 });
 // A smaller cap Pi sent (a clamp) stays and is not pi-tuck's cap.
 expect(zeroTuningPayload({ ...body, max_tokens: 20_000 }, 32_768, false)).toBeUndefined();
 expect(zeroTuningPayload({ messages: [], max_completion_tokens: 100_000 }, 40_000, true)).toEqual({ payload: { messages: [], max_completion_tokens: 40_000 }, cap: 40_000 });
 // No server efforts, or a top-level effort already there: no mirror.
 expect(zeroTuningPayload(body, undefined, false)).toBeUndefined();
 expect(zeroTuningPayload({ ...body, reasoning_effort: 'low' }, undefined, true)).toBeUndefined();
 expect(zeroTuningPayload(body, undefined, true)!.payload.reasoning_effort).toBe('high');
});

test('a reasoning model with a large maxTokens: 32,768 first; a stall there is a full-cap stop, act-now follows, and the next cap doubles', async () => {
 const h = await harness({ at: 'prompt', complete: 0, noHistory: true, noOpening: true, host: 200, systemTokens: 800,
  model: await completionsFixture(), limits: { contextWindow: 262_144, maxTokens: 131_072 }, reserveTokens: 16_384, piRequestPath: true,
  compaction: { requestReserve: undefined }, thinkingOnlyLength: n => n === 1 });
 try {
  expect(h.session.model!.reasoning).toBe(true);
  await h.session.prompt('Initial task');
  await h.session.prompt('Next task');
  expect(h.state.answers.map(a => a.stopReason)).toEqual(['length', 'stop', 'stop']);
  expect(h.state.requestOptions.map(r => r!.maxTokens)).toEqual([AUTO_CAP_FLOOR, ACT_NOW_MAX_TOKENS, 2 * AUTO_CAP_FLOOR]);
  expect(h.faults).toEqual([]);
 } finally { await h.cleanup(); }
});
