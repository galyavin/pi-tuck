import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { customEndpoint, type Endpoint } from "./config-check";
import { notify } from "./notify";

/**
 * The server's real window, when the server states it. A models.json window above what a local server allocates makes that server drop or
 * refuse earlier messages; Ollama drops them silently. This is the one owner of that limit: planning, Pi's reply clamp and the footer read
 * `min(declared, verified)` through it, snapshotted per run. With nothing verified everything reads the declared window, unchanged.
 * Evidence, all of it read-only: Ollama's `/api/show` `serving_context_length` (only on a server whose root says "Ollama is running"),
 * vLLM's `max_model_len` from the models.json check, and a refusal that names its limit in a format captured from a real server
 * (llama.cpp's `exceed_context_size_error`). Only custom endpoints from models.json are asked; nothing persists across sessions.
 */
export const OLLAMA_CONTEXT_DOCS = "https://docs.ollama.com/context-length";
/** Session entry for /tuck: the notice shown when a local Ollama does not confirm its limit. */
export const SERVER_WINDOW_ENTRY = "pi-tuck-server-window";
const WAIT_MS = 2_000, MAX_BACKOFF_RUNS = 32;

type Model = NonNullable<ExtensionContext["model"]>;
export type Evidence =
    | { kind: "verified"; limit: number }
    /** Not Ollama, a remote model, or no positive `serving_context_length`; `localOllama` when the server is a confirmed local Ollama. */
    | { kind: "unsupported"; localOllama: boolean }
    /** No answer (network, timeout, 5xx); asked again after 1, 2, 4… runs, at most 32. */
    | { kind: "transient"; failures: number; retryAt: number };

class Transient extends Error {}
/** The unprojected context behind a `context()` view. */
const RAW = Symbol("pi-tuck raw context");
/** The context as Pi gave it: this owner reads its source, never its own projection. */
const raw = <C extends ExtensionContext>(ctx: C): C => (ctx as C & { [RAW]?: C })?.[RAW] ?? ctx;
type Fetch = typeof fetch;

/** A positive safe integer, else undefined. */
const positive = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : undefined;

/** Ollama's per-request limit for the exact request model, as `/api/show` states it with no options. */
export async function ollamaShow(endpoint: Endpoint, fetchImpl: Fetch, signal?: AbortSignal): Promise<Evidence> {
    let response: Response;
    try {
        response = await fetchImpl(`${endpoint.root}/api/show`, { method: "POST", headers: { ...endpoint.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ model: endpoint.id }), signal });
    } catch { throw new Transient(); }
    if (response.status >= 500 || response.status === 429) throw new Transient();
    if (!response.ok) return { kind: "unsupported", localOllama: false };
    let body: Record<string, unknown>;
    try { body = await response.json() as Record<string, unknown>; } catch { return { kind: "unsupported", localOllama: false }; }
    const remote = Boolean(body?.remote_host || body?.remote_model);
    const limit = remote ? undefined : positive(body?.serving_context_length);
    return limit === undefined ? { kind: "unsupported", localOllama: !remote } : { kind: "verified", limit };
}

/** Identify Ollama by its root's exact text, then read the limit. Anything else is not Ollama. */
export async function ollamaEvidence(endpoint: Endpoint, fetchImpl: Fetch, signal?: AbortSignal): Promise<Evidence> {
    let response: Response, text: string;
    try {
        response = await fetchImpl(`${endpoint.root}/`, { headers: endpoint.headers, signal });
        text = await response.text();
    } catch { throw new Transient(); }
    if (response.status >= 500 || response.status === 429) throw new Transient();
    if (!response.ok || text !== "Ollama is running") return { kind: "unsupported", localOllama: false };
    return ollamaShow(endpoint, fetchImpl, signal);
}

/** The token limit in a refusal body captured from a real server: llama.cpp's exceed_context_size_error with n_ctx. Others give none. */
export function refusalLimit(errorMessage: string | undefined): number | undefined {
    if (!errorMessage || !/"type"\s*:\s*"exceed_context_size_error"/.test(errorMessage)) return undefined;
    return positive(Number(/"n_ctx"\s*:\s*(\d+)/.exec(errorMessage)?.[1]));
}

export interface CapacityDeps {
    agentDir: string;
    fetch?: Fetch;
    /** The bound on an awaited read; tests shorten it. */
    waitMs?: number;
    /** vLLM `max_model_len` from the models.json check, by endpoint key. */
    serverWindow?: (key: string) => number | undefined;
    appendEntry?: (customType: string, data: unknown) => void;
}

interface Snapshot { ref: string; api: string; declared: number; limit: number; ollama: boolean }

