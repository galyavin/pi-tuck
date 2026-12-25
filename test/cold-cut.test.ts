import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEvent, type Model, type SimpleStreamOptions, type TranscriptContext } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { COLD_CUT_REASON, coldCutStream, hitShare, lastCutWasCold, serverTimings, warmSinceColdCut, type ColdArm } from '../src/cold-cut';

const usage = (input: number, cacheRead = 0) => ({ input, output: 0, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
/** A reply with this prompt, `cached` of it read from the cache. */
const reply = (prompt: number, cached = 0) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop', api: 'a', provider: 'p', model: 'm', timestamp: 0, usage: usage(prompt - cached, cached) } });
const cut = (reason = 'tool-loop') => ({ type: 'compaction', details: { diagnosticReceipt: { reason } } });
const branch = (...e: unknown[]) => e as SessionEntry[];
/** n replies growing by 1,000 a request, each reading the whole previous prompt from the cache. */
const warm = (n: number, from = 40_000) => Array.from({ length: n }, (_, i) => reply(from + i * 1000, i ? from + (i - 1) * 1000 : 0));

test('hit share: in-epoch pairs only, a shrunk prompt is a cut and not a cold cache, too few pairs measure nothing', () => {
	expect(hitShare(branch(...warm(3)))).toBeUndefined(); // 2 pairs
	expect(hitShare(branch(...warm(4)))).toBe(1);
	// A cold request inside the epoch lowers it.
	const cold = branch(...warm(4), reply(44_000, 0));
	expect(hitShare(cold)).toBeCloseTo((40_000 + 41_000 + 42_000) / (40_000 + 41_000 + 42_000 + 43_000));
	// A shrunk prompt (a cut carried before its entry is saved) starts a new epoch: its zero cache read is not counted.
	expect(hitShare(branch(...warm(4), reply(10_000, 0), reply(11_000, 10_000)))).toBe(1);
	// The pair across a compaction entry is not counted either.
	expect(hitShare(branch(...warm(4), cut(), reply(43_500, 0), reply(44_000, 43_500)))).toBe(1);
	// Only the last 8 pairs count: an old cold pair ages out.
	const aged = branch(reply(40_000), reply(41_000, 0), ...Array.from({ length: 8 }, (_, i) => reply(42_000 + i * 1000, 41_000 + i * 1000)));
	expect(hitShare(aged)).toBe(1);
	expect(hitShare(branch(...aged.slice(0, -1)))).toBeLessThan(1);
});

test('one cold-cut per epoch: after one, a warm request is needed before another', () => {
	expect(warmSinceColdCut(branch(...warm(4)))).toBe(true);
	expect(warmSinceColdCut(branch(...warm(4), cut()))).toBe(true);
	expect(warmSinceColdCut(branch(...warm(4), cut(COLD_CUT_REASON), reply(9_000, 0)))).toBe(false);
	expect(warmSinceColdCut(branch(...warm(4), cut(COLD_CUT_REASON), reply(9_000, 0), reply(9_500, 1_000)))).toBe(false);
	expect(warmSinceColdCut(branch(...warm(4), cut(COLD_CUT_REASON), reply(9_000, 0), reply(9_500, 9_000)))).toBe(true);
	expect(lastCutWasCold(branch(...warm(4), cut(COLD_CUT_REASON), reply(9_000)))).toBe(true);
	expect(lastCutWasCold(branch(cut(COLD_CUT_REASON), cut()))).toBe(false);
});

test('the mark is a timings object with prompt_n and cache_n', () => {
	expect(serverTimings({ choices: [], timings: { prompt_n: 10, prompt_ms: 3, cache_n: 4 } })).toBe(true);
	expect(serverTimings({ timings: { prompt_n: 10 } })).toBe(false);
	expect(serverTimings({ system_fingerprint: 'b1234-abc' })).toBe(false);
	expect(serverTimings(null)).toBe(false);
});

// A scripted Chat Completions transport: it runs the payload hook, sends raw chunks to the stream-event hook and answers.
type Script = { progress?: { total: number; cache: number }; timings?: boolean; fail?: boolean; text?: string; final?: Record<string, unknown> };
const model = (provider = 'mac-studio', id = 'main') => ({ provider, id, api: 'openai-completions' } as unknown as Model<Api>);
const context = (n: number) => ({ messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `m${i}`, timestamp: 0 })) } as unknown as TranscriptContext);
function transport(script: (call: number, payload: Record<string, unknown>, context: TranscriptContext) => Script) {
	const calls: { context: TranscriptContext; options?: SimpleStreamOptions; payload: Record<string, unknown>; stream: ReturnType<typeof createAssistantMessageEventStream> }[] = [];
	const native = (m: Model<Api>, ctx: TranscriptContext, options?: SimpleStreamOptions) => {
		const stream = createAssistantMessageEventStream();
		const call = { context: ctx, options, payload: {} as Record<string, unknown>, stream };
		calls.push(call);
		void (async () => {
			const base = { model: m.id, stream: true, messages: ctx.messages.length };
			call.payload = ((await options?.onPayload?.(base, m)) ?? base) as Record<string, unknown>;
			const s = script(calls.length, call.payload, ctx);
			const message: AssistantMessage = { role: 'assistant', content: [], stopReason: 'stop', api: m.api, provider: m.provider, model: m.id, timestamp: 0, usage: usage(ctx.messages.length) };
			if (s.fail) { message.stopReason = 'error'; message.errorMessage = '400 unknown field'; stream.push({ type: 'error', reason: 'error', error: message }); stream.end(); return; }
			await options?.onResponse?.({ status: 200, headers: {} }, m); // the adapter's order: payload, response headers, events
			stream.push({ type: 'start', partial: message });
			if (s.progress && call.payload.return_progress === true) await options?.onProviderStreamEvent?.({ choices: [{ delta: {} }], prompt_progress: { ...s.progress, processed: 0, time_ms: 1 } }, m);
			if (options?.signal?.aborted) { const aborted = { ...message, stopReason: 'aborted' as const }; stream.push({ type: 'error', reason: 'aborted', error: aborted }); stream.end(); return; }
			await options?.onProviderStreamEvent?.({ choices: [{ delta: { content: s.text ?? 'hi' } }] }, m);
			const text = { type: 'text' as const, text: s.text ?? 'hi' };
			const done = { ...message, content: [text] };
			stream.push({ type: 'text_start', contentIndex: 0, partial: done });
			stream.push({ type: 'text_delta', contentIndex: 0, delta: text.text, partial: done });
			stream.push({ type: 'text_end', contentIndex: 0, content: text.text, partial: done });
			await options?.onProviderStreamEvent?.(s.final ?? { choices: [{ delta: {}, finish_reason: 'stop' }], ...(s.timings ? { timings: { prompt_n: 1, prompt_ms: 1, cache_n: 0 } } : {}) }, m);
			stream.push({ type: 'done', reason: 'stop', message: done });
			stream.end();
		})();
		return stream;
	};
	return { calls, native };
}
/** An arm as the compactor gives it: `saved` from the branch, `report` counted; it installs every cut whose request is answered. */
const arm = (decide: ColdArm['decide'], saved = false, reports = { n: 0 }): ColdArm => ({ saved, report: () => { reports.n++; }, decide, accept: () => true });
const drain = async (stream: AsyncIterable<AssistantMessageEvent>) => { const out: AssistantMessageEvent[] = []; for await (const e of stream) out.push(e); return out; };
const shape = (events: AssistantMessageEvent[]) => events.map(e => e.type + ('delta' in e ? `:${e.delta}` : ''));

