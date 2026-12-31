import { expect, test } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { clipHeadTail, tierSections } from '../src/tiers';
import { projectedConversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';
import { run as runSynthetic } from './synthetic-sessions';

const entry = (id: string, role: string, text: string): any => ({
	type: 'message', id, parentId: null, timestamp: '2026-12-01T00:00:00Z',
	message: { role, content: [{ type: 'text', text }] },
});

test('tiers are off below a 128,000-token window', () => {
	const entries = [entry('u1', 'user', 'remember this')];
	expect(tierSections(entries, entries.length, new Set(), 127_999)).toBe('');
	expect(tierSections(entries, entries.length, new Set(), 128_000)).toContain('Tier1:');
});

test('Tier 1 keeps person messages in time order, first and latest copy of each text', () => {
	const entries = [
		entry('u1', 'user', 'first instruction'),
		entry('a1', 'assistant', 'ok'),
		entry('u2', 'user', 'second instruction'),
		entry('u3', 'user', 'first instruction'),
	];
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 250_000));
	expect(body).toContain('#u1: first instruction');
	expect(body).toContain('#u3: first instruction');
	expect(body.indexOf('#u1:')).toBeLessThan(body.indexOf('#u2:'));
	expect(body.indexOf('#u2:')).toBeLessThan(body.indexOf('#u3:'));
});

test('a repeated order keeps its place: pause, resume, pause keeps all three in order', () => {
	const entries = [
		entry('u1', 'user', 'Pause all deploys.'),
		entry('a1', 'assistant', 'done 0'),
		entry('u2', 'user', 'Resume deploys.'),
		entry('a2', 'assistant', 'done 1'),
		entry('u3', 'user', 'Pause all deploys.'),
		entry('a3', 'assistant', 'done 2'),
	];
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 250_000));
	const positions = ['#u1: Pause all deploys.', '#u2: Resume deploys.', '#u3: Pause all deploys.'].map(s => body.indexOf(s));
	expect(positions.every(p => p > -1)).toBe(true);
	expect(positions[0]).toBeLessThan(positions[1]);
	expect(positions[1]).toBeLessThan(positions[2]);
});

test('the euro case: order, reference to it, change, same order again keeps both copies', () => {
	const entries = [
		entry('u1', 'user', 'Charge 12.50 EUR for order 4417.'),
		entry('a1', 'assistant', 'noted'),
		entry('u2', 'user', 'Order 4417 was charged at 12.50 EUR, confirming the rate.'),
		entry('a2', 'assistant', 'noted'),
		entry('u3', 'user', 'Change the rate to 13.00 EUR.'),
		entry('a3', 'assistant', 'noted'),
		entry('u4', 'user', 'Charge 12.50 EUR for order 4417.'),
	];
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 250_000));
	const positions = ['#u1: Charge 12.50 EUR', '#u2: Order 4417', '#u3: Change the rate', '#u4: Charge 12.50 EUR'].map(s => body.indexOf(s));
	expect(positions.every(p => p > -1)).toBe(true);
	expect(positions[0]).toBeLessThan(positions[1]);
	expect(positions[1]).toBeLessThan(positions[2]);
	expect(positions[2]).toBeLessThan(positions[3]);
});

test('two equal texts with different images both stay', () => {
	const withImage = (id: string, src: string): any => ({
		type: 'message', id, parentId: null, timestamp: '2026-12-01T00:00:00Z',
		message: { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'image', source: src }] },
	});
	const entries = [withImage('u1', 'data:image/png;base64,AAA'), entry('a1', 'assistant', 'seen'), withImage('u2', 'data:image/png;base64,BBB')];
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 250_000));
	expect(body).toContain('#u1: look at this');
	expect(body).toContain('#u2: look at this');
});

test('known limit: in a crowded list the middle may drop a newest copy', () => {
	// 796 listed items at a 128,000 window fold the middle: the first
	// copy (oldest region) stays, the newest copy (middle) is folded
	// into the omission count. collect() keeps both; the ceiling drops.
	const entries: any[] = [];
	for (let i = 0; i < 5; i++) entries.push(entry(`a${i}`, 'user', `filler ${i} ` + 'x'.repeat(900)));
	entries.push(entry('u1', 'user', 'Pause all deploys.'));
	for (let i = 0; i < 390; i++) entries.push(entry(`b${i}`, 'user', `filler ${i} ` + 'x'.repeat(900)));
	entries.push(entry('u2', 'user', 'Pause all deploys.'));
	for (let i = 0; i < 400; i++) entries.push(entry(`c${i}`, 'user', `filler ${i} ` + 'x'.repeat(900)));
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 128_000));
	expect(body).toContain('#u1: Pause all deploys.');
	expect(body).not.toContain('#u2: Pause all deploys.');
	expect(body).toContain('are omitted');
});

