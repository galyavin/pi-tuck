import { expect, test } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { ServerCapacity, WINDOW_STATUS } from '../src/server-capacity';
import { llamaContinuationStream } from '../src/llama-continuation';
import { coldCutStream } from '../src/cold-cut';
/** A real /api/show from a stock Ollama 0.40.22 on automatic context sizing (no OLLAMA_CONTEXT_LENGTH, no num_ctx): no serving_context_length. */
const AUTO = JSON.parse(readFileSync(new URL('./fixtures/ollama-show-auto-0.40.22.json', import.meta.url), 'utf8')) as Record<string, unknown>;

// The P3.3 contract (stefan 16:21Z, adopted by the CEO 2026-12-12): one snapshot per run; a verified window is kept, visibly stale, until
// newer definitive evidence; everything unverified is warned once per stretch; requests are byte-identical without a verified window.

const A = 'http://a.test:11434/v1', B = 'http://b.test:11434/v1', C = 'http://c.test:11434/v1';
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
type Field = 'max_completion_tokens' | 'max_tokens';
const candidate = (field: Field, declared = 131_072, over: Record<string, unknown> = {}) => ({ provider: 'ollama', id: 'qwen', name: 'qwen', api: 'openai-completions',
    baseUrl: A, contextWindow: declared, maxTokens: 16_384, reasoning: false, input: ['text'], cost: ZERO, compat: { maxTokensField: field }, ...over }) as unknown as Model<Api>;
const agentDir = () => mkdtempSync(join(tmpdir(), 'pi-tuck-contract-'));
const writeModels = (dir: string, version = 0) => writeFileSync(join(dir, 'models.json'),
    JSON.stringify({ providers: { ollama: { baseUrl: A, api: 'openai-completions', models: [{ id: 'qwen' }] } }, version }));

/** A session view of the model with a registry that resolves `base()` per lookup. */
const session = (model: () => Model<Api>, base: () => string | 'fail' | 'hang') => {
    const notices: string[] = [], statuses = new Map<string, string | undefined>();
    const ctx = {
        get model() { return model(); }, hasUI: true,
        ui: { notify: (text: string) => notices.push(text), setStatus: (key: string, text: string | undefined) => statuses.set(key, text) },
        modelRegistry: { getApiKeyAndHeaders: () => {
            const b = base();
            return b === 'hang' ? new Promise(() => {}) : Promise.resolve(b === 'fail' ? { ok: false } : { ok: true, apiKey: 'K', baseUrl: b });
        } },
    } as unknown as import('@earendil-works/pi-coding-agent').ExtensionContext & { model: Model<Api> };
    return { ctx, notices, statuses };
};

/** Pi's real Chat Completions request for one prompt, captured, through `wrap` (the owner) or with none. */
const sendWith = async (model: Model<Api>, prompt: string, onPayload?: (payload: unknown) => unknown) => {
    const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions');
    const sent: Record<string, unknown>[] = [];
    const wire = (async (_url: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); }) as unknown as typeof fetch;
    for await (const _ of streamSimple(model as never, { messages: [{ role: 'user', content: prompt, timestamp: 0 }] } as never,
        { apiKey: 'K', fetch: wire, maxRetries: 0, onPayload } as never)) { /* drain */ }
    expect(sent).toHaveLength(1);
    return sent[0]!;
};
/** The production provider boundary: Pi's provider behind the cold-cut wrapper behind the owner. Returns the bodies and URLs sent. */
const boundary = async (capacity: ServerCapacity) => {
    const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions');
    return capacity.provider(coldCutStream(streamSimple as never, () => undefined));
};
const sendThrough = async (capacity: ServerCapacity, model: Model<Api>, prompt: string, onPayload?: (payload: unknown) => unknown) => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const wire = (async (url: string, init?: RequestInit) => { sent.push({ url, body: JSON.parse(String(init?.body)) }); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); }) as unknown as typeof fetch;
    for await (const _ of (await boundary(capacity))(model as never, { messages: [{ role: 'user', content: prompt, timestamp: 0 }] } as never,
        { apiKey: 'K', fetch: wire, maxRetries: 0, onPayload } as never)) { /* drain */ }
    expect(sent).toHaveLength(1);
    return sent[0]!;
};
/** The reference request: Pi's own request for the model with window `limit`, its cap moved to max_tokens; or the unchanged request. */
const reference = async (model: Model<Api>, prompt: string, limit?: number) => {
    if (limit === undefined) return sendWith(model, prompt);
    const body = await sendWith({ ...model, contextWindow: Math.min(limit, model.contextWindow) } as Model<Api>, prompt);
    if (typeof body.max_completion_tokens !== 'number') return body;
    const { max_completion_tokens: cap, ...rest } = body;
    return { ...rest, max_tokens: typeof body.max_tokens === 'number' ? Math.min(body.max_tokens, cap as number) : cap };
};

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const json = (value: unknown, status = 200) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status });
const bodyTimeout = () => new Response(new ReadableStream({ start: c => c.error(new DOMException('The operation timed out.', 'TimeoutError')) }));

