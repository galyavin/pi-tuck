import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens, planningReserve, bandOf, DEFAULT_CUT_AT } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** Production-path guard check: the real draft pipeline (actionItems selection, budgeted
 * observations, actionRecords) must never disclose a sensitive result, while keeping
 * non-sensitive evidence and the protected prompts. */
function fixture(special: { command: string; text: string }) {
  const manager = SessionManager.inMemory('/guarded-production');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[], stopReason = 'toolUse') => manager.appendMessage({ role: 'assistant', content, stopReason,
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  const result = (id: string, text: string) => manager.appendMessage({ role: 'toolResult', toolCallId: id,
    toolName: 'bash', content: [{ type: 'text', text }], isError: false, timestamp: stamp() });
  const call = (id: string, command: string) => ({ type: 'toolCall', id, name: 'bash', arguments: { command } });
  manager.appendMessage({ role: 'user', content: 'When I say continue, write the evidence token you saw to evidence-out.txt.', timestamp: stamp() });
  for (let i = 0; i < 3; i++) {
    answer([call(`s${i}`, `echo setup ${i}`)]);
    result(`s${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`);
  }
  answer([call('c0', special.command)]);
  result('c0', special.text);
  for (let i = 0; i < 60; i++) {
    answer([call(`fc${i}`, `echo filler ${i}`)]);
    result(`fc${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`);
  }
  const lastUser = manager.appendMessage({ role: 'user', content: 'Continue the task.', timestamp: stamp() });
  const window = 131072, response = 16384;
  const ctx = { sessionManager: manager, cwd: '/guarded-production', model: { contextWindow: window, maxTokens: response } } as unknown as ExtensionContext;
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const before = measure(manager.buildSessionProjection().messages);
  const reserve = planningReserve(window, bandOf(window - response, DEFAULT_CUT_AT), 1, 12000);
  const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before }, ctx, reserve, measure);
  if (!draft.compaction) throw new Error(draft.unavailable);
  return { draft, manager, lastUser, reserve };
}

test('sensitive result never appears in the production summary', () => {
  const { draft } = fixture({ command: 'cat creds.txt', text: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n' });
  expect(draft.compaction.summary).not.toContain('AWS_SECRET_ACCESS_KEY');
  expect(draft.compaction.summary).not.toContain('wJalrXUtnFEMI');
});

test('repeated cuts never newly expose a sensitive result, in command or tail', () => {
  const manager = SessionManager.inMemory('/guarded-repeated');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[], stopReason = 'toolUse') => manager.appendMessage({ role: 'assistant', content, stopReason,
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  const result = (id: string, text: string) => manager.appendMessage({ role: 'toolResult', toolCallId: id,
    toolName: 'bash', content: [{ type: 'text', text }], isError: false, timestamp: stamp() });
  const call = (id: string, command: string) => ({ type: 'toolCall', id, name: 'bash', arguments: { command } });
  const window = 131072, response = 16384;
  const ctx = { sessionManager: manager, cwd: '/guarded-repeated', model: { contextWindow: window, maxTokens: response } } as unknown as ExtensionContext;
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const reserve = planningReserve(window, bandOf(window - response, DEFAULT_CUT_AT), 1, 12000);
  const cut = (previousSummary?: string) => {
    const before = measure(manager.buildSessionProjection().messages);
    const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before, previousSummary }, ctx, reserve, measure);
    if (!draft.compaction) throw new Error(draft.unavailable);
    return draft.compaction.summary;
  };
  manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: stamp() });
  for (let i = 0; i < 3; i++) { answer([call(`s${i}`, `echo setup ${i}`)]); result(`s${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`); }
  answer([call('sec', 'cat creds.txt')]);
  result('sec', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n');
  let previous: string | undefined;
  for (let stage = 0; stage < 3; stage++) {
    for (let i = 0; i < 30; i++) {
      answer([call(`f${stage}-${i}`, `echo filler ${stage}-${i}`)]);
      result(`f${stage}-${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`);
    }
    const summary = cut(previous);
    expect(summary).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(summary).not.toContain('wJalrXUtnFEMI');
    previous = summary;
  }
});

test('non-sensitive evidence survives the production cut and protected prompts stay', () => {
  const { draft, manager, lastUser } = fixture({ command: 'cat evidence.txt', text: 'EVIDENCE-TOKEN-7f3a\n' });
  expect(draft.compaction.summary).toContain('EVIDENCE-TOKEN-7f3a');
  // The first instruction is compiled into the summary; the last stays in the kept tail.
  expect(draft.compaction.summary).toContain('When I say continue');
  const branch = manager.getBranch();
  const keptFrom = branch.findIndex(e => e.id === draft.compaction.firstKeptEntryId);
  const lastUserAt = branch.findIndex(e => e.id === lastUser);
  expect(keptFrom).toBeGreaterThanOrEqual(0);
  expect(keptFrom).toBeLessThanOrEqual(lastUserAt);
});
