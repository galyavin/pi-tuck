// Seeded random-order drain sequence test (Stefan, 25 December): the drain bound and cancel path of the cold cut.
// Every started drain settles; every cancel or timeout ends in one terminal outcome with no send after it.
// Must-fail: removing the drain bound (or the cancel listener) makes a scenario hang or send after the terminal.
// Seed: COLD_DRAIN_SEEDS (default 8). A failing sequence is reported with its seed and full event list.
import { expect, test, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { coldCutStream, COLD_DRAIN_MS } from '../src/cold-cut';
import { mulberry32 } from './random-sessions';

type Scenario = { closeDelayMs: number; cancelAtMs: number | null };

function scenarios(seed: number, count: number): Scenario[] {
	const rng = mulberry32(seed);
	const out: Scenario[] = [];
	for (let i = 0; i < count; i++) {
		const closeDelayMs = [0, 50, 400, COLD_DRAIN_MS + 2000][Math.floor(rng() * 4)];
		const cancelAtMs = rng() < 0.5 ? Math.floor(rng() * (COLD_DRAIN_MS + 1000)) : null;
		out.push({ closeDelayMs, cancelAtMs });
	}
	return out;
}

async function runScenario(s: Scenario) {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const ctl = new AbortController();
	const m = { api: 'openai-completions', provider: 'local', id: 'test' } as any;
	let calls = 0, selected = false;
	const first = createAssistantMessageEventStream();
	const stream = coldCutStream((model, ctx, opt: any) => {
		if (++calls === 1) {
			opt.signal.addEventListener('abort', () => {
				setTimeout(() => {
					first.push({ type: 'error', reason: 'aborted', error: { role: 'assistant', stopReason: 'aborted', content: [] } } as any);
					first.end();
				}, s.closeDelayMs);
			}, { once: true });
			void (async () => {
				await opt.onPayload({ stream: true }, model);
				await opt.onResponse({ status: 200 } as any, model);
				await opt.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, model);
			})();
			return first;
		}
		void (async () => { await opt.onResponse?.({ status: 200 } as any, model); })();
		const second = createAssistantMessageEventStream();
		second.push({ type: 'done', reason: 'stop', message: { role: 'assistant', stopReason: 'stop', content: [] } } as any);
		second.end();
		return second;
	}, () => ({ saved: true, report: () => {}, decide: () => { selected = true; return { messages: [] } as any; } }));
	try {
		const out = stream(m, { messages: [] } as any, { signal: ctl.signal } as any);
		const events: unknown[] = [];
		const done = (async () => { for await (const e of out) events.push(e); })();
		if (s.cancelAtMs !== null) { await vi.advanceTimersByTimeAsync(s.cancelAtMs); ctl.abort(); }
		await vi.advanceTimersByTimeAsync(COLD_DRAIN_MS + 5000);
		await done;
		const terminals = events.filter((e: any) => e.type === 'error' || e.type === 'done').length;
		return { calls, selected, terminals, events, reason: (events.find((e: any) => e.type === 'error') as any)?.reason };
	} finally {
		first.end();
		vi.useRealTimers();
	}
}

// Event alphabet, derived from src/cold-cut.ts (the coldCutStream wrapper):
// payload hook (onPayload, cold-cut.ts:246), response headers (onResponse, :262), progress report
// (onProviderStreamEvent prompt_progress, :267), output chunk before the report (startsOutput, :284),
// close of the stopped request (stop.abort(), :238), cancel (options.signal abort listener, :239),
// deadline (COLD_DRAIN_MS, :240), session shutdown / session moved on (live(), :204, :303), and late
// events after a terminal (the for-await loops guard on `ended`/:335 and `decided`).
// The first test covers payload hook, progress, close, cancel, deadline. The second covers output
// chunk, session shutdown and late events after each terminal.
test('seeded drain sequences: every drain settles; cancel/timeout ends in one terminal outcome with no send after it', async () => {
	const seedCount = Number(process.env.COLD_DRAIN_SEEDS ?? 8);
	const failures: string[] = [];
	for (let seed = 1; seed <= seedCount; seed++) {
		for (const [i, s] of scenarios(seed, 4).entries()) {
			const r = await runScenario(s);
			const label = `seed=${seed} scenario=${i} closeDelayMs=${s.closeDelayMs} cancelAtMs=${s.cancelAtMs}`;
			if (!r.selected) failures.push(`${label}: cut never selected`);
			// A cancel only blocks the send if it lands before the stopped request closes.
			const expectSend = s.closeDelayMs <= COLD_DRAIN_MS && (s.cancelAtMs === null || s.closeDelayMs < s.cancelAtMs);
			if (expectSend && r.calls !== 2) failures.push(`${label}: prompt close, expected the cut request (calls=2), got ${r.calls}`);
			if (!expectSend && r.calls !== 1) failures.push(`${label}: cancel/timeout must not send after the terminal (calls=${r.calls})`);
			if (r.terminals !== 1) failures.push(`${label}: expected exactly one terminal event, got ${r.terminals}`);
			const cancelWins = s.cancelAtMs !== null && s.cancelAtMs < Math.min(s.closeDelayMs, COLD_DRAIN_MS);
			if (!expectSend && r.reason !== (cancelWins ? 'aborted' : 'error')) failures.push(`${label}: expected terminal ${cancelWins ? 'aborted' : 'error'}, got ${r.reason}`);
		}
	}
	expect(failures, failures.join('\n')).toEqual([]);
});

