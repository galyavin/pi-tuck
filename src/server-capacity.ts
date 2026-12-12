import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { customEndpoint, type Endpoint } from "./config-check";
import { notify } from "./notify";

/**
 * A local Ollama's fixed window, when the server states it. Ollama keeps only the end of a request longer than its window and answers
 * with HTTP 200, so a models.json window above it silently drops earlier messages. This is the one owner of that limit: planning, Pi's
 * reply clamp, the footer and /tuck read the model through it, snapshotted per run. With nothing verified everything reads the declared
 * window, unchanged, and no request differs.
 * Evidence, read-only: the server root says exactly "Ollama is running", and `/api/show` for the exact request model states a positive
 * `serving_context_length`. Only openai-completions providers defined in models.json are asked. Nothing persists across sessions.
 * The owner reads Pi's raw model and config, never its own projection; the projection applies only where a consumer reads the model.
 */
export const OLLAMA_CONTEXT_DOCS = "https://docs.ollama.com/context-length";
/** Session entry for /tuck: a notice about the server window. */
export const SERVER_WINDOW_ENTRY = "pi-tuck-server-window";
/** The footer status key while a verified window could not be re-checked. */
export const STALE_STATUS = "pi-tuck-window";
const WAIT_MS = 2_000, MAX_BACKOFF_RUNS = 32, READ_TIMEOUT_MS = 10_000;

type Model = NonNullable<ExtensionContext["model"]>;
export type Evidence =
    | { kind: "verified"; limit: number }
    /** Not Ollama, a remote model, automatic sizing or no limit stated; `localOllama` when the server is a confirmed local Ollama. */
    | { kind: "unsupported"; localOllama: boolean }
    /** No answer (network, timeout, 5xx); asked again after 1, 2, 4… runs, at most 32. */
    | { kind: "transient"; failures: number; retryAt: number };

class Transient extends Error {}
type Fetch = typeof fetch;
/** The unprojected context behind a `context()` view. */
const RAW = Symbol("pi-tuck raw context");
/** The context as Pi gave it. */
const raw = <C extends ExtensionContext>(ctx: C): C => (ctx as C & { [RAW]?: C })?.[RAW] ?? ctx;

/** A positive safe integer, else undefined. */
const positive = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : undefined;
/** A redirect is never followed: the endpoint's credentials go only to the endpoint. */
const redirected = (response: Response) => response.type === "opaqueredirect" || response.status >= 300 && response.status < 400;

/** Ollama's per-request limit for the exact request model, as `/api/show` states it with no options. */
export async function ollamaShow(endpoint: Endpoint, fetchImpl: Fetch, signal?: AbortSignal): Promise<Evidence> {
    let response: Response;
    try {
        response = await fetchImpl(`${endpoint.root}/api/show`, { method: "POST", headers: { ...endpoint.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ model: endpoint.id }), redirect: "manual", signal });
    } catch { throw new Transient(); }
    if (response.status >= 500 || response.status === 429) throw new Transient();
    if (!response.ok || redirected(response)) return { kind: "unsupported", localOllama: false };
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
        response = await fetchImpl(`${endpoint.root}/`, { headers: endpoint.headers, redirect: "manual", signal });
        text = await response.text();
    } catch { throw new Transient(); }
    if (response.status >= 500 || response.status === 429) throw new Transient();
    if (!response.ok || redirected(response) || text !== "Ollama is running") return { kind: "unsupported", localOllama: false };
    return ollamaShow(endpoint, fetchImpl, signal);
}

/** Everything a verification belongs to that needs no network: provider, model, API, declared window, base URL and the models.json
 * text. Undefined when the model is not an openai-completions provider defined in models.json; such a model is never asked. */
function configIdentity(model: Model, agentDir: string): string | undefined {
    if (model.api !== "openai-completions") return undefined;
    let text: string;
    try { text = readFileSync(join(agentDir, "models.json"), "utf8"); } catch { return undefined; }
    if (!text.includes(JSON.stringify(model.provider))) return undefined;
    return JSON.stringify([model.provider, model.id, model.api, model.contextWindow, model.baseUrl, createHash("sha256").update(text).digest("hex")]);
}

export interface CapacityDeps {
    agentDir: string;
    fetch?: Fetch;
    /** The bound on an awaited check; tests shorten it. */
    waitMs?: number;
    appendEntry?: (customType: string, data: unknown) => void;
}

