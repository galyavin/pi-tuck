import { expect, test } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { capStopNotice, installCompaction } from '../src/compaction';
import { bandOf } from '../src/budget';
import { piContextSafetyMargin, stoppedReplyRoom } from '../src/request-capacity';

// 1.7.0: after a length stop the reply room grows to min(maxTokens, 2x the stopped output), by Pi's clamp math; with no stop nothing changes.
// Reply-room guard: only a room-caused stop counts - output at least 90% of (window - margin - prompt) of that same reply.
const studio = { provider: 'mac-studio', id: 'main', api: 'openai-completions', contextWindow: 272_000, maxTokens: 65_536, reasoning: true };
const reply = (output: number, stopReason = 'stop', model = studio, thinkingOnly = false, input = 1_000) => ({ type: 'message', message: {
	role: 'assistant', api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: 1,
	content: thinkingOnly ? [{ type: 'thinking', thinking: 'still thinking' }] : [{ type: 'text', text: 'done' }],
	usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
// Prompt that makes a stop of `output` exactly room-caused at the given window and margin.
const roomPrompt = (window: number, margin: number, output: number) => window - margin - output;

async function fixture(branch: unknown[], model = studio) {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const pi = {
		on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), h]); return () => {}; },
		registerCommand: () => {}, registerTool: () => {}, getActiveTools: () => [], getAllTools: () => [], appendEntry: () => {}, getThinkingLevel: () => 'high',
	} as unknown as ExtensionAPI;
	const handle = await installCompaction(pi, {});
	const notices: string[] = [];
	const ctx = {
		hasUI: true, cwd: '/w', model, ui: { notify: (m: string) => notices.push(m), setFooter: () => {}, setStatus: () => {} },
		sessionManager: { getBranch: () => branch, getEntries: () => branch, getSessionName: () => undefined, getSessionId: () => 's', getLeafId: () => null },
		getContextUsage: () => undefined,
	};
	const fire = async (name: string, event: unknown = {}) => { for (const h of handlers.get(name) ?? []) { try { await h(event, ctx); } catch { /* other handlers need a fuller context */ } } };
	await fire('session_start');
	return { cut: () => handle.cutPoint(ctx as never), fire, notices };
}

test('no length stop: the trim point is the 1.6.0 one, whatever the replies were', async () => {
	for (const branch of [[], [reply(20_000), reply(64_000)], [reply(5_000, 'stop', { ...studio, id: 'other' })]]) {
		const f = await fixture(branch);
		expect(f.cut()).toBe(bandOf(272_000 - 16_384));
	}
	expect(stoppedReplyRoom([reply(64_000) as never], studio, 272_000, 4_096)).toBeUndefined();
	// A length stop of another model does not count.
	expect(stoppedReplyRoom([reply(16_000, 'length', { ...studio, id: 'other' }) as never], studio, 272_000, 4_096)).toBeUndefined();
});

test('a 16k stop gives about 32k of reply room by Pi math', async () => {
	const margin = await piContextSafetyMargin();
	const f = await fixture([reply(16_384, 'length', studio, false, roomPrompt(272_000, margin, 16_384))]);
	const room = 272_000 - margin - 32_768;
	expect(f.cut()).toBe(bandOf(room));
	// Pi gives a request min(maxTokens, window - input - margin): at the room that is 32,768.
	expect(Math.min(studio.maxTokens, 272_000 - room - margin)).toBe(32_768);
});

test('the raise is bounded by maxTokens, and by half of what Pi can give a request on a small window', () => {
	expect(stoppedReplyRoom([reply(65_536, 'length', studio, false, roomPrompt(272_000, 4_096, 65_536)) as never], studio, 272_000, 4_096)).toBe(65_536);
	expect(stoppedReplyRoom([reply(40_000, 'length', studio, false, roomPrompt(272_000, 4_096, 40_000)) as never], studio, 272_000, 4_096)).toBe(65_536);
	expect(stoppedReplyRoom([reply(4_000, 'length', studio, false, roomPrompt(272_000, 4_096, 4_000)) as never, reply(9_000, 'length', studio, false, roomPrompt(272_000, 4_096, 9_000)) as never], studio, 272_000, 4_096)).toBe(18_000);
	const small = { ...studio, contextWindow: 32_768, maxTokens: 16_384 };
	expect(stoppedReplyRoom([reply(12_000, 'length', small, false, roomPrompt(32_768, 4_096, 12_000)) as never], small, 32_768, 4_096)).toBe(14_336);
});

