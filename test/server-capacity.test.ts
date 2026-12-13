import { expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerCapacity, ollamaEvidence, OLLAMA_CONTEXT_DOCS, SERVER_WINDOW_ENTRY } from '../src/server-capacity';
import { customEndpoint } from '../src/config-check';
import type { Api, Model } from '@earendil-works/pi-ai';
import { footerFigures } from '../src/footer';
/** A real /api/show from a stock Ollama 0.40.22 on automatic context sizing (no OLLAMA_CONTEXT_LENGTH, no num_ctx): no serving_context_length. */
const AUTO = JSON.parse(readFileSync(new URL('./fixtures/ollama-show-auto-0.40.22.json', import.meta.url), 'utf8')) as Record<string, unknown>;

// llama.cpp's refusal body, captured from a real llama-server (bee, 2026-12-12) with a 2,048-token context.
const LLAMA_REFUSAL = '{"error":{"code":400,"message":"request (18919 tokens) exceeds the available context size (2048 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":18919,"n_ctx":2048}}';

const agentDir = (providers: Record<string, unknown> = { ollama: { baseUrl: 'http://ollama.test:11434/v1', api: 'openai-completions', models: [{ id: 'qwen' }] } }) => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-tuck-capacity-'));
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers }));
    return dir;
};
const model = (over: Record<string, unknown> = {}) => ({ provider: 'ollama', id: 'qwen', api: 'openai-completions', baseUrl: 'http://ollama.test:11434/v1', contextWindow: 131_072, maxTokens: 16_384, ...over }) as unknown as Model<Api>;
const context = (m: Model<Api> = model()) => {
    const notices: string[] = [], statuses = new Map<string, string | undefined>();
    return { notices, statuses, ctx: { model: m, hasUI: true, ui: { notify: (text: string) => notices.push(text), setStatus: (key: string, text: string | undefined) => statuses.set(key, text) },
        modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'K' }) } } as unknown as import('@earendil-works/pi-coding-agent').ExtensionContext & { model: Model<Api> } };
};

type Reply = { status?: number; text?: string; json?: unknown } | 'network' | (() => Promise<Response>);
/** A fake server: `root` answers GET /, `show` answers POST /api/show; counts every request. */
const server = (root: Reply, show: Reply) => {
    const calls: string[] = [];
    const answer = async (reply: Reply) => {
        if (reply === 'network') throw new TypeError('fetch failed');
        if (typeof reply === 'function') return reply();
        return new Response(reply.json !== undefined ? JSON.stringify(reply.json) : reply.text ?? '', { status: reply.status ?? 200 });
    };
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.endsWith('/api/show')) {
            expect(JSON.parse(String(init?.body))).toEqual({ model: 'qwen' }); // the exact request id, no options
            return answer(show);
        }
        return answer(root);
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
};
const OLLAMA = { text: 'Ollama is running' };

test('endpoint scope: only a models.json provider with a baseUrl that lists the model; root drops /v1', async () => {
    const dir = agentDir();
    const ep = await customEndpoint(context().ctx, dir);
    expect(ep).toMatchObject({ ref: 'ollama/qwen', id: 'qwen', base: 'http://ollama.test:11434/v1', root: 'http://ollama.test:11434', headers: { Authorization: 'Bearer K' } });
    expect(ep!.key).toContain('131072');
    expect(await customEndpoint(context(model({ provider: 'anthropic' })).ctx, dir)).toBeUndefined();
    expect(await customEndpoint(context(model({ id: 'other' })).ctx, dir)).toBeUndefined();
});

