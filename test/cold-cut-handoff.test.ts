// The cold-cut handoff (L8, stefan 2026-12-12): a cut is chosen only on the observed callback order of one request, and installed only on
// the cut request's own 2xx answer. Ports of the review's 19 cases, then one test per rule. `any` stands for Pi's wide stream types in the
// scripted providers.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessageEvent } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { COLD_CUT_REASON, COLD_DRAIN_MS, coldCutStream, type ColdArm } from '../src/cold-cut';
import { COLD_SERVER_ENTRY, zeroTuningPayload } from '../src/compaction';
import { installRunPolicy } from '../src/run-policy';
import { harness } from './budget-fixture';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

/** The review's session: a long warm branch on a Chat Completions server, so the next request is armed. */
const OPTIONS = {
	at: 'tool', host: 100, systemTokens: 800, fresh: 2000, keepRecent: 2000, complete: 80000, persist: true,
	limits: { contextWindow: 131072, maxTokens: 16384 }, reserveTokens: 16384, cutAtDefault: true, modelApi: 'openai-completions',
	lean: { kept: 3000, growth: 0, replies: 9, cached: true }, compaction: { requestReserve: undefined, cacheSensitiveModels: ['openai-codex/gpt-6.1-sol'] },
} as const;
const session = (extra: Record<string, unknown> = {}) => harness({ ...OPTIONS, ...extra, compaction: { ...OPTIONS.compaction, ...(extra.compaction as object) } } as any);
const isCold = (e: any) => e.type === 'compaction' && e.details?.diagnosticReceipt?.reason === COLD_CUT_REASON;
const persisted = (h: any) => readFileSync(h.manager.getSessionFile()!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const aborted = { type: 'error', reason: 'aborted', error: { role: 'assistant', stopReason: 'aborted', content: [] } } as any;

// ---- Ports of the review's cases (notes/evidence-2026-12-12/state-machines), with its fixture adaptations: a scripted provider answers 2xx
// after the payload hook, as the real adapter does. The two job cases belong to L9 (run-policy) and are listed as todo.

test.each(['changed', 'unchanged', 'warm'])('port: a later context handler and the cold resend (%s)', async mode => {
	const h = await session();
	try {
		const marker = 'STUB ADDITION AT SECOND REQUEST';
		let calls = 0;
		h.observeExtension(pi => pi.on('context_with_system', (event: any) => {
			if (++calls !== 2 || mode === 'unchanged') return;
			const messages = structuredClone(event.messages);
			const m = messages.findLast((x: any, i: number) => x.role === 'user' && i < messages.length - 1);
			if (typeof m.content === 'string') m.content += ' ' + marker; else m.content.push({ type: 'text', text: marker });
			return { messages };
		}));
		const original = h.session.agent.streamFunction;
		const attempts: { num: number; marker: boolean }[] = [];
		const native = (m: any, c: any, o: any) => {
			const num = attempts.length + 1;
			attempts.push({ num, marker: JSON.stringify(c).includes(marker) });
			const output = createAssistantMessageEventStream();
			void (async () => {
				if (num === 1) await o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m);
				if (num === 2) {
					const payload = await o?.onPayload?.({ stream: true }, m); await o?.onResponse?.({ status: 200, headers: {} }, m);
					if (payload?.return_progress) await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: mode === 'warm' ? 80000 : 0 } }, m);
					if (o.signal?.aborted) { output.push(aborted); output.end(); return; }
				}
				if (num === 3) { await o?.onPayload?.({ stream: true }, m); await o?.onResponse?.({ status: 200, headers: {} }, m); }
				for await (const e of await original(m, c, o)) output.push(e);
				output.end();
			})().catch(() => output.end());
			return output;
		};
		h.session.agent.streamFunction = coldCutStream(native as any, h.compactionHandle().coldArm, h.compactionHandle().coldMark);
		const r = await h.run();
		expect(attempts[1]!.marker).toBe(mode !== 'unchanged');
		expect(r.faults).toHaveLength(0);
		if (mode === 'unchanged') expect(r.cuts).toBe(1);
		else { expect(attempts.at(-1)!.marker).toBe(true); expect(r.cuts).toBe(0); }
	} finally { await h.cleanup(); }
});

test.each([false, true])('port: a cold cut whose budget observer fails (%s) saves nothing and runs on', async inject => {
	let measuring = false, thrown = 0;
	const h = await session({ compaction: { observeBudget: () => { if (measuring && inject) { thrown++; throw Error('scripted observation failure'); } } } });
	try {
		const original = h.session.agent.streamFunction;
		const attempts: number[] = [];
		const native = (m: any, c: any, o: any) => {
			const num = attempts.push(c.messages.length);
			const output = createAssistantMessageEventStream();
			void (async () => {
				if (num === 1) await o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m);
				if (num === 2) {
					const payload = await o?.onPayload?.({ stream: true }, m); await o?.onResponse?.({ status: 200, headers: {} }, m);
					if (payload?.return_progress) {
						measuring = true;
						try { await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, m); } finally { measuring = false; }
					}
					if (o.signal?.aborted) { output.push(aborted); output.end(); return; }
				}
				if (num === 3) { await o?.onPayload?.({ stream: true }, m); await o?.onResponse?.({ status: 200, headers: {} }, m); }
				for await (const e of await original(m, c, o)) output.push(e);
				output.end();
			})().catch(() => output.end());
			return output;
		};
		h.session.agent.streamFunction = coldCutStream(native as any, h.compactionHandle().coldArm, h.compactionHandle().coldMark);
		await h.run();
		const branch = h.manager.getBranch().filter(isCold).length, saved = persisted(h).filter(isCold).length;
		expect(thrown).toBe(Number(inject));
		expect(attempts.length).toBe(inject ? 2 : 3);
		expect({ branch, saved }).toEqual({ branch: Number(!inject), saved: Number(!inject) });
	} finally { await h.cleanup(); }
});

/** The review's adapter case: Pi's real Chat Completions adapter with a scripted transport, `mode` picking the fault. */
async function adapterCase(mode: string) {
	const h = await session();
	try {
		const original = h.session.agent.streamFunction;
		const trace: string[] = [], wire: { num: number; marked: boolean; progress: boolean }[] = [];
		let count = 0;
		const marker = 'PRESERVE_THIS_CONSTRAINT';
		const native = (m: any, c: any, o: any) => {
			const num = ++count;
			if (num === 1) { void o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m); return original(m, c, o); }
			return streamSimple({ ...m, baseUrl: 'https://local.invalid/v1' }, c, { ...o, apiKey: 'stub', maxRetries: 0,
				fetch: async (_url: unknown, req: any) => {
					const body = JSON.parse(req.body);
					trace.push('send' + num);
					wire.push({ num, marked: JSON.stringify(body).includes(marker), progress: !!body.return_progress });
					if (num === 3 && mode === 'no-response') throw Error('stub transport failed before headers');
					const events: unknown[] = [];
					if (body.return_progress) events.push({ prompt_progress: { total: 80000, cache: mode === 'warm' ? 80000 : 0 },
						choices: mode === 'combined' ? [{ index: 0, delta: { content: 'first text' }, finish_reason: null }] : [] });
					events.push({ choices: [{ index: 0, delta: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }],
						usage: { prompt_tokens: num === 2 ? 80000 : 5000, completion_tokens: 2, total_tokens: num === 2 ? 80002 : 5002 } });
					return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
				} } as any);
		};
		const wrap = coldCutStream(native as any, h.compactionHandle().coldArm, h.compactionHandle().coldMark);
		h.session.agent.streamFunction = (m, c, o) => wrap(m, c, { ...o,
			onPayload: async (p: any, model: any) => {
				const n = count;
				trace.push('payload' + n);
				await Promise.resolve();
				const body = (await o?.onPayload?.(p, model)) ?? p;
				if (n === 3 && mode === 'early-error') throw Error('replacement preparation failed');
				if ((n === 2 && (mode === 'rewrite' || mode === 'mutable')) || (n === 3 && mode === 'late-rewrite')) {
					const q = mode === 'mutable' ? body : structuredClone(body);
					q.messages.unshift({ role: 'system', content: marker });
					return q;
				}
				return body;
			},
			onResponse: async (r: any, model: any) => { trace.push('response' + count); if (count === 3 && mode === 'response-error') throw Error('after response'); return o?.onResponse?.(r, model); },
		} as any);
		const result = await h.run();
		return { h, trace, wire, result, branch: h.manager.getBranch().filter(isCold).length, saved: persisted(h).filter(isCold).length };
	} catch (error) { await h.cleanup(); throw error; }
}
test.each(['normal', 'warm', 'rewrite', 'mutable', 'early-error', 'response-error', 'combined', 'late-rewrite', 'no-response'])('port: adapter %s', async mode => {
	const { h, wire, result, branch, saved } = await adapterCase(mode);
	try {
		const success = mode === 'normal' || mode === 'response-error';
		expect(wire.length).toBe(success || mode === 'no-response' ? 2 : 1);
		expect([branch, saved]).toEqual(success ? [1, 1] : [0, 0]);
		if (mode === 'rewrite' || mode === 'mutable') expect(wire.at(-1)!.marked).toBe(true);
		expect(result.last?.stopReason).toBe(mode.endsWith('error') || mode === 'late-rewrite' || mode === 'no-response' ? 'error' : 'stop');
	} finally { await h.cleanup(); }
});