test('a raise below the reserve leaves the trim point as it was', async () => {
	// A 4k stop asks for 8k of reply room; the 16,384 reserve already gives more.
	const f = await fixture([reply(4_000, 'length', studio, false, roomPrompt(272_000, 4_096, 4_000))]);
	expect(f.cut()).toBe(bandOf(272_000 - 16_384));
});

test('a thinking-only stop exactly at the configured cap says so, with the setting and the file', async () => {
	const stopped = reply(65_536, 'length', studio, true);
	const f = await fixture([stopped]);
	await f.fire('agent_start');
	await f.fire('message_end', { message: stopped.message });
	await f.fire('agent_settled');
	expect(f.notices).toHaveLength(1);
	expect(f.notices[0]).toMatch(/^pi-tuck: mac-studio\/main used its whole reply cap \(maxTokens 65,536\) while still thinking, before any answer or tool call\. The cap is maxTokens for this model in \S*models\.json\. A lower thinking level, or a task that writes to files as it goes, usually helps more than a bigger cap\. The unfinished response is saved in the session\.$/);
	expect(capStopNotice('p/m', 65_536, '~/.pi/agent/models.json')).toContain('in ~/.pi/agent/models.json.');
	// Below the cap: the old notice.
	const short = reply(30_000, 'length', studio, true), g = await fixture([short]);
	await g.fire('agent_start');
	await g.fire('message_end', { message: short.message });
	await g.fire('agent_settled');
	expect(g.notices[0]).toContain('exhausted its output allowance');
});

// Reply-room guard (must-fail on 1.20.0's stoppedReplyRoom, which counted any length stop of this model).
test('a cap stop with free room gives no raise', () => {
	// Output 32,768 at prompt 1,000 on a 272,000 window: the cap bound it, room was free.
	expect(stoppedReplyRoom([reply(32_768, 'length') as never], studio, 272_000, 4_096)).toBeUndefined();
});

test("a room stop gives today's raise", () => {
	// The held room-caused case: prompt 206,319, output 19,711, window 230,000.
	expect(stoppedReplyRoom([reply(19_711, 'length', studio, false, 206_319) as never], studio, 230_000, 4_096)).toBe(39_422);
});

test("a branch with both raises from the room stop's output only", () => {
	const branch = [reply(32_768, 'length') as never, reply(19_711, 'length', studio, false, 206_319) as never];
	expect(stoppedReplyRoom(branch, studio, 230_000, 4_096)).toBe(39_422);
});

test('a reply without usable usage gives no raise', () => {
	const noPromptFields = { type: 'message', message: { role: 'assistant', api: studio.api, provider: studio.provider, model: studio.id, stopReason: 'length', timestamp: 1, content: [{ type: 'text', text: 'done' }], usage: { output: 20_000 } } };
	expect(stoppedReplyRoom([noPromptFields as never], studio, 272_000, 4_096)).toBeUndefined();
	const noUsage = { type: 'message', message: { role: 'assistant', api: studio.api, provider: studio.provider, model: studio.id, stopReason: 'length', timestamp: 1, content: [{ type: 'text', text: 'done' }] } };
	expect(stoppedReplyRoom([noUsage as never], studio, 272_000, 4_096)).toBeUndefined();
});

test("another model's room stop does not count", () => {
	const other = { ...studio, id: 'other' };
	expect(stoppedReplyRoom([reply(19_711, 'length', other, false, 206_319) as never], studio, 230_000, 4_096)).toBeUndefined();
});

test("the thrash trigger's cap after a cap stop equals its cap with no stop", async () => {
	// A thrashing branch: a read, a cut, the same unchanged read again soon after it.
	const read = (id: string) => [
		{ type: 'message', message: { role: 'assistant', api: studio.api, provider: studio.provider, model: studio.id, stopReason: 'toolUse', timestamp: 1, content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'src/a.ts' } }], usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1_010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
		{ type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, timestamp: 1, content: [{ type: 'text', text: 'export const a = 1;' }] } },
	];
	const cut = { type: 'compaction', id: 'cut-1', parentId: null, timestamp: 1, summary: 'Earlier work, summarized.', firstKeptEntryId: '', tokensBefore: 1_000, details: { compactor: 'pi-tuck', version: 2, adapter: 'standalone', keptUserTurns: 0 } };
	const base = [...read('r1'), cut, ...read('r2')];
	const plain = await fixture(base as never[]);
	const withCapStop = await fixture([...base, reply(32_768, 'length')] as never[]);
	expect(plain.cut()).toBeDefined();
	expect(withCapStop.cut()).toBe(plain.cut());
});