test('a provider that never shows the mark gets the same request and the same stream as without the wrapper, hosted ones included', async () => {
	for (const m of [model(), model('openrouter', 'qwen'), model('nvidia', 'nemotron')]) {
		const hook = async (payload: unknown) => ({ ...(payload as object), hooked: 1 });
		const seen: unknown[] = [];
		const options = { onPayload: hook, onProviderStreamEvent: (e: unknown) => { seen.push(e); }, signal: new AbortController().signal } as SimpleStreamOptions;
		const plain = transport(() => ({ progress: { total: 10, cache: 0 } }));
		const plainEvents = await drain(plain.native(m, context(5), options));
		const plainSeen = seen.splice(0);
		let decided = 0;
		const reports = { n: 0 };
		const wrapped = transport(() => ({ progress: { total: 10, cache: 0 } }));
		const wrap = coldCutStream(wrapped.native, () => arm(() => { decided++; return context(1); }, false, reports));
		for (let i = 0; i < 3; i++) {
			const ctx = context(5);
			const stream = wrap(m, ctx, options);
			expect(stream).toBe(wrapped.calls.at(-1)!.stream); // the native stream itself, not a copy
			expect(shape(await drain(stream))).toEqual(shape(plainEvents));
			expect(JSON.stringify(wrapped.calls.at(-1)!.payload)).toBe(JSON.stringify(plain.calls[0]!.payload));
			expect(wrapped.calls.at(-1)!.context).toBe(ctx);
			expect(wrapped.calls.at(-1)!.options!.signal).toBe(options.signal);
			expect(wrapped.calls.at(-1)!.options!.onPayload).toBe(hook);
			expect(JSON.stringify(seen.splice(0))).toBe(JSON.stringify(plainSeen));
		}
		expect(decided).toBe(0);
		expect(reports.n).toBe(0);
		expect(plain.calls[0]!.payload).not.toHaveProperty('return_progress');
	}
});