test.each(['max_completion_tokens', 'max_tokens'] as const)('stefan 16:21Z: a body TimeoutError on /api/show #3 keeps the verified window on every real request (%s)', async field => {
    const dir = agentDir(); writeModels(dir);
    const shows = [() => json({ serving_context_length: 8192 }), () => json({ serving_context_length: 8192 }), bodyTimeout,
        () => json({ serving_context_length: 6144 }), () => json({ serving_context_length: 6144 })];
    let n = 0;
    const fetchImpl = (async (url: string) => url.endsWith('/api/show') ? shows[n++]!() : json('Ollama is running')) as unknown as typeof fetch;
    const capacity = new ServerCapacity({ agentDir: dir, fetch: fetchImpl, waitMs: 50 });
    const model = candidate(field);
    const { ctx, statuses } = session(() => model, () => A);
    // The production path: Pi's provider behind the cold-cut wrapper behind the owner's provider boundary.
    const windows = [8192, 8192, 8192, 6144, 6144];
    for (const [run, window] of windows.entries()) {
        await capacity.prepare(ctx);
        const { body } = await sendThrough(capacity, model, 'x'.repeat(1000));
        expect(body).toEqual(await reference(model, 'x'.repeat(1000), window));
        expect(body.max_completion_tokens).toBeUndefined();
        expect(statuses.get(WINDOW_STATUS)).toBe(run === 2 ? 'window check stale' : undefined);
    }
});

test('the endpoint resolves every run: A then B is probed in the same run; a cached non-Ollama A still probes B; another raw base gets nothing', async () => {
    const dir = agentDir(); writeModels(dir);
    const servers: Record<string, () => Response> = {
        'http://a.test:11434/': () => json('Ollama is running'), 'http://a.test:11434/api/show': () => json({ serving_context_length: 8192 }),
        'http://b.test:11434/': () => json('Ollama is running'), 'http://b.test:11434/api/show': () => json({ serving_context_length: 4096 }),
    };
    const fetchImpl = (async (url: string) => servers[url]!()) as unknown as typeof fetch;
    const capacity = new ServerCapacity({ agentDir: dir, fetch: fetchImpl, waitMs: 50 });
    const model = candidate('max_completion_tokens', 131_072);
    let base = A;
    const { ctx } = session(() => model, () => base);
    const window = async () => { await capacity.prepare(ctx); return capacity.model(model).contextWindow; };
    expect(await window()).toBe(8192);
    base = B; expect(await window()).toBe(4096);
    base = A; expect(await window()).toBe(8192);
    servers['http://a.test:11434/'] = () => json('<!doctype html>'); // A's root changes: a verified window is kept, visibly stale
    expect(await window()).toBe(8192);
    capacity.resetSession(ctx); // a fresh A whose root is not Ollama is out, and cached as such
    expect(await window()).toBe(131_072);
    expect(await window()).toBe(131_072);
    base = B; expect(await window()).toBe(4096);
    // The snapshot is for the raw base it was made on: the same provider/id/api/window on another base gets neither projection nor cap.
    const elsewhere = { ...model, baseUrl: C } as Model<Api>;
    expect(capacity.model(elsewhere)).toBe(elsewhere);
    expect(capacity.payload({ max_completion_tokens: 100 }, elsewhere)).toBeUndefined();
    // A registry that fails borrows nothing and warns, without claiming the server is Ollama.
    const failing = session(() => model, () => 'fail');
    await capacity.prepare(failing.ctx);
    expect(capacity.model(model)).toBe(model);
    expect(failing.statuses.get(WINDOW_STATUS)).toBe('window unconfirmed');
    expect(failing.notices).toEqual([expect.stringContaining('did not complete')]);
    expect(failing.notices[0]).not.toContain('Ollama');
});