/** This run's verified window. `lowered` when it is below the declared one; `stale` when this run's re-check did not answer. */
interface Snapshot { ref: string; api: string; declared: number; limit: number; lowered: boolean; stale: boolean }

export class ServerCapacity {
    /** The identity every field below belongs to; any change of it forgets them all. */
    private identity: string | undefined;
    private endpoint: Endpoint | undefined;
    private state: Evidence | undefined;
    private pending: Promise<void> | undefined;
    /** The first discovery for this identity was already waited for: an unknown never waits twice. */
    private waited = false;
    /** The run whose check last answered with a verified limit. */
    private confirmedRun = -1;
    private generation = 0;
    private runs = 0;
    private snapshot: Snapshot | undefined;
    private staleShown = false;
    /** Models told about an unconfirmed limit this session. */
    private readonly told = new Set<string>();
    private readonly views = new WeakMap<object, { limit: number; model: Model }>();
    /** Every model this owner made: read only by consumers, never projected again. */
    private readonly projections = new WeakSet<object>();

    constructor(private readonly deps: CapacityDeps) {}

    /** A new session: nothing carries over, and the window is verified again. */
    resetSession(): void { this.told.clear(); this.forget(); }
    /** A model switch: results begun before it are discarded, and the window is verified again. */
    resetModel(): void { this.forget(); }

    /** Before a run's planning: check the limit, then snapshot it. Waits at most `waitMs` in all, registry lookup included, and only for
     * a first discovery or the re-check of a verified limit; unknown and unsupported never wait. Never throws. */
    async prepare(view: ExtensionContext): Promise<void> {
        const ctx = raw(view), model = ctx.model;
        let identity: string | undefined;
        try { identity = model ? configIdentity(model, this.deps.agentDir) : undefined; } catch { identity = undefined; }
        if (!model || !identity) { this.forget(); this.showStale(ctx, false); return; }
        if (identity !== this.identity) { this.forget(); this.identity = identity; }
        const generation = this.generation, run = ++this.runs, state = this.state;
        let failed = false;
        const check = async (read: typeof ollamaEvidence) => {
            const endpoint = await customEndpoint(ctx, this.deps.agentDir);
            if (generation !== this.generation) return;
            if (!endpoint || this.endpoint && this.endpoint.key !== endpoint.key) { failed = true; return; }
            this.endpoint = endpoint;
            await this.discover(endpoint, generation, read);
        };
        const guarded = (read: typeof ollamaEvidence) => check(read).catch(() => { failed = true; });
        if (!state && !this.waited) { this.waited = true; await this.bounded(guarded(ollamaEvidence)); }
        else if (!state) void guarded(ollamaEvidence);
        else if (state.kind === "verified") await this.bounded(guarded(ollamaShow));
        else if (state.kind === "transient" && run >= state.retryAt) void guarded(ollamaEvidence);
        if (generation !== this.generation) return;
        // A failed preparation (no endpoint, a changed endpoint, a broken registry) forgets everything: nothing unconfirmed is kept.
        if (failed) { this.forget(); this.showStale(ctx, false); return; }
        const now = this.state;
        this.snapshot = now?.kind === "verified" ? { ref: `${model.provider}/${model.id}`, api: model.api, declared: model.contextWindow,
            limit: now.limit, lowered: now.limit < model.contextWindow, stale: this.confirmedRun !== run } : undefined;
        this.showStale(ctx, this.snapshot?.stale === true);
        if (!this.snapshot && now?.kind === "unsupported" && now.localOllama && !this.told.has(`${model.provider}/${model.id}`)) {
            this.told.add(`${model.provider}/${model.id}`);
            this.tell(ctx, `pi-tuck: Ollama did not confirm the context limit for ${model.id}. Pi is planning for ${model.contextWindow} tokens. ` +
                `A smaller server window can silently drop earlier messages. If you manage the server, set a fixed context size and match ` +
                `Pi's contextWindow to it: ${OLLAMA_CONTEXT_DOCS}`);
        }
    }

    /** The model as planning and Pi's clamp should see it: its window lowered to this run's verified limit, else the model itself. */
    model<M extends Model | undefined>(model: M): M {
        if (!model || this.projections.has(model)) return model;
        const s = this.applies(model);
        if (!s?.lowered) return model;
        const cached = this.views.get(model);
        if (cached?.limit === s.limit) return cached.model as M;
        const lowered = { ...model, contextWindow: s.limit };
        this.views.set(model, { limit: s.limit, model: lowered });
        this.projections.add(lowered);
        return lowered as M;
    }