test.each([true, false])('port: the stopped stream delays its close; the user cancels = %s', async cancel => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const ctl = new AbortController(), m = { api: 'openai-completions', provider: 'local', id: 'test' } as any;
	let calls = 0, selected = false, stop = false, finished = false;
	const first = createAssistantMessageEventStream();
	try {
		const stream = coldCutStream(((model: any, _ctx: any, opt: any) => {
			if (++calls === 1) {
				opt.signal.addEventListener('abort', () => stop = true);
				void (async () => {
					await opt.onPayload({ stream: true }, model); await opt.onResponse?.({ status: 200, headers: {} }, model);
					await opt.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, model);
				})();
				return first;
			}
			const second = createAssistantMessageEventStream();
			second.push({ type: 'done', reason: 'stop', message: { role: 'assistant', stopReason: 'stop', content: [] } as any });
			second.end(); return second;
		}) as any, () => ({ saved: true, report: () => {}, decide: () => { selected = true; return { messages: [] } as any; } }));
		const out = stream(m, { messages: [] } as any, { signal: ctl.signal });
		const final = out.result().then(msg => { finished = true; return msg.stopReason; });
		await vi.advanceTimersByTimeAsync(5);
		expect(selected && stop).toBe(true);
		if (cancel) ctl.abort();
		await vi.advanceTimersByTimeAsync(60000);
		const settled = finished;
		first.push(aborted); first.end();
		await vi.advanceTimersByTimeAsync(1);
		expect(settled).toBe(true); expect(calls).toBe(1); expect(await final).toBe(cancel ? 'aborted' : 'error');
	} finally { first.end(); }
});

test('port: a second host that does not shut down leaves the first host\'s job notice alone (control)', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'softjob-advisor-'));
	vi.stubEnv('TMPDIR', dir); vi.stubEnv('PI_SOFTJOB_DEADLINE_S', '0.05'); vi.stubEnv('PI_RUN_POLICY', '0');
	const host = () => {
		const hooks: Record<string, (...a: any[]) => any> = {}, notices: any[] = []; let tool: any;
		installRunPolicy({ on: (name: string, fn: any) => { hooks[name] = fn; }, registerTool: (t: any) => tool = t, sendMessage: (m: any) => notices.push(m.details) } as any);
		hooks.session_start!({}, { mode: 'rpc' });
		return { tool, notices };
	};
	try {
		const a = host(), b = host();
		const result = await a.tool.execute('job-a', { command: 'sleep 0.45 && printf "complete\\n"' }, undefined, undefined, undefined);
		expect(result.content[0].text).toContain('Still running');
		await vi.waitFor(() => expect(a.notices.length).toBe(1), { timeout: 3000, interval: 50 });
		expect(a.notices[0]).toMatchObject({ code: 0, signal: null });
		expect(b.notices).toHaveLength(0);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
test.todo('port (L9, run-policy): second host shutdown true');
test.todo('port (L9, run-policy): same instance switches sessions before child notification');

// ---- Evidence order. A scripted provider plays one request's callbacks in a given order; the cut request answers 2xx and finishes.

type Op = 'payload' | 'early' | 'ok' | 'err' | 'cold' | 'output' | 'combined';
const COLD = { choices: [], prompt_progress: { total: 80000, cache: 0 } };
const TEXT = { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] };
const done = (text: string) => ({ type: 'done', reason: 'stop', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } } as any);
const failed = (message: string) => ({ type: 'error', reason: 'error', error: { role: 'assistant', stopReason: 'error', content: [], errorMessage: message } } as any);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/** One wrapped request. `ops[n]` scripts the n-th provider call (the original, then the cut request); `hook` is the caller's payload hook. */
async function drive(ops: Op[][], { hook, body, make }: { hook?: (payload: any, call: number) => any; body?: Record<string, unknown>; make?: () => any } = {}) {
	const sent: any[] = [], forwarded: unknown[] = [], responses: number[] = [];
	let calls = 0, decides = 0, reports = 0, accepts = 0, skips = 0;
	const arm: ColdArm = { saved: true, report: () => { reports++; }, skip: () => { skips++; },
		decide: p => { decides++; return p.cache < p.total ? { messages: [] } as any : undefined; }, accept: () => { accepts++; return true; } };
	const native = (m: any, _c: any, o: any) => {
		const call = ++calls, out = createAssistantMessageEventStream();
		void (async () => {
			let payload: any = make ? make() : structuredClone(body ?? { model: 'm', stream: true, messages: [{ role: 'user', content: 'q' }], max_completion_tokens: 16384 });
			try {
				for (const op of ops[call - 1] ?? ['payload', 'ok']) {
					if (o.signal?.aborted) break;
					if (op === 'payload') { payload = (await o.onPayload?.(payload, m)) ?? payload; sent.push(payload); }
					else if (op === 'early') { const later = o.onPayload?.(payload, m); await o.onResponse?.({ status: 200, headers: {} }, m); payload = (await later) ?? payload; sent.push(payload); }
					else if (op === 'ok' || op === 'err') await o.onResponse?.({ status: op === 'ok' ? 200 : 503, headers: {} }, m);
					else await o.onProviderStreamEvent?.(op === 'cold' ? COLD : op === 'output' ? TEXT : { ...TEXT, prompt_progress: COLD.prompt_progress }, m);
				}
			} catch (error) { out.push(failed(String(error))); out.end(); return; }
			out.push(o.signal?.aborted ? aborted : done(`call ${call}`)); out.end();
		})();
		return out;
	};
	const events: AssistantMessageEvent[] = [];
	for await (const e of coldCutStream(native as any, () => arm)({ provider: 'p', id: 'm', api: 'openai-completions' } as any, { messages: [] } as any, {
		onPayload: hook ? async (p: any) => { await tick(); return hook(p, calls); } : undefined,
		onResponse: async (r: any) => { responses.push(r.status); },
		onProviderStreamEvent: async (e: unknown) => { forwarded.push(e); },
	} as any)) events.push(e);
	const last = events.at(-1) as any;
	return { sent, forwarded, responses, calls, decides, reports, accepts, skips, terminals: events.filter(e => e.type === 'done' || e.type === 'error').length,
		stop: last?.type === 'done' ? last.message.stopReason : last?.error?.stopReason, error: last?.error?.errorMessage as string | undefined,
		text: last?.type === 'done' ? last.message.content[0]?.text : undefined };
}
const cutOps = (...first: Op[]) => [first, ['payload', 'ok'] as Op[]];

