import { completionsFixture } from './model-fixture';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { ACT_NOW, firstNoActionInStreak, noActionReply } from '../src/compaction';
import { harness } from './budget-fixture';

// Recorded final replies of real runs that ended with nothing to act on: a tool call written inside thinking, a
// thinking-only stop mid-work, a thinking-only stop after "Done. Provide summary.", and a thinking-only cap stop (the length form).
type Recorded = { content: AssistantMessage['content']; stopReason: AssistantMessage['stopReason'] };
const recorded: Record<string, Recorded> = JSON.parse(readFileSync(new URL('./fixtures/no-action-replies.json', import.meta.url), 'utf8'));
const noAction = ['l5-call-in-thinking', 'f5f9-mid-work-stop', '1777-thinking-stop', 'bab7-done-no-summary'] as const;

const run = async (reply: (request: number) => Recorded | undefined, extra: Partial<Parameters<typeof harness>[0]> = {}) => harness({
 at: 'prompt', complete: 0, noHistory: true, noOpening: true, host: 200, systemTokens: 800, toolCalls: () => false,
 model: await completionsFixture(), limits: { contextWindow: 131_072, maxTokens: 32_768 }, reserveTokens: 16_384, piRequestPath: true,
 compaction: { requestReserve: undefined }, recordedReply: reply, ...extra });
const edits = (h: Awaited<ReturnType<typeof run>>) => h.manager.getBranch().filter(e => e.type === 'context_edit').length;
const sentLast = (h: Awaited<ReturnType<typeof run>>) => h.manager.buildSessionProjection().messages.at(-1);

test('the trigger is content: no tool call and no answer text; length, aborted and error stops are not no-action replies', () => {
 for (const name of noAction) expect(noActionReply({ role: 'assistant', ...recorded[name]! } as AssistantMessage)).toBe(true);
 expect(noActionReply({ role: 'assistant', ...recorded['11c-a4-thinking-cap']! } as AssistantMessage)).toBe(false);
 const m = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop') => ({ role: 'assistant', content, stopReason }) as AssistantMessage;
 expect(noActionReply(m([]))).toBe(true);
 expect(noActionReply(m([{ type: 'text', text: ' \n ' }]))).toBe(true);
 expect(noActionReply(m([{ type: 'text', text: 'Finished' }]))).toBe(false);
 expect(noActionReply(m([{ type: 'toolCall', id: 't', name: 'read', arguments: {} }], 'toolUse'))).toBe(false);
 for (const stop of ['length', 'aborted', 'error'] as const) expect(noActionReply(m([], stop))).toBe(false);
});

test.each(noAction)('a run whose reply has nothing to act on (%s) sends the same request once more and ends on the next reply', async name => {
 const h = await run(n => n === 1 ? recorded[name] : undefined);
 try {
  await h.session.prompt('Do the task');
  expect(h.state.requests).toBe(2);
  expect(h.state.answers.map(a => a.stopReason)).toEqual(['stop', 'stop']);
  expect(edits(h)).toBe(1);
  // The resample carries no added words: the second request ends on the operator's own prompt, as the first did.
  expect(h.manager.getBranch().some(e => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message.content).includes(ACT_NOW))).toBe(false);
  expect(h.state.requestFingerprints[0]).toBe(h.state.requestFingerprints[1]);
  expect(sentLast(h)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Finished' }] });
  expect(h.faults).toEqual([]);
 } finally { await h.cleanup(); }
});

test('a second reply with nothing to act on in the same streak ends the run, as Pi would', async () => {
 const h = await run(n => n <= 3 ? recorded['bab7-done-no-summary'] : undefined);
 try {
  await h.session.prompt('Do the task');
  expect(h.state.requests).toBe(2);
  expect(edits(h)).toBe(1);
  expect(h.faults).toEqual([]);
 } finally { await h.cleanup(); }
});

