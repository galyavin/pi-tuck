// The compactor installs a cold cut only if what it installs is the request that was sent. The planner's own checks catch an edit to the
// shared context (cold-cut-handoff.test.ts); this file reaches the last check behind them by changing what the install converts to.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { COLD_CUT_REASON, coldCutStream } from '../src/cold-cut';
import { harness } from './budget-fixture';

const altered = vi.hoisted(() => ({ on: false }));
vi.mock('@earendil-works/pi-coding-agent', async original => {
	const pi = await original<typeof import('@earendil-works/pi-coding-agent')>();
	return { ...pi, convertToLlm: (messages: any) => { const out = pi.convertToLlm(messages); return altered.on ? [...out, { role: 'user', content: 'not sent', timestamp: 0 }] : out; } };
});

test('publish: an install that converts to something other than the sent request fails the run before anything is saved', async () => {
	const h = await harness({ at: 'tool', host: 100, systemTokens: 800, fresh: 2000, keepRecent: 2000, complete: 80000, persist: true, liveTools: true,
		limits: { contextWindow: 131072, maxTokens: 16384 }, reserveTokens: 16384, cutAtDefault: true, modelApi: 'openai-completions',
		lean: { kept: 3000, growth: 0, replies: 9, cached: true }, compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] } } as any);
	try {
		const original = h.session.agent.streamFunction, accepted: boolean[] = [];
		let n = 0, tools: string[] = [], toolsAtFailure: string[] = [], later: unknown[] = [];
		const native = (m: any, c: any, o: any) => {
			const num = ++n, out = createAssistantMessageEventStream();
			void (async () => {
				if (num === 1) await o.onProviderStreamEvent({ timings: { prompt_n: 1, cache_n: 1 } }, m);
				if (num === 2) {
					// The recall tool is off before the cut (a request without it); the cut's commit stages it.
					h.extension().setActiveTools(h.extension().getActiveTools().filter((t: string) => t !== 'tuck_recall'));
					tools = h.extension().getActiveTools();
					const p = await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m);
					if (p.return_progress) await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, m);
				}
				if (num === 3) {
					await o.onPayload({ stream: true }, m);
					altered.on = true;
					try { await o.onResponse({ status: 200, headers: {} }, m); } finally { altered.on = false; }
					toolsAtFailure = h.extension().getActiveTools();
				}
				if (num > 3) later.push((await o.onPayload({ stream: true }, m))?.return_progress);
				if (o.signal.aborted) { out.push({ type: 'error', reason: 'aborted', error: { role: 'assistant', stopReason: 'aborted', content: [] } } as any); out.end(); return; }
				for await (const e of await original(m, c, o)) out.push(e);
				out.end();
			})().catch(() => out.end());
			return out;
		};
		const arm = h.compactionHandle().coldArm;
		h.session.agent.streamFunction = coldCutStream(native as any, (m, c, s) => {
			const a = arm(m, c, s);
			return a && { ...a, accept: () => { let ok = false; try { ok = a.accept!(); return ok; } finally { accepted.push(ok); } } };
		}, h.compactionHandle().coldMark);
		const r = await h.run();
		const saved = readFileSync(h.manager.getSessionFile()!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		expect(accepted).toEqual([false]);
		expect(r.faults.join('\n')).toContain('cold-cache cut not installed: the installed cut is not the request that was sent');
		expect([r.aborts, saved.filter(e => e.type === 'compaction' && e.details?.diagnosticReceipt?.reason === COLD_CUT_REASON).length]).toEqual([1, 0]);
		// The tools the failed install staged are gone at once, not only at the next settle.
		expect(tools).not.toContain('tuck_recall');
		// Checked when the install fails. Later, the run's own end re-syncs the history tools as it does after any run.
		expect(toolsAtFailure).toEqual(tools);
		// A failed install turns the field off for this model in this process: the next run's request does not ask.
		const armed = n;
		await h.run();
		expect(n).toBeGreaterThan(armed);
		expect(later.every(x => x === undefined), JSON.stringify(later)).toBe(true);
	} finally { await h.cleanup(); }
});
