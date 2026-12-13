import { createServer, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Api, AssistantMessageEvent, Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import { COLD_DRAIN_MS, coldCutStream, type ColdArm } from '../src/cold-cut';

// The cold-cut wrapper against a real Chat Completions adapter: pi-ai's own streamSimple, with an injected fetch or a 127.0.0.1 server
// (no provider traffic). Direct driver: the wrapper, the adapter and a scripted arm, no Pi session. By default the installed pi-ai; set
// PIAI_DIR to an unpacked pi-ai package (its production dependencies installed) to run the same cases against another version.
const PIAI_DIR = process.env.PIAI_DIR;
const ADAPTER = PIAI_DIR ? pathToFileURL(join(PIAI_DIR, 'dist/api/openai-completions.js')).href
	: new URL('../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js', import.meta.url).href;
const version = (JSON.parse(readFileSync(PIAI_DIR ? join(PIAI_DIR, 'package.json') : new URL('../node_modules/@earendil-works/pi-ai/package.json', import.meta.url), 'utf8')) as { version: string }).version;
type Stream = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AsyncIterable<AssistantMessageEvent>;
let streamSimple: Stream;
beforeAll(async () => { streamSimple = (await import(ADAPTER)).streamSimple as Stream; });

const model = (baseUrl = 'https://local.invalid/v1') => ({ id: 'm', name: 'm', api: 'openai-completions', provider: 'local', baseUrl, reasoning: false, input: ['text'],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131_072, maxTokens: 16_384 }) as unknown as Model<Api>;
const context = (n: number) => ({ systemPrompt: 'system', messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `m${i}`, timestamp: 0 })) }) as unknown as TranscriptContext;
const sse = (events: unknown[]) => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
const progress = (cache = 0) => ({ choices: [], prompt_progress: { total: 80_000, cache, processed: 0, time_ms: 1 } });
const finish = (text: string) => ({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
const ok = (events: unknown[]) => new Response(sse(events), { headers: { 'content-type': 'text/event-stream' } });
const busy = () => new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });

/** One wrapped request. `script(n)` answers the n-th fetch (0-based). The arm cuts a cold report to one message and counts its decisions and accepts. */
async function run(script: (n: number) => Response | Error, options: Partial<SimpleStreamOptions> = {}) {
	const trace: string[] = [], bodies: Record<string, unknown>[] = [];
	let accepts = 0, decides = 0, calls = 0;
	const arm: ColdArm = { saved: true, report() {}, decide: p => { decides++; return p.cache < p.total ? context(1) : undefined; }, accept: () => { accepts++; return true; } };
	const native = (m: Model<Api>, c: TranscriptContext, o?: SimpleStreamOptions) => {
		const call = ++calls;
		return streamSimple(m, c, { ...o, apiKey: 'stub', maxRetryDelayMs: 10, fetch: (async (_url: unknown, init: { body: string }) => {
			bodies.push(JSON.parse(init.body) as Record<string, unknown>); trace.push(`send${call}`);
			const step = script(bodies.length - 1);
			if (step instanceof Error) throw step;
			return step;
		}) as never } as SimpleStreamOptions);
	};
	const out = coldCutStream(native as never, () => arm)(model(), context(5), {
		...options,
		onPayload: async p => { trace.push(`payload${calls}`); return p; },
		onResponse: async r => { trace.push(`response${calls}:${r.status}`); },
		onProviderStreamEvent: async e => { if ((e as { prompt_progress?: unknown }).prompt_progress) trace.push(`progress${calls}`); },
	} as SimpleStreamOptions);
	const events: AssistantMessageEvent[] = [];
	for await (const e of out) events.push(e);
	const last = events.at(-1)!;
	const message = last.type === 'done' ? last.message : last.type === 'error' ? last.error : undefined;
	return { trace, bodies, accepts, decides, calls, stop: message?.stopReason, error: message?.errorMessage };
}

test('contract: payload hook, then 2xx response hook, then events; a cold report selects, the cut request is sent plain and its 2xx answer installs', async () => {
	const r = await run(n => ok(n === 0 ? [progress(), finish('stopped')] : [finish('cut')]));
	console.warn(JSON.stringify({ version, case: 'normal', trace: r.trace }));
	// The observed callback order. The report that chose the cut is not passed on; neither is anything else of the stopped request.
	expect(r.trace).toEqual(['payload1', 'send1', 'response1:200', 'payload2', 'send2', 'response2:200']);
	expect(r.bodies[0]!.return_progress).toBe(true);
	expect(r.bodies[1]).not.toHaveProperty('return_progress');
	expect([r.decides, r.accepts, r.calls, r.stop]).toEqual([1, 1, 2, 'stop']);
});