test('Ollama evidence is a whitelist: definitive answers resolve, anything else proves nothing and throws', async () => {
    const ep = (await customEndpoint(context().ctx, agentDir()))!;
    const read = (root: Reply, show: Reply) => ollamaEvidence(ep, server(root, show).fetchImpl);
    expect(await read(OLLAMA, { json: { serving_context_length: 8192 } })).toEqual({ kind: 'verified', limit: 8192 });
    expect(await read(OLLAMA, { json: { serving_context_length: 0 } })).toEqual({ kind: 'unknown' }); // an explicit 0: Ollama, no fixed limit
    // No field in a complete show (an Ollama before 0.40.20, or automatic sizing, which omits it): Ollama, no fixed limit
    expect(await read(OLLAMA, { json: AUTO })).toEqual({ kind: 'unknown' });
    expect(await read(OLLAMA, { json: { serving_context_length: 8192, remote_host: 'https://ollama.com' } })).toEqual({ kind: 'remote' });
    expect(await read({ text: '{"version":"0.40.22"}' }, { json: { serving_context_length: 8192 } })).toEqual({ kind: 'notOllama' });
    expect(await read({ text: '<!doctype html>' }, 'network')).toEqual({ kind: 'notOllama' }); // a 2xx root that is not Ollama's: no /api/show
    const nothing: [Reply, Reply][] = [
        ['network', OLLAMA], [{ status: 503, text: '' }, OLLAMA], [{ status: 404, text: 'Not Found' }, OLLAMA], [{ status: 301, text: '' }, OLLAMA],
        [OLLAMA, 'network'], [OLLAMA, { status: 404, json: { error: 'model not found' } }], [OLLAMA, { status: 408, text: '' }], [OLLAMA, { status: 429, text: '' }],
        [OLLAMA, { json: {} }], [OLLAMA, { json: { error: 'unavailable' } }], [OLLAMA, { json: { ...AUTO, error: 'unavailable' } }],
        [OLLAMA, { json: { ...AUTO, serving_context_length: 8192, error: 'unavailable' } }], [OLLAMA, { json: { serving_context_length: 0, error: 'x' } }], [OLLAMA, { json: { model_info: {} } }], [OLLAMA, { json: { details: { format: 'gguf' } } }],
        [OLLAMA, { json: { details: { family: 'llama' }, model_info: {} } }], [OLLAMA, { json: { details: [], model_info: {} } }],
        [OLLAMA, { json: { details: { format: 'gguf' }, model_info: [] } }], [OLLAMA, { json: { details: null, model_info: {} } }],
        [OLLAMA, { json: { ...AUTO, serving_context_length: null } }], [OLLAMA, { json: { ...AUTO, serving_context_length: '8192' } }], [OLLAMA, { json: { serving_context_length: '8192' } }], [OLLAMA, { json: { serving_context_length: 8192.5 } }],
        [OLLAMA, { json: [] }], [OLLAMA, { text: '{"serving_context_length": 81' }], // truncated JSON
        [OLLAMA, () => Promise.resolve(new Response(new ReadableStream({ start: c => c.error(new DOMException('The operation timed out.', 'TimeoutError')) })))], // a body that errors
    ];
    for (const [root, show] of nothing) await expect(read(root, show)).rejects.toThrow();
});

test('verified: planning and the clamp see the lower window; one /api/show per run; Ollama gets max_tokens', async () => {
    const { calls, fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx, notices } = context();
    const m = ctx.model;
    expect(capacity.model(m)).toBe(m);
    for (let run = 0; run < 30; run++) await capacity.prepare(ctx);
    expect(calls.filter(c => c.startsWith('GET'))).toHaveLength(30); // each run re-reads the root, so a server that stops being Ollama ends protection
    expect(calls.filter(c => c.startsWith('POST'))).toHaveLength(30);
    expect(capacity.model(m).contextWindow).toBe(8192);
    expect(capacity.model(m)).toBe(capacity.model(m)); // a stable object
    const view = capacity.context(ctx) as { model: { contextWindow: number }; ui: { notify: (t: string) => void } };
    expect(view.model.contextWindow).toBe(8192);
    view.ui.notify('x');
    expect(notices).toEqual(['x']);
    expect(capacity.payload({ model: 'qwen', max_completion_tokens: 4000, messages: [] }, view.model as never)).toEqual({ model: 'qwen', max_tokens: 4000, messages: [] });
    expect(capacity.payload({ model: 'qwen', max_tokens: 3000, max_completion_tokens: 4000 }, ctx.model)).toEqual({ model: 'qwen', max_tokens: 3000 });
    expect(capacity.payload({ model: 'qwen', max_tokens: 3000 }, ctx.model)).toBeUndefined(); // already the enforced field
    expect(capacity.describe(view.model as never)).toContain('8,192');
});