test('a verified Ollama window bypasses the llama.cpp continuation, even at equality: one request, clamped, cap in max_tokens', async () => {
    const { getApiProvider } = await import('@earendil-works/pi-ai/compat');
    const openai = getApiProvider('openai-completions')!;
    const model = { api: 'openai-completions', provider: 'ollama', id: 'qwen', name: 'qwen', baseUrl: A, input: ['text'], contextWindow: 8192, maxTokens: 8,
        reasoning: true, cost: ZERO } as unknown as Model<Api>;
    const thought = 'Six times';
    for (const root of ['Ollama is running', '<!doctype html>']) {
        const dir = agentDir(); writeModels(dir);
        const capacity = new ServerCapacity({ agentDir: dir, fetch: (async (url: string) => url.endsWith('/api/show') ? json({ serving_context_length: 8192 }) : json(root)) as unknown as typeof fetch, waitMs: 50 });
        const { ctx } = session(() => model, () => A);
        await capacity.prepare(ctx);
        const payloads: Record<string, unknown>[] = [];
        // A full-cap thinking reply: the continuation's trigger.
        const wire = (async (_url: string, init?: RequestInit) => {
            payloads.push(JSON.parse(String(init?.body)));
            const chunks = [{ choices: [{ index: 0, delta: { reasoning_content: thought }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
                { choices: [], usage: { prompt_tokens: 112, completion_tokens: 8, total_tokens: 120 } }];
            return new Response(chunks.map(c => `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', created: 0, model: 'qwen', ...c })}\n\n`).join('') + 'data: [DONE]\n\n',
                { headers: { 'content-type': 'text/event-stream' } });
        }) as unknown as typeof fetch;
        // Pi's bare provider as native: the bypass must carry the clamp and the cap even without the cold-cut registration.
        const native = openai.streamSimple;
        const stream = capacity.stream(llamaContinuationStream({ model: 'ollama/qwen', extraTokens: 32, deadlineMs: 5000 }, native), native)(model as never,
            { messages: [{ role: 'user', content: 'Compute 6 × 7', timestamp: 0 }] } as never,
            { apiKey: 'K', fetch: wire, maxRetries: 0 } as never);
        for await (const _ of stream) { /* drain */ }
        const result = await stream.result();
        if (root === 'Ollama is running') {
            expect(payloads).toHaveLength(1);
            expect(payloads[0]!.max_completion_tokens).toBeUndefined();
            expect(payloads[0]!.max_tokens).toBe(8);
            expect(result.errorMessage).toBeUndefined();
        } else {
            expect(payloads.length).toBe(2); // not Ollama: the continuation runs as today
            expect(payloads[1]).toMatchObject({ continue_final_message: 'reasoning_content', max_completion_tokens: 32 });
        }
    }
});

test.each(['max_completion_tokens', 'max_tokens'] as const)("stefan 16:36Z: through Pi's ModelRuntime, the cap follows the request's actual base, not the raw one (%s)", async field => {
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
    const { InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
    const { getApiProvider, registerApiProvider, unregisterApiProviders, registerBuiltInApiProviders } = await import('@earendil-works/pi-ai/compat');
    const dir = agentDir();
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { ollama: { baseUrl: A, api: 'openai-completions', apiKey: 'K',
        models: [{ id: 'qwen', contextWindow: 131_072, maxTokens: 16_384, compat: { maxTokensField: field } }] } } }));
    const servers: Record<string, () => Response> = {
        'http://a.test:11434/': () => json('Ollama is running'), 'http://a.test:11434/api/show': () => json({ serving_context_length: 4096 }),
        'http://b.test:11434/': () => json('Ollama is running'), 'http://b.test:11434/api/show': () => json({ serving_context_length: 8192 }),
    };
    const capacity = new ServerCapacity({ agentDir: dir, fetch: (async (url: string) => servers[url]!()) as unknown as typeof fetch, waitMs: 50 });
    const runtime = await (ModelRuntime as unknown as { create: (o: object) => Promise<{ getModel: (p: string, i: string) => Model<Api> | undefined;
        getAuth: unknown; streamSimple: (m: Model<Api>, c: unknown, o: unknown) => AsyncIterable<unknown> }> })
        .create({ credentials: new InMemoryCredentialStore(), modelsPath: join(dir, 'models.json'), allowModelNetwork: false });
    const model = runtime.getModel('ollama', 'qwen')!;
    expect(model.baseUrl).toBe(A);
    const base = getApiProvider('openai-completions')!;
    registerApiProvider({ api: 'openai-completions', stream: base.stream, streamSimple: capacity.provider(coldCutStream(base.streamSimple as never, () => undefined)) } as never, 'pi-tuck-test');
    try {
        // resolved: the base the registry gave at planning; sent: the base Pi's runtime puts on the request (auth.baseUrl).
        for (const [resolved, sentBase, limit] of [[B, B, 8192], [B, `${B}/`, 8192], [B, C, undefined], [A, A, 4096], [A, C, undefined]] as const) {
            const { ctx } = session(() => model, () => resolved);
            capacity.resetSession(ctx);
            await capacity.prepare(ctx);
            expect(capacity.model(model).contextWindow).toBe(resolved === B ? 8192 : 4096); // planning reads the raw model
            (runtime as { getAuth: unknown }).getAuth = async () => ({ auth: { apiKey: 'K', baseUrl: sentBase }, source: 'test' });
            const sent: { url: string; body: Record<string, unknown> }[] = [];
            const wire = (async (url: string, init?: RequestInit) => { sent.push({ url, body: JSON.parse(String(init?.body)) }); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); }) as unknown as typeof fetch;
            for await (const _ of runtime.streamSimple(model, { messages: [{ role: 'user', content: 'x'.repeat(1000), timestamp: 0 }] }, { fetch: wire, maxRetries: 0 })) { /* drain */ }
            const where = `${resolved} -> ${sentBase}`;
            expect(sent, where).toHaveLength(1);
            expect(sent[0]!.url.startsWith(sentBase.replace(/\/+$/, '')), where).toBe(true);
            expect(sent[0]!.body, where).toEqual(await reference(model, 'x'.repeat(1000), limit));
        }
    } finally { unregisterApiProviders('pi-tuck-test'); registerBuiltInApiProviders(); }
});

