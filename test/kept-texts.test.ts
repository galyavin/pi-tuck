import { expect, test } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { keptTextSections, validKeepTag } from '../src/kept-texts';
import { projectedConversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';

const result = (id: string, text: string, details?: unknown): any => ({
	type: 'message', id, parentId: null, timestamp: '2026-12-01T00:00:00Z',
	message: { role: 'toolResult', toolCallId: `tc-${id}`, toolName: 'bash', isError: false, content: [{ type: 'text', text }], ...(details === undefined ? {} : { details }) },
});
const MARKED = 'Weekly report ready for review.\n';

test('no tags: no kept section', () => {
	const entries = [result('r1', 'some output'), result('r2', 'more output')];
	expect(keptTextSections(entries, entries.length, 250_000)).toBe('');
});

test('a tagged text standing in the result is kept, labeled, under its entry id', () => {
	const entries = [result('r1', `noise\n${MARKED}tail`, { piTuckKeep: [MARKED] })];
	const out = keptTextSections(entries, entries.length, 250_000);
	expect(out).toContain("received through a tool, not the person's words");
	expect(out).toContain('#r1:');
	expect(out).toContain('Weekly report ready for review.');
});

test('a tag that does not stand in the result is dropped', () => {
	const entries = [result('r1', 'unrelated output', { piTuckKeep: ['not in the result'] })];
	expect(keptTextSections(entries, entries.length, 250_000)).toBe('');
});

test('malformed tags are ignored whole', () => {
	for (const bad of ['not an array', [MARKED, ''], [MARKED, 42], [null], 42, null]) {
		const entries = [result('r1', MARKED, { piTuckKeep: bad })];
		expect(keptTextSections(entries, entries.length, 250_000)).toBe('');
	}
	expect(validKeepTag({ piTuckKeep: ['x'] })).toEqual(['x']);
	expect(validKeepTag({ piTuckKeep: 'x' })).toBeNull();
});

test('more than 64 entries: the whole tag is ignored', () => {
	const tag = Array.from({ length: 65 }, (_, i) => `text ${i}`);
	const entries = [result('r1', tag.join('\n'), { piTuckKeep: tag })];
	expect(keptTextSections(entries, entries.length, 250_000)).toBe('');
	const ok = tag.slice(0, 64);
	expect(keptTextSections([result('r1', ok.join('\n'), { piTuckKeep: ok })], 1, 250_000)).not.toBe('');
});

test('the ceiling is shared: many tagged texts shrink together at 250,000', () => {
	const entries: any[] = [];
	for (let i = 0; i < 40; i++) {
		const text = `--- from a${i} at 2026-12-24T00:00:00Z: mail ${i}\n` + 'body line\n'.repeat(400);
		entries.push(result(`r${i}`, text, { piTuckKeep: [text] }));
	}
	const out = keptTextSections(entries, entries.length, 250_000);
	expect(out).toContain('Kept:');
	// The ceiling bounds the escaped record length the renderer fitted.
	expect(Math.ceil(out.length / 4)).toBeLessThanOrEqual(12_000 + 100);
	expect(out).toContain('[clipped]');
});

test('kept texts are off below 128,000 and scale with the window', () => {
	const entries = [result('r1', MARKED, { piTuckKeep: [MARKED] })];
	expect(keptTextSections(entries, entries.length, 127_999)).toBe('');
	expect(keptTextSections(entries, entries.length, 128_000)).not.toBe('');
});

test('the same text tagged twice is kept once, oldest first', () => {
	const entries = [
		result('r1', MARKED, { piTuckKeep: [MARKED] }),
		result('r2', MARKED, { piTuckKeep: [MARKED] }),
	];
	const out = keptTextSections(entries, entries.length, 250_000);
	expect(out.split('Weekly report ready for review.').length - 1).toBe(1);
	expect(out).toContain('#r1:');
	expect(out).not.toContain('#r2:');
});

test('only results before the cut are kept', () => {
	const entries = [result('r1', MARKED, { piTuckKeep: [MARKED] }), result('r2', MARKED, { piTuckKeep: [MARKED] })];
	const out = keptTextSections(entries, 1, 250_000);
	expect(out).toContain('#r1:');
	expect(out).not.toContain('#r2:');
});

test('credential-shaped matches in a kept text are redacted', () => {
	const secret = '--- from a at 2026-12-24T00:00:00Z: note\nkey: sk-abcdefghijklmnop\n';
	const entries = [result('r1', secret, { piTuckKeep: [secret] })];
	const out = keptTextSections(entries, entries.length, 250_000);
	expect(out).not.toContain('sk-abcdefghijklmnop');
	expect(out).toContain('[credential-pattern excluded]');
});

test('when tiers plus the kept part reach the trim line, the tiers alone still ride', () => {
	const WINDOW = 128_000, RESERVE = 16_384;
	const manager = SessionManager.inMemory(join(tmpdir(), 'kept-fallback-proj'));
	const ctx = { sessionManager: manager, cwd: join(tmpdir(), 'kept-fallback-proj'), model: { contextWindow: WINDOW, maxTokens: 8192, provider: 'probe', id: 'probe', api: 'openai-completions' } } as never;
	const real = (m: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(m, ctx as never);
	// Charge only when the kept part rides, so tiers + kept crosses bandOf(room) but tiers alone does not.
	const measure = (m: Parameters<typeof projectedConversationTokens>[0]) => real(m) + (JSON.stringify(m).includes('Kept:') ? 63_500 : 0);
	let clock = 1_700_000_000_000;
	const stamp = () => (clock += 1000);
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (let i = 0; i < 300; i++) {
		manager.appendMessage({ role: 'user', content: `Instruction ${i}: ` + 'word '.repeat(400), timestamp: stamp() });
		if (i < 20) {
			manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: `tc-${i}`, name: 'bash', arguments: { command: `lookup note${i}` } }], api: 'openai-completions', provider: 'probe', model: 'probe', usage, stopReason: 'toolUse', timestamp: stamp() } as any);
			const mail = `--- from sender at 2026-12-24T00:00:00Z: note ${i}\nmarked text ${i}\n`;
			manager.appendMessage({ role: 'toolResult', toolCallId: `tc-${i}`, toolName: 'bash', isError: false, content: [{ type: 'text', text: `noise\n${mail}tail` }], details: { piTuckKeep: [mail] }, timestamp: stamp() } as any);
		}
		manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `Reply ${i}. ` + 'word '.repeat(400) }], api: 'openai-completions', provider: 'probe', model: 'probe', usage, stopReason: 'stop', timestamp: stamp() });
	}
	const before = real(manager.buildSessionProjection().messages);
	const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before }, ctx as never, RESERVE, measure as never, {}, false);
	expect(draft.compaction, draft.unavailable).toBeTruthy();
	expect(draft.compaction!.summary).toContain('Tier1:'); // tiers kept: never less than CORE alone
	expect(draft.compaction!.summary).not.toContain('Kept:'); // kept part dropped, not the whole extra
});

test('the tag survives a save and reload of the session', () => {
	const dir = join(tmpdir(), `kept-texts-${process.pid}`);
	rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
	const sm = SessionManager.create(dir, dir);
	sm.appendMessage({ role: 'user', content: 'hi', timestamp: Date.now() } as any);
	sm.appendMessage({
		role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', isError: false, timestamp: Date.now(),
		content: [{ type: 'text', text: `noise\n${MARKED}tail` }],
		details: { truncation: { truncated: false }, piTuckKeep: [MARKED] },
	} as any);
	const reloaded = SessionManager.open(sm.getSessionFile()!, dir);
	const entries = reloaded.getBranch();
	const toolResult = entries.find((e: any) => e.type === 'message' && e.message.role === 'toolResult') as any;
	expect(toolResult.message.details.truncation).toEqual({ truncated: false });
	expect(toolResult.message.details.piTuckKeep).toEqual([MARKED]);
	expect(keptTextSections(entries as any, entries.length, 250_000)).toContain('Weekly report ready for review.');
	rmSync(dir, { recursive: true, force: true });
});