test('a verified window at or above the declared one: planning unchanged, the cap still goes out as max_tokens', async () => {
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 262_144 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    await capacity.prepare(ctx);
    const m = ctx.model;
    expect(capacity.model(m)).toBe(m);
    expect((capacity.context(ctx) as { model: object }).model).toBe(m);
    expect(capacity.payload({ max_completion_tokens: 4000 }, ctx.model)).toEqual({ max_tokens: 4000 });
    expect(capacity.describe(m as never)).toBe("Server window: 262,144 tokens, verified from Ollama; models.json's 131,072 fits.");
});

test.each([['an explicit 0', { serving_context_length: 0 }], ['no field (older Ollama, or automatic sizing)', AUTO]])('local Ollama with no stated limit, %s: asked every run; one notice per stretch, with the remedy and the docs link', async (_, body) => {
    const { calls, fetchImpl } = server(OLLAMA, { json: body });
    const entries: unknown[] = [];
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, appendEntry: (type, data) => entries.push({ type, data }) });
    const { ctx, notices, statuses } = context();
    for (let run = 0; run < 30; run++) await capacity.prepare(ctx);
    expect(calls).toHaveLength(60); // the check never stops while the limit is unknown: root and show, every run
    expect(statuses.size).toBe(0); // the footer is never touched
    expect(notices).toEqual([`pi-tuck: Ollama did not report the context limit for qwen. Long sessions may lose early messages. Set OLLAMA_CONTEXT_LENGTH or num_ctx (${OLLAMA_CONTEXT_DOCS}).`]);
    expect(entries).toEqual([{ type: SERVER_WINDOW_ENTRY, data: { model: 'ollama/qwen', text: notices[0] } }]);
    expect(capacity.describe(ctx.model)).toBe('Server window: Ollama did not report the context limit for qwen. Pi plans for 131,072 tokens from models.json.');
    capacity.resetSession(ctx); // a new stretch: the check runs again, the notice comes again
    expect(statuses.size).toBe(0);
    await capacity.prepare(ctx);
    expect(notices).toHaveLength(2);
    expect(calls).toHaveLength(62);
});

