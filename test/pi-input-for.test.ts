import { expect, test } from 'vitest';
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { piInputFor, type PiRequestMath } from '../src/request-capacity';

const installed: PiRequestMath = { clampMaxTokensToContext, estimateContextTokens };
// Pi 1.7.0's clamp, word for word in its arithmetic: 15% of the input while that leaves 32,768 output, else the fixed 4,096 and at most 32,768.
const pi170: PiRequestMath = { estimateContextTokens, clampMaxTokensToContext: ((model: { contextWindow: number }, context: never, maxTokens: number) => {
 if (model.contextWindow <= 0) return Math.max(1, maxTokens);
 const input = estimateContextTokens(context).tokens;
 let room = model.contextWindow - input - Math.max(4096, Math.ceil(input * 0.15));
 if (room < 32768) room = Math.min(32768, model.contextWindow - input - 4096);
 return Math.min(maxTokens, Math.max(1, room));
}) as unknown as PiRequestMath["clampMaxTokensToContext"] };
const capAt = (math: PiRequestMath, window: number, input: number) => math.clampMaxTokensToContext({ contextWindow: window, maxTokens: window } as never,
 { messages: [{ role: 'assistant', content: [], stopReason: 'stop', timestamp: 0, usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input } }] } as never, window);

test('a fixed-margin Pi gives exactly window - margin - reply, a one-token floor included', () => {
 for (const [window, reply] of [[272_000, 1], [272_000, 3_584], [272_000, 32_768], [128_000, 65_536], [1_000_000, 128_000], [8_000, 2_000]])
  expect(piInputFor(installed, window, reply, 4_096), `${window}/${reply}`).toBe(window - 4_096 - reply);
});

test('no Pi arithmetic, or a reply Pi cannot give at any input, keeps the fixed arithmetic', () => {
 expect(piInputFor(undefined, 272_000, 32_768, 4_096)).toBe(272_000 - 4_096 - 32_768);
 expect(piInputFor(installed, 8_000, 7_000, 4_096)).toBe(8_000 - 4_096 - 7_000);
});

test('Pi 1.7: replies up to 32,768 keep the fixed margin; a larger reply at long context gets the 15% margin', () => {
 for (const reply of [1, 3_584, 16_384, 32_768]) expect(piInputFor(pi170, 272_000, reply, 4_096)).toBe(272_000 - 4_096 - reply);
 const input = piInputFor(pi170, 1_000_000, 128_000, 4_096);
 expect(input).toBeLessThan(1_000_000 - 4_096 - 128_000);
 expect(capAt(pi170, 1_000_000, input)).toBeGreaterThanOrEqual(128_000);
 expect(capAt(pi170, 1_000_000, input + 1)).toBeLessThan(128_000);
 expect(input).toBe(Math.floor((1_000_000 - 128_000) / 1.15));
});