test.each([
    ['root 204 empty', () => new Response(null, { status: 204 }), 'root'],
    ['root 206 partial', () => new Response('Ollama is run', { status: 206 }), 'root'],
    ['root 200 {}', () => json({}), 'root'],
    ['show remote_host: []', () => json({ serving_context_length: 8192, remote_host: [] }), 'show'],
    ['show 206 with a parseable larger limit', () => json({ serving_context_length: 131_072 }, 206), 'show'],
    ['show 206 with a remote host', () => json({ serving_context_length: 8192, remote_host: 'r' }, 206), 'show'],
    ['show 200 with a whitespace remote host', () => json({ serving_context_length: 8192, remote_host: '  ' }), 'show'],
    ['show 200 with an empty remote model', () => json({ serving_context_length: 8192, remote_model: '' }), 'show'],
    ['show 200 with a null remote host and a larger limit', () => json({ serving_context_length: 131_072, remote_host: null }), 'show'],
    ['show 200 with a null remote model', () => json({ serving_context_length: 8192, remote_model: null }), 'show'],
] as const)('stefan 16:37Z: after a verified 8192, %s never evicts it: a visible stale keep on that run, verified again on the next healthy one', async (_name, odd, where) => {
    const dir = agentDir(); writeModels(dir);
    let bad = false;
    const fetchImpl = (async (url: string) => {
        const show = url.endsWith('/api/show');
        if (bad && (where === 'show') === show) return odd();
        return show ? json({ serving_context_length: 8192 }) : json('Ollama is running');
    }) as unknown as typeof fetch;
    const capacity = new ServerCapacity({ agentDir: dir, fetch: fetchImpl, waitMs: 50 });
    const model = candidate('max_completion_tokens');
    const { ctx, statuses, notices } = session(() => model, () => A);
    for (const [run, odd_, status] of [[0, false, undefined], [1, true, 'window check stale'], [2, false, undefined]] as const) {
        bad = odd_;
        await capacity.prepare(ctx);
        expect(capacity.model(model).contextWindow, `run ${run}`).toBe(8192);
        expect((await sendThrough(capacity, model, 'hi')).body, `run ${run}`).toEqual(await reference(model, 'hi', 8192));
        expect(statuses.get(WINDOW_STATUS), `run ${run}`).toBe(status);
    }
    expect(notices).toEqual([expect.stringContaining('did not answer')]);
});

