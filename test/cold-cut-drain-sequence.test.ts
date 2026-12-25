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
