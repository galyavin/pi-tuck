import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { measurableConversationTokens } from '../src/budget';
import { promptOutputCandidates } from '../src/kept-reads';
import { tuck, tuckObservedDraft } from '../src/tuck';
import { buildGlobalIndexById } from '../src/tuck/core/global-indices';
import { parseRecords, splitSummary } from '../src/tuck/core/transcript';

const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason,
	api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as never;
const TASK = 'T1-E: omarchy transport. Do it once T2 item C is running.';

function fixture() {
	const cwd = '/prompt-output', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const call = (command: string, text: string, id: string) => {
		manager.appendMessage(answer([{ type: 'toolCall', id, name: 'bash', arguments: { command } }], 'toolUse'));
		return manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'bash', isError: false, content: [{ type: 'text', text }], timestamp: 0 });
	};
	manager.appendMessage({ role: 'user', content: 'You are rw-builder. Wait for tasks.', timestamp: 0 });
	manager.appendMessage({ role: 'user', content: 'New telex. Run: telex read rw-builder', timestamp: 0 });
	const task = call('telex read rw-builder 2>&1', TASK, 't0');
	const later = call('telex read rw-builder', 'second read, not the prompt\'s first response', 't1');
	for (let i = 0; i < 8; i++) call(`cat log-${i}`, 'recorded output\n'.repeat(1500), `b${i}`);
	manager.appendMessage(answer([{ type: 'text', text: 'Working on T2.' }]));
	manager.appendMessage({ role: 'user', content: 'Continue.', timestamp: 0 });
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: 131072, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof measurableConversationTokens>[0]) => measurableConversationTokens(messages, ctx);
	return { manager, ctx, measure, task, later };
}

test('the output of a command a user prompt names stays whole in the summary; other outputs and later calls do not', () => {
	const s = fixture(), indices = buildGlobalIndexById(s.manager.getEntries());
	const candidates = promptOutputCandidates([s.manager.getHeader()!, ...s.manager.getBranch()], indices, () => true);
	expect(candidates.map(r => r.sourceIndex)).toEqual([indices.get(s.task)]);
	const draft = tuckObservedDraft(tuck, { branchEntries: s.manager.getBranch(), tokensBefore: s.measure(s.manager.buildSessionProjection().messages) }, s.ctx, 8192, s.measure);
	if (!draft.compaction) throw new Error(draft.unavailable);
	const kept = parseRecords(splitSummary(draft.compaction.summary)!.body).filter(r => r.title === 'Kept-prompt-output');
	expect(kept).toHaveLength(1);
	expect(kept[0]!.text).toContain(TASK);
	expect(kept[0]!.text!.startsWith('bash telex read rw-builder 2>&1 (run as a user prompt asked;')).toBe(true);
});
