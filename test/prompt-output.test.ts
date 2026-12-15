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
	expect(kept[1]!.text!.startsWith('bash telex read rw-builder 2>&1 (matched a recorded command;')).toBe(true);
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
	expect(kept[0]!.text!.startsWith('bash cd /work/repo && telex read rw-builder 2>&1 (matched a recorded command;')).toBe(true);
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
	return { entries, manager, ids, indices, kept, at: (i: number) => indices.get(ids[i]!)!, channels: promptChannels(entries) };
}
const body = (text: string) => text.slice(text.indexOf('\n') + 1);

test('a channel: every output of the command a "Run:" line names counts, by its lead; a repeated output is skipped', () => {
	const s = channel(['Wait for tasks.', 'New telex. Run: `telex read me`', ['telex read me', 'order one'], ['cd /work && telex read me 2>&1 | tail -40', 'order two'],
		['telex read me', 'order one'], ['telex send me boss done', 'sent'], ['sleep 60; telex read me', 'order three'], ['ls -la', 'files']]);
	expect(s.channels).toEqual(['telex read me']);
	expect(s.kept(16000).map(r => [r.sourceIndex, body(r.text!)])).toEqual([[s.at(6), 'order three'], [s.at(3), 'order two'], [s.at(2), 'order one']]);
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

const wake = 'New task. Run: inbox read jade';
const delayed = 'sleep 25; inbox read jade 2>&1 | tail -30';

test('literal delay retains the recorded command, unique source and result across unresolved trims', () => {
	const s = channel([wake, [delayed, TASK], ['ls -l', 'work']]);
	for (let i = 0; i < 3; i++) {
		const [row] = s.kept(4096);
		expect(row?.sourceIndex).toBe(s.at(1));
		expect(row?.text).toBe(`bash ${delayed} (matched a recorded command; output as recorded at #${s.at(1)}):\n${TASK}`);
		s.manager.appendCompaction('previous', s.ids[2]!, 1000);
		s.entries.push(s.manager.getBranch().at(-1)!);
	}
	s.manager.appendMessage(answer([{ type: 'text', text: 'Finished.' }]));
	const history = s.manager.getBranch();
	expect(promptOutputCandidates(s.entries, s.indices, () => true, { channels: s.channels, budget: 4096, history })).toEqual([]);
	s.entries.push(history.at(-1)!);
	expect(s.kept(4096)).toEqual([]);
});

test('delayed lookup ignores unbound, ambiguous, failed and duplicate sources', () => {
	for (const cmd of ['echo sleep 25; inbox read jade', 'sleep 1; inbox read jade2', 'sleep 1; inbox read jade; echo ok',
		'sleep 1 && inbox read jade | other', 'sleep 1 || inbox read jade', 'sleep 1; inbox read $name', 'sleep 1; inbox read jade\nother',
		'sleep 1; inbox read jade && edit file', 'sleep 1; inbox read jade | tail -2; other']) {
		expect(channel([wake, [cmd, TASK]]).kept(4096), cmd).toEqual([]);
	}
	expect(channel(['Example Run: inbox read jade', [delayed, TASK]]).kept(4096)).toEqual([]);
	expect(channel([[delayed, TASK], wake]).kept(4096)).toEqual([]);
	expect(channel([wake, [delayed, TASK], [delayed, TASK]]).kept(4096)).toHaveLength(1);
	const s = channel([wake, [delayed, TASK]]);
	const result = s.entries.at(-1)!;
	if (result.type !== 'message' || result.message.role !== 'toolResult') throw Error();
	result.message.isError = true;
	expect(s.kept(4096)).toEqual([]);
	result.message.isError = false;
	s.entries.push(result);
	expect(s.kept(4096)).toEqual([]);
});

test('a new role or cancellation clears a wait, a direct amendment keeps its context', () => {
	const s = channel([wake, [delayed, TASK], 'You now review only.', wake, ['sleep 2 && inbox read jade', 'Review only']]);
	expect(s.kept(4096).map(r => r.sourceIndex)).toEqual([s.at(4)]);
	expect(channel([wake, [delayed, TASK], 'Cancel the task.']).kept(4096)).toEqual([]);
	const direct = channel([wake, [delayed, TASK], ['cd /repo && inbox read jade', 'Cancel']]);
	expect(direct.kept(4096).map(r => body(r.text!))).toEqual(['Cancel', TASK]);
});

test('oversized escaped delivery keeps its locator without evicting recent direct text', () => {
	const s = channel([wake, ['inbox read jade', 'keep'.repeat(200)], [delayed, '\n"'.repeat(50000)]]);
	const rows = s.kept(1400);
	expect(rows[0]?.text).toContain(`tuck_recall {"index":${s.at(2)}`);
	expect(body(rows[1]!.text!)).toBe('keep'.repeat(200));
});

test('two delayed deliveries preserve the brief behind its amendment in the same exchange', () => {
	const s = channel([wake, [delayed, TASK], wake, [delayed, 'Use milliseconds']]);
	expect(s.kept(4096).map(r => body(r.text!))).toEqual(['Use milliseconds', TASK]);
});

test('a failed chain following a delay keeps explicit failure attribution before earlier evidence', () => {
	const s = channel([wake, [delayed, TASK], ['inbox read jade; grep missing file', 'Cancel. File missing.']]);
	const failure = s.entries.at(-1)!;
	if (failure.type !== 'message' || failure.message.role !== 'toolResult') throw Error();
	failure.message.isError = true;
	const rows = s.kept(4096);
	expect(rows.map(r => r.sourceIndex)).toEqual([s.at(2), s.at(1)]);
	expect(rows[0]?.text).toContain('Failed bash command');
	expect(body(rows[0]!.text!)).toBe('Cancel. File missing.');
	expect(promptOutputCandidates(s.entries, s.indices, e => e.id !== failure.id, { channels: s.channels, budget: 4096 })).toEqual([]);
	const history = s.manager.getBranch();
	const native = promptOutputCandidates(history.slice(0, -2), s.indices, () => true, { channels: s.channels, budget: 4096, history });
	expect(native.map(r => r.sourceIndex)).toEqual([s.at(1)]);
});

test('a clipped failure suppresses the prior wait, and a failure alone never enters the delayed path', () => {
	const chain: [string, string] = ['inbox read jade; false', 'Cancel'.repeat(5000)];
	for (const s of [channel([wake, [delayed, TASK], chain]), channel([wake, chain])]) {
		const failure = s.entries.at(-1)!;
		if (failure.type !== 'message' || failure.message.role !== 'toolResult') throw Error();
		failure.message.isError = true;
		const rows = s.kept(950);
		if (s.ids.length === 2) expect(rows).toEqual([]);
		else {
			expect(rows.map(r => r.sourceIndex)).toEqual([s.at(2)]);
			expect(rows[0]?.text).toContain(`tuck_recall {"index":${s.at(2)}`);
		}
	}
});