test('a real automatic-sizing show (Ollama 0.40.22): unknown when fresh and after a verified limit; a fixed size set later is found', async () => {
    let answer: unknown = AUTO;
    const { fetchImpl } = server(OLLAMA, () => Promise.resolve(new Response(JSON.stringify(answer))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx, notices, statuses } = context();
    const at = async () => { await capacity.prepare(ctx); return [capacity.model(ctx.model).contextWindow, statuses.size]; };
    expect(await at()).toEqual([131_072, 0]); // fresh, automatic sizing
    expect(notices.at(-1)).toContain('Ollama did not report the context limit for qwen.');
    answer = { ...AUTO, serving_context_length: 8192 }; // the user sets a fixed size; no restart
    expect(await at()).toEqual([8192, 0]);
    answer = AUTO; // back to automatic sizing: a verified limit no longer holds
    expect(await at()).toEqual([131_072, 0]);
    expect(capacity.payload({ max_completion_tokens: 100 }, ctx.model)).toBeUndefined();
    expect(notices.join('\n')).not.toContain('did not complete');
});

test('verified, then an empty 200 {}, then recovery: a stale keep, never unknown, then verified again', async () => {
    let answer: unknown = { serving_context_length: 8192 };
    const { fetchImpl } = server(OLLAMA, () => Promise.resolve(new Response(JSON.stringify(answer))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx, statuses } = context();
    const at = async () => { await capacity.prepare(ctx); return [capacity.model(ctx.model).contextWindow, statuses.size]; };
    expect(await at()).toEqual([8192, 0]);
    for (const empty of [{}, { error: 'unavailable' }, { ...AUTO, error: 'unavailable' }]) {
        answer = empty;
        expect(await at()).toEqual([8192, 0]);
        expect(capacity.payload({ max_completion_tokens: 100 }, ctx.model)).toEqual({ max_tokens: 100 });
    }
    answer = { serving_context_length: 8192 };
    expect(await at()).toEqual([8192, 0]);
});

test('no notice for a remote model, a non-Ollama server or a built-in provider; a built-in provider makes no request', async () => {
    for (const [root, show] of [[OLLAMA, { json: { remote_host: 'https://ollama.com' } }], [{ text: 'llama.cpp' }, { json: {} }]] as [Reply, Reply][]) {
        const { fetchImpl } = server(root, show);
        const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
        const { ctx, notices } = context();
        await capacity.prepare(ctx);
        expect(notices).toEqual([]);
    }
    const { calls, fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context(model({ provider: 'anthropic', id: 'claude' }));
    for (let run = 0; run < 5; run++) await capacity.prepare(ctx);
    expect(calls).toEqual([]);
});

test('transient failures back off 1, 2, 4… runs and never wait; a timeout waits at most the bound', async () => {
    const { calls, fetchImpl } = server('network', OLLAMA);
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    const asked: number[] = [];
    for (let run = 1; run <= 30; run++) {
        const before = calls.length;
        await capacity.prepare(ctx);
        await new Promise(resolve => setImmediate(resolve));
        if (calls.length > before) asked.push(run);
    }
    expect(asked).toEqual([1, 2, 4, 8, 16]);
    const slow = server(() => new Promise<Response>(() => {}), OLLAMA);
    const waiting = new ServerCapacity({ agentDir: agentDir(), fetch: slow.fetchImpl, waitMs: 300 });
    const started = Date.now();
    await waiting.prepare(context().ctx);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(1_000);
    const second = Date.now();
    await waiting.prepare(context().ctx); // still unknown: only the first discovery is waited for
    expect(Date.now() - second).toBeLessThan(100);
    expect(slow.calls).toHaveLength(1); // the running read is reused, not repeated
});

test('a re-check that does not answer keeps the last verified window, shown stale; a definitive unknown does not', async () => {
    let answer: Reply | 'hang' = { json: { serving_context_length: 8192 } };
    const { fetchImpl } = server(OLLAMA, () => answer === 'network' ? Promise.reject(new TypeError('x')) : answer === 'hang' ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(JSON.stringify((answer as { json: unknown }).json))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, waitMs: 50 });
    const { ctx, notices, statuses } = context();
    const window = () => capacity.model(ctx.model).contextWindow;
    await capacity.prepare(ctx);
    expect([window(), statuses.size]).toEqual([8192, 0]);
    answer = 'hang'; // timeout
    await capacity.prepare(ctx);
    expect([window(), statuses.size]).toEqual([8192, 0]);
    expect(capacity.describe(ctx.model)).toContain('verification is stale');
    expect(notices).toEqual([]); // a stale keep is not announced
    expect(capacity.payload({ max_completion_tokens: 100 }, ctx.model)).toEqual({ max_tokens: 100 });
    answer = { json: { serving_context_length: 4096 } };
    await new Promise(resolve => setTimeout(resolve, 0));
    await capacity.prepare(ctx); // the hung read still holds the slot: stale again, never silently rebound
    expect(window()).toBe(8192);
}, 10_000);

test('8192, then a timeout, then 4096, then unknown; a failed read is stale, never a rebound', async () => {
    let answer: Reply | 'hang' = { json: { serving_context_length: 8192 } };
    let release: (() => void) | undefined;
    const { fetchImpl } = server(OLLAMA, () => answer === 'network' ? Promise.reject(new TypeError('x'))
        : answer === 'hang' ? new Promise<Response>(resolve => { release = () => resolve(new Response(JSON.stringify({ serving_context_length: 8192 }))); })
        : Promise.resolve(new Response(JSON.stringify((answer as { json: unknown }).json))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, waitMs: 30 });
    const { ctx, notices, statuses } = context();
    const at = async () => { await capacity.prepare(ctx); return [capacity.model(ctx.model).contextWindow, statuses.size]; };
    expect(await at()).toEqual([8192, 0]);
    answer = 'hang';
    expect(await at()).toEqual([8192, 0]);
    release!(); await new Promise(resolve => setTimeout(resolve, 0));
    answer = { json: { serving_context_length: 4096 } };
    expect(await at()).toEqual([4096, 0]);
    answer = 'network';
    expect(await at()).toEqual([4096, 0]);
    answer = { json: AUTO }; // automatic sizing omits the field: the unknown path, with its warning
    expect(await at()).toEqual([131_072, 0]);
    expect(capacity.payload({ max_completion_tokens: 100 }, ctx.model)).toBeUndefined();
    expect(notices.at(-1)).toContain('Ollama did not report the context limit for qwen.');
    answer = 'network'; // unknown keeps probing; a failed probe leaves it unknown, never stale
    expect(await at()).toEqual([131_072, 0]);
    expect(notices.join('\n')).not.toContain('did not complete');
});

test('an endpoint or config change forgets the verification; credentials never follow a redirect', async () => {
    const dir = agentDir();
    const { calls, fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: dir, fetch: fetchImpl });
    const { ctx } = context();
    await capacity.prepare(ctx);
    expect(capacity.model(ctx.model).contextWindow).toBe(8192);
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { ollama: { baseUrl: 'http://other.test:11434/v1', api: 'openai-completions', models: [{ id: 'qwen' }] } } }));
    (ctx.model as { baseUrl: string }).baseUrl = 'http://other.test:11434/v1'; // Pi reloads the model from the edited file
    const before = calls.length;
    await capacity.prepare(ctx);
    expect(calls.slice(before)).toEqual(['GET http://other.test:11434/', 'POST http://other.test:11434/api/show']); // asked again, the new endpoint
    const inits: RequestInit[] = [];
    const moved = (async (_url: string, init?: RequestInit) => { inits.push(init!); return new Response('', { status: 302, headers: { location: 'http://evil.test/' } }); }) as unknown as typeof fetch;
    const redirectedOwner = new ServerCapacity({ agentDir: agentDir(), fetch: moved });
    await redirectedOwner.prepare(context().ctx);
    expect(inits.map(i => i.redirect)).toEqual(['manual']);
    expect(redirectedOwner.model(ctx.model)).toBe(ctx.model);
});