test('after the mark, an armed request asks for progress; a cold start is stopped and the cut request is sent instead', async () => {
	const t = transport((call, _payload, ctx) => ({ timings: true, progress: { total: 100_000, cache: ctx.messages.length === 1 ? 0 : 0 }, text: `reply ${call}` }));
	const decided: { total: number; cache: number }[] = [];
	let armed: ColdArm | undefined;
	const reports = { n: 0 };
	const wrap = coldCutStream(t.native, () => armed);
	// First request on the server: unmarked, so not armed and nothing asked; its stream ends with timings.
	await drain(wrap(model(), context(5)));
	expect(t.calls[0]!.payload).not.toHaveProperty('return_progress');
	// Marked now. The compactor arms this one and decides to cut.
	armed = arm(progress => { decided.push(progress); return context(1); }, false, reports);
	const events = await drain(wrap(model(), context(5)));
	expect(t.calls[1]!.payload.return_progress).toBe(true);
	expect(decided).toEqual([{ total: 100_000, cache: 0 }]);
	expect(reports.n).toBe(1);
	expect(t.calls[1]!.options!.signal!.aborted).toBe(true);
	expect(t.calls[2]!.context.messages).toHaveLength(1);
	expect(t.calls[2]!.payload).not.toHaveProperty('return_progress');
	// Only the cut request's events reach Pi: one start, its text, its done.
	expect(shape(events)).toEqual(['start', 'text_start', 'text_delta:reply 3', 'text_end', 'done']);
	const last = events.at(-1)!;
	expect(last.type === 'done' ? last.message.content : undefined).toEqual([{ type: 'text', text: 'reply 3' }]);
});

test('an armed request that is warm, or that the compactor will not cut, runs on unchanged and its events reach Pi in order', async () => {
	const t = transport(call => ({ timings: true, progress: { total: 100_000, cache: 99_000 }, text: `reply ${call}` }));
	const wrap = coldCutStream(t.native, () => arm(() => undefined));
	await drain(wrap(model(), context(5)));
	const events = await drain(wrap(model(), context(5)));
	expect(t.calls).toHaveLength(2);
	expect(t.calls[1]!.payload.return_progress).toBe(true);
	expect(t.calls[1]!.options!.signal!.aborted).toBe(false);
	expect(shape(events)).toEqual(['start', 'text_start', 'text_delta:reply 2', 'text_end', 'done']);
});

