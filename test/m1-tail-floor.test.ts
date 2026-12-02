import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { carriedTailTokens, conversationTokens, projectedConversationTokens, type Messages } from '../src/budget';
import { tuck, tuckObservedDraft, tuckRecall } from '../src/tuck';
import { parseRecords, splitSummary } from '../src/tuck/core/transcript';

const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason,
	api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as never;
const tokens = (message: unknown) => conversationTokens([message] as Messages);

/** A session of ordinary turns, then one last user turn whose rounds are small except one: a text result of about `bigCharacters`. */
function fixture(bigCharacters: number) {
	const cwd = '/m1-tail-floor', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const round = (command: string, text: string, id: string) => {
		manager.appendMessage(answer([{ type: 'toolCall', id, name: 'bash', arguments: { command } }], 'toolUse'));
		return manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'bash', isError: false, content: [{ type: 'text', text }], timestamp: 0 });
	};
	for (let turn = 0; turn < 6; turn++) {
		manager.appendMessage({ role: 'user', content: `Earlier task ${turn}: inspect module ${turn}.`, timestamp: 0 });
		round(`cat module-${turn}.log`, `module ${turn} line\n`.repeat(400), `e${turn}`);
		manager.appendMessage(answer([{ type: 'text', text: `Module ${turn} inspected.` }]));
	}
	manager.appendMessage({ role: 'user', content: 'Now run the whole suite and fix what fails.', timestamp: 0 });
	round('ls tests', 'a.test\nb.test\n', 'r0');
	const big = round('npm test 2>&1', Array.from({ length: Math.ceil(bigCharacters / 20) }, (_, i) => `test line ${String(i).padStart(6, '0')}`).join('\n'), 'r1');
	round('git status', 'On branch main\nnothing to commit', 'r2');
	round('cat b.test', 'test body\n'.repeat(60), 'r3');
	manager.appendMessage(answer([{ type: 'text', text: 'Looking at b.test next.' }]));
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: 72000, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	return { manager, ctx, measure, big };
}

function draft(s: ReturnType<typeof fixture>) {
	const result = tuckObservedDraft(tuck, { branchEntries: s.manager.getBranch(), tokensBefore: s.measure(s.manager.buildSessionProjection().messages) }, s.ctx, 8192, s.measure);
	if (!result.compaction) throw new Error(result.unavailable);
	const { summary, firstKeptEntryId } = result.compaction;
	const entries = s.manager.getBranch(), at = entries.findIndex(entry => entry.id === firstKeptEntryId);
	const native = entries.slice(at).reduce((n, entry) => n + (entry.type === 'message' ? tokens(entry.message) : 0), 0);
	const round = parseRecords(splitSummary(summary)!.body).filter(record => record.title === 'Kept-round');
	return { summary, firstKeptEntryId, native, round, entries };
}

test('a crossing text round is carried in the summary: the tail is at least 0.8 of its target and the round never exceeds the rest of it', () => {
	const s = fixture(80_000), result = draft(s);
	const target = carriedTailTokens(Infinity);
	// Without the carry the tail starts after the big round and is short.
	expect(result.native).toBeLessThan(0.5 * target);
	expect(result.round).toHaveLength(1);
	const carried = tokens({ role: 'user', content: result.round[0]!.text, timestamp: 0 });
	expect(result.native + carried).toBeGreaterThanOrEqual(0.8 * target);
	expect(carried).toBeLessThanOrEqual(target - result.native);
	expect(result.round[0]!.text).toContain('npm test 2>&1');
	expect(result.round[0]!.text).toMatch(/tuck_recall \{"index":\d+,"offset":\d+\}/);
});