test('a failed preparation keeps nothing: a broken registry forgets the verified window', async () => {
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    await capacity.prepare(ctx);
    expect(capacity.model(ctx.model).contextWindow).toBe(8192);
    (ctx as unknown as { modelRegistry: unknown }).modelRegistry = { getApiKeyAndHeaders: async () => { throw new Error('broken'); } };
    await capacity.prepare(ctx);
    expect(capacity.model(ctx.model)).toBe(ctx.model);
    expect(capacity.payload({ max_completion_tokens: 100 }, ctx.model)).toBeUndefined();
});

test('the registry lookup is inside the bound', async () => {
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, waitMs: 50 });
    const { ctx } = context();
    (ctx as unknown as { modelRegistry: unknown }).modelRegistry = { getApiKeyAndHeaders: () => new Promise(() => {}) };
    const started = Date.now();
    await capacity.prepare(ctx);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(capacity.model(ctx.model)).toBe(ctx.model);
});
test('a result that lands after a model switch is discarded', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { fetchImpl } = server(OLLAMA, () => gate.then(() => new Response(JSON.stringify({ serving_context_length: 8192 }))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, waitMs: 20 });
    const { ctx } = context();
    await capacity.prepare(ctx); // times out at 20 ms; the read is still running
    capacity.resetModel();
    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(capacity.model(ctx.model).contextWindow).toBe(131_072);
});