test('a fresh endpoint whose root is not Ollama stays out (no warning); a valid remote string after a verified window ends protection', async () => {
    const dir = agentDir(); writeModels(dir);
    let show: () => Response = () => json({ serving_context_length: 8192 });
    let root: () => Response = () => new Response(null, { status: 204 });
    const capacity = new ServerCapacity({ agentDir: dir, fetch: (async (url: string) => url.endsWith('/api/show') ? show() : root()) as unknown as typeof fetch, waitMs: 50 });
    const model = candidate('max_completion_tokens');
    const { ctx, statuses, notices } = session(() => model, () => A);
    await capacity.prepare(ctx);
    expect(capacity.model(model)).toBe(model);
    expect(statuses.get(WINDOW_STATUS)).toBeUndefined();
    capacity.resetSession(ctx);
    root = () => json('Ollama is running');
    await capacity.prepare(ctx);
    expect(capacity.model(model).contextWindow).toBe(8192);
    show = () => json({ serving_context_length: 8192, remote_host: 'https://ollama.com' });
    await capacity.prepare(ctx);
    expect(capacity.model(model)).toBe(model);
    expect((await sendThrough(capacity, model, 'hi')).body).toEqual(await reference(model, 'hi'));
    expect(notices).toEqual([]);
});

test('scope: an id models.json does not list under its provider is never asked or warned; a failing registry is warned neutrally', async () => {
    const dir = agentDir();
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { ollama: { baseUrl: A, api: 'openai-completions', models: [{ id: 'other' }] } } }));
    let calls = 0;
    const capacity = new ServerCapacity({ agentDir: dir, fetch: (async () => { calls++; return json('Ollama is running'); }) as unknown as typeof fetch, waitMs: 50 });
    const model = candidate('max_completion_tokens');
    let lookups = 0;
    const unlisted = session(() => model, () => { lookups++; return A; });
    await capacity.prepare(unlisted.ctx);
    expect([calls, lookups, unlisted.notices, unlisted.statuses.get(WINDOW_STATUS)]).toEqual([0, 0, [], undefined]);
    writeModels(dir);
    const failing = session(() => model, () => 'fail');
    await capacity.prepare(failing.ctx);
    expect(calls).toBe(0);
    expect(failing.notices).toEqual([expect.stringContaining('did not complete')]);
    expect(failing.statuses.get(WINDOW_STATUS)).toBe('window unconfirmed');
});

