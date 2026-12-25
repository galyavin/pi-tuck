import { expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { getCurrentTools, type Api, type Model, type TranscriptContext } from '@earendil-works/pi-ai';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { COLD_CUT_REASON } from '../src/cold-cut';
import { COLD_SERVER_ENTRY } from '../src/compaction';
import { harness, receiptOf, type Options } from './budget-fixture';

// The compactor's half of the cold-cache cut: context_with_system arms the request, the server's first progress report decides, and the
// cut is committed as a pending view that the next boundary saves. The stream wrapper itself is covered in cold-cut.test.ts; here the
// scripted transport plays it, calling the same arm the wrapper calls.
const WINDOW = 131_072, RESERVE = 16_384;
const MODEL = 'openai-codex/gpt-6.1-sol';
const base: Options = {
	at: 'tool', host: 100, systemTokens: 800, fresh: 2_000, keepRecent: 2_000, complete: 40_000, persist: true,
	limits: { contextWindow: WINDOW, maxTokens: RESERVE }, reserveTokens: RESERVE, cutAtDefault: true, modelApi: 'openai-completions',
	// A branch whose server has served each carried prompt from its cache.
	growth: { kept: 3_000, growth: 0, replies: 9, cached: true },
	compaction: { requestReserve: undefined, cacheSensitiveModels: [MODEL] },
};
// A context above the cold floor (half the normal trigger line) and below that line.
const big: Options = { ...base, complete: 80_000 };
const tokens = (context: TranscriptContext) => context.messages.reduce((n, m) => n + (m.role === 'system' ? 0 : estimateTokens(m as never)), 0);

/** Runs one prompt; at request `at` the server reports `progress(measured)`. */
async function cold(options: Options, progress: (measured: number) => { total: number; cache: number }, at = 2) {
	const h = await harness(options);
	try {
		const scripted = h.session.agent.streamFunction;
		let request = 0, ctx: Parameters<ReturnType<typeof h.compactionHandle>['inspectState']>[0] | undefined;
		const armed: boolean[] = [], sent: number[] = [], replacements: TranscriptContext[] = [];
		h.observeExtension(pi => pi.on('context_with_system', (_event, c) => { ctx = c; }));
		h.session.agent.streamFunction = (m, c, o) => {
			request++;
			const arm = h.compactionHandle().coldArm(m as Model<Api>, c, o?.sessionId);
			armed.push(Boolean(arm));
			const cut = arm && request === at ? arm.decide(progress(tokens(c))) : undefined;
			if (cut) { replacements.push(cut); expect(arm!.accept!()).toBe(true); }
			sent.push(tokens(cut ?? c));
			return scripted(m, cut ?? c, o);
		};
		const r = await h.run();
		const file = h.manager.getSessionFile();
		const persisted = file ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) as { id?: string; details?: unknown }[] : [];
		return { r, armed, sent, replacements, state: h.compactionHandle().inspectState(ctx!), persisted };
	} finally { await h.cleanup(); }
}

test('a cold start on a warm branch is cut: the cut request goes at once, its calibration pairs with it, and the boundary saves the cut', async () => {
	const { r, armed, sent, state, persisted } = await cold(big, measured => ({ total: measured, cache: 0 }));
	expect(r.faults, r.probe).toEqual([]);
	expect(armed[1], r.probe).toBe(true);
	expect(r.cuts, r.probe).toBe(1);
	const entry = r.entries[0]!;
	expect(receiptOf(entry).reason, r.probe).toBe(COLD_CUT_REASON);
	// The request processes what the cut keeps, not the full context.
	expect(sent[1]!, r.probe).toBeLessThan(20_000);
	expect(r.last?.stopReason, r.probe).toBe('stop');
	// message_end paired the reply's usage with the cut request, not the stopped one: the learned ratio is about 1, not about K / total.
	expect(state.calibrationWindow.at(-1)!, r.probe).toBeGreaterThan(0.8);
	expect(state.calibrationWindow.at(-1)!, r.probe).toBeLessThan(1.25);
	expect(state.pendingCut, r.probe).toBeFalsy();
	expect(persisted.find(e => e.id === entry.id)?.details, r.probe).toEqual(entry.details);
});

test('a cold start below the floor (half the normal trigger line) is not cut, however cold; above it the same branch is cut', async () => {
	const small = await cold(base, measured => ({ total: measured, cache: 0 }));
	expect(small.r.faults, small.r.probe).toEqual([]);
	expect(small.armed[1], small.r.probe).toBe(true);
	expect(small.r.cuts, small.r.probe).toBe(0);
	const large = await cold(big, measured => ({ total: measured, cache: 0 }));
	expect(large.r.faults, large.r.probe).toEqual([]);
	expect(large.r.cuts, large.r.probe).toBe(1);
	expect(receiptOf(large.r.entries[0]!).reason, large.r.probe).toBe(COLD_CUT_REASON);
});

test('a warm start, or a cold part smaller than what the cut keeps, is not cut', async () => {
	for (const cache of [(n: number) => n, (n: number) => n - 1_000]) {
		const { r, armed } = await cold(base, measured => ({ total: measured, cache: cache(measured) }));
		expect(r.faults, r.probe).toEqual([]);
		expect(armed[1], r.probe).toBe(true);
		expect(r.cuts, r.probe).toBe(0);
	}
});