test.each([
    ['max_completion_tokens', 131_072], ['max_tokens', 131_072], ['max_completion_tokens', 8192], ['max_tokens', 8192],
] as const)('Pi clamps to a verified 8192 window and Ollama receives a useful max_tokens (cap field %s, declared %i)', async (field, declaredWindow) => {
    const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions');
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const declared = model({ contextWindow: declaredWindow, baseUrl: 'http://ollama.test:11434/v1', name: 'qwen', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { maxTokensField: field } });
    const { ctx } = context(declared);
    await capacity.prepare(ctx);
    const sent: Record<string, unknown>[] = [];
    const wire = (async (_url: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); }) as unknown as typeof fetch;
    for (const text of ['hi', 'x'.repeat(4000)]) { // a short prompt and a settled longer one
        const events = capacity.provider(streamSimple)(declared as never, { messages: [{ role: 'user', content: text, timestamp: 0 }] } as never,
            { apiKey: 'K', fetch: wire } as never) as AsyncIterable<unknown>;
        for await (const _ of events) { /* drain */ }
    }
    for (const body of sent) {
        expect(body.max_completion_tokens).toBeUndefined();
        expect(body.max_tokens).toBeGreaterThanOrEqual(1024); // a useful reply, not a one-token cap
        expect(body.max_tokens).toBeLessThanOrEqual(8192 - 4096);
    }
});
test('consecutive runs through the wrapped registration keep the verified window: changes, timeouts, resume, custom starts, switches', async () => {
    let show: Reply | 'hang' = { json: { serving_context_length: 8192 } };
    const { fetchImpl } = server(OLLAMA, () => show === 'hang' ? new Promise<Response>(() => {}) : show === 'network' ? Promise.reject(new TypeError('x'))
        : Promise.resolve(new Response(JSON.stringify((show as { json: unknown }).json))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, waitMs: 30 });
    type Handler = (event: unknown, ctx: never) => unknown;
    const handlers = new Map<string, Handler>();
    const host = { on: (event: string, handler: Handler) => { handlers.set(event, handler); } };
    const seen: { plan: number; stream: number; rewritten: boolean }[] = [];
    const record = (ctx: { model: Model<Api> }) => seen.push({ plan: ctx.model.contextWindow, stream: capacity.model(declared).contextWindow,
        rewritten: capacity.payload({ max_completion_tokens: 100 }, ctx.model) !== undefined });
    const api = capacity.api(host);
    api.on('input', async (_event: unknown, ctx: never) => { await capacity.prepare(ctx); record(ctx); });
    api.on('before_agent_start', async (_event: unknown, ctx: never) => { await capacity.prepare(ctx); record(ctx); });
    const declared = model();
    const { ctx } = context(declared);
    const turn = async (event = 'input') => { await handlers.get(event)!({}, ctx as never); return seen.at(-1); };
    const at = (plan: number, rewritten = plan < 131_072) => ({ plan, stream: plan, rewritten });
    for (let run = 0; run < 6; run++) expect(await turn()).toEqual(at(8192));
    show = { json: { serving_context_length: 4096 } };
    expect(await turn()).toEqual(at(4096));
    show = 'network';
    expect(await turn()).toEqual(at(4096)); // stale, kept for the same identity
    show = { json: { serving_context_length: 0 } };
    expect(await turn()).toEqual(at(131_072));
    show = { json: { serving_context_length: 8192 } };
    capacity.resetModel(); // a model switch back
    expect(await turn()).toEqual(at(8192));
    capacity.resetSession(); // resume
    for (let run = 0; run < 3; run++) expect(await turn()).toEqual(at(8192));
    for (let run = 0; run < 3; run++) expect(await turn('before_agent_start')).toEqual(at(8192)); // custom starts
    show = { json: { serving_context_length: 262_144 } }; // equality and above: planning as declared, the cap still translated
    expect(await turn()).toEqual({ plan: 131_072, stream: 131_072, rewritten: true });
    show = 'hang';
    capacity.resetSession(); // a new session must verify again; an unanswered first check protects nothing
    expect(await turn()).toEqual(at(131_072));
});
test('the footer shows the verified window, not the one Pi reports from models.json', async () => {
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    const full = Object.assign(ctx, { cwd: '/w', getContextUsage: () => ({ tokens: 1000, contextWindow: 131_072 }),
        sessionManager: { getEntries: () => [], getBranch: () => [], getSessionName: () => undefined } });
    expect(footerFigures(capacity.context(full as never), undefined, undefined).window).toBe(131_072);
    await capacity.prepare(full as never);
    expect(footerFigures(capacity.context(full as never), undefined, undefined).window).toBe(8192);
});

