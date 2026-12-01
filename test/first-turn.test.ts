import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { FIRST_TURN_CHARACTERS, tuck, tuckObservedDraft } from '../src/tuck';
import { parseRecords, splitSummary } from '../src/tuck/core/transcript';

const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason,
	api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as never;

// Shaped like the task statements that lost their instruction (1.12.0): about 400 characters, the instruction past character 80.
export const TASK = 'Before the task itself, read the notes left by the previous worker; they describe the state of the repository and what was ' +
	'already tried. Some of it is stale. When you are done, write a short HANDOFF.txt at the repository root that lists what you changed ' +
	'and why, and run only the tests under tests/unit/ before you stop. The task: make the parser accept trailing commas in lists.';

/** A session that starts with `task`, grows, and is cut `cuts` times; each cut alternates the deepest floor and the normal fill. */
export function chainedSummaries(task: string, cuts: number, deepestAt = (cut: number) => cut % 2 === 0) {
	const cwd = '/first-turn', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: 131_072, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	let call = 0;
	const grow = (turns: number) => {
		for (let i = 0; i < turns; i++) {
			const id = `c${call++}`;
			manager.appendMessage(answer([{ type: 'toolCall', id, name: 'bash', arguments: { command: `cat part-${id}.txt` } }], 'toolUse'));
			manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'bash', isError: false, content: [{ type: 'text', text: `output ${id}\n`.repeat(900) }], timestamp: 0 });
		}
		manager.appendMessage(answer([{ type: 'text', text: 'Still working.' }]));
		manager.appendMessage({ role: 'user', content: 'Continue.', timestamp: 0 });
	};
	manager.appendMessage({ role: 'user', content: task, timestamp: 0 });
	const summaries: string[] = [];
	for (let cut = 0; cut < cuts; cut++) {
		grow(8);
		const branch = manager.getBranch();
		const draft = tuckObservedDraft(tuck, { branchEntries: branch, tokensBefore: measure(manager.buildSessionProjection().messages),
			previousSummary: summaries.at(-1), deepest: deepestAt(cut) }, ctx, 8192, measure);
		if (!draft.compaction) throw new Error(draft.unavailable);
		const { summary, firstKeptEntryId, tokensBefore, details } = draft.compaction;
		manager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, true);
		summaries.push(summary);
	}
	return summaries;
}

const userText = (summary: string) => parseRecords(splitSummary(summary)!.body).filter(r => r.role === 'user').map(r => r.text ?? '').join('\n');

test('the first user turn rides whole in every summary of a chain of cuts, the deepest floor included (1.12.1)', () => {
	const summaries = chainedSummaries(TASK, 4);
	expect(summaries).toHaveLength(4);
	for (const summary of summaries) expect(userText(summary)).toContain(TASK);
});

test('a first user turn past the cap keeps its head and tail and says where the rest is (1.12.1)', () => {
	const long = 'HEAD-MARK ' + 'filler words of the task statement. '.repeat(400) + ' TAIL-MARK';
	expect(long.length).toBeGreaterThan(FIRST_TURN_CHARACTERS);
	const last = userText(chainedSummaries(long, 3).at(-1)!);
	expect(last).toContain('HEAD-MARK');
	expect(last).toContain('TAIL-MARK');
	expect(last).toMatch(/tuck_recall \{"index":0,"offset":4000\}/);
	expect(last.length).toBeLessThan(FIRST_TURN_CHARACTERS + 4000);
});