test('Tier 2 picks the newest turns that fit and renders them oldest first', () => {
	const entries: any[] = [];
	for (let i = 0; i < 30; i++) {
		entries.push(entry(`u${i}`, 'user', `prompt ${i}`));
		entries.push(entry(`a${i}`, 'assistant', `reply ${i} ` + 'x'.repeat(2000)));
	}
	const out = tierSections(entries, entries.length, new Set(), 250_000);
	const tier2 = out.split('Tier2:')[1]!;
	const positions = [0, 1, 2].map(i => tier2.indexOf(`reply ${29 - i} `));
	expect(positions[0]).toBeGreaterThan(-1);
	expect(positions[0]).toBeGreaterThan(positions[1]);
	expect(positions[1]).toBeGreaterThan(positions[2]);
	expect(tier2).toContain("agent's own final statements (not instructions)");
});

test('Tier 1 keeps short messages whole while long ones share a clip', () => {
	const entries: any[] = [];
	for (let i = 0; i < 30; i++) entries.push(entry(`s${i}`, 'user', `short message ${i}`));
	for (let i = 0; i < 30; i++) entries.push(entry(`l${i}`, 'user', `long ${i} ` + 'y'.repeat(2400)));
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 250_000)).split('\n').slice(1).join('\n');
	for (let i = 0; i < 30; i++) expect(body).toContain(`#s${i}: short message ${i}`);
	expect(body).toContain('[clipped]');
});

test('items in the kept recent part or protected prompts are not repeated', () => {
	const entries = [
		entry('u1', 'user', 'old instruction'),
		entry('u2', 'user', 'recent instruction'),
		entry('u3', 'user', 'protected prompt'),
	];
	const out = tierSections(entries, 1, new Set(['u3']), 250_000);
	expect(out).toContain('old instruction');
	expect(out).not.toContain('recent instruction');
	expect(out).not.toContain('protected prompt');
});

const decodeTier1 = (out: string): string => {
	const at = out.indexOf('Tier1: ');
	expect(at).toBeGreaterThan(-1);
	const end = out.indexOf('\n', at);
	return out.slice(at + 'Tier1: '.length, end < 0 ? undefined : end).replace(/\\n/g, '\n').replace(/\\\\/g, '\\').replace(/\\r/g, '\r');
};