test('return_progress goes only on a streamed request, never twice, and never on a continuation', async () => {
	for (const change of [{ stream: false }, { stream: undefined }, { continue_final_message: 'reasoning_content' }, { return_progress: true }]) {
		let decided = 0;
		const t = transport(() => ({ timings: true, progress: { total: 100_000, cache: 0 } }));
		const wrap = coldCutStream(t.native, () => arm(() => { decided++; return context(1); }));
		await drain(wrap(model(), context(5)));
		const options = { onPayload: async (p: unknown) => ({ ...(p as object), ...change }) } as SimpleStreamOptions;
		const events = await drain(wrap(model(), context(5), options));
		expect(t.calls).toHaveLength(2);
		expect(t.calls[1]!.payload.return_progress).toBe('return_progress' in change ? true : undefined);
		expect(decided).toBe(0);
		expect(shape(events)).toEqual(['start', 'text_start', 'text_delta:hi', 'text_end', 'done']);
	}
});

test('a server that rejects the field loses the mark for the process, so the retry goes without it even with a saved entry', async () => {
	const t = transport(call => call === 2 || call === 4 ? { fail: true } : { timings: call === 1 });
	const wrap = coldCutStream(t.native, () => arm(() => context(1)));
	await drain(wrap(model(), context(5)));
	const failed = await drain(wrap(model(), context(5)));
	expect(t.calls[1]!.payload.return_progress).toBe(true);
	expect(failed.at(-1)!.type).toBe('error');
	await drain(wrap(model(), context(5)));
	expect(t.calls[2]!.payload).not.toHaveProperty('return_progress');
	// A stale saved entry costs that one rejected request: the branch saying yes does not ask again in this process.
	const saved = coldCutStream(t.native, () => arm(() => context(1), true));
	await drain(saved(model('mac-studio', 'stale'), context(5)));
	expect(t.calls[3]!.payload.return_progress).toBe(true);
	await drain(saved(model('mac-studio', 'stale'), context(5)));
	expect(t.calls[4]!.payload).not.toHaveProperty('return_progress');
});

test('the mark is per provider and model', async () => {
	const t = transport(() => ({ timings: true, progress: { total: 100_000, cache: 0 } }));
	const wrap = coldCutStream(t.native, () => arm(() => undefined));
	await drain(wrap(model('mac-studio', 'main'), context(5)));
	await drain(wrap(model('mac-studio', 'other'), context(5)));
	expect(t.calls.map(c => c.payload.return_progress)).toEqual([undefined, undefined]);
	await drain(wrap(model('mac-studio', 'main'), context(5)));
	expect(t.calls[2]!.payload.return_progress).toBe(true);
});

test('a branch that saved the server asks on its first request, before any mark in this process; no saved entry changes nothing', async () => {
	const t = transport(() => ({ timings: true, progress: { total: 100_000, cache: 0 } }));
	const reports = { n: 0 };
	const resumed = coldCutStream(t.native, () => arm(() => context(1), true, reports));
	await drain(resumed(model(), context(5)));
	expect(t.calls[0]!.payload.return_progress).toBe(true);
	expect(t.calls[1]!.context.messages).toHaveLength(1);
	expect(reports.n).toBe(1);
	const fresh = transport(() => ({ timings: true, progress: { total: 100_000, cache: 0 } }));
	await drain(coldCutStream(fresh.native, () => arm(() => context(1)))(model(), context(5)));
	expect(fresh.calls).toHaveLength(1);
	expect(fresh.calls[0]!.payload).not.toHaveProperty('return_progress');
});

// Recorded stream shapes. A plain llama.cpp server (llama-server) ends every chat stream with `timings` and sends `prompt_progress` chunks
// (empty choices) before the first token when asked. Hosted Chat Completions endpoints end with `usage` and send no timings.
const llamaFinal = { id: 'chatcmpl-x', object: 'chat.completion.chunk', created: 1, model: 'qwen3', system_fingerprint: 'b6123-abcdef0',
	choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
	usage: { completion_tokens: 12, prompt_tokens: 90_000, total_tokens: 90_012 },
	timings: { cache_n: 0, prompt_n: 90_000, prompt_ms: 41_000.5, prompt_per_token_ms: 0.45, prompt_per_second: 2195.1, predicted_n: 12, predicted_ms: 300.2, predicted_per_token_ms: 25, predicted_per_second: 40 } };
