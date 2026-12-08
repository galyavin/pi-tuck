import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';
import { parseRecords, splitSummary } from '../src/tuck/core/transcript';

const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason,
	api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as never;
const RULE = 'Write ONLY under /work/track2/.';
const ORDER = `Task: build the track-2 report. ${'Context line for the task. '.repeat(40)}${RULE} ${'Deliverable detail. '.repeat(40)}`;

test('a tool-loop cut with a full action list keeps the newest order whole: the lists shrink first, and the cut stays within its target', () => {
	const cwd = '/orders-first', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const call = (command: string, text: string, id: string) => {
		manager.appendMessage(answer([{ type: 'toolCall', id, name: 'bash', arguments: { command } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'bash', isError: false, content: [{ type: 'text', text }], timestamp: 0 });
	};
	manager.appendMessage({ role: 'user', content: 'New telex. Run: telex read builder', timestamp: 0 });
	call('telex read builder', ORDER, 'o0');
	for (let i = 0; i < 120; i++) call(`python3 /work/track2/step-${i}.py --input /work/data/part-${i}.csv`, `step ${i} output\n`.repeat(200), `s${i}`);
	// The newest reply is too large to keep with anything else, so the cut keeps no user turn and leans on the summary.
	manager.appendMessage(answer([{ type: 'thinking', thinking: 'weighing the next step. '.repeat(3000) }, { type: 'toolCall', id: 'z', name: 'bash', arguments: { command: 'ls /work/track2' } }], 'toolUse'));
	manager.appendMessage({ role: 'toolResult', toolCallId: 'z', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'report.md' }], timestamp: 0 });
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: 65536, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	const draft = tuckObservedDraft(tuck, { keepRecentTokens: 2000, branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 8192, measure);
	if (!draft.compaction) throw new Error(draft.unavailable);
	const records = parseRecords(splitSummary(draft.compaction.summary)!.body);
	const order = records.find(r => r.title === 'Kept-prompt-output')!;
	// 1.16.4 sized the lists to the target first and gave the order what was left: it clipped the order and still ran over the target.
	const details = draft.compaction.details as { tokensAfter: number; carriedTarget: number };
	expect(order.text).toContain(RULE);
	expect(order.text).not.toContain('are not shown, to fit');
	expect(details.tokensAfter).toBeLessThanOrEqual(details.carriedTarget);
});