export class ServerCapacity {
    private readonly evidence = new Map<string, Evidence>();
    private readonly refused = new Map<string, number>();
    private readonly pending = new Map<string, Promise<void>>();
    private readonly told = new Set<string>();
    /** Endpoints whose first discovery a run already waited for: an unknown never waits twice. */
    private readonly waited = new Set<string>();
    private readonly views = new WeakMap<object, { limit: number; model: Model }>();
    /** Every model this owner made: input to nothing but consumers. */
    private readonly projections = new WeakSet<object>();
    private generation = 0;
    private runs = 0;
    private endpoint: Endpoint | undefined;
    private snapshot: Snapshot | undefined;

    constructor(private readonly deps: CapacityDeps) {}

    /** A new session: nothing carries over. */
    resetSession(): void { this.told.clear(); this.refused.clear(); this.resetModel(); }
    /** A model switch: results begun before it are discarded, and the cache starts empty. */
    resetModel(): void { this.generation++; this.evidence.clear(); this.pending.clear(); this.waited.clear(); this.endpoint = undefined; this.snapshot = undefined; }

    /** Before a run's planning: read or re-read the limit, then snapshot it. Waits at most `waitMs`, and only for a first discovery or a
     * re-check of a verified limit; unknown and unsupported never wait. Never throws. */
    async prepare(view: ExtensionContext): Promise<void> {
        const ctx = raw(view), generation = this.generation, model = ctx.model;
        try {
            const endpoint = model ? await customEndpoint(ctx, this.deps.agentDir) : undefined;
            if (generation !== this.generation) return;
            this.endpoint = endpoint;
            if (!endpoint || !model) { this.snapshot = undefined; return; }
            this.runs++;
            const state = this.evidence.get(endpoint.key);
            if (!state && !this.waited.has(endpoint.key)) { this.waited.add(endpoint.key); await this.bounded(this.discover(endpoint, generation, ollamaEvidence)); }
            else if (!state) void this.discover(endpoint, generation, ollamaEvidence);
            else if (state.kind === "verified") await this.bounded(this.discover(endpoint, generation, ollamaShow));
            else if (state.kind === "transient" && this.runs >= state.retryAt) void this.discover(endpoint, generation, ollamaEvidence);
            if (generation !== this.generation) return;
            this.snapshot = this.snapshotFor(model, endpoint);
            const now = this.evidence.get(endpoint.key);
            if (!this.snapshot && now?.kind === "unsupported" && now.localOllama && !this.told.has(endpoint.ref)) {
                this.told.add(endpoint.ref);
                const text = `pi-tuck: Ollama did not confirm the context limit for ${model.id}. Pi is planning for ${model.contextWindow} tokens. ` +
                    `A smaller server window can silently drop earlier messages. If you manage the server, set a fixed context size and match ` +
                    `Pi's contextWindow to it: ${OLLAMA_CONTEXT_DOCS}`;
                notify(ctx, text, "warning");
                this.deps.appendEntry?.(SERVER_WINDOW_ENTRY, { model: endpoint.ref, text });
            }
        } catch { /* an ended session or a broken registry: the declared window holds */ }
    }

    /** A refusal naming its limit lowers this endpoint's limit at once, for the retry in the same run. */
    learnRefusal(message: { provider?: string; model?: string; errorMessage?: string }, view: ExtensionContext): void {
        const ctx = raw(view), limit = refusalLimit(message.errorMessage), endpoint = this.endpoint, model = ctx.model;
        if (limit === undefined || !endpoint || !model || `${message.provider}/${message.model}` !== endpoint.ref || endpoint.ref !== `${model.provider}/${model.id}`) return;
        this.refused.set(endpoint.key, Math.min(limit, this.refused.get(endpoint.key) ?? Infinity));
        this.snapshot = this.snapshotFor(model, endpoint);
    }

    /** The model as planning and Pi's clamp should see it: its window lowered to this run's verified limit, else the model itself. */
    model<M extends Model | undefined>(model: M): M {
        const s = this.snapshot;
        if (model && this.projections.has(model)) return model;
        if (!model || !s || s.ref !== `${model.provider}/${model.id}` || s.api !== model.api || s.declared !== model.contextWindow) return model;
        const cached = this.views.get(model);
        if (cached?.limit === s.limit) return cached.model as M;
        const lowered = { ...model, contextWindow: s.limit };
        this.views.set(model, { limit: s.limit, model: lowered });
        this.projections.add(lowered);
        return lowered as M;
    }

