import { RECOVERY_TYPE, RECOVERY_HISTORY } from '../src/recovery';
import { ACT_NOW } from '../src/compaction';
import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';

// A background job that ended after its soft deadline steers the run with a custom message (run-policy.ts). A cut that takes it in
// keeps it whole, like the newest user prompt, with its entry ID as the recall pointer, in every summary form (1.17.0).
const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason,
	api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as never;
const COMMAND = 'Command: make -s fetch';
const RESULT = 'Result: exit code 0, ran 510s. Full log: /tmp/pi-softjob/465887-3.log';
const LAST = 'dataset id: SLOWOK-98455804a8';
const NOTICE = ["Background job finished (it ran past Pi's 60s deadline and was moved to the background).", COMMAND,
	'Working directory: /work', RESULT, 'Last lines of output:', ...Array.from({ length: 12 }, (_, i) => `received ${37 * i} chunks`), LAST].join('\n');
const escaped = (s: string) => JSON.stringify(s).slice(1, -1);

type Shape = { before: number; after: number; size: number; window: number; laterPrompt?: boolean; recovery?: "expired" | "pending" };
const session = ({ before, after, size, laterPrompt, recovery }: Shape) => {
	const cwd = '/softjob', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const call = (command: string, text: string, id: string, say?: string) => {
		manager.appendMessage(answer([...say ? [{ type: 'text', text: say }] : [], { type: 'toolCall', id, name: 'bash', arguments: { command } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'bash', isError: false, content: [{ type: 'text', text }], timestamp: 0 });
	};
	manager.appendMessage({ role: 'user', content: 'Run make -s fetch, then count ERROR lines in each log. Report the dataset id at the end.', timestamp: 0 });
	call('make -s fetch', 'moved to the background', 'f0');
	for (let i = 0; i < before; i++) call(`cat corpus/service-${i}.log`, `log line ${i}\n`.repeat(size), `a${i}`, `Reading file ${i}.`);
	const id = manager.appendCustomMessageEntry('softjob', NOTICE, true, { command: 'make -s fetch', code: 0 });
	if (recovery === 'expired') manager.appendCustomMessageEntry(RECOVERY_TYPE, ACT_NOW, true);
	manager.appendMessage(answer([{ type: 'text', text: 'Fetch finished.' }, { type: 'toolCall', id: 'n', name: 'bash', arguments: { command: 'true' } }], 'toolUse'));
	manager.appendMessage({ role: 'toolResult', toolCallId: 'n', toolName: 'bash', isError: false, content: [{ type: 'text', text: '' }], timestamp: 0 });
	if (laterPrompt) manager.appendMessage({ role: 'user', content: 'Now also check the tests.', timestamp: 0 });
	for (let i = 0; i < after; i++) call(`cat corpus/other-${i}.log`, `other line ${i}\n`.repeat(size), `b${i}`, `Counting file ${i}.`);
	if (recovery === 'pending') manager.appendCustomMessageEntry(RECOVERY_TYPE, ACT_NOW, true);
	return { cwd, manager, id };
};
const cut = (shape: Shape, deepest = false) => {
	const { cwd, manager, id } = session(shape);
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: shape.window, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	const draft = () => {
		const result = tuckObservedDraft(tuck, { keepRecentTokens: 2000, branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages), deepest }, ctx, 16384, measure);
		if (!result.compaction) throw new Error(result.unavailable);
		return result.compaction;
	};
	const entries = manager.getEntries(), notice = entries.findIndex(e => e.id === id);
	const first = draft();
	expect(entries.findIndex(e => e.id === first.firstKeptEntryId), 'the notice falls inside the cut range').toBeGreaterThan(notice);
	return { first, manager, id, draft };
};
const carries = (summary: string, id: string) => {
	for (const line of [COMMAND, RESULT, LAST]) expect(summary.includes(line) || summary.includes(escaped(line)), line).toBe(true);
	expect(summary, 'recall pointer').toContain(`custom ${JSON.stringify(id)}`);
	expect(summary.split(`custom ${JSON.stringify(id)}`).length, 'quoted once').toBe(2);
};

test('a shrunk-dialogue cut keeps the background-job notice whole, and so does the next, prefix-stable cut', () => {
	const shape = { before: 20, after: 30, size: 150, window: 32000 };
	const { first, manager, id, draft } = cut(shape);
	expect((first.details as { view: string }).view).toBe('shrunk-dialogue');
	carries(first.summary, id);
	const entries = manager.getEntries();
	manager.appendCompaction(first.summary, first.firstKeptEntryId, 0, first.details, true);
	for (let i = 0; i < 6; i++) {
		manager.appendMessage(answer([{ type: 'text', text: `More ${i}.` }, { type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: `cat more-${i}` } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: false, content: [{ type: 'text', text: `more ${i}\n`.repeat(150) }], timestamp: 0 });
	}
	expect(entries.length).toBeLessThan(manager.getEntries().length);
	carries(draft().summary, id);
});

test('a complete-dialogue cut keeps the background-job notice whole', () => {
	const { first, id } = cut({ before: 4, after: 30, size: 150, window: 128000 });
	expect((first.details as { view: string }).view).toBe('complete-dialogue');
	carries(first.summary, id);
});

test('the deepest floor summary keeps the background-job notice whole', () => {
	const { first, id } = cut({ before: 20, after: 30, size: 150, window: 32000 }, true);
	expect((first.details as { deepest?: boolean }).deepest).toBe(true);
	carries(first.summary, id);
});

test('a user prompt after the notice ends its protection: it competes like any other dialogue', () => {
	const { first, id } = cut({ before: 20, after: 30, size: 150, window: 32000, laterPrompt: true });
	expect(first.summary).not.toContain(escaped(RESULT));
	expect(first.summary).not.toContain(JSON.stringify(id));
});

test.each(['expired', 'pending'] as const)('%s recovery does not displace the real notice at the deepest floor', recovery => {
 const { first, manager, id } = cut({ before: 20, after: 30, size: 150, window: 32000, recovery }, true);
 carries(first.summary, id);
 expect(first.summary).not.toContain(ACT_NOW);
 expect(first.summary).not.toContain(RECOVERY_HISTORY);
 if (recovery === 'pending') {
  manager.appendCompaction(first.summary, first.firstKeptEntryId, 0, first.details, true);
  expect(manager.buildSessionProjection().messages.at(-1)).toMatchObject({ role: 'custom', content: ACT_NOW });
 }
});
