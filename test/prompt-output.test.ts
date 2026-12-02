import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { promptChannels, promptOutputCandidates } from '../src/kept-reads';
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
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	return { manager, ctx, measure, task, later };
}

test('the output of a command a user prompt names stays whole in the summary; other outputs do not, and later calls only on a channel', () => {
	const s = fixture(), indices = buildGlobalIndexById(s.manager.getEntries());
	const candidates = promptOutputCandidates([s.manager.getHeader()!, ...s.manager.getBranch()], indices, () => true);
	expect(candidates.map(r => r.sourceIndex)).toEqual([indices.get(s.task)]);
	const draft = tuckObservedDraft(tuck, { branchEntries: s.manager.getBranch(), tokensBefore: s.measure(s.manager.buildSessionProjection().messages) }, s.ctx, 8192, s.measure);
	if (!draft.compaction) throw new Error(draft.unavailable);
	const kept = parseRecords(splitSummary(draft.compaction.summary)!.body).filter(r => r.title === 'Kept-prompt-output');
	// The prompt's "Run:" line makes the command a channel, so the summary also carries the agent's own later read of it, newest first.
	expect(kept.map(r => r.sourceIndex)).toEqual([indices.get(s.later), indices.get(s.task)]);
	expect(kept[1]!.text).toContain(TASK);
	expect(kept[1]!.text!.startsWith('bash telex read rw-builder 2>&1 (run as a user prompt asked;')).toBe(true);
});

test('prompt outputs: the newest four, at most 8,000 output characters in all; the overflow is cut with a recall pointer', () => {
	const cwd = '/prompt-output-cap', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const ids: string[] = [];
	for (let i = 0; i < 6; i++) {
		manager.appendMessage({ role: 'user', content: `New telex. Run: telex read me (${i})`, timestamp: 0 });
		manager.appendMessage(answer([{ type: 'toolCall', id: `t${i}`, name: 'bash', arguments: { command: 'telex read me' } }], 'toolUse'));
		ids.push(manager.appendMessage({ role: 'toolResult', toolCallId: `t${i}`, toolName: 'bash', isError: false,
			content: [{ type: 'text', text: String(i).repeat(i === 4 ? 7000 : 600) }], timestamp: 0 }));
		manager.appendMessage(answer([{ type: 'text', text: 'Done.' }]));
	}
	const indices = buildGlobalIndexById(manager.getEntries());
	const kept = promptOutputCandidates([manager.getHeader()!, ...manager.getBranch()], indices, () => true);
	expect(kept.map(r => r.sourceIndex)).toEqual([5, 4, 3].map(i => indices.get(ids[i]!)));
	const body = (r: (typeof kept)[number]) => r.text!.slice(r.text!.indexOf('\n') + 1);
	expect(body(kept[0]!)).toBe('5'.repeat(600));
	expect(body(kept[1]!)).toBe('4'.repeat(7000));
	expect(body(kept[2]!)).toBe(`${'3'.repeat(400)}\n… (truncated; whole output: tuck_recall {"index":${indices.get(ids[3]!)}})`);
});

test('the deepest floor carries the prompt output and does not claim action or file lists it does not have', () => {
	const s = fixture();
	const draft = tuckObservedDraft(tuck, { branchEntries: s.manager.getBranch(), tokensBefore: s.measure(s.manager.buildSessionProjection().messages), deepest: true }, s.ctx, 0, s.measure);
	if (!draft.compaction) throw new Error(draft.unavailable);
	expect((draft.compaction.details as { deepest?: boolean }).deepest).toBe(true);
	const kept = parseRecords(splitSummary(draft.compaction.summary)!.body).filter(r => r.title === 'Kept-prompt-output');
	expect(kept.map(r => r.text).join('')).toContain(TASK);
	expect(draft.compaction.summary).not.toContain('actions and files listed above');
	expect(draft.compaction.summary).toContain('no list of actions or files was kept');
});

test('a leading "cd DIR &&" does not hide the command a user prompt names', () => {
	const cwd = '/prompt-output-cd', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	manager.appendMessage({ role: 'user', content: 'New telex. Run: telex read rw-builder', timestamp: 0 });
	manager.appendMessage(answer([{ type: 'toolCall', id: 'c0', name: 'bash', arguments: { command: 'cd /work/repo && telex read rw-builder 2>&1' } }], 'toolUse'));
	const id = manager.appendMessage({ role: 'toolResult', toolCallId: 'c0', toolName: 'bash', isError: false, content: [{ type: 'text', text: TASK }], timestamp: 0 });
	manager.appendMessage(answer([{ type: 'text', text: 'Done.' }]));
	const indices = buildGlobalIndexById(manager.getEntries());
	const kept = promptOutputCandidates([manager.getHeader()!, ...manager.getBranch()], indices, () => true);
	expect(kept.map(r => r.sourceIndex)).toEqual([indices.get(id)]);
	expect(kept[0]!.text!.startsWith('bash cd /work/repo && telex read rw-builder 2>&1 (run as a user prompt asked;')).toBe(true);
});

