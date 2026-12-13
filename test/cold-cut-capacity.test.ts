// The cold-cut wrapper inside the capacity boundary, in index.ts's production order: capacity.provider(coldCutStream(adapter)). With no
// verified capacity snapshot both requests keep the adapter's max_completion_tokens; with one, both carry it as max_tokens and the
// clamped window. Either way exactly one cut is made. Two drivers: the Pi harness with the installed pi-ai (stefan's probe, ported), and
// a labelled direct driver that runs the same composition on any pi-ai (PIAI_DIR, as in cold-cut-contract.test.ts; the study pin is
// Pi 1.9.0 with pi-ai 1.9.0). No provider traffic: an injected fetch answers every request.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, expect, test } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { streamSimple as installedStream } from '@earendil-works/pi-ai/api/openai-completions';
import { COLD_CUT_REASON, coldCutStream, type ColdArm } from '../src/cold-cut';
import { ServerCapacity } from '../src/server-capacity';
import { harness } from './budget-fixture';

const PIAI_DIR = process.env.PIAI_DIR;
const ADAPTER = PIAI_DIR ? pathToFileURL(join(PIAI_DIR, 'dist/api/openai-completions.js')).href
	: new URL('../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js', import.meta.url).href;
const version = (JSON.parse(readFileSync(PIAI_DIR ? join(PIAI_DIR, 'package.json') : new URL('../node_modules/@earendil-works/pi-ai/package.json', import.meta.url), 'utf8')) as { version: string }).version;
let streamSimple: any;
beforeAll(async () => { streamSimple = (await import(ADAPTER)).streamSimple; });

const sse = (events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
const stubFetch = (wire: unknown[][]) => async (_url: unknown, init: { body: string }) => {
	const b = JSON.parse(init.body);
	wire.push([b.max_tokens, b.max_completion_tokens, Boolean(b.return_progress)]);
	return sse([...(b.return_progress ? [{ prompt_progress: { total: 80000, cache: 0 }, choices: [] }] : []),
		{ choices: [{ index: 0, delta: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5000, completion_tokens: 2, total_tokens: 5002 } }]);
};
/** A capacity snapshot verified for `model` with a 120,000-token limit (the shape ServerCapacity freezes after a check). */
const verify = (cap: ServerCapacity, m: any) => { (cap as any).snapshot = { generation: 0, ref: `${m.provider}/${m.id}`, api: m.api, base: m.baseUrl,
	wire: (m.baseUrl ?? '').replace(/[/]+$/, ''), declared: m.contextWindow, limit: 120000, lowered: true }; };

const OPTIONS = {
	at: 'tool', host: 100, systemTokens: 800, fresh: 2000, keepRecent: 2000, complete: 80000, persist: true,
	limits: { contextWindow: 131072, maxTokens: 16384 }, reserveTokens: 16384, cutAtDefault: true, modelApi: 'openai-completions',
	lean: { kept: 3000, growth: 0, replies: 9, cached: true }, compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] },
} as const;

test.each([false, true])('composition (Pi harness, installed pi-ai): capacity.provider(cold), verified route = %s', async verified => {
	const h = await harness(OPTIONS as any);
	try {
		const cap = new ServerCapacity({ agentDir: h.dir } as any);
		const adapter = h.session.agent.streamFunction, wire: unknown[][] = [], windows: number[] = [], inputs: number[] = [], accepted: boolean[] = [];
		const native = (m: any, c: any, o: any) => {
			windows.push(m.contextWindow);
			if (windows.length === 1) { void o.onProviderStreamEvent({ timings: { prompt_n: 1, cache_n: 1 } }, m); return adapter(m, c, o); }
			return installedStream({ ...m, baseUrl: m.baseUrl || 'https://local.invalid/v1', compat: { ...m.compat, maxTokensField: 'max_completion_tokens' } }, c,
				{ ...o, apiKey: 'stub', maxRetries: 0, fetch: stubFetch(wire) as any });
		};
		const arm = h.compactionHandle().coldArm;
		const cold = coldCutStream(native as any, (m, c, s) => {
			const a = arm(m, c, s);
			return a && { ...a, accept: () => { let ok = false; try { ok = a.accept!(); return ok; } finally { accepted.push(ok); } } };
		}, h.compactionHandle().coldMark);
		const composed = cap.provider(cold);
		h.session.agent.streamFunction = (m: any, c: any, o: any) => {
			if (verified) verify(cap, m);
			return composed(m, c, { ...o, onPayload: async (p: any, mm: any) => { inputs.push(p.max_completion_tokens); return (await o.onPayload?.(p, mm)) ?? p; } });
		};
		await h.run();
		expect(accepted).toEqual([true]);
		expect(wire).toHaveLength(2);
		for (const [i, [maxTokens, maxCompletion]] of wire.entries()) {
			expect(inputs[i]).toBe(16384);
			expect(verified ? maxTokens : maxCompletion).toBe(16384);
			expect(verified ? maxCompletion : maxTokens).toBeUndefined();
		}
		expect(wire.map(w => w[2])).toEqual([true, false]);
		expect(windows[2]).toBe(verified ? 120000 : 131072);
		const saved = readFileSync(h.manager.getSessionFile()!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		expect(saved.filter(e => e.type === 'compaction' && e.details?.diagnosticReceipt?.reason === COLD_CUT_REASON)).toHaveLength(1);
	} finally { await h.cleanup(); }
});

test.each([false, true])('composition (direct driver, pi-ai from PIAI_DIR or installed): capacity.provider(cold), verified route = %s', async verified => {
	const m = { id: 'm', name: 'm', api: 'openai-completions', provider: 'local', baseUrl: 'https://local.invalid/v1', reasoning: false, input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131072, maxTokens: 16384, compat: { maxTokensField: 'max_completion_tokens' } } as any;
	const context = (n: number) => ({ systemPrompt: 'system', messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `m${i}`, timestamp: 0 })) }) as any;
	const cap = new ServerCapacity({ agentDir: '/nonexistent-pi-tuck-test' } as any);
	if (verified) verify(cap, m);
	const wire: unknown[][] = [], windows: number[] = [];
	let accepts = 0, decides = 0;
	const arm: ColdArm = { saved: true, report() {}, decide: p => { decides++; return p.cache < p.total ? context(1) : undefined; }, accept: () => { accepts++; return true; } };
	const native = (model: any, c: any, o: any) => { windows.push(model.contextWindow); return streamSimple(model, c, { ...o, apiKey: 'stub', maxRetries: 0, fetch: stubFetch(wire) }); };
	const composed = cap.provider(coldCutStream(native, () => arm));
	const events: any[] = [];
	for await (const e of composed(m, context(5), { maxTokens: 16384, onPayload: async (p: any) => p } as any) as any) events.push(e);
	console.warn(JSON.stringify({ version, verified, wire, windows, accepts }));
	expect([decides, accepts, events.at(-1)?.type]).toEqual([1, 1, 'done']);
	expect(wire).toEqual(verified ? [[16384, undefined, true], [16384, undefined, false]] : [[undefined, 16384, true], [undefined, 16384, false]]);
	expect(windows).toEqual(verified ? [120000, 120000] : [131072, 131072]);
});