// What goes on the wire is compared, not the objects: Pi's tool schemas carry TypeBox symbol keys, and a body may hold a function.
const KIND = Symbol.for('TypeBox.Kind');
function setCapLater(cap: number) { return (p: any) => ({ ...p, max_completion_tokens: cap }); }
const withSchema = () => ({ model: 'm', stream: true, messages: [], max_completion_tokens: 16384,
	tools: [{ type: 'function', function: { name: 'read', parameters: { [KIND]: 'Object', type: 'object', properties: { path: { [KIND]: 'String', type: 'string' } } } } }] });
test.each([
	['symbol-keyed tool schemas and no hook', withSchema, undefined],
	['symbol-keyed tool schemas and a hook that lowers the cap', withSchema, setCapLater(4096)],
	['a function in the body', () => ({ model: 'm', stream: true, messages: [], max_completion_tokens: 16384, onChunk: () => 1 }), undefined],
] as [string, () => any, ((p: any) => any) | undefined][])('wire: a body with %s still cuts; nothing is skipped', async (_, make, hook) => {
	const r = await drive(cutOps('payload', 'ok', 'cold'), { make, hook });
	expect(r.sent[0].return_progress).toBe(true);
	expect([r.skips, r.decides, r.accepts, r.calls, r.stop, r.text]).toEqual([0, 1, 1, 2, 'stop', 'call 2']);
});

test('wire: a body that cannot be serialized goes out as the hooks made it, with its sample kept (no skip)', async () => {
	const make = () => ({ model: 'm', stream: true, messages: [], max_completion_tokens: 16384, seed: 1n });
	const r = await drive(cutOps('payload', 'ok', 'cold'), { make });
	expect(r.sent[0]).not.toHaveProperty('return_progress');
	expect([r.skips, r.decides, r.calls, r.stop, r.text]).toEqual([0, 0, 1, 'stop', 'call 1']);
});

// The field is dropped for the process only when the server never sent a report: a report out of order or with output still shows the
// server took the field.
test.each([
	['a report that carries output', ['payload', 'ok', 'combined']],
	['a report before the answer', ['payload', 'cold', 'ok']],
] as [string, Op[]][])('rejection: %s, then a stream error, keeps the field for the next request', async (_, ops) => {
	const sent: any[] = [];
	let calls = 0;
	const arm = (): ColdArm => ({ saved: true, report: () => {}, decide: () => undefined });
	const native = (m: any, _c: any, o: any) => {
		const call = ++calls, out = createAssistantMessageEventStream();
		void (async () => {
			for (const op of call === 1 ? ops : ['payload'] as Op[]) {
				if (op === 'payload') { const body = { model: 'm', stream: true, messages: [] }; sent.push((await o.onPayload?.(body, m)) ?? body); }
				else if (op === 'ok') await o.onResponse?.({ status: 200, headers: {} }, m);
				else await o.onProviderStreamEvent?.(op === 'cold' ? COLD : { ...TEXT, prompt_progress: COLD.prompt_progress }, m);
			}
			out.push(call === 1 ? failed('stream broke') : done(`call ${call}`)); out.end();
		})();
		return out;
	};
	const stream = coldCutStream(native as any, arm);
	for (let i = 0; i < 2; i++) for await (const _e of stream({ provider: 'p', id: 'm', api: 'openai-completions' } as any, { messages: [] } as any, {} as any)) { /* drain */ }
	expect(sent.map(p => p.return_progress)).toEqual([true, true]);
});

test('rejection: a cut whose install failed turns the field off for this model in this process', async () => {
	const sent: any[] = [];
	let calls = 0;
	const arm = (): ColdArm => ({ saved: true, report: () => {}, decide: () => ({ messages: [] } as any), accept: () => { throw new Error('install failed'); } });
	const native = (m: any, _c: any, o: any) => {
		const call = ++calls, out = createAssistantMessageEventStream();
		void (async () => {
			const body = { model: 'm', stream: true, messages: [] };
			sent.push((await o.onPayload?.(body, m)) ?? body);
			await o.onResponse?.({ status: 200, headers: {} }, m);
			if (call === 1) await o.onProviderStreamEvent?.(COLD, m);
			out.push(o.signal?.aborted ? aborted : done(`call ${call}`)); out.end();
		})();
		return out;
	};
	const stream = coldCutStream(native as any, arm);
	for (let i = 0; i < 2; i++) for await (const _e of stream({ provider: 'p', id: 'm', api: 'openai-completions' } as any, { messages: [] } as any, {} as any)) { /* drain */ }
	expect(calls).toBe(3);
	expect(sent.map(p => p.return_progress)).toEqual([true, undefined, undefined]);
});

test('evidence: payload hook done and the field added, then a 2xx answer, then a clean report: the cut request is sent and installed', async () => {
	const r = await drive(cutOps('payload', 'ok', 'cold'));
	expect(r.sent[0].return_progress).toBe(true);
	expect(r.sent[1]).not.toHaveProperty('return_progress');
	expect([r.decides, r.accepts, r.calls, r.terminals, r.stop, r.text]).toEqual([1, 1, 2, 1, 'stop', 'call 2']);
});

test.each([
	['a 2xx answer before the payload hook finished', ['early', 'cold']],
	['a report with no payload hook at all', ['ok', 'cold']],
	['a report with no answer (no headers)', ['payload', 'cold']],
	['a report after an error answer only', ['payload', 'err', 'cold']],
	['a report before the answer, then the answer and a report (premature: released for good)', ['payload', 'cold', 'ok', 'cold']],
	['output before the report', ['payload', 'ok', 'output', 'cold']],
	['a report that carries output', ['payload', 'ok', 'combined']],
] as [string, Op[]][])('evidence: %s chooses nothing; the original runs on unchanged', async (_, ops) => {
	const r = await drive(cutOps(...ops));
	expect([r.decides, r.reports, r.accepts, r.calls, r.terminals, r.stop, r.text]).toEqual([0, 0, 0, 1, 1, 'stop', 'call 1']);
	// Unchanged: what the caller's hooks made, plus the field when the hook ran (as 1.19.0 sent it); every report reaches the caller.
	expect(r.forwarded.filter(e => (e as any).prompt_progress)).toHaveLength(ops.filter(o => o === 'cold' || o === 'combined').length);
});

test('evidence: a report on a request the hook released (not streamed) chooses nothing', async () => {
	const r = await drive(cutOps('payload', 'ok', 'cold'), { body: { model: 'm', stream: false, messages: [] } });
	expect(r.sent[0]).not.toHaveProperty('return_progress');
	expect([r.decides, r.reports, r.calls, r.stop]).toEqual([0, 0, 1, 'stop']);
});

test('evidence: an error answer before the 2xx one is not evidence, and the 2xx one is (a retried request)', async () => {
	const r = await drive(cutOps('payload', 'err', 'ok', 'cold'));
	expect([r.decides, r.accepts, r.calls, r.stop]).toEqual([1, 1, 2, 'stop']);
});

test('evidence: the cut request installs only on its own 2xx answer; without one, one error names the missing confirmation', async () => {
	for (const second of [['payload'], ['payload', 'err']] as Op[][]) {
		const r = await drive([['payload', 'ok', 'cold'], second]);
		expect([r.decides, r.accepts, r.calls, r.terminals, r.stop]).toEqual([1, 0, 2, 1, 'error']);
		expect(r.error).toContain('its request\'s answer was not confirmed before output');
		expect(r.error).not.toMatch(/timeout|timed out|terminated|server error|internal error|overloaded|fetch failed|connection/i);
	}
});