function channel(turns: (string | [command: string, output: string])[]) {
	const cwd = '/prompt-output-channel', manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	const ids: string[] = [];
	for (const [i, turn] of turns.entries()) {
		if (typeof turn === 'string') { ids.push(manager.appendMessage({ role: 'user', content: turn, timestamp: 0 })); continue; }
		manager.appendMessage(answer([{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: turn[0] } }], 'toolUse'));
		ids.push(manager.appendMessage({ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: false, content: [{ type: 'text', text: turn[1] }], timestamp: 0 }));
	}
	const entries = [manager.getHeader()!, ...manager.getBranch()], indices = buildGlobalIndexById(manager.getEntries());
	const kept = (budget: number) => promptOutputCandidates(entries, indices, () => true, { channels: promptChannels(entries), budget, firstUserId: ids[0] });
	return { ids, indices, kept, at: (i: number) => indices.get(ids[i]!)!, channels: promptChannels(entries) };
}
const body = (text: string) => text.slice(text.indexOf('\n') + 1);

test('a channel: every output of the command a "Run:" line names counts, by its lead; a repeated output is skipped', () => {
	const s = channel(['Wait for tasks.', 'New telex. Run: `telex read me`', ['telex read me', 'order one'], ['cd /work && telex read me 2>&1 | tail -40', 'order two'],
		['telex read me', 'order one'], ['telex send me boss done', 'sent'], ['sleep 60; telex read me', 'order three'], ['ls -la', 'files']]);
	expect(s.channels).toEqual(['telex read me']);
	expect(s.kept(16000).map(r => [r.sourceIndex, body(r.text!)])).toEqual([[s.at(3), 'order two'], [s.at(2), 'order one']]);
});

test('a channel shares one cap, newest first: the newest order is clipped, never skipped; older ones past the cap are listed by recall index', () => {
	const s = channel(['Wait for tasks.', 'New telex. Run: telex read me', ['telex read me', 'a'.repeat(600)], ['telex read me', 'b'.repeat(7000)], ['telex read me', 'c'.repeat(600)]]);
	const [newest, clipped, older] = s.kept(5000);
	expect(body(newest!.text!)).toBe('c'.repeat(600));
	// What is left of the cap (4,400), give or take the digits of the locator's offsets.
	expect(Math.abs(body(clipped!.text!).length - 4400)).toBeLessThan(16);
	expect(clipped!.text).toContain(`tuck_recall {"index":${s.at(3)},"offset":`);
	expect(older!.text).toBe(`1 older output of these commands not shown; read one with tuck_recall {"index":N}, newest first: ${s.at(2)}`);
	expect(s.kept(5000)).toHaveLength(3);
	// No room at all: the newest order still rides, as its recall locator.
	const none = s.kept(0);
	expect(none).toHaveLength(2);
	expect(body(none[0]!.text!)).toMatch(/^\n\[pi-tuck: characters 0-600 of 600 are not shown/u);
	expect(none[1]!.text).toContain(`newest first: ${s.at(3)}, ${s.at(2)}`);
});

test('a channel: user turns after the first take their length from the shared cap before older orders; the first turn is charged by the caller', () => {
	const s = channel(['x'.repeat(9000), 'New telex. Run: telex read me', ['telex read me', 'a'.repeat(900)], 'y'.repeat(3000), ['telex read me', 'b'.repeat(900)]]);
	const kept = s.kept(4000);
	expect(body(kept[0]!.text!)).toBe('b'.repeat(900));
	// 4,000 - 900 - 3,000 leaves 100: the older order keeps none of its text, only its locator.
	expect(kept[1]!.text).toBe(`1 older output of these commands not shown; read one with tuck_recall {"index":N}, newest first: ${s.at(2)}`);
});

test('a session with no "Run:" line has no channel: only the first response after the naming prompt counts', () => {
	const s = channel(['Please run npm test again', ['npm test', 'first run'], ['npm test', 'second run']]);
	expect(s.channels).toEqual([]);
});