test('the locator of a carried, clipped result reads the whole untouched original', () => {
	const s = fixture(80_000), result = draft(s);
	const original = (s.manager.getEntry(s.big) as { message: { content: { text: string }[] } }).message.content[0]!.text;
	const text = result.round[0]!.text!, located = /"index":(\d+),"offset":(\d+)/.exec(text)!;
	const offset = Number(located[2]);
	const read = tuckRecall(tuck, s.manager.getEntries(), s.manager.getBranch(), { index: Number(located[1]), offset, limit: 16_000 }) as unknown as { entries: { entryId: string; text: string }[] };
	expect(read.entries[0]!.entryId).toBe(s.big);
	expect(read.entries[0]!.text).toBe(original.slice(offset, offset + 16_000));
	expect((s.manager.getEntry(s.big) as { message: { content: { text: string }[] } }).message.content[0]!.text).toBe(original);
});

test('when no round crosses the tail size nothing is carried: the cut and summary are those of the base build (pinned before the change)', () => {
	const s = fixture(2_000), result = draft(s);
	expect(result.round).toHaveLength(0);
	expect(`${result.entries.findIndex(entry => entry.id === result.firstKeptEntryId)} ${createHash('sha1').update(result.summary).digest('hex').slice(0, 10)}`).toBe('3 c4437df4d0');
});

test('a round whose size is in its call arguments carries them clipped, and their locator reads the untouched arguments in the assistant entry', () => {
	const cwd = '/m1-tail-floor-args', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	for (let turn = 0; turn < 6; turn++) {
		manager.appendMessage({ role: 'user', content: `Earlier task ${turn}: inspect module ${turn}.`, timestamp: 0 });
		manager.appendMessage(answer([{ type: 'toolCall', id: `e${turn}`, name: 'bash', arguments: { command: `cat module-${turn}.log` } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: `e${turn}`, toolName: 'bash', isError: false, content: [{ type: 'text', text: `module ${turn} line\n`.repeat(400) }], timestamp: 0 });
		manager.appendMessage(answer([{ type: 'text', text: `Module ${turn} inspected.` }]));
	}
	manager.appendMessage({ role: 'user', content: 'Now write the new parser.', timestamp: 0 });
	const content = Array.from({ length: 4000 }, (_, i) => `export const rule${String(i).padStart(5, '0')} = ${i};`).join('\n');
	const writer = manager.appendMessage(answer([{ type: 'text', text: 'Writing it.' }, { type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'src/parser.ts', content } }], 'toolUse'));
	manager.appendMessage({ role: 'toolResult', toolCallId: 'w1', toolName: 'write', isError: false, content: [{ type: 'text', text: 'Wrote src/parser.ts' }], timestamp: 0 });
	for (let i = 0; i < 3; i++) {
		manager.appendMessage(answer([{ type: 'toolCall', id: `t${i}`, name: 'bash', arguments: { command: `npm test -- ${i}` } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: `t${i}`, toolName: 'bash', isError: false, content: [{ type: 'text', text: 'ok\n'.repeat(50) }], timestamp: 0 });
	}
	manager.appendMessage(answer([{ type: 'text', text: 'Tests pass.' }]));
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: 72000, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	const result = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 8192, measure);
	if (!result.compaction) throw new Error(result.unavailable);
	const round = parseRecords(splitSummary(result.compaction.summary)!.body).filter(record => record.title === 'Kept-round');
	expect(round).toHaveLength(1);
	const text = round[0]!.text!, located = /write .*?tuck_recall \{"index":(\d+),"offset":(\d+)\}/s.exec(text)!;
	expect(tokens({ role: 'user', content: text, timestamp: 0 })).toBeGreaterThan(1000);
	const args = JSON.stringify({ path: 'src/parser.ts', content });
	expect(text).toContain(args.slice(0, 200));
	const offset = Number(located[2]);
	const read = tuckRecall(tuck, manager.getEntries(), manager.getBranch(), { index: Number(located[1]), offset, limit: 16_000 }) as unknown as { entries: { entryId: string; text: string }[] };
	expect(read.entries[0]!.entryId).toBe(writer);
	const head = Number(/characters (\d+)-/.exec(text.slice(text.indexOf('write ')))![1]);
	expect(read.entries[0]!.text).toBe(args.slice(head, head + 16_000));
});