const openaiFinal = { id: 'chatcmpl-y', object: 'chat.completion.chunk', created: 1, model: 'gpt-x', system_fingerprint: 'fp_44709d6fcb', choices: [],
	usage: { prompt_tokens: 90_000, completion_tokens: 12, total_tokens: 90_012, prompt_tokens_details: { cached_tokens: 88_000, audio_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } } };
const openrouterFinal = { id: 'gen-1-abc', provider: 'Chutes', model: 'qwen/qwen3', object: 'chat.completion.chunk', created: 1,
	choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: 'stop', native_finish_reason: 'stop', logprobs: null }],
	usage: { prompt_tokens: 90_000, completion_tokens: 12, total_tokens: 90_012, cost: 0.0123, is_byok: false, prompt_tokens_details: { cached_tokens: 0 }, cost_details: { upstream_inference_cost: null }, completion_tokens_details: { reasoning_tokens: 0 } } };

test('recorded streams: a plain llama.cpp server activates after its mark; OpenAI- and OpenRouter-style hosted streams never do', async () => {
	const llama = transport(() => ({ final: llamaFinal, progress: { total: 90_000, cache: 0 } }));
	const reports = { n: 0 };
	const wrap = coldCutStream(llama.native, () => arm(() => context(1), false, reports));
	await drain(wrap(model('llama', 'qwen3'), context(5)));
	expect(llama.calls[0]!.payload).not.toHaveProperty('return_progress');
	await drain(wrap(model('llama', 'qwen3'), context(5)));
	expect(llama.calls[1]!.payload.return_progress).toBe(true);
	expect(llama.calls[2]!.context.messages).toHaveLength(1);
	expect(reports.n).toBe(1);
	for (const [provider, final] of [['openai', openaiFinal], ['openrouter', openrouterFinal]] as const) {
		const plain = transport(() => ({ final }));
		const hosted = transport(() => ({ final, progress: { total: 90_000, cache: 0 } }));
		const seen: unknown[] = [], plainSeen: unknown[] = [];
		const hostedWrap = coldCutStream(hosted.native, () => arm(() => context(1)));
		for (let i = 0; i < 4; i++) {
			const plainEvents = await drain(plain.native(model(provider, 'm'), context(5), { onProviderStreamEvent: e => { plainSeen.push(e); } }));
			const stream = hostedWrap(model(provider, 'm'), context(5), { onProviderStreamEvent: e => { seen.push(e); } });
			expect(stream).toBe(hosted.calls.at(-1)!.stream);
			expect(shape(await drain(stream))).toEqual(shape(plainEvents));
		}
		expect(hosted.calls.map(c => JSON.stringify(c.payload))).toEqual(plain.calls.map(c => JSON.stringify(c.payload)));
		expect(hosted.calls.every(c => !('return_progress' in c.payload))).toBe(true);
		expect(JSON.stringify(seen)).toBe(JSON.stringify(plainSeen));
	}
});

// A raw llama-server capture (return_progress on): an empty role-only opener, then prompt_progress chunks, then tokens,
// `timings` in the finish chunk (second to last), a usage-only chunk last, then [DONE].
const sseEvents = (path: string) => readFileSync(path, 'utf8').split(/\r?\n\r?\n/).map(block => block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'))
	.filter(data => data && data !== '[DONE]').map(data => JSON.parse(data) as Record<string, unknown>);
const CAPTURE = fileURLToPath(new URL('./fixtures/llama-server-stream.sse', import.meta.url));

/** A transport that plays the fixture's chunks to the stream-event hook until the request is aborted. */
function replaying(events: Record<string, unknown>[]) {
	const calls: { payload: Record<string, unknown>; delivered: number; signal?: AbortSignal }[] = [];
	const native = (m: Model<Api>, ctx: TranscriptContext, options?: SimpleStreamOptions) => {
		const stream = createAssistantMessageEventStream();
		const call = { payload: {} as Record<string, unknown>, delivered: 0, signal: options?.signal };
		calls.push(call);
		void (async () => {
			const base = { model: m.id, stream: true };
			call.payload = ((await options?.onPayload?.(base, m)) ?? base) as Record<string, unknown>;
			const message = { role: 'assistant', content: [], stopReason: 'stop', api: m.api, provider: m.provider, model: m.id, timestamp: 0, usage: usage(1) } as AssistantMessage;
			await options?.onResponse?.({ status: 200, headers: {} }, m);
			stream.push({ type: 'start', partial: message });
			for (const event of events) {
				if ('prompt_progress' in event && call.payload.return_progress !== true) continue;
				if (options?.signal?.aborted) { stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } }); stream.end(); return; }
				call.delivered++;
				await options?.onProviderStreamEvent?.(event, m);
			}
			stream.push({ type: 'done', reason: 'stop', message });
			stream.end();
		})();
		return stream;
	};
	return { calls, native };
}