test('evidence: a 2xx answer for a cut request whose payload hook never ran installs nothing', async () => {
	const r = await drive([['payload', 'ok', 'cold'], ['ok']]);
	expect([r.decides, r.accepts, r.calls, r.terminals, r.stop]).toEqual([1, 0, 2, 1, 'error']);
});

// ---- Deltas: what the provider hooks may change between the two requests. Only the known ones: the reply cap (lowered, or moved between
// the two fields), the effort mirror, the keep-alive ping.

const setCap = (cap: number) => (p: any) => ({ ...p, max_completion_tokens: cap });
test.each([
	['removes the cap', (p: any) => { const { max_completion_tokens: _, ...rest } = p; return rest; }],
	['raises the cap', setCap(20000)],
	['sets two conflicting caps', (p: any) => ({ ...p, max_tokens: 500 })],
	['sets an invalid cap', setCap(0)],
	['swaps the model', (p: any) => ({ ...p, model: 'other' })],
	['adds an unknown field (the same on every request)', (p: any) => ({ ...p, temperature_floor: 1 })],
	['rewrites the messages', (p: any) => ({ ...p, messages: [...p.messages, { role: 'user', content: 'more' }] })],
	['rewrites the effort inside the template beyond the effort', (p: any) => ({ ...p, chat_template_kwargs: { ...p.chat_template_kwargs, enable_thinking: false } })],
	['turns streaming off', (p: any) => ({ ...p, stream: false })],
	['adds a continuation flag', (p: any) => ({ ...p, continue_final_message: true })],
	['adds the progress field itself', (p: any) => ({ ...p, return_progress: true })],
	['rewrites the messages and adds the progress field', (p: any) => ({ ...p, messages: [{ role: 'user', content: 'new' }], return_progress: true })],
] as [string, (p: any) => any][])('deltas: a hook that %s: the request goes out as the hook made it, without the field, its sample void', async (_, hook) => {
	const r = await drive(cutOps('payload', 'ok', 'cold'), { hook, body: { model: 'm', stream: true, messages: [], max_completion_tokens: 16384, chat_template_kwargs: { reasoning_effort: 'high' } } });
	expect(r.sent[0]).toEqual(hook({ model: 'm', stream: true, messages: [], max_completion_tokens: 16384, chat_template_kwargs: { reasoning_effort: 'high' } }));
	expect([r.skips, r.decides, r.calls, r.stop]).toEqual([1, 0, 1, 'stop']);
});

test.each([
	['lowers the cap on both requests', setCap(4096)],
	['moves the cap to max_tokens (the Ollama translation)', (p: any) => { const { max_completion_tokens: cap, ...rest } = p; return { ...rest, max_tokens: cap }; }],
	['mirrors the template effort to the top level', (p: any) => zeroTuningPayload(p, undefined, true)?.payload ?? p],
	['adds the keep-alive ping', (p: any) => ({ ...p, sse_ping_interval: 5 })],
	['does all of these', (p: any) => { const q = zeroTuningPayload(p, 4096, true)?.payload ?? p; const { max_completion_tokens: cap, ...rest } = q; return { ...rest, max_tokens: cap, sse_ping_interval: 5 }; }],
] as [string, (p: any) => any][])('deltas: a hook that %s still cuts', async (_, hook) => {
	const r = await drive(cutOps('payload', 'ok', 'cold'), { hook, body: { model: 'm', stream: true, messages: [], max_completion_tokens: 16384, chat_template_kwargs: { reasoning_effort: 'high' } } });
	expect(r.sent[0]).toEqual({ ...hook({ model: 'm', stream: true, messages: [], max_completion_tokens: 16384, chat_template_kwargs: { reasoning_effort: 'high' } }), return_progress: true });
	expect([r.skips, r.decides, r.accepts, r.calls, r.stop, r.text]).toEqual([0, 1, 1, 2, 'stop', 'call 2']);
});

test('deltas: a cap lowered on the original only refuses the cut request: one error, nothing installed', async () => {
	const r = await drive(cutOps('payload', 'ok', 'cold'), { hook: (p, call) => call === 1 ? setCap(1000)(p) : p });
	expect([r.decides, r.accepts, r.calls, r.terminals, r.stop]).toEqual([1, 0, 2, 1, 'error']);
	expect(r.error).toContain('changed the cold-cache cut\'s request differently from the original');
	expect(r.error).not.toMatch(/timeout|timed out|terminated|server error|internal error|overloaded|fetch failed|connection/i);
	// A ping or a mirror on one side only: the same. (A cap on the cut request only is Pi's clamp crossing over the hook's cap: below.)
	for (const hook of [(p: any, call: number) => call === 1 ? { ...p, sse_ping_interval: 5 } : p,
		(p: any, call: number) => call === 2 ? zeroTuningPayload(p, undefined, true)?.payload ?? p : p]) {
		const other = await drive(cutOps('payload', 'ok', 'cold'), { hook, body: { model: 'm', stream: true, messages: [], chat_template_kwargs: { reasoning_effort: 'high' } } });
		expect([other.accepts, other.calls, other.stop]).toEqual([0, 2, 'error']);
	}
});

test('deltas: the real adapter with the real cap hook: a cap that crosses Pi\'s clamp between the two requests still cuts', async () => {
	// Window 65,536 and maxTokens 65,536: Pi clamps the original (about 40k) below the 32,768 cap, so the hook leaves it; the cut request
	// (about 10k) is clamped above it, so the hook lowers it. The cut request's limit differs from the original's, and is still the hook's own.
	const model = { id: 'm', name: 'm', api: 'openai-completions', provider: 'local', baseUrl: 'https://local.invalid/v1', reasoning: true, input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 65536 } as any;
	const text = (tokens: number) => ({ messages: [{ role: 'user', content: 'w '.repeat(tokens * 2), timestamp: 0 }] }) as any;
	const sent: any[] = [];
	let calls = 0, accepts = 0;
	const native = (m: any, c: any, o: any) => { calls++; return streamSimple(m, c, { ...o, apiKey: 'stub', maxRetries: 0, fetch: async (_u: unknown, req: any) => {
		const body = JSON.parse(req.body); sent.push(body);
		const events = body.return_progress ? [COLD, { choices: [{ index: 0, delta: { content: 'stopped' }, finish_reason: 'stop' }] }] : [{ choices: [{ index: 0, delta: { content: 'cut' }, finish_reason: 'stop' }] }];
		return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
	} } as any); };
	const arm: ColdArm = { saved: true, report() {}, decide: () => text(10_000), accept: () => { accepts++; return true; } };
	const events: any[] = [];
	for await (const e of coldCutStream(native as any, () => arm)(model, text(40_000), { reasoning: 'high', onPayload: async (p: any) => zeroTuningPayload(p, 32768, true)?.payload ?? p } as any)) events.push(e);
	const cap = (b: any) => b.max_tokens ?? b.max_completion_tokens;
	expect(cap(sent[0])).toBeLessThan(32768);
	expect(cap(sent[1])).toBe(32768);
	expect([calls, accepts, events.at(-1).type]).toEqual([2, 1, 'done']);
});

// ---- Timing. A stopped request that ignores the stop closes at a chosen time; the drain deadline is COLD_DRAIN_MS from the selection.

