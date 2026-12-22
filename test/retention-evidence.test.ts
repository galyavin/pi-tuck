import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens, planningReserve, bandOf, DEFAULT_CUT_AT } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** One evidence-bearing result behind a run of identical filler results. The cut must
 * keep the evidence reachable from the summary itself, not only through recall. */
function retentionFixture(setupRounds: number, token = 'EVIDENCE-TOKEN-7f3a') {
  const manager = SessionManager.inMemory('/retention-synthetic');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[], stopReason = 'toolUse') => manager.appendMessage({ role: 'assistant', content, stopReason,
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  const result = (id: string, text: string) => manager.appendMessage({ role: 'toolResult', toolCallId: id,
    toolName: 'bash', content: [{ type: 'text', text }], isError: false, timestamp: stamp() });
  const call = (id: string, command: string) => ({ type: 'toolCall', id, name: 'bash', arguments: { command } });
  manager.appendMessage({ role: 'user', content: 'When I say continue, write the evidence token you saw to evidence-out.txt.', timestamp: stamp() });
  // Unrelated setup rounds before the evidence read (position-independent: the evidence is not first).
  for (let i = 0; i < setupRounds; i++) {
    answer([call(`s${i}`, `echo setup ${i}`)]);
    result(`s${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`);
  }
  answer([call('c0', 'cat evidence.txt')]);
  result('c0', `${token}\n`);
  for (let i = 0; i < 60; i++) {
    answer([call(`fc${i}`, `echo filler ${i}`)]);
    result(`fc${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`);
  }
  manager.appendMessage({ role: 'user', content: 'Continue the task.', timestamp: stamp() });
  const window = 131072, response = 16384;
  const ctx = { sessionManager: manager, cwd: '/retention-synthetic', model: { contextWindow: window, maxTokens: response } } as unknown as ExtensionContext;
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const before = measure(manager.buildSessionProjection().messages);
  const reserve = planningReserve(window, bandOf(window - response, DEFAULT_CUT_AT), 1, 12000);
  return { manager, ctx, measure, before, reserve, token };
}

test.each([0, 3])('the only distinct evidence result survives the cut in the summary (setup rounds: %i)', setupRounds => {
  const f = retentionFixture(setupRounds);
  const draft = tuckObservedDraft(tuck, { branchEntries: f.manager.getBranch(), tokensBefore: f.before }, f.ctx, f.reserve, f.measure);
  if (!draft.compaction) throw new Error(draft.unavailable);
  expect(draft.compaction.summary).toContain(f.token);
});