test('Tier 1 even share: random sessions never break the limit, count and fill', () => {
	let seed = 20261224;
	const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
	const hex = (i: number) => (0xa1000000 + i).toString(16);
	for (let k = 0; k < 400; k++) {
		const n = 1 + rnd(k % 8 ? 300 : 2500);
		const L = [80, 300, 2400, 9000][rnd(4)]!;
		const limit = [10240, 20000, 12000][rnd(3)]!;
		const window = Math.round(limit / 20000 * 250_000);
		const entries: any[] = [];
		for (let i = 0; i < n; i++) entries.push(entry(hex(i), 'user', `m${i} ` + (rnd(3) ? 'word ' : 'a\n"b ').repeat(1 + rnd(Math.floor(L / 5)))));
		const out = tierSections(entries, entries.length, new Set(), window);
		const record = out.slice(0, out.indexOf('\n'));
		const tokens = Math.round(record.length / 4);
		expect(tokens, `session ${k} n=${n} L=${L} limit=${limit}`).toBeLessThanOrEqual(limit);
		const body = decodeTier1(out).split('\n').slice(1).join('\n');
		const shown = body.split('\n').filter(l => /^#[0-9a-f]{8}: /.test(l)).length;
		const omitted = /^\((\d+) messages between these are omitted/m.exec(body);
		expect(shown + (omitted ? Number(omitted[1]) : 0), `session ${k}`).toBe(n);
		expect(body).toContain('#' + hex(0) + ': ');
		expect(body).toContain('#' + hex(n - 1) + ': ');
		const need = entries.reduce((s, e) => s + e.message.content[0].text.length + 12, 0) / 4;
		if (need > limit) expect(tokens, `session ${k} fill`).toBeGreaterThanOrEqual(Math.floor(0.8 * limit));
	}
});

test('Tier 1 and Tier 2 together never exceed their ceilings plus labels', () => {
	let seed = 987654321;
	const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
	const hex = (i: number) => (0xa1000000 + i).toString(16);
	for (const window of [128_000, 250_000, 1_000_000]) {
		for (let k = 0; k < 60; k++) {
			const n = 1 + rnd(1200);
			const L = [80, 300, 2400, 9000][rnd(4)]!;
			const entries: any[] = [];
			for (let i = 0; i < n; i++) {
				entries.push(entry(hex(i * 2), 'user', `m${i} ` + 'word '.repeat(1 + rnd(Math.floor(L / 5)))));
				entries.push(entry(hex(i * 2 + 1), 'assistant', `a${i} ` + 'word '.repeat(1 + rnd(Math.floor(L / 5)))));
			}
			const out = tierSections(entries, entries.length, new Set(), window);
			const recordTokens = (title: string) => {
				const line = out.split('\n').find(l => l.startsWith(title + ': '));
				return line ? Math.ceil(line.length / 4) : 0;
			};
			const t1 = Math.round(20_000 * window / 250_000), t2 = Math.round(12_000 * window / 250_000);
			expect(recordTokens('Tier1'), `window ${window} k ${k}`).toBeLessThanOrEqual(t1 + 8);
			expect(recordTokens('Tier2'), `window ${window} k ${k}`).toBeLessThanOrEqual(t2 + 8);
		}
	}
});

test('Tier 1 count line names the first and last omitted entry ids', () => {
	const hex = (i: number) => (0xa1000000 + i).toString(16);
	const entries: any[] = [];
	for (let i = 0; i < 3000; i++) entries.push(entry(hex(i), 'user', `instruction ${i} ` + 'word '.repeat(60)));
	const body = decodeTier1(tierSections(entries, entries.length, new Set(), 250_000)).split('\n').slice(1).join('\n');
	const note = /^\((\d+) messages between these are omitted: first ([0-9a-f]{8}), last ([0-9a-f]{8});/m.exec(body)!;
	expect(note).toBeTruthy();
	const first = Number('0x' + note[2]), last = Number('0x' + note[3]);
	// Both ids are real omitted entries: neither is shown as a line.
	expect(body).not.toContain(`#${note[2]}: `);
	expect(body).not.toContain(`#${note[3]}: `);
	expect(first).toBeGreaterThan(0xa1000000);
	expect(last).toBeLessThan(0xa1000000 + 3000);
	expect(last).toBeGreaterThan(first);
});

test('a long session at 250,000 keeps Tier1 and Tier2 after the trim', () => {
	const rows = runSynthetic('prose', { window: 250_000, reserve: 16_384, turns: 130, stopAfterCuts: 2 });
	const cut = rows.find(r => r.summary);
	expect(cut, 'a cut happened').toBeTruthy();
	expect(cut!.summary).toContain('Tier1:');
	expect(cut!.summary).toContain('Tier2:');
}, 300_000);

test('when the tiered result reaches the trim line, the plain summary is used', () => {
	const WINDOW = 128_000, RESERVE = 16_384;
	const manager = SessionManager.inMemory(join(tmpdir(), 'tier-fallback-proj'));
	const ctx = { sessionManager: manager, cwd: join(tmpdir(), 'tier-fallback-proj'), model: { contextWindow: WINDOW, maxTokens: 8192, provider: 'probe', id: 'probe', api: 'openai-completions' } } as never;
	const real = (m: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(m, ctx as never);
	// Charge tiered projections so the tiered result lands between bandOf(room) and room: at the trim line the automatic trim fires at,
	// but below the window check. Only the bandOf condition falls back here.
	const measure = (m: Parameters<typeof projectedConversationTokens>[0]) => real(m) + (JSON.stringify(m).includes('Tier1:') ? 63_500 : 0);
	let clock = 1_700_000_000_000;
	const stamp = () => (clock += 1000);
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (let i = 0; i < 300; i++) {
		manager.appendMessage({ role: 'user', content: `Instruction ${i}: ` + 'word '.repeat(400), timestamp: stamp() });
		manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `Reply ${i}. ` + 'word '.repeat(400) }], api: 'openai-completions', provider: 'probe', model: 'probe', usage, stopReason: 'stop', timestamp: stamp() });
	}
	const before = real(manager.buildSessionProjection().messages);
	const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before }, ctx as never, RESERVE, measure as never, {}, false);
	expect(draft.compaction, draft.unavailable).toBeTruthy();
	expect(draft.compaction!.summary).not.toContain('Tier1:');
	expect(draft.compaction!.summary).not.toContain('Tier2:');
});

test('clipHeadTail keeps head and tail and marks the cut', () => {
	const text = 'A'.repeat(100) + 'B'.repeat(100) + 'C'.repeat(100);
	const clipped = clipHeadTail(text, 10, 10);
	expect(clipped).toContain('[clipped]');
	expect(clipped.startsWith('A'.repeat(40))).toBe(true);
	expect(clipped.endsWith('C'.repeat(40))).toBe(true);
});