test('the footer is never touched: across verified, stale, unknown, a failed check, a non-Ollama server and a lookup timeout, setStatus is not called', async () => {
    const setStatus = vi.fn();
    const spied = (m: Model<Api> = model(), registry?: () => Promise<unknown>) => {
        const { ctx, notices } = context(m);
        (ctx as unknown as { ui: { setStatus: unknown } }).ui.setStatus = setStatus;
        if (registry) (ctx as unknown as { modelRegistry: unknown }).modelRegistry = { getApiKeyAndHeaders: registry };
        return { ctx, notices };
    };
    // verified, then stale (the re-check fails), then recovered, then automatic sizing
    let answer: 'ok' | 'down' | 'auto' = 'ok';
    const first = server(OLLAMA, () => answer === 'down' ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(new Response(JSON.stringify(answer === 'auto' ? AUTO : { serving_context_length: 8192 }))));
    const owner = new ServerCapacity({ agentDir: agentDir(), fetch: first.fetchImpl, waitMs: 30 });
    const a = spied();
    for (const next of ['ok', 'down', 'ok', 'auto', 'ok'] as const) { answer = next; await owner.prepare(a.ctx); }
    expect(a.notices).toHaveLength(1); // only the missing-limit warning
    // a failed check, a non-Ollama server, a non-2xx root
    for (const [root, show] of [['network', OLLAMA], [{ text: 'llama.cpp' }, { json: {} }], [{ status: 404, json: { error: 'not found' } }, { json: { serving_context_length: 8192 } }]] as [Reply, Reply][]) {
        const other = new ServerCapacity({ agentDir: agentDir(), fetch: server(root, show).fetchImpl, waitMs: 30 });
        const b = spied();
        for (let run = 0; run < 3; run++) await other.prepare(b.ctx);
        expect(b.notices).toEqual([]);
    }
    // a lookup that never answers (timeout) and one that fails
    for (const registry of [() => new Promise<never>(() => {}), () => Promise.reject(new Error('registry down'))]) {
        const other = new ServerCapacity({ agentDir: agentDir(), fetch: server(OLLAMA, { json: { serving_context_length: 8192 } }).fetchImpl, waitMs: 30 });
        const c = spied(model(), registry);
        await other.prepare(c.ctx);
        expect(c.notices).toEqual([]);
    }
    expect(setStatus).not.toHaveBeenCalled();
});

test('a root that answers with an error status (a proxy 404 with JSON) proves nothing: no notice, no entry, no status, the window unchanged', async () => {
    const { calls, fetchImpl } = server({ status: 404, json: { error: 'page not found' } }, { json: { serving_context_length: 8192 } });
    const entries: unknown[] = [];
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, appendEntry: (type, data) => entries.push({ type, data }) });
    const { ctx, notices, statuses } = context();
    for (let run = 0; run < 5; run++) await capacity.prepare(ctx);
    expect(calls.length).toBeGreaterThan(0); // it was asked
    expect([notices, entries, statuses.size]).toEqual([[], [], 0]);
    expect(capacity.model(ctx.model)).toBe(ctx.model);
    expect(capacity.model(ctx.model).contextWindow).toBe(131_072);
    expect(capacity.payload({ max_completion_tokens: 100 }, ctx.model)).toBeUndefined();
});

