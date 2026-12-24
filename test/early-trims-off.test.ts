import { expect, test } from 'vitest';
import { harness, receiptOf, type Options } from './budget-fixture';

// Paid models no longer trim early to save money: with the same session and the same growth history, a priced model trims at the same
// positions as a free one. On v1.19.15 the priced run trimmed early at the lean line, so the sequences diverged.
const base: Options = {
	at: 'tool', host: 100, systemTokens: 800, fresh: 3_000, keepRecent: 2_000, complete: 45_000, persist: true, rounds: 48, laterResult: 4_000, noHistory: true,
	limits: { contextWindow: 128_000, maxTokens: 16_384 }, reserveTokens: 16_384, cutAtDefault: true, modelApi: 'openai-completions',
	growth: { kept: 30_000, growth: 1_000, replies: 12 },
	lean: { kept: 30_000, growth: 1_000, replies: 12 },
	compaction: { requestReserve: undefined },
};
const priced = (input: number, output: number) => ({ ...base.limits!, cost: { input, output, cacheRead: input / 10, cacheWrite: 0 } }) as never;

const cutPositions = async (options: Options) => {
	const h = await harness(options);
	try {
		const r = await h.run();
		expect(r.faults, r.probe).toEqual([]);
		expect(r.cuts, r.probe).toBeGreaterThan(1);
		return r.entries.map(entry => (entry as unknown as { tokensBefore: number }).tokensBefore);
	} finally { await h.cleanup(); }
};

test('a priced model trims at the same positions as the same session on a free model', async () => {
	const free = await cutPositions({ ...base, limits: priced(0, 0) });
	const paid = await cutPositions({ ...base, limits: priced(1, 5) });
	expect(paid).toEqual(free);
});
