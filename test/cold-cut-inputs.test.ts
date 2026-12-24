import { expect, test } from 'vitest';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { COLD_HOLDING, COLD_REWORK_TURNS, coldInputs, coldRework } from '../src/cold-cut';

// The quantities the cold-cache charge is built from (cold-cut.ts): K, growth, re-reads and output, read from the branch's recorded usage.
const usage = (input: number, output = 0) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const reply = (input: number, content: unknown[] = [{ type: 'text', text: 'ok' }], stopReason = 'stop', output = 0) =>
 ({ type: 'message', message: { role: 'assistant', content, stopReason, api: 'a', provider: 'p', model: 'm', timestamp: 0, usage: usage(input, output) } });
const cut = { type: 'compaction' };
const branch = (...e: unknown[]) => e as SessionEntry[];

test('K is what the latest cut left; growth skips the drop at a cut; errored replies do not count', () => {
 const b = branch(reply(10_000), reply(12_000), reply(14_000), cut, reply(5_000), reply(6_000), reply(99_999, [], 'error'), reply(7_000), cut, reply(4_000), reply(4_500));
 const { kept, growth } = coldInputs(b);
 expect(kept).toBe(4_000);
 expect(growth).toBe((2_000 + 2_000 + 1_000 + 1_000 + 500) / 5);
});

test('unchanged re-reads soon after a cut raise R', () => {
 const text = 'x'.repeat(4_000);
 const read = (id: string, input: number) => [reply(input, [{ type: 'toolCall', id, name: 'read', arguments: { path: 'a.ts' } }], 'toolUse'),
  { type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, content: [{ type: 'text', text }], timestamp: 0 } }];
 const grow = (from: number) => Array.from({ length: 5 }, (_, i) => reply(from + i * 1000));
 const quiet = branch(...read('1', 20_000), cut, ...grow(30_000));
 const thrash = branch(...read('1', 20_000), cut, ...read('2', 30_000), ...grow(31_000));
 expect(coldInputs(thrash).rereads).toBe(1_000);
 expect(coldInputs(quiet).rereads).toBe(0);
});

test('the rework counts output at the output price; with no price only h·K and growth count', () => {
 const b = branch(cut, ...Array.from({ length: 5 }, (_, i) => reply(30_000 + i * 1000, undefined, 'stop', 400)));
 const inputs = coldInputs(b);
 expect(inputs.output).toBe(400);
 expect(coldRework(inputs, 0)).toBe(COLD_REWORK_TURNS * (COLD_HOLDING * 30_000 + 1_000));
 expect(coldRework(inputs, 5)).toBe(COLD_REWORK_TURNS * (COLD_HOLDING * 30_000 + 1_000 + 5 * 400));
 expect(coldRework(inputs, 5)).toBeGreaterThan(coldRework(inputs, 0));
});

// A cut planned at prompt time or by the guard is carried by requests at once and saved at the next boundary, after the reply that carried
// it. Both log orders must read as the clean case: K is what the cut left, growth never takes the drop.
test('a cut saved after the reply that carried it gives the same K and growth as one saved before it', () => {
 const grow = (from: number, n: number) => Array.from({ length: n }, (_, i) => reply(from + i * 3_000));
 const before = branch(...grow(200_000, 6), cut, ...grow(60_000, 6));
 const after = branch(...grow(200_000, 6), reply(60_000), cut, ...grow(63_000, 5));
 for (const b of [before, after]) {
  const { kept, growth } = coldInputs(b);
  expect(kept).toBe(60_000);
  expect(growth).toBe(3_000);
 }
 // Two cuts in one boundary (the prompt's cut, then a fresh one): the second entry is the second cut, and K is what the reply after it saw.
 const twice = branch(...grow(200_000, 6), reply(60_000), cut, cut, ...grow(40_000, 5));
 expect(coldInputs(twice).kept).toBe(40_000);
 expect(coldInputs(twice).growth).toBe(3_000);
});

test('a re-read in the reply that first carries a prompt-time cut counts against that cut', () => {
 const text = 'x'.repeat(4_000);
 const read = (id: string, input: number) => [reply(input, [{ type: 'toolCall', id, name: 'read', arguments: { path: 'a.ts' } }], 'toolUse'),
  { type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, content: [{ type: 'text', text }], timestamp: 0 } }];
 const b = branch(...read('1', 200_000), reply(203_000), ...read('2', 60_000), cut, reply(65_000));
 expect(coldInputs(b).rereads).toBe(1_000);
});