test('contract: no answer for the cut request (the transport fails before headers) installs nothing and ends with that error', async () => {
	const r = await run(n => n === 0 ? ok([progress(), finish('stopped')]) : new Error('stub transport failed before headers'));
	expect([r.decides, r.accepts, r.calls, r.stop]).toEqual([1, 0, 2, 'error']);
});

test('contract: an error answer is never evidence; a retried request answered 2xx before its events is, and only that answer', async () => {
	// Original: 503, then a retry answered 200 with a cold report. Cut request: 503, then 200. Pi 1.9 calls the response hook for the 503s too.
	const retried = await run(n => n === 0 || n === 2 ? busy() : ok(n === 1 ? [progress(), finish('stopped')] : [finish('cut')]), { maxRetries: 1 });
	console.warn(JSON.stringify({ version, case: 'retry', trace: retried.trace }));
	expect([retried.decides, retried.accepts, retried.calls, retried.stop]).toEqual([1, 1, 2, 'stop']);
	// Only error answers: the request fails before any report, so nothing is chosen.
	const failed = await run(() => busy(), { maxRetries: 0 });
	expect([failed.decides, failed.accepts, failed.calls, failed.stop]).toEqual([0, 0, 1, 'error']);
});

test('contract: a warm report, or a report that carries output, runs the original on unchanged', async () => {
	const warm = await run(() => ok([progress(80_000), finish('warm')]));
	expect([warm.decides, warm.accepts, warm.calls, warm.stop]).toEqual([1, 0, 1, 'stop']);
	const combined = await run(() => ok([{ ...progress(), choices: [{ index: 0, delta: { content: 'first' }, finish_reason: null }] }, finish('rest')]));
	expect([combined.decides, combined.accepts, combined.calls, combined.stop]).toEqual([0, 0, 1, 'stop']);
});

// Stop -> close through a real socket: a 127.0.0.1 server answers the original with a cold report and then holds the response open
// (it never ends it, whatever the client does). The time from the cut's selection to the cut request's call is the drain.
let server: ReturnType<typeof createServer>, port = 0;
const held = new Set<ServerResponse>();
beforeAll(async () => {
	server = createServer((req, res) => {
		let body = '';
		req.on('data', chunk => { body += chunk; });
		req.on('end', () => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			if (JSON.parse(body).return_progress !== true) { res.end(sse([finish('cut')])); return; }
			res.write(`data: ${JSON.stringify(progress())}\n\n`);
			held.add(res); // held open: the close is the client's to make
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	port = (server.address() as { port: number }).port;
});
afterAll(async () => { for (const res of held) res.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

test('loopback: the stopped request closes in milliseconds, far inside COLD_DRAIN_MS; time to the first report is measured apart', async () => {
	const drains: number[] = [], firsts: number[] = [];
	for (let i = 0; i < 50; i++) {
		let selected = 0, drained = 0, calls = 0;
		const arm: ColdArm = { saved: true, report() {}, decide: () => { selected = performance.now(); return context(1); }, accept: () => true };
		const native = (m: Model<Api>, c: TranscriptContext, o?: SimpleStreamOptions) => {
			if (++calls === 2) drained = performance.now();
			return streamSimple(m, c, { ...o, apiKey: 'stub' } as SimpleStreamOptions);
		};
		const started = performance.now();
		const events: AssistantMessageEvent[] = [];
		for await (const e of coldCutStream(native as never, () => arm)(model(`http://127.0.0.1:${port}/v1`), context(5))) events.push(e);
		expect(events.at(-1)?.type).toBe('done');
		expect(calls).toBe(2);
		firsts.push(selected - started); drains.push(drained - selected);
	}
	const stat = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return { p50: +s[24]!.toFixed(2), p99: +s[49]!.toFixed(2), max: +s.at(-1)!.toFixed(2) }; };
	console.warn(JSON.stringify({ version, runs: 50, stopToCloseMs: stat(drains), toFirstReportMs: stat(firsts), drainLimitMs: COLD_DRAIN_MS }));
	// The revisit trigger for COLD_DRAIN_MS is a p99 above 500 ms.
	expect(stat(drains).p99).toBeLessThan(500);
});