    /** The context with `model` read through `model()` at each access. */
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

    /** A verified Ollama window, lowered or not, gets its reply cap in max_tokens, the one cap field Ollama enforces; Pi's
     * max_completion_tokens alone would reach Ollama as no cap at all. Every other payload is unchanged. */
    payload(payload: unknown, ctx: ExtensionContext): Record<string, unknown> | undefined {
        const body = payload as Record<string, unknown> | null;
        if (!this.applies(raw(ctx).model) || !body || typeof body !== "object" || typeof body.max_completion_tokens !== "number") return undefined;
        const { max_completion_tokens: cap, ...rest } = body;
        return { ...rest, max_tokens: typeof body.max_tokens === "number" ? Math.min(body.max_tokens, cap as number) : cap };
    }

    /** For /tuck: the verified window in force, if any. */
    describe(model: Model | undefined): string | undefined {
        const s = this.applies(model);
        if (!s) return undefined;
        const n = (v: number) => v.toLocaleString("en-US");
        return `Server window: ${n(s.limit)} tokens, verified from Ollama` +
            (s.lowered ? ` (models.json says ${n(s.declared)}). Planning uses ${n(s.limit)}.` : `; models.json's ${n(s.declared)} fits.`) +
            (s.stale ? ` The last check did not answer: verification is stale, the last verified window holds.` : "");
    }

    /** This run's snapshot when it is for this model: Pi's raw model, or one this owner lowered. */
    private applies(model: Model | undefined): Snapshot | undefined {
        const s = this.snapshot;
        if (!model || !s || s.ref !== `${model.provider}/${model.id}` || s.api !== model.api) return undefined;
        return model.contextWindow === s.declared || this.projections.has(model) && model.contextWindow === s.limit ? s : undefined;
    }

    private forget(): void {
        this.generation++;
        this.identity = undefined; this.endpoint = undefined; this.state = undefined; this.pending = undefined; this.snapshot = undefined;
        this.waited = false; this.confirmedRun = -1;
    }

    private tell(ctx: ExtensionContext, text: string): void {
        notify(ctx, text, "warning");
        this.deps.appendEntry?.(SERVER_WINDOW_ENTRY, { model: `${ctx.model?.provider}/${ctx.model?.id}`, text });
    }

    /** The footer shows a stale verification while it lasts; the notice comes once per stale stretch. */
    private showStale(ctx: ExtensionContext, stale: boolean): void {
        if (stale === this.staleShown) return;
        this.staleShown = stale;
        if (ctx.hasUI) try { ctx.ui.setStatus(STALE_STATUS, stale ? "window check stale" : undefined); } catch { /* an ended session */ }
        const s = this.snapshot;
        if (stale && s) this.tell(ctx, `pi-tuck: Ollama did not answer the context-limit check for ${ctx.model?.id} in time. ` +
            `Pi keeps planning for the last verified ${s.limit} tokens until the check answers.`);
    }

    private discover(endpoint: Endpoint, generation: number, read: typeof ollamaEvidence): Promise<void> {
        if (this.pending) return this.pending;
        const job = read(endpoint, this.deps.fetch ?? fetch, AbortSignal.timeout(READ_TIMEOUT_MS)).then(
            found => {
                if (generation !== this.generation) return;
                this.state = found;
                if (found.kind === "verified") this.confirmedRun = this.runs;
            },
            error => {
                if (generation !== this.generation || !(error instanceof Transient)) return;
                const last = this.state;
                if (last?.kind === "verified") return; // a failed re-check keeps the last verified limit, shown as stale
                const failures = last?.kind === "transient" ? last.failures + 1 : 1;
                this.state = { kind: "transient", failures, retryAt: this.runs + Math.min(2 ** (failures - 1), MAX_BACKOFF_RUNS) };
            }).finally(() => { if (this.pending === job) this.pending = undefined; });
        this.pending = job;
        return job;
    }

    private bounded(job: Promise<void>): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wait = new Promise<void>(resolve => { timer = setTimeout(resolve, this.deps.waitMs ?? WAIT_MS); timer.unref?.(); });
        return Promise.race([job, wait]).finally(() => clearTimeout(timer));
    }
}