async function drain({ closeAt, closeFirst = true, cancelAt, answerLate = false }: { closeAt: number; closeFirst?: boolean; cancelAt?: number; answerLate?: boolean }) {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	const ctl = new AbortController(), forwarded: unknown[] = [], events: AssistantMessageEvent[] = [];
	let calls = 0, accepts = 0, selectedAt = -1;
	const first = createAssistantMessageEventStream();
	const native = (m: any, _c: any, o: any) => {
		if (++calls === 1) {
			void (async () => {
				await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m);
				const close = () => { first.push(aborted); first.end(); };
				if (closeFirst) setTimeout(close, closeAt);
				await o.onProviderStreamEvent(COLD, m);
				if (!closeFirst) setTimeout(close, closeAt);
			})();
			return first;
		}
		const second = createAssistantMessageEventStream();
		void (async () => {
			await o.onPayload({ stream: true }, m);
			if (!answerLate) await o.onResponse({ status: 200, headers: {} }, m);
			await new Promise(resolve => setTimeout(resolve, 10));
			if (answerLate) await o.onResponse({ status: 200, headers: {} }, m); // late headers: after the cancel below
			second.push(o.signal.aborted ? aborted : done('cut')); second.end();
		})();
		return second;
	};
	const arm: ColdArm = { saved: true, report() {}, decide: () => { selectedAt = Date.now(); return { messages: [] } as any; }, accept: () => { accepts++; return true; } };
	const out = coldCutStream(native as any, () => arm)({ provider: 'p', id: 'm', api: 'openai-completions' } as any, { messages: [] } as any,
		{ signal: ctl.signal, onProviderStreamEvent: async (e: unknown) => { forwarded.push(e); } } as any);
	const reading = (async () => { for await (const e of out) events.push(e); })();
	const start = Date.now();
	if (cancelAt !== undefined) setTimeout(() => ctl.abort(), cancelAt);
	await vi.advanceTimersByTimeAsync(COLD_DRAIN_MS + 1000);
	await reading;
	const last = events.at(-1) as any;
	return { calls, accepts, selectedAfter: selectedAt - start, forwarded: forwarded.length, terminals: events.filter(e => e.type === 'done' || e.type === 'error').length,
		events: events.length, reason: last?.type === 'done' ? 'stop' : last?.reason, error: last?.error?.errorMessage as string | undefined };
}

test.each([
	['closes at D-1 ms', { closeAt: COLD_DRAIN_MS - 1 }, 2, 1, 'stop'],
	['closes at D ms, its close timer set before the selection', { closeAt: COLD_DRAIN_MS }, 2, 1, 'stop'],
	['closes at D ms, its close timer set after the selection', { closeAt: COLD_DRAIN_MS, closeFirst: false }, 1, 0, 'error'],
	['closes at D+1 ms', { closeAt: COLD_DRAIN_MS + 1 }, 1, 0, 'error'],
	['is cancelled before it closes', { closeAt: COLD_DRAIN_MS - 1, cancelAt: 100 }, 1, 0, 'aborted'],
	['is cancelled after it closes, before the cut request\'s answer (whose headers come late)', { closeAt: 100, cancelAt: 105, answerLate: true }, 2, 0, 'aborted'],
	['is cancelled after it closes and the cut request\'s answer installed the cut', { closeAt: 100, cancelAt: 105 }, 2, 1, 'aborted'],
] as [string, Parameters<typeof drain>[0], number, number, string][])('timing: a stopped request that %s', async (_, cell, calls, accepts, reason) => {
	const r = await drain(cell);
	expect(r.selectedAfter).toBe(0);
	// One terminal event and nothing else: none of the stopped request's events, before or after its retirement, reaches the caller.
	expect([r.calls, r.terminals, r.events, r.forwarded, r.reason]).toEqual([calls, 1, 1, 0, reason]);
	expect(r.accepts).toBe(accepts);
	if (reason === 'error') expect(r.error).toContain(`did not close within ${COLD_DRAIN_MS / 1000} s`);
	// A cancel before the cut request is sent is the wrapper's own end; after, it is the cut request's (the adapter's aborted stop).
	if (reason === 'aborted' && calls === 1) expect(r.error).toContain('cancelled while a cold-cache cut was being prepared');
});

// ---- Ownership. The compactor's arm on Pi's real session: an attempt belongs to one request of one run on one branch leaf, for one session.

type Step = (m: any, c: any, o: any) => Promise<void>;
/** The original asks: payload hook, a 2xx answer, then the server's report (`cache` of 80,000 cached). */
const ask = (cache = 0): Step => async (m, _c, o) => {
	const p = await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m);
	if (p?.return_progress) await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache } }, m);
};
/** The cut request: its payload hook, then a 2xx answer. */
const answer: Step = async (m, _c, o) => { await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m); };
/** The session's scripted provider behind the wrapper: request 1 shows the mark; `steps[n]` runs before request n's own stream. `input`, when
 * given, is the prompt size each reply reports (the scripted server reports none, so nothing is learned from it). */
function provider(h: any, steps: Record<number, Step> = { 2: ask(), 3: answer }, mark = true, input?: number) {
	const original = h.session.agent.streamFunction, contexts: any[] = [];
	const native = (m: any, c: any, o: any) => {
		const num = contexts.push(c), output = createAssistantMessageEventStream();
		void (async () => {
			if (num === 1 && mark) await o?.onProviderStreamEvent?.({ timings: { prompt_n: 1, cache_n: 1 } }, m);
			await steps[num]?.(m, c, o);
			if (o.signal?.aborted) { output.push(aborted); output.end(); return; }
			for await (const e of await original(m, c, o)) {
				if (input !== undefined && e.type === 'done') e.message.usage = { ...e.message.usage, input };
				output.push(e);
			}
			output.end();
		})().catch(error => { output.push(failed(`scripted provider: ${String(error)}`)); output.end(); });
		return output;
	};
	return { original, contexts, native };
}
/** Wraps the session's stream with the cold-cut wrapper; `arm` defaults to the compactor's own. Returns the arms it handed out. */
function wrap(h: any, native: any, arm?: (m: any, c: any, s?: string) => ColdArm | undefined) {
	const arms: (ColdArm | undefined)[] = [], accepted: boolean[] = [];
	h.session.agent.streamFunction = coldCutStream(native, (m, c, s) => {
		const a = (arm ?? h.compactionHandle().coldArm)(m, c, s);
		arms.push(a);
		if (!a?.accept) return a;
		const own = a.accept;
		return { ...a, accept: () => { let ok = false; try { ok = own(); return ok; } finally { accepted.push(ok); } } };
	}, h.compactionHandle().coldMark);
	return { arms, accepted };
}
/** The compactor's state, read with the extension context of the latest request. */
function stateOf(h: any) {
	let ctx: any;
	h.observeExtension((pi: any) => pi.on('context_with_system', (_e: unknown, c: any) => { ctx = c; }));
	return () => h.compactionHandle().inspectState(ctx);
}
const progressEntries = (h: any) => h.manager.getEntries().filter((e: any) => e.type === 'custom' && e.customType === COLD_SERVER_ENTRY).length;

test('ownership: a stale attempt of an earlier request in the same run cannot skip, report, mark, decide or install for the next one', async () => {
	// Control: the same run without the stale calls, for the counts the stale calls could move.
	const control = await session();
	let controlRatios: number[], controlEntries: number;
	try {
		const p = provider(control, { 2: ask(80000) }, true, 30000), state = stateOf(control);
		wrap(control, p.native);
		await control.run();
		controlRatios = state().calibrationWindow;
		controlEntries = progressEntries(control);
	} finally { await control.cleanup(); }
	const h = await session();
	try {
		let stale: any;
		const state = stateOf(h);
		const p = provider(h, { 2: async (m, c, o) => {
			// Request 2 is armed; request 1's attempt (A) is stale. None of its calls may touch request 2's state.
			const a = stale!;
			a.skip?.(); a.report(); a.mark?.();
			stale = { decided: a.decide({ total: 80000, cache: 0 }), accepted: a.accept?.(), live: a.live?.() };
			await ask(80000)(m, c, o);
		} }, true, 30000);
		const { arms } = wrap(h, p.native);
		const first = h.session.agent.streamFunction;
		h.session.agent.streamFunction = (m: any, c: any, o: any) => { const s = first(m, c, o); if (arms.length === 1) stale = arms[0]; return s; };
		const r = await h.run();
		expect(arms[0], 'request 1 is armed: the stale attempt exists').toBeDefined();
		expect(arms[1], 'request 2 is still armed after it').toBeDefined();
		expect(stale).toEqual({ decided: undefined, accepted: false, live: false });
		expect([r.cuts, r.faults.length]).toEqual([0, 0]);
		expect(controlRatios.length, 'the control learns from every reply, request 2 included').toBeGreaterThan(2);
		expect(state().calibrationWindow).toEqual(controlRatios);
		expect(progressEntries(h)).toBe(controlEntries);
	} finally { await h.cleanup(); }
});