/** Two models on one Ollama: `fixed` states 8192, `auto` states nothing (automatic sizing). */
const twoModels = () => {
    const providers = { ollama: { baseUrl: 'http://ollama.test:11434/v1', api: 'openai-completions', models: [{ id: 'fixed' }, { id: 'auto' }] } };
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        if (!url.endsWith('/api/show')) return new Response('Ollama is running');
        return new Response(JSON.stringify(JSON.parse(String(init?.body)).model === 'fixed' ? { serving_context_length: 8192 } : AUTO));
    }) as unknown as typeof fetch;
    return { providers, fetchImpl };
};

test('model switches: resetModel and resetSession leave no status and no stale notice; a switch to Ollama with no reported limit warns once', async () => {
    const { providers, fetchImpl } = twoModels();
    const entries: unknown[] = [];
    const capacity = new ServerCapacity({ agentDir: agentDir(providers), fetch: fetchImpl, appendEntry: (type, data) => entries.push({ type, data }) });
    const fixed = context(model({ id: 'fixed' })), auto = context(model({ id: 'auto' }));
    const statuses = fixed.statuses;
    auto.ctx.ui.setStatus = fixed.ctx.ui.setStatus; // one spy for both
    await capacity.prepare(fixed.ctx);
    expect(capacity.model(fixed.ctx.model).contextWindow).toBe(8192);
    expect([fixed.notices, entries, statuses.size]).toEqual([[], [], 0]);
    capacity.resetModel(fixed.ctx); // the switch away
    expect([capacity.describe(fixed.ctx.model), fixed.notices, statuses.size]).toEqual([undefined, [], 0]);
    for (let run = 0; run < 4; run++) await capacity.prepare(auto.ctx);
    expect(auto.notices).toHaveLength(1);
    expect(auto.notices[0]).toContain('Ollama did not report the context limit for auto.');
    expect(entries).toHaveLength(1);
    capacity.resetSession(auto.ctx); // a session switch clears the record and warns nothing by itself
    expect([capacity.describe(auto.ctx.model), auto.notices.length, entries.length, statuses.size]).toEqual([undefined, 1, 1, 0]);
    await capacity.prepare(fixed.ctx); // back on a verified model: silent
    expect([fixed.notices, auto.notices.length, statuses.size]).toEqual([[], 1, 0]);
});

test('the warning is once per unresolved episode: repeated runs on one identity warn once; a new model or an edit of models.json is a new episode', async () => {
    const { providers, fetchImpl } = twoModels();
    const dir = agentDir(providers);
    const capacity = new ServerCapacity({ agentDir: dir, fetch: fetchImpl });
    const { ctx, notices } = context(model({ id: 'auto' }));
    for (let run = 0; run < 10; run++) await capacity.prepare(ctx);
    expect(notices).toHaveLength(1);
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { ollama: { ...providers.ollama, models: [{ id: 'fixed' }, { id: 'auto', name: 'edited' }] } } }));
    for (let run = 0; run < 3; run++) await capacity.prepare(ctx); // the file's content is part of the identity
    expect(notices).toHaveLength(2);
    const other = context(model({ id: 'auto', baseUrl: 'http://ollama.test:11434/v1' }));
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { ollama: { baseUrl: 'http://ollama.test:11434/v1', api: 'openai-completions', models: [{ id: 'auto' }] } } }));
    for (let run = 0; run < 3; run++) await capacity.prepare(other.ctx);
    expect(other.notices).toHaveLength(1);
});