test('on a priced model the cold part must also pay for the rework a cut causes (W); on a free model W is 0', async () => {
	const growth = { ...base.growth!, output: 4_000 };
	const priced = (input: number, output: number) => ({ ...base.limits!, cost: { input, output, cacheRead: input / 10, cacheWrite: 0 } }) as never;
	const free = await cold({ ...big, growth, limits: priced(0, 0) }, measured => ({ total: measured, cache: 0 }));
	expect(free.r.faults, free.r.probe).toEqual([]);
	expect(free.r.cuts, free.r.probe).toBe(1);
	// W = 4.3 x (0.1 x 3k + 0 + 5 x 4k), about 87k: more than the cold part of this 80k context.
	const paid = await cold({ ...big, growth, limits: priced(1, 5) }, measured => ({ total: measured, cache: 0 }));
	expect(paid.r.faults, paid.r.probe).toEqual([]);
	expect(paid.armed[1], paid.r.probe).toBe(true);
	expect(paid.r.cuts, paid.r.probe).toBe(0);
});

test('guards: a branch the cache does not serve, an explicit cutAt and a host reserve are never armed', async () => {
	const cases: Options[] = [
		{ ...base, growth: { kept: 3_000, growth: 0, replies: 9 } },
		{ ...base, cutAtDefault: false, compaction: { requestReserve: undefined, cacheSensitiveModels: [MODEL], cutAt: 1 } },
		{ ...base, compaction: { cacheSensitiveModels: [MODEL] } },
	];
	for (const options of cases) {
		const { r, armed } = await cold(options, measured => ({ total: measured, cache: 0 }));
		expect(r.faults, r.probe).toEqual([]);
		expect(armed, r.probe).toEqual(armed.map(() => false));
		expect(r.cuts, r.probe).toBe(0);
	}
});

test('a stream call that does not carry the armed request disarms it', async () => {
	const h = await harness(base);
	try {
		const scripted = h.session.agent.streamFunction;
		const armed: boolean[] = [];
		h.session.agent.streamFunction = (m, c, o) => {
			const handle = h.compactionHandle();
			// A cache warmer or another caller with a different request first: no arm, and the real request is disarmed too.
			armed.push(Boolean(handle.coldArm(m as Model<Api>, { messages: c.messages.slice(0, -1) } as TranscriptContext, o?.sessionId)));
			armed.push(Boolean(handle.coldArm(m as Model<Api>, c, o?.sessionId)));
			return scripted(m, c, o);
		};
		const r = await h.run();
		expect(r.faults, r.probe).toEqual([]);
		expect(armed, r.probe).toEqual(armed.map(() => false));
	} finally { await h.cleanup(); }
});

test('the first progress report is saved once on the branch, outside the context; a branch that has it arms as saved', async () => {
	const server = { provider: 'openai-codex', api: 'openai-completions', id: 'gpt-6.1-sol' };
	const run = async (resumed: boolean) => {
		const h = await harness(base);
		try {
			if (resumed) h.manager.appendCustomEntry(COLD_SERVER_ENTRY, server);
			const scripted = h.session.agent.streamFunction, saved: boolean[] = [], contexts: TranscriptContext[] = [];
			h.session.agent.streamFunction = (m, c, o) => {
				contexts.push(c);
				const arm = h.compactionHandle().coldArm(m as Model<Api>, c, o?.sessionId);
				if (arm) { saved.push(arm.saved); arm.report(); arm.report(); }
				return scripted(m, c, o);
			};
			const r = await h.run();
			expect(r.faults, r.probe).toEqual([]);
			const entries = h.manager.getBranch().filter(e => e.type === 'custom' && e.customType === COLD_SERVER_ENTRY);
			return { saved, entries, contexts };
		} finally { await h.cleanup(); }
	};
	const fresh = await run(false);
	expect(fresh.saved[0]).toBe(false);
	expect(fresh.entries.map(e => e.type === 'custom' ? e.data : undefined)).toEqual([server]);
	expect(JSON.stringify(fresh.contexts)).not.toContain(COLD_SERVER_ENTRY);
	const resumed = await run(true);
	expect(resumed.saved[0]).toBe(true);
	expect(resumed.entries).toHaveLength(1);
});

test('the mark alone (timings seen, no progress report) saves the server once at the reply end', async () => {
	const server = { provider: 'openai-codex', api: 'openai-completions', id: 'gpt-6.1-sol' };
	const run = async (resumed: boolean) => {
		const h = await harness(base);
		try {
			if (resumed) h.manager.appendCustomEntry(COLD_SERVER_ENTRY, server);
			const scripted = h.session.agent.streamFunction;
			h.session.agent.streamFunction = (m, c, o) => { h.compactionHandle().coldMark()(m as Model<Api>); return scripted(m, c, o); };
			const r = await h.run();
			expect(r.faults, r.probe).toEqual([]);
			return h.manager.getBranch().filter(e => e.type === 'custom' && e.customType === COLD_SERVER_ENTRY).map(e => e.type === 'custom' ? e.data : undefined);
		} finally { await h.cleanup(); }
	};
	expect(await run(false)).toEqual([server]);
	expect(await run(true)).toEqual([server]); // already saved: not written again
});

test.each([true, false])("cold replacement preserves lookup availability when firstCut=%s", async firstCut => {
    const result = await cold({ ...big, liveTools: true, growth: { ...big.growth!, firstCut } }, total => ({ total, cache: 0 }));
    expect(result.r.faults).toEqual([]);
    expect(result.replacements).toHaveLength(1);
    const context = result.replacements[0]!;
    expect(getCurrentTools(context.messages).some(tool => tool.name === "tuck_recall")).toBe(true);
});