test.each([false, true])('ownership: without the mark, an attempt records the progress server only while it is current (current = %s)', async current => {
	const h = await session();
	try {
		const held: { arms?: (ColdArm | undefined)[] } = {};
		const call: Step = async () => { const a = held.arms![0]!; a.report(); a.mark!(); };
		const p = provider(h, current ? { 1: call } : { 2: call }, false);
		held.arms = wrap(h, p.native).arms;
		const arms = held.arms;
		const r = await h.run();
		expect(arms[0]).toBeDefined();
		expect([r.cuts, r.faults.length, progressEntries(h)]).toEqual([0, 0, Number(current)]);
	} finally { await h.cleanup(); }
});

const newSession = (h: any): Step => async () => { await h.session.extensionRunner.emit({ type: 'session_start', reason: 'new' }); };
test.each(['before its payload hook', 'after the cut was chosen'])('ownership: a new session %s drops the attempt; nothing is sent or saved for it', async when => {
	const h = await session();
	try {
		const step: Step = when === 'before its payload hook'
			? async (m, c, o) => { await newSession(h)(m, c, o); await ask()(m, c, o); }
			: async (m, c, o) => { await ask()(m, c, o); await newSession(h)(m, c, o); };
		const p = provider(h, { 2: step, 3: answer });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect([p.contexts.length, accepted.length, r.cuts, persisted(h).filter(isCold).length]).toEqual([2, 0, 0, 0]);
		if (when === 'after the cut was chosen') expect(r.last?.errorMessage).toContain('the session moved on while a cold-cache cut was being prepared');
		else expect(r.last?.stopReason).toBe('stop');
	} finally { await h.cleanup(); }
});

test.each([['another session', 'not-this-session'], ['no session', undefined]])('ownership: a stream call for %s is not armed', async (_, sid) => {
	const h = await session();
	try {
		const p = provider(h);
		const { arms } = wrap(h, p.native, (m, c) => h.compactionHandle().coldArm(m, c, sid));
		const r = await h.run();
		expect([arms.filter(Boolean).length, p.contexts.length, r.cuts, r.last?.stopReason]).toEqual([0, 2, 0, 'stop']);
	} finally { await h.cleanup(); }
});

test('ownership: a request that is not the one the compactor counted (a message added after its hook, as a forced prompt is) is not armed', async () => {
	const h = await session();
	try {
		const p = provider(h);
		const { arms } = wrap(h, p.native, (m, c, s) => h.compactionHandle().coldArm(m, { ...c, messages: [...c.messages, { role: 'user', content: 'forced prompt', timestamp: 0 }] }, s));
		const r = await h.run();
		expect([arms.filter(Boolean).length, p.contexts.length, r.cuts, r.last?.stopReason]).toEqual([0, 2, 0, 'stop']);
	} finally { await h.cleanup(); }
});

test.each(['before', 'after'])('ownership: a cancel %s the cut request\'s answer; the saved session reopens and its next request runs', async when => {
	const h = await session();
	try {
		const cancel = () => { void h.session.abort(); return tick(); };
		const p = provider(h, { 2: ask(), 3: when === 'before'
			? async (m, _c, o) => { await o.onPayload({ stream: true }, m); await cancel(); await o.onResponse({ status: 200, headers: {} }, m); }
			: async (m, c, o) => { await answer(m, c, o); await cancel(); } });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		const cut = when === 'after';
		expect(r.last?.stopReason).toBe('aborted');
		// Headers after the cancel install nothing; headers before it installed the cut, and the aborted settle saves it.
		expect(accepted).toEqual(cut ? [true] : []);
		expect([h.manager.getBranch().filter(isCold).length, persisted(h).filter(isCold).length]).toEqual(cut ? [1, 1] : [0, 0]);
		const full = p.contexts[1].messages.length, sent = p.contexts.at(-1).messages.length;
		await h.coldResume();
		expect(h.manager.getBranch().filter(isCold).length).toBe(Number(cut));
		const next: any[] = [];
		h.session.agent.streamFunction = (m: any, c: any, o: any) => { next.push(c); return p.original(m, c, o); };
		const again = await h.run();
		expect([again.last?.stopReason, again.faults.length]).toEqual(['stop', 0]);
		// The next request carries the cut when it was saved, and the whole context when it was not.
		if (cut) expect(next[0].messages.length).toBeLessThan(full);
		else expect(next[0].messages.length).toBeGreaterThan(sent);
	} finally { await h.cleanup(); }
});

test.each(['user', 'toolResult'])('ownership: a cut whose install is not the request that was sent (a %s message edited in place) leaves nothing: no pending cut, the same tools, no cut entry', async role => {
	const h = await session({ liveTools: true });
	try {
		const state = stateOf(h);
		let tools: string[] = [], toolsAtFailure: string[] = [];
		const p = provider(h, { 2: async (m, c, o) => {
				// The recall tool is off before the cut; the cut's commit stages it.
				h.extension().setActiveTools(h.extension().getActiveTools().filter((t: string) => t !== 'tuck_recall'));
				tools = h.extension().getActiveTools();
				await ask()(m, c, o);
			},
			3: async (m, c, o) => {
				// The cut request as sent differs from what the plan installs (a provider that edited the shared context in place). The
				// planner's own check catches it; cold-cut-publish.test.ts reaches the last check behind it.
				const edited = role === 'user' ? c.messages.findLast((x: any) => x.role === 'user') : c.messages.findLast((x: any) => x.role === role);
				if (typeof edited.content === 'string') edited.content += ' EDITED'; else edited.content.find((b: any) => b.type === 'text').text += ' EDITED';
				await answer(m, c, o);
				toolsAtFailure = h.extension().getActiveTools();
			} });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		// The compactor fails the run as an ordinary planning fault (it stops the run), before anything reached the session file.
		expect(accepted).toEqual([false]);
		expect([r.last?.stopReason, r.aborts, persisted(h).filter(isCold).length, Boolean(state().pendingCut)]).toEqual(['aborted', 1, 0, false]);
		expect(r.faults.join('\n')).toContain('cold-cache cut not installed');
		expect(tools).not.toContain('tuck_recall');
		// Checked when the install fails. Later, the run's own end re-syncs the history tools as it does after any run.
		expect(toolsAtFailure).toEqual(tools);
	} finally { await h.cleanup(); }
});