test('one deadline spans the registry lookup and the check: slow stages cannot add up past waitMs', async () => {
    const dir = agentDir(); writeModels(dir);
    const slow = <T,>(value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), 35));
    const capacity = new ServerCapacity({ agentDir: dir, waitMs: 50,
        fetch: (async (url: string) => slow(url.endsWith('/api/show') ? json({ serving_context_length: 8192 }) : json('Ollama is running'))) as unknown as typeof fetch });
    const model = candidate('max_completion_tokens');
    const ctx = session(() => model, () => A).ctx;
    (ctx as unknown as { modelRegistry: unknown }).modelRegistry = { getApiKeyAndHeaders: () => slow({ ok: true, apiKey: 'K', baseUrl: A }) };
    const start = performance.now();
    await capacity.prepare(ctx);
    const took = performance.now() - start;
    expect(took).toBeGreaterThanOrEqual(45);
    expect(took).toBeLessThan(75); // two stages of 35 ms each would take 70 ms or more; separate 50 ms bounds would allow 100
    expect(capacity.model(model)).toBe(model); // the check did not finish in time: nothing is borrowed this run
});

test.each(['resetModel', 'resetSession'] as const)('stefan 16:51Z: a %s during the payload hooks leaves the admitted request whole (clamp and max_tokens); the next one honours it', async reset => {
    const dir = agentDir(); writeModels(dir);
    const capacity = new ServerCapacity({ agentDir: dir, waitMs: 50,
        fetch: (async (url: string) => url.endsWith('/api/show') ? json({ serving_context_length: 8192 }) : json('Ollama is running')) as unknown as typeof fetch });
    const model = candidate('max_completion_tokens');
    const { ctx } = session(() => model, () => A);
    await capacity.prepare(ctx);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Pi's own hooks run inside the request's onPayload; the reset lands while they are awaited.
    const hooks = async () => { await gate; return undefined; };
    const pending = sendThrough(capacity, model, 'hi', hooks);
    await tick(5);
    capacity[reset](ctx);
    release();
    expect((await pending).body).toEqual(await reference(model, 'hi', 8192));
    expect((await sendThrough(capacity, model, 'hi')).body).toEqual(await reference(model, 'hi'));
});

// ---- The state machine, against an independent reference ----

/** A small deterministic generator (mulberry32). */
const rng = (seed: number) => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
type Outcome = { kind: 'verified'; limit: number } | { kind: 'unknown' } | { kind: 'remote' } | { kind: 'notOllama' } | { kind: 'transient' };