    /** The context with `model` read through `model()` at each access; the same context when nothing is verified. */
    context<C extends ExtensionContext>(ctx: C): C {
        if (!ctx || typeof ctx !== "object") return ctx;
        return new Proxy(ctx, {
            get: (target, property) => {
                if (property === RAW) return raw(target);
                if (property === "model") return this.model(target.model);
                const value = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }

    /** The extension API with every event and command handler given `context(ctx)`. */
    api<A extends object>(host: A): A {
        type Handler = (event: unknown, ctx: ExtensionContext, ...rest: unknown[]) => unknown;
        const on = (host as { on?: unknown }).on as ((event: string, handler: Handler) => unknown) | undefined;
        const command = (host as { registerCommand?: unknown }).registerCommand as ((name: string, options: { handler: (args: string, ctx: ExtensionContext) => unknown }) => unknown) | undefined;
        return new Proxy(host, { get: (target, property) => {
            if (property === "on" && typeof on === "function") return (event: string, handler: Handler) => on.call(target, event, (e: unknown, ctx: ExtensionContext, ...rest: unknown[]) => handler(e, this.context(ctx), ...rest));
            if (property === "registerCommand" && typeof command === "function") return (name: string, options: { handler: (args: string, ctx: ExtensionContext) => unknown }) =>
                command.call(target, name, { ...options, handler: (args: string, ctx: ExtensionContext) => options.handler(args, this.context(ctx)) });
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        } });
    }

    /** On the verified Ollama path, send the clamped reply cap in the one field Ollama enforces; every other payload is unchanged. */
    payload(payload: unknown, ctx: ExtensionContext): Record<string, unknown> | undefined {
        const s = this.applies(raw(ctx).model), body = payload as Record<string, unknown> | null;
        if (!s?.ollama || !body || typeof body !== "object" || typeof body.max_completion_tokens !== "number") return undefined;
        const { max_completion_tokens: cap, ...rest } = body;
        return { ...rest, max_tokens: typeof body.max_tokens === "number" ? Math.min(body.max_tokens, cap as number) : cap };
    }

    /** For /tuck: the verified limit in force, if any. */
    describe(model: Model | undefined): string | undefined {
        const s = this.applies(model);
        if (!s) return undefined;
        return `Server window: ${s.limit.toLocaleString("en-US")} tokens, verified from the server (models.json says ${s.declared.toLocaleString("en-US")}). Planning uses ${s.limit.toLocaleString("en-US")}.`;
    }

    /** This run's snapshot when it is for this model, seen declared or already lowered. */
    private applies(model: Model | undefined): Snapshot | undefined {
        const s = this.snapshot;
        if (!model || !s || s.ref !== `${model.provider}/${model.id}` || s.api !== model.api) return undefined;
        return model.contextWindow === s.declared || this.projections.has(model) && model.contextWindow === s.limit ? s : undefined;
    }

    private snapshotFor(model: Model, endpoint: Endpoint): Snapshot | undefined {
        const state = this.evidence.get(endpoint.key), ollama = state?.kind === "verified" ? state.limit : undefined;
        const limits = [ollama, this.deps.serverWindow?.(endpoint.key), this.refused.get(endpoint.key)].filter((n): n is number => n !== undefined);
        const limit = Math.min(...limits);
        if (!limits.length || !(limit < model.contextWindow)) return undefined;
        return { ref: endpoint.ref, api: model.api, declared: model.contextWindow, limit, ollama: ollama !== undefined };
    }

    private discover(endpoint: Endpoint, generation: number, read: (e: Endpoint, f: Fetch, s?: AbortSignal) => Promise<Evidence>): Promise<void> {
        const running = this.pending.get(endpoint.key);
        if (running) return running;
        const job = read(endpoint, this.deps.fetch ?? fetch, AbortSignal.timeout(10_000)).then(
            found => { if (generation === this.generation) this.evidence.set(endpoint.key, found); },
            error => {
                if (generation !== this.generation || !(error instanceof Transient)) return;
                const last = this.evidence.get(endpoint.key);
                if (last?.kind === "verified") return; // a failed re-check keeps the last verified limit
                const failures = last?.kind === "transient" ? last.failures + 1 : 1;
                this.evidence.set(endpoint.key, { kind: "transient", failures, retryAt: this.runs + Math.min(2 ** (failures - 1), MAX_BACKOFF_RUNS) });
            }).finally(() => { if (this.pending.get(endpoint.key) === job) this.pending.delete(endpoint.key); });
        this.pending.set(endpoint.key, job);
        return job;
    }

    private bounded(job: Promise<void>): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wait = new Promise<void>(resolve => { timer = setTimeout(resolve, this.deps.waitMs ?? WAIT_MS); timer.unref?.(); });
        return Promise.race([job, wait]).finally(() => clearTimeout(timer));
    }
}