test('cost: the payload copy and comparison on a 200k-token request take milliseconds', async () => {
	// About 200k tokens: 400 messages of 2,000 characters each, as Pi's Chat Completions body carries them.
	const messages = Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} `.padEnd(2000, 'lorem ipsum ') }));
	const body = { model: 'm', stream: true, messages, max_completion_tokens: 16384 };
	const started = performance.now();
	const r = await drive(cutOps('payload', 'ok', 'cold'), { body });
	const wrapped = performance.now() - started;
	const snapshot = structuredClone(messages), compared = performance.now();
	expect(isDeepStrictEqual(messages, snapshot)).toBe(true);
	const arm = performance.now() - compared;
	console.warn(JSON.stringify({ case: 'cost-200k', bytes: JSON.stringify(body).length, wrappedRequestMs: +wrapped.toFixed(1), armComparisonMs: +arm.toFixed(1) }));
	expect(r.calls).toBe(2);
	expect(wrapped).toBeLessThan(1000);
	expect(arm).toBeLessThan(1000);
});

test.each([
	['a second request prepared on the same leaf (a newer generation)', (h: any) => h.session.extensionRunner.emitContext(h.session.messages)],
	['an entry appended to the branch (a newer leaf)', async (h: any) => { h.extension().appendEntry('l8-test-marker', {}); }],
] as [string, (h: any) => Promise<unknown>][])('ownership: %s while the request runs: its report chooses nothing', async (_, move) => {
	const h = await session();
	try {
		const p = provider(h, { 2: async (m, _c, o) => {
			const payload = await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m);
			expect(payload.return_progress).toBe(true);
			await move(h);
			await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, m);
		}, 3: answer });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect([p.contexts.length, accepted.length, r.cuts, r.last?.stopReason]).toEqual([2, 0, 0, 'stop']);
	} finally { await h.cleanup(); }
});

test('ownership: a new session between the cut request\'s payload hook and its answer installs nothing', async () => {
	const h = await session();
	try {
		const p = provider(h, { 2: ask(), 3: async (m, c, o) => { await o.onPayload({ stream: true }, m); await newSession(h)(m, c, o); await o.onResponse({ status: 200, headers: {} }, m); } });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect(accepted).toEqual([false]);
		expect([p.contexts.length, r.cuts, persisted(h).filter(isCold).length, r.last?.stopReason]).toEqual([3, 0, 0, 'error']);
	} finally { await h.cleanup(); }
});

test('ownership: a new session after the drain closed but before the cut request\'s payload hook finished stops that request unsent', async () => {
	const h = await session();
	try {
		const p = provider(h, { 2: ask(), 3: async (m, c, o) => { await newSession(h)(m, c, o); await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m); } });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect(accepted, 'the request never reaches its answer').toEqual([]);
		expect([p.contexts.length, r.cuts, persisted(h).filter(isCold).length, r.last?.stopReason]).toEqual([3, 0, 0, 'error']);
		expect(r.last?.errorMessage).toContain('the session moved on before the cold-cache cut\'s request was sent');
	} finally { await h.cleanup(); }
});

test('ownership: a run that settles and a new one admitted on the same leaf, before any new request: the old run\'s report chooses nothing', async () => {
	const h = await session();
	try {
		const p = provider(h, { 2: async (m, _c, o) => {
			const payload = await o.onPayload({ stream: true }, m); await o.onResponse({ status: 200, headers: {} }, m);
			expect(payload.return_progress).toBe(true);
			await h.session.extensionRunner.emit({ type: 'agent_settled', aborted: false } as any);
			await h.session.extensionRunner.emit({ type: 'agent_start' });
			await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, m);
		}, 3: answer });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect([p.contexts.length, accepted.length, r.cuts, persisted(h).filter(isCold).length]).toEqual([2, 0, 0, 0]);
	} finally { await h.cleanup(); }
});

test('ownership: an answer refused only because the session moved on leaves the model armable: a later eligible request still asks', async () => {
	const h = await session();
	try {
		const asked: unknown[] = [];
		const p = provider(h, { 2: ask(), 3: async (m, c, o) => { await o.onPayload({ stream: true }, m); await newSession(h)(m, c, o); await o.onResponse({ status: 200, headers: {} }, m); },
			4: async (m, _c, o) => { asked.push((await o.onPayload({ stream: true }, m))?.return_progress); } });
		const { accepted, arms } = wrap(h, p.native);
		await h.run();
		expect(accepted).toEqual([false]);
		const before = arms.length;
		const again = await h.run();
		expect(arms.slice(before).filter(Boolean).length, 'the next run\'s request is armed by the compactor').toBeGreaterThan(0);
		expect(asked).toEqual([true]);
		expect(again.faults).toEqual([]);
	} finally { await h.cleanup(); }
});

// Host shutdown, as L8 sees it: Pi aborts the run (the stream's signal) and the next session starts (session_start). Nothing the
// attempt holds may be sent, installed or saved afterwards.
const shutdown = (h: any) => async () => { void h.session.abort(); await tick(); await h.session.extensionRunner.emit({ type: 'session_start', reason: 'new' }); };
test.each(['while the stopped request drains', 'between the cut request\'s payload hook and its answer'])('ownership: host shutdown %s: nothing is sent, installed or saved', async when => {
	const h = await session();
	try {
		const down = shutdown(h);
		const p = provider(h, when.startsWith('while')
			? { 2: async (m, c, o) => { await ask()(m, c, o); await down(); }, 3: answer }
			: { 2: ask(), 3: async (m, c, o) => { await o.onPayload({ stream: true }, m); await down(); await o.onResponse({ status: 200, headers: {} }, m); } });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect(r.last?.stopReason).toBe('aborted');
		expect(accepted.filter(Boolean)).toEqual([]);
		expect(p.contexts.length).toBe(when.startsWith('while') ? 2 : 3);
		expect([h.manager.getBranch().filter(isCold).length, persisted(h).filter(isCold).length, r.cuts]).toEqual([0, 0, 0]);
	} finally { await h.cleanup(); }
});

test('commit: a cold cut whose save fails stops the run as a commit failure; nothing is in the file and the next prompt is refused', async () => {
	const h = await session();
	try {
		const manager = h.manager as unknown as { _persist: (entry: { type: string }) => void };
		const persist = manager._persist.bind(manager);
		manager._persist = entry => { if (entry.type === 'compaction') throw new Error('ENOSPC: no space left on device'); persist(entry); };
		const p = provider(h);
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect(accepted, 'the cut was installed').toEqual([true]);
		expect(r.faults.join(' | ')).toContain('boundary cut was not saved in the session file');
		expect(persisted(h).filter(isCold).length).toBe(0);
		const requests = h.state.requests, faults = h.faults.length;
		await h.session.prompt('A short prompt');
		expect(h.state.requests - requests, 'no request reaches the server after a commit failure').toBe(0);
		expect(h.faults.slice(faults).join(' | ')).toContain('boundary cut was not saved in the session file');
	} finally { await h.cleanup(); }
});

// ---- stefan's review probes of 83df237 (notes/evidence-2026-12-12/state-machines/stress/handoff-review.test.ts), ported.

const quit = (h: any) => () => h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
test.each(['control', 'shutdown during drain', 'shutdown before headers'])('review: session_shutdown alone (%s): nothing is sent or published after it', async mode => {
	const h = await session();
	try {
		const stop = quit(h);
		const p = provider(h, { 2: async (m, c, o) => { await ask()(m, c, o); if (mode === 'shutdown during drain') await stop(); },
			3: async (m, _c, o) => { await o.onPayload({ stream: true }, m); if (mode === 'shutdown before headers') await stop(); await o.onResponse({ status: 200, headers: {} }, m); } });
		const { accepted } = wrap(h, p.native);
		await h.run();
		expect([p.contexts.length, accepted.filter(Boolean).length, persisted(h).filter(isCold).length])
			.toEqual(mode === 'control' ? [3, 1, 1] : mode === 'shutdown during drain' ? [2, 0, 0] : [3, 0, 0]);
	} finally { await h.cleanup(); }
});

test('review: a server mark and a calibration sample taken before session_shutdown are not recorded after it', async () => {
	const runWith = async (shut: boolean) => {
		const h = await session();
		try {
			const state = stateOf(h);
			const p = provider(h, shut ? { 1: quit(h) } : {}, true, 30000);
			wrap(h, p.native);
			await h.run();
			return { window: state().calibrationWindow, servers: progressEntries(h) };
		} finally { await h.cleanup(); }
	};
	const control = await runWith(false), shut = await runWith(true);
	expect(control.servers).toBe(1);
	expect(shut.servers, 'the mark seen before the shutdown is not recorded').toBe(0);
	expect(shut.window.length, 'request 1\'s sample is not learned').toBe(control.window.length - 1);
});

test('review: an original rewrite plus return_progress drops the same calibration sample as a rewrite alone', async () => {
	const runWith = async (extra: boolean) => {
		const h = await session();
		try {
			const state = stateOf(h);
			const p = provider(h, { 2: ask(80000) }, true, 30000);
			wrap(h, p.native);
			const stream = h.session.agent.streamFunction;
			h.session.agent.streamFunction = (m: any, c: any, o: any) => stream(m, c, { ...o,
				onPayload: async (q: any) => ({ ...q, messages: [{ role: 'user', content: 'new request' }], ...(extra ? { return_progress: true } : {}) }) });
			await h.run();
			return state().calibrationWindow;
		} finally { await h.cleanup(); }
	};
	expect(await runWith(true)).toEqual(await runWith(false));
});

test('review: a reused template object whose effort a hook rewrites in place between the two requests cannot pass as the same change', async () => {
	const h = await session();
	try {
		const effort = { reasoning_effort: 'high' }, seen: string[] = [];
		const step = (original: boolean): Step => async (m, _c, o) => {
			const payload = await o.onPayload({ stream: true, chat_template_kwargs: effort }, m);
			seen.push(payload.chat_template_kwargs.reasoning_effort);
			await o.onResponse({ status: 200, headers: {} }, m);
			if (original) await o.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, m);
		};
		const p = provider(h, { 2: step(true), 3: step(false) });
		const { accepted } = wrap(h, p.native);
		const stream = h.session.agent.streamFunction;
		h.session.agent.streamFunction = (m: any, c: any, o: any) => stream(m, c, { ...o, onPayload: async (q: any) => {
			q.chat_template_kwargs.reasoning_effort = seen.length ? 'low' : 'high';
			return q;
		} });
		await h.run();
		expect(seen).toEqual(['high']);
		expect([accepted, persisted(h).filter(isCold).length]).toEqual([[], 0]);
	} finally { await h.cleanup(); }
});

test.each(['abort', 'timeout'])('review: a stopped request whose iterator never closes; %s ends the wait and removes both the deadline and the cancel listener', async action => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const ctl = new AbortController(), m = { api: 'openai-completions', provider: 'local', id: 'test' } as any;
	const first = createAssistantMessageEventStream();
	try {
		const stream = coldCutStream((model, _ctx, opt: any) => {
			void (async () => { await opt.onPayload({ stream: true }, model); await opt.onResponse({ status: 200, headers: {} }, model); await opt.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, model); })();
			return first;
		}, () => ({ saved: true, report: () => {}, decide: () => ({ messages: [] } as any) }));
		const out = stream(m, { messages: [] } as any, { signal: ctl.signal });
		await vi.advanceTimersByTimeAsync(1);
		if (action === 'abort') ctl.abort(); else await vi.advanceTimersByTimeAsync(COLD_DRAIN_MS);
		const result = await out.result();
		expect(result.stopReason).toBe(action === 'abort' ? 'aborted' : 'error');
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(ctl.signal, 'abort')).toHaveLength(0);
	} finally { first.end(); vi.useRealTimers(); }
});

test('review: a stream that throws after the cut was chosen removes the deadline and the cancel listener', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const ctl = new AbortController(), m = { api: 'openai-completions', provider: 'local', id: 'test' } as any;
	try {
		const stream = coldCutStream((model, _ctx, opt: any) => {
			const it = { async *[Symbol.asyncIterator]() {
				await opt.onPayload({ stream: true }, model); await opt.onResponse({ status: 200, headers: {} }, model);
				await opt.onProviderStreamEvent({ prompt_progress: { total: 80000, cache: 0 } }, model);
				throw new Error('socket closed');
			} };
			return it as any;
		}, () => ({ saved: true, report: () => {}, decide: () => ({ messages: [] } as any) }));
		const result = await stream(m, { messages: [] } as any, { signal: ctl.signal }).result();
		expect(result.stopReason).toBe('error');
		expect(vi.getTimerCount()).toBe(0);
		expect(getEventListeners(ctl.signal, 'abort')).toHaveLength(0);
	} finally { vi.useRealTimers(); }
});

// stefan's rollback probe of 8dcf6a1 (notes/evidence-2026-12-12/state-machines/stress/handoff-extra.test.ts), ported: a failed install
// puts back only the recall tool's state from before the install; a host change made during the failure report stays as made.
const editUser: Step = async (m, c, o) => {
	const edited = c.messages.findLast((x: any) => x.role === 'user');
	if (typeof edited.content === 'string') edited.content += ' EDITED'; else edited.content.find((b: any) => b.type === 'text').text += ' EDITED';
	await answer(m, c, o);
};
test.each([false, true])('rollback: a failed install restores only the recall tool; a host that removes bash while the failure is reported keeps it removed (%s)', async changed => {
	let before: string[] = [], after: string[] = [], during: string[] = [];
	const h = await session({ liveTools: true, onFailure: () => {
		const ext = h.extension();
		during = ext.getActiveTools();
		if (changed) ext.setActiveTools(ext.getActiveTools().filter((t: string) => t !== 'bash'));
	} });
	try {
		const ext = h.extension();
		const p = provider(h, { 2: async (m, c, o) => {
			ext.setActiveTools(ext.getActiveTools().filter((t: string) => t !== 'tuck_recall'));
			before = ext.getActiveTools(); await ask()(m, c, o);
		}, 3: async (m, c, o) => { await editUser(m, c, o); after = ext.getActiveTools(); } });
		wrap(h, p.native);
		const r = await h.run();
		expect(r.faults.join(' ')).toContain('cold-cache cut not installed');
		expect(before).toContain('bash');
		expect(before).not.toContain('tuck_recall');
		expect(during, 'the recall tool is back before the failure is reported').toEqual(before);
		expect(after).toEqual(before.filter(t => !changed || t !== 'bash'));
	} finally { await h.cleanup(); }
});

test('rollback: a cleanup that throws still reports the failed install, fails the run and saves nothing', async () => {
	const h = await session({ liveTools: true });
	try {
		const ext = h.extension(), set = ext.setActiveTools.bind(ext);
		let broken = false;
		let thrown = 0;
		// The install's commit stages the recall tool; only the cleanup that takes it off again throws.
		ext.setActiveTools = (names: string[]) => { if (broken && !names.includes('tuck_recall')) { thrown++; throw new Error('tool registry unavailable'); } set(names); };
		const p = provider(h, { 2: async (m, c, o) => { set(ext.getActiveTools().filter((t: string) => t !== 'tuck_recall')); await ask()(m, c, o); },
			3: async (m, c, o) => { broken = true; try { await editUser(m, c, o); } finally { broken = false; } } });
		const { accepted } = wrap(h, p.native);
		const r = await h.run();
		expect(thrown, 'the cleanup threw').toBe(1);
		expect(accepted).toEqual([false]);
		expect(r.faults.join(' ')).toContain('cold-cache cut not installed');
		expect([r.last?.stopReason, r.aborts, persisted(h).filter(isCold).length]).toEqual(['aborted', 1, 0]);
	} finally { await h.cleanup(); }
});

// Review (handoff-mark): an unarmed request's first server timing records the server on the branch only while the owner it was created
// under is current. A timing that arrives after session_shutdown, or after shutdown and a new session_start, writes nothing; the
// process-wide mark is still kept.
test.each(['control', 'early', 'late', 'new session'] as const)('review: first unarmed timing callback, %s', async mode => {
	const h = await session();
	try {
		const p = provider(h, { 1: async (m, _c, o) => {
			const timing = () => o.onProviderStreamEvent({ timings: { prompt_n: 1, cache_n: 1 } }, m);
			if (mode === 'early') await timing();
			if (mode !== 'control') await h.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
			if (mode === 'new session') await h.session.extensionRunner.emit({ type: 'session_start', reason: 'new' });
			if (mode !== 'early') await timing();
		} }, false, 30000);
		wrap(h, p.native);
		await h.run();
		expect(progressEntries(h), 'only the control records the server').toBe(mode === 'control' ? 1 : 0);
	} finally { await h.cleanup(); }
});