test.each(Array.from({ length: 40 }, (_, i) => i + 1))('state machine, seed %i: no larger window or missing cap after a verification; every unverified state warned; one request per run', async seed => {
    const r = rng(seed), pick = <T,>(items: readonly T[]) => items[Math.floor(r() * items.length)]!;
    const field: Field = pick(['max_completion_tokens', 'max_tokens'] as const);
    const dir = agentDir();
    let version = 0; writeModels(dir, version);
    let declared = pick([131_072, 16_384]);
    let current: Model<Api> = candidate(field, declared);
    let registry: string | 'fail' | 'hang' = A;
    const { ctx, notices, statuses } = session(() => current, () => registry);

    // The reference: the contract's state, driven only by what the fake servers delivered and when.
    const ref = { epoch: 0, identity: undefined as string | undefined, last: undefined as Outcome | undefined, confirmed: false, inPrepare: false,
        stretch: undefined as string | undefined };
    const deliver = (epoch: number, outcome: Outcome) => {
        if (epoch !== ref.epoch || outcome.kind === 'transient') return;
        ref.last = outcome;
        if (outcome.kind === 'verified' && ref.inPrepare) ref.confirmed = true;
    };
    const held: { release: (outcome: Outcome) => void }[] = [];
    const showOutcome = (): Outcome | 'hold' => {
        const x = r();
        return x < 0.45 ? { kind: 'verified', limit: pick([8192, 16_384, 131_072, 262_144]) } : x < 0.5 ? { kind: 'unknown' } : x < 0.53 ? { kind: 'remote' }
            : x < 0.85 ? { kind: 'transient' } : 'hold';
    };
    const transientShow = () => pick([() => { throw new TypeError('fetch failed'); }, () => json('', 503), () => json({ error: 'x' }, 404), () => json('', 408),
        () => json('', 429), () => json({}), () => json({ error: 'unavailable' }), () => json({ ...AUTO, error: 'unavailable' }), () => json({ model_info: {} }), () => json({ details: { family: 'llama' }, model_info: {} }), () => json('{"serving_context_length": 81'), bodyTimeout, () => json([]), () => json('', 301),
        () => json({ serving_context_length: 8192, remote_host: [] }), () => json({ serving_context_length: 8192, remote_model: 7 }),
        () => json({ serving_context_length: pick([8192, 131_072]) }, 206), () => json({ serving_context_length: 8192, remote_host: 'r' }, 206),
        () => json({ serving_context_length: 8192, remote_host: ' ' }), () => json({ serving_context_length: 8192, remote_model: '' }),
        () => json({ serving_context_length: 131_072, remote_host: null }), () => json({ serving_context_length: 8192, remote_model: null })]);
    const respond = (outcome: Outcome): Response => outcome.kind === 'verified' ? json({ serving_context_length: outcome.limit })
        : outcome.kind === 'unknown' ? pick([() => json({ serving_context_length: 0 }), () => json(AUTO)])() : outcome.kind === 'remote' ? json({ serving_context_length: 8192, remote_model: 'x' })
        : transientShow()();
    const fetchImpl = (async (url: string) => {
        // The root ends nothing once a limit is verified: then any other answer is transient (a stale keep). Read when the check starts.
        const epoch = ref.epoch, keep = ref.last?.kind === 'verified';
        await tick();
        if (!url.endsWith('/api/show')) {
            const x = r();
            if (x < 0.88) return json('Ollama is running');
            if (x < 0.93) {
                deliver(epoch, keep ? { kind: 'transient' } : { kind: 'notOllama' });
                return pick([() => json('<!doctype html>'), () => new Response(null, { status: 204 }), () => new Response('Ollama is run', { status: 206 }), () => json({})])();
            }
            deliver(epoch, { kind: 'transient' });
            return pick([() => { throw new TypeError('fetch failed'); }, () => json('', 503), () => json('', 404), () => json('', 302)])();
        }
        const outcome = showOutcome();
        if (outcome !== 'hold') { deliver(epoch, outcome); return respond(outcome); }
        return new Promise<Response>((resolve, reject) => held.push({ release: later => {
            deliver(epoch, later);
            try { resolve(respond(later)); } catch (error) { reject(error); }
        } }));
    }) as unknown as typeof fetch;
    const capacity = new ServerCapacity({ agentDir: dir, fetch: fetchImpl, waitMs: 25 });

    let sent = 0;
    for (let step = 0; step < 25; step++) {
        // Between runs: late answers land, sessions resume, models switch, models.json changes, the registry moves.
        if (held.length && r() < 0.5) {
            held.splice(Math.floor(r() * held.length), 1)[0]!.release(r() < 0.6 ? { kind: 'verified', limit: pick([8192, 16_384, 262_144]) } : r() < 0.5 ? { kind: 'unknown' } : { kind: 'transient' });
            await tick(5);
        }
        const event = r();
        if (event < 0.06) { capacity.resetSession(ctx); ref.epoch++; ref.identity = undefined; ref.last = undefined; ref.stretch = undefined; }
        else if (event < 0.12) { capacity.resetModel(ctx); ref.epoch++; ref.identity = undefined; ref.last = undefined; ref.stretch = undefined; }
        else if (event < 0.16) writeModels(dir, ++version);
        else if (event < 0.19) declared = pick([131_072, 16_384]);
        const other = r() < 0.06;
        current = other ? candidate(field, declared, { provider: 'elsewhere' }) : candidate(field, declared);
        registry = pick([A, A, A, A, A, A, A, A, B, B, 'fail', 'hang']);

        // The reference's identity: config, declared window, resolved base; a failed lookup has none. A change starts a new epoch.
        const unresolved = registry === 'fail' || registry === 'hang';
        const identity = other ? undefined : `${version}|${declared}|${unresolved ? 'none' : registry}`;
        if (identity !== ref.identity || other || unresolved) { ref.epoch++; ref.last = undefined; }
        if (identity !== ref.identity) ref.stretch = undefined;
        ref.identity = identity;
        ref.confirmed = false;
        const before = notices.length;
        ref.inPrepare = true;
        await capacity.prepare(ctx);
        ref.inPrepare = false;

        const prompt = r() < 0.5 ? 'hi' : 'x'.repeat(4000);
        // Pi's runtime puts the auth's base on the request; it resolves again at send time, so it may differ from planning's.
        const sentBase = pick(unresolved ? [A, B, C] : [registry, registry, registry, `${registry}/`, A, B, C]);
        const { body } = await sendThrough(capacity, { ...current, baseUrl: sentBase } as Model<Api>, prompt);
        sent++;
        const last = other || unresolved ? undefined : ref.last;
        const onWire = last?.kind === 'verified' && sentBase.replace(/\/+$/, '') === registry;
        const condition = other ? 'none' : last?.kind === 'verified' ? ref.confirmed ? 'verified' : 'stale'
            : !last ? 'unconfirmed' : last.kind === 'unknown' ? 'unknown' : 'none';
        const where = `seed ${seed} step ${step}: ${identity} ${condition} ${JSON.stringify(last)} sent ${sentBase}`;
        expect(body, where).toEqual(await reference(current, prompt, onWire && last?.kind === 'verified' ? last.limit : undefined));
        if (onWire) expect(body.max_completion_tokens, where).toBeUndefined();
        expect(statuses.get(WINDOW_STATUS), where).toBe(condition === 'stale' ? 'window check stale' : condition === 'unconfirmed' || condition === 'unknown' ? 'window unconfirmed' : undefined);
        const stretch = ['stale', 'unconfirmed', 'unknown'].includes(condition) ? `${identity}|${condition}` : undefined;
        expect(notices.length - before, where).toBe(stretch && stretch !== ref.stretch ? 1 : 0);
        ref.stretch = other ? undefined : `${identity}|${condition}`;
        await tick(1);
    }
    expect(sent).toBe(25);
    for (const h of held) h.release({ kind: 'transient' });
}, 60_000);

test("/tuck takes the window line from the owner only: an old notice for another model on the branch is not replayed", async () => {
    const { statusText } = await import('../src/status');
    const branch = [{ type: 'custom', customType: 'pi-tuck-server-window', data: { model: 'ollama/other', text: 'pi-tuck: Ollama the context limit Ollama uses for other is unknown.' } }];
    expect(statusText({ version: 'x', active: true, branch: branch as never, cutAt: undefined })).not.toContain('is unknown');
    expect(statusText({ version: 'x', active: true, branch: branch as never, cutAt: undefined, serverWindow: 'Server window: 8,192 tokens' })).toContain('Server window: 8,192 tokens');
});