test('the llama-server stream shape sets the mark and records the server; the next request asks for progress', async () => {
	const events = sseEvents(CAPTURE);
	expect(events.at(-2)).toHaveProperty('timings'); // finish chunk second to last, usage-only last
	expect(events.at(-1)).toHaveProperty('usage');
	expect(events.at(-1)).not.toHaveProperty('timings');
	const t = replaying(events), marks: string[] = [];
	let armed: ColdArm | undefined;
	const wrap = coldCutStream(t.native, () => armed, () => m => { marks.push(`${m.provider}/${m.id}`); });
	await drain(wrap(model(), context(5)));
	expect(marks).toEqual(['mac-studio/main']);
	expect(t.calls[0]!.payload).not.toHaveProperty('return_progress');
	armed = arm(() => undefined);
	await drain(wrap(model(), context(5)));
	expect(t.calls[1]!.payload.return_progress).toBe(true);
	expect(marks).toEqual(['mac-studio/main']); // recorded once per process
});

test('the real llama-server order (role-only opener before the reports) still delivers the first report to an armed request', async () => {
	const events = sseEvents(CAPTURE);
	expect(JSON.stringify(events[0])).toContain('"role":"assistant"');
	expect(events[1]).toHaveProperty('prompt_progress');
	const t = replaying(events), reports = { n: 0 }, decided: { total: number; cache: number }[] = [];
	let armed: ColdArm | undefined;
	const wrap = coldCutStream(t.native, () => armed);
	await drain(wrap(model(), context(5))); // marks the server
	armed = arm(progress => { decided.push(progress); return undefined; }, false, reports);
	await drain(wrap(model(), context(5)));
	expect(reports.n).toBe(1);
	expect(decided).toEqual([{ total: 1698, cache: 1664 }]);
	expect(t.calls[1]!.signal!.aborted).toBe(false);
});

test('an armed request on a fresh prompt above the fire line is stopped during prefill, before any token', async () => {
	// The real capture with a cold first report: same chunk order, prompt_progress numbers set to a 150k cold prefill.
	const events = sseEvents(CAPTURE).map(e => 'prompt_progress' in e ? { ...e, prompt_progress: { total: 150_000, cache: 0, processed: 0, time_ms: 0 } } : e);
	const t = replaying(events), reports = { n: 0 }, decided: { total: number; cache: number }[] = [];
	let armed: ColdArm | undefined;
	const wrap = coldCutStream(t.native, () => armed);
	await drain(wrap(model(), context(5))); // marks the server
	armed = arm(progress => { decided.push(progress); return progress.total - progress.cache > 100_000 ? context(1) : undefined; }, false, reports);
	await drain(wrap(model(), context(5)));
	expect(decided).toEqual([{ total: 150_000, cache: 0 }]);
	expect(reports.n).toBe(1);
	expect(t.calls[1]!.signal!.aborted).toBe(true);
	expect(t.calls[1]!.delivered).toBe(2); // the role-only opener and the first prompt_progress chunk; no content, finish or usage chunk
	expect(t.calls[2]!.payload).not.toHaveProperty('return_progress'); // the cut request is sent plain
});