async function runShutdownScenario(shutdownAtMs: number, lateEvents: boolean) {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const m = { api: 'openai-completions', provider: 'local', id: 'test' } as any;
	let calls = 0, liveNow = true;
	const first = createAssistantMessageEventStream();
	const stream = coldCutStream((model, ctx, opt: any) => {
		if (++calls === 1) {
			void (async () => {
				await opt.onPayload({ stream: true }, model);
				await opt.onResponse({ status: 200 } as any, model);
				await opt.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, model);
			})();
			return first;
		}
		const second = createAssistantMessageEventStream();
		second.push({ type: 'done', reason: 'stop', message: { role: 'assistant', stopReason: 'stop', content: [] } } as any);
		second.end();
		return second;
	}, () => ({ saved: true, report: () => {}, live: () => liveNow, decide: () => ({ messages: [] }) as any }));
	try {
		const out = stream(m, { messages: [] } as any, {} as any);
		const events: unknown[] = [];
		const done = (async () => { for await (const e of out) events.push(e); })();
		await vi.advanceTimersByTimeAsync(shutdownAtMs);
		liveNow = false; // session shutdown: live() goes false during the drain
		await vi.advanceTimersByTimeAsync(COLD_DRAIN_MS + 5000);
		if (lateEvents) { first.push({ type: 'error', reason: 'aborted', error: { role: 'assistant', stopReason: 'aborted', content: [] } } as any); first.end(); }
		await done;
		const terminals = events.filter((e: any) => e.type === 'error' || e.type === 'done').length;
		return { calls, terminals, reason: (events.find((e: any) => e.type === 'error') as any)?.reason };
	} finally {
		first.end();
		vi.useRealTimers();
	}
}

test('seeded shutdown/late-event sequences: session moved on ends in one error terminal, no send, late events ignored', async () => {
	const rng = mulberry32(0x5eed);
	const failures: string[] = [];
	for (let i = 0; i < 8; i++) {
		const shutdownAtMs = Math.floor(rng() * COLD_DRAIN_MS);
		const r = await runShutdownScenario(shutdownAtMs, rng() < 0.5);
		const label = `scenario=${i} shutdownAtMs=${shutdownAtMs}`;
		if (r.calls !== 1) failures.push(`${label}: session moved on must not send the cut request (calls=${r.calls})`);
		if (r.terminals !== 1) failures.push(`${label}: expected exactly one terminal event, got ${r.terminals}`);
		if (r.reason !== 'error') failures.push(`${label}: expected terminal error, got ${r.reason}`);
	}
	expect(failures, failures.join('\n')).toEqual([]);
});

test('output chunk before the progress report releases the request: no cut, one terminal', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const m = { api: 'openai-completions', provider: 'local', id: 'test' } as any;
	let calls = 0;
	const first = createAssistantMessageEventStream();
	const stream = coldCutStream((model, ctx, opt: any) => {
		if (++calls === 1) {
			void (async () => {
				await opt.onPayload({ stream: true }, model);
				await opt.onResponse({ status: 200 } as any, model);
				// Output chunk before any progress report: the wrapper must release, not cut.
				await opt.onProviderStreamEvent({ choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] }, model);
				await opt.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, model);
			})();
			first.push({ type: 'done', reason: 'stop', message: { role: 'assistant', stopReason: 'stop', content: [] } } as any);
			first.end();
			return first;
		}
		const second = createAssistantMessageEventStream();
		second.push({ type: 'done', reason: 'stop', message: { role: 'assistant', stopReason: 'stop', content: [] } } as any);
		second.end();
		return second;
	}, () => ({ saved: true, report: () => {}, decide: () => ({ messages: [] }) as any }));
	try {
		const out = stream(m, { messages: [] } as any, {} as any);
		const events: unknown[] = [];
		for await (const e of out) events.push(e);
		expect(calls).toBe(1);
		expect(events.filter((e: any) => e.type === 'done').length).toBe(1);
	} finally {
		first.end();
		vi.useRealTimers();
	}
});