test('a later no-action reply after a reply that acted gets its own resample', async () => {
 const h = await run(n => n === 1 || n === 3 ? recorded['f5f9-mid-work-stop'] : undefined, { toolCalls: n => n === 2 });
 try {
  await h.session.prompt('Do the task');
  expect(h.state.answers.map(a => a.stopReason)).toEqual(['stop', 'toolUse', 'stop', 'stop']);
  expect(edits(h)).toBe(2);
 } finally { await h.cleanup(); }
});

test('aborted and error replies are never continued', async () => {
 for (const stopReason of ['aborted', 'error'] as const) {
  const h = await run(n => n === 1 ? { content: [], stopReason } : undefined);
  try {
   await h.session.prompt('Do the task');
   expect(h.state.requests).toBe(1);
   expect(edits(h)).toBe(0);
  } finally { await h.cleanup(); }
 }
});

test('queued operator input becomes the next turn instead: no resample', async () => {
 const h = await run(n => n === 1 ? recorded['l5-call-in-thinking'] : undefined, {
  onRequest: (n, { pi }) => { if (n === 1) pi.sendUserMessage('Also check the tests', { deliverAs: 'followUp' }); } });
 try {
  await h.session.prompt('Do the task');
  expect(edits(h)).toBe(0);
  expect(h.state.requests).toBe(2);
 } finally { await h.cleanup(); }
});

test('with compaction off pi-tuck stands aside: the run ends on the no-action reply', async () => {
 const h = await run(n => n === 1 ? recorded['l5-call-in-thinking'] : undefined, { compactionEnabled: false });
 try {
  await h.session.prompt('Do the task');
  expect(h.state.requests).toBe(1);
  expect(edits(h)).toBe(0);
 } finally { await h.cleanup(); }
});

test('the length form keeps the act-now path; an empty stop after an act-now is accepted (one automatic continue per streak)', async () => {
 const h = await run(n => n === 1 ? recorded['11c-a4-thinking-cap'] : n === 2 ? recorded['bab7-done-no-summary'] : undefined, { thinkingOnlyLength: n => n === 1 });
 try {
  await h.session.prompt('Do the task');
  expect(h.state.answers.map(a => a.stopReason)).toEqual(['length', 'stop']);
  expect(h.manager.getBranch().filter(e => e.type === 'message' && e.message.role === 'user').length).toBe(1);
  expect(h.manager.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'pi-tuck-recovery')).toHaveLength(1);
  expect(h.faults).toEqual([]);
 } finally { await h.cleanup(); }
});

test('the streak is read from the log: an operator prompt or a reply that acted starts a new one', () => {
 let id = 0;
 const msg = (message: object) => ({ type: 'message', id: `e${++id}`, parentId: null, timestamp: '', message }) as unknown as SessionEntry;
 const user = (text: string) => msg({ role: 'user', content: text });
 const reply = (content: unknown[], stopReason = 'stop') => msg({ role: 'assistant', content, stopReason });
 const empty = () => reply([{ type: 'thinking', thinking: 'x' }]);
 const a = [user('task'), empty()];
 expect(firstNoActionInStreak(a, a[1].id)).toBe(true);
 const b = [user('task'), empty(), empty()];
 expect(firstNoActionInStreak(b, b[2].id)).toBe(false);
 const c = [user('task'), empty(), reply([], 'aborted'), empty()];
 expect(firstNoActionInStreak(c, c[3].id)).toBe(false);
 const d = [user('task'), empty(), user('go on'), empty()];
 expect(firstNoActionInStreak(d, d[3].id)).toBe(true);
 const e = [user('task'), reply([{ type: 'toolCall', id: 't', name: 'read', arguments: {} }], 'toolUse'), msg({ role: 'toolResult', toolCallId: 't', content: [] }), empty()];
 expect(firstNoActionInStreak(e, e[3].id)).toBe(true);
 const f = [user('task'), reply([{ type: 'thinking', thinking: 'x' }], 'length'), user(ACT_NOW), empty()];
 expect(firstNoActionInStreak(f, f[3].id)).toBe(true);
});
