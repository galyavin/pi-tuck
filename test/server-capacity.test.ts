import { expect, test, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerCapacity, ollamaEvidence, refusalLimit, OLLAMA_CONTEXT_DOCS, SERVER_WINDOW_ENTRY } from '../src/server-capacity';
import { customEndpoint } from '../src/config-check';
import type { Api, Model } from '@earendil-works/pi-ai';
import { footerFigures } from '../src/footer';

// llama.cpp's refusal body, captured from a real llama-server (bee, 2026-12-12) with a 2,048-token context.
const LLAMA_REFUSAL = '{"error":{"code":400,"message":"request (18919 tokens) exceeds the available context size (2048 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":18919,"n_ctx":2048}}';

const agentDir = (providers: Record<string, unknown> = { ollama: { baseUrl: 'http://ollama.test:11434/v1', api: 'openai-completions', models: [{ id: 'qwen' }] } }) => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-tuck-capacity-'));
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers }));
    return dir;
};
const model = (over: Record<string, unknown> = {}) => ({ provider: 'ollama', id: 'qwen', api: 'openai-completions', contextWindow: 131_072, maxTokens: 16_384, ...over }) as unknown as Model<Api>;
const context = (m: Model<Api> = model()) => {
    const notices: string[] = [];
    return { notices, ctx: { model: m, hasUI: true, ui: { notify: (text: string) => notices.push(text) },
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

test('Ollama evidence: exact root text, then only a positive serving_context_length counts', async () => {
    const ep = (await customEndpoint(context().ctx, agentDir()))!;
    const read = (root: Reply, show: Reply) => ollamaEvidence(ep, server(root, show).fetchImpl);
    expect(await read(OLLAMA, { json: { serving_context_length: 8192 } })).toEqual({ kind: 'verified', limit: 8192 });
    // Automatic sizing reports 0; an old release has no field; a bad value is not a limit.
    for (const json of [{ serving_context_length: 0 }, {}, { serving_context_length: '8192' }, { serving_context_length: 8192.5 }])
        expect(await read(OLLAMA, { json })).toEqual({ kind: 'unsupported', localOllama: true });
    expect(await read(OLLAMA, { json: { serving_context_length: 8192, remote_host: 'https://ollama.com' } })).toEqual({ kind: 'unsupported', localOllama: false });
    expect(await read({ text: '{"version":"0.40.22"}' }, { json: { serving_context_length: 8192 } })).toEqual({ kind: 'unsupported', localOllama: false });
    expect(await read({ status: 404, text: 'Not Found' }, { json: {} })).toEqual({ kind: 'unsupported', localOllama: false });
    expect(await read(OLLAMA, { status: 404, json: { error: 'model not found' } })).toEqual({ kind: 'unsupported', localOllama: false });
    await expect(read('network', OLLAMA)).rejects.toThrow();
    await expect(read({ status: 503, text: '' }, OLLAMA)).rejects.toThrow();
    await expect(read(OLLAMA, 'network')).rejects.toThrow();
});

test('refusal parser: only the captured llama.cpp format gives a limit', () => {
    expect(refusalLimit(`400 ${LLAMA_REFUSAL}`)).toBe(2048);
    expect(refusalLimit(LLAMA_REFUSAL.replace('"n_ctx":2048', '"n_ctx":0'))).toBeUndefined();
    expect(refusalLimit("This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.")).toBeUndefined();
    expect(refusalLimit('413 Request Entity Too Large')).toBeUndefined();
    expect(refusalLimit(undefined)).toBeUndefined();
});

test('verified: planning and the clamp see the lower window; one /api/show per run; Ollama gets max_tokens', async () => {
    const { calls, fetchImpl } = server(OLLAMA, { json: { serving_context_length: 8192 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx, notices } = context();
    const m = ctx.model;
    expect(capacity.model(m)).toBe(m);
    for (let run = 0; run < 30; run++) await capacity.prepare(ctx);
    expect(calls.filter(c => c.startsWith('GET'))).toHaveLength(1);
    expect(calls.filter(c => c.startsWith('POST'))).toHaveLength(30);
    expect(capacity.model(m).contextWindow).toBe(8192);
    expect(capacity.model(m)).toBe(capacity.model(m)); // a stable object
    const view = capacity.context(ctx) as { model: { contextWindow: number }; ui: { notify: (t: string) => void } };
    expect(view.model.contextWindow).toBe(8192);
    view.ui.notify('x');
    expect(notices).toEqual(['x']);
    expect(capacity.payload({ model: 'qwen', max_completion_tokens: 4000, messages: [] }, view as never)).toEqual({ model: 'qwen', max_tokens: 4000, messages: [] });
    expect(capacity.payload({ model: 'qwen', max_tokens: 3000, max_completion_tokens: 4000 }, ctx)).toEqual({ model: 'qwen', max_tokens: 3000 });
    expect(capacity.payload({ model: 'qwen', max_tokens: 3000 }, ctx)).toBeUndefined(); // already the enforced field
    expect(capacity.describe(view.model as never)).toContain('8,192');
});

test('a server window at or above the declared one changes nothing', async () => {
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 262_144 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    await capacity.prepare(ctx);
    const m = ctx.model;
    expect(capacity.model(m)).toBe(m);
    expect((capacity.context(ctx) as { model: object }).model).toBe(m);
    expect(capacity.payload({ max_completion_tokens: 4000 }, ctx)).toBeUndefined();
});

test('unsupported local Ollama: two reads once, then none; one notice per session and model, with the docs link', async () => {
    const { calls, fetchImpl } = server(OLLAMA, { json: { serving_context_length: 0 } });
    const entries: unknown[] = [];
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, appendEntry: (type, data) => entries.push({ type, data }) });
    const { ctx, notices } = context();
    for (let run = 0; run < 30; run++) await capacity.prepare(ctx);
    expect(calls).toHaveLength(2);
    expect(notices).toEqual([`pi-tuck: Ollama did not confirm the context limit for qwen. Pi is planning for 131072 tokens. A smaller server window can silently drop earlier messages. If you manage the server, set a fixed context size and match Pi's contextWindow to it: ${OLLAMA_CONTEXT_DOCS}`]);
    expect(entries).toEqual([{ type: SERVER_WINDOW_ENTRY, data: { model: 'ollama/qwen', text: notices[0] } }]);
    capacity.resetModel();
    await capacity.prepare(ctx);
    expect(notices).toHaveLength(1); // same session and model
    capacity.resetSession();
    await capacity.prepare(ctx);
    expect(notices).toHaveLength(2);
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

test('a failed re-check keeps the last verified limit for that run', async () => {
    let answer: Reply = { json: { serving_context_length: 8192 } };
    const { fetchImpl } = server(OLLAMA, () => answer === 'network' ? Promise.reject(new TypeError('x')) : Promise.resolve(new Response(JSON.stringify((answer as { json: unknown }).json))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    await capacity.prepare(ctx);
    answer = 'network';
    await capacity.prepare(ctx);
    expect(capacity.model(ctx.model).contextWindow).toBe(8192);
    answer = { json: { serving_context_length: 0 } }; // num_ctx removed: no longer verified
    await capacity.prepare(ctx);
    expect(capacity.model(ctx.model).contextWindow).toBe(131_072);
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

test('a refusal in the captured format lowers the window at once; another refusal or model does nothing', async () => {
    const { fetchImpl } = server({ text: 'llama.cpp' }, { json: {} });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const { ctx } = context();
    await capacity.prepare(ctx);
    const m = ctx.model;
    capacity.learnRefusal({ provider: 'ollama', model: 'qwen', errorMessage: 'maximum context length is 8192 tokens' }, ctx);
    capacity.learnRefusal({ provider: 'ollama', model: 'other', errorMessage: LLAMA_REFUSAL }, ctx);
    expect(capacity.model(m)).toBe(m);
    capacity.learnRefusal({ provider: 'ollama', model: 'qwen', errorMessage: `400 ${LLAMA_REFUSAL}` }, ctx);
    expect(capacity.model(m).contextWindow).toBe(2048);
    expect(capacity.payload({ max_completion_tokens: 100 }, ctx)).toBeUndefined(); // max_tokens only on Ollama
});

test('vLLM max_model_len from the models.json check is a verified limit', async () => {
    const { fetchImpl } = server({ text: 'vllm' }, { json: {} });
    let seen: string | undefined;
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl, serverWindow: key => { seen = key; return 32_768; } });
    const { ctx } = context();
    await capacity.prepare(ctx);
    expect(seen).toContain('ollama/qwen');
    expect(capacity.model(ctx.model).contextWindow).toBe(32_768);
});

test.each(['max_completion_tokens', 'max_tokens'] as const)('Pi clamps a tiny verified window and Ollama receives max_tokens (Pi cap field %s)', async field => {
    const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions');
    const { fetchImpl } = server(OLLAMA, { json: { serving_context_length: 4096 } });
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    const declared = model({ baseUrl: 'http://ollama.test:11434/v1', name: 'qwen', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { maxTokensField: field } });
    const { ctx } = context(declared);
    await capacity.prepare(ctx);
    let sent: Record<string, unknown> | undefined;
    const wire = (async (_url: string, init?: RequestInit) => { sent = JSON.parse(String(init?.body)); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); }) as unknown as typeof fetch;
    const events = streamSimple(capacity.model(declared) as never, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never,
        { apiKey: 'K', fetch: wire, onPayload: (payload: unknown) => capacity.payload(payload, ctx) } as never);
    for await (const _ of events) { /* drain */ }
    expect(sent).toBeDefined();
    expect(sent!.max_completion_tokens).toBeUndefined();
    expect(sent!.max_tokens).toBeGreaterThan(0);
    expect(sent!.max_tokens).toBeLessThan(4096);
});

test('consecutive runs through the wrapped registration keep the verified window: changes, failures, resume, custom starts, refusals', async () => {
    let show: Reply = { json: { serving_context_length: 8192 } };
    const { fetchImpl } = server(OLLAMA, () => show === 'network' ? Promise.reject(new TypeError('x')) : Promise.resolve(new Response(JSON.stringify((show as { json: unknown }).json))));
    const capacity = new ServerCapacity({ agentDir: agentDir(), fetch: fetchImpl });
    type Handler = (event: unknown, ctx: never) => unknown;
    const handlers = new Map<string, Handler>();
    const host = { on: (event: string, handler: Handler) => { handlers.set(event, handler); } };
    const seen: { plan: number; stream: number; rewritten: boolean }[] = [];
    const record = (ctx: { model: Model<Api> }) => seen.push({ plan: ctx.model.contextWindow, stream: capacity.model(declared).contextWindow,
        rewritten: capacity.payload({ max_completion_tokens: 100 }, ctx as never) !== undefined });
    const api = capacity.api(host);
    api.on('input', async (_event: unknown, ctx: never) => { await capacity.prepare(ctx); record(ctx); });
    api.on('before_agent_start', async (_event: unknown, ctx: never) => { await capacity.prepare(ctx); record(ctx); });
    api.on('message_end', (event: unknown, ctx: never) => { capacity.learnRefusal(event as never, ctx); record(ctx); });
    const declared = model();
    const { ctx } = context(declared);
    const turn = async (event = 'input') => { await handlers.get(event)!({}, ctx as never); return seen.at(-1); };
    const at = (plan: number, rewritten = plan < 131_072) => ({ plan, stream: plan, rewritten });
    for (let run = 0; run < 6; run++) expect(await turn()).toEqual(at(8192));
    show = { json: { serving_context_length: 4096 } };
    expect(await turn()).toEqual(at(4096));
    show = 'network';
    expect(await turn()).toEqual(at(4096)); // a failed re-check keeps the last verified limit
    show = { json: { serving_context_length: 0 } };
    expect(await turn()).toEqual(at(131_072));
    show = { json: { serving_context_length: 8192 } };
    capacity.resetModel(); // a model switch back
    expect(await turn()).toEqual(at(8192));
    capacity.resetSession(); // resume
    for (let run = 0; run < 3; run++) expect(await turn()).toEqual(at(8192));
    for (let run = 0; run < 3; run++) expect(await turn('before_agent_start')).toEqual(at(8192)); // custom starts
    await handlers.get('message_end')!({ provider: 'ollama', model: 'qwen', errorMessage: LLAMA_REFUSAL }, ctx as never);
    expect(seen.at(-1)).toEqual(at(2048));
    for (let run = 0; run < 3; run++) expect(await turn()).toEqual(at(2048));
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
