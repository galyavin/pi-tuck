import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { customEndpoint, stripComments, type Endpoint } from "./config-check";
import { notify } from "./notify";

/**
 * A local Ollama's window, when the server states a fixed one. Ollama keeps only the end of a request longer than its window and answers
 * with HTTP 200, so a models.json window above it silently drops earlier messages. This is the one owner of that limit: planning, Pi's
 * reply clamp, the cap field, the footer and /tuck read one snapshot per run. With nothing verified every request is unchanged.
 * Evidence is a whitelist. Definitive: a 2xx root that says exactly "Ollama is running", then a parsed `/api/show` for the exact request
 * model, with no `error` field, that states a positive `serving_context_length` (verified), a 0 (Ollama, limit unknown), no such
 * field in a body shaped like a real model description (Ollama, limit unknown) or a remote model; or a 2xx root with any other text
 * (not Ollama). Everything else (errors, timeouts, other statuses, redirects, unreadable or unparsed bodies, an error field, a body
 * missing the field that does not describe a model) proves nothing. After a verified window that keeps it, shown stale; before one it is a warning.
 * Only openai-completions providers defined in models.json are asked. Nothing persists across sessions.
 * The owner reads Pi's raw model and config, never its own projection; the projection applies only where a consumer reads the model.
 */
export const OLLAMA_CONTEXT_DOCS = "https://docs.ollama.com/context-length";
/** Session entry: a notice about the server window, for the record. /tuck reads the live state from the owner, not from entries. */
export const SERVER_WINDOW_ENTRY = "pi-tuck-server-window";
/** The footer status key while the window is not confirmed or its re-check did not answer. */
export const WINDOW_STATUS = "pi-tuck-window";
const WAIT_MS = 2_000, MAX_BACKOFF_RUNS = 32, READ_TIMEOUT_MS = 10_000;

type Model = NonNullable<ExtensionContext["model"]>;
/** A definitive answer. Anything else throws. */
export type Evidence =
    | { kind: "verified"; limit: number }
    /** Confirmed local Ollama that states 0: no fixed limit known. */
    | { kind: "unknown" }
    /** Confirmed Ollama serving a remote model. */
    | { kind: "remote" }
    /** A server whose root answers, but not as Ollama. */
    | { kind: "notOllama" };

type Fetch = typeof fetch;
/** The unprojected context behind a `context()` view. */
const RAW = Symbol("pi-tuck raw context");
/** The context as Pi gave it. */
const raw = <C extends ExtensionContext>(ctx: C): C => (ctx as C & { [RAW]?: C })?.[RAW] ?? ctx;
const TIMED_OUT = Symbol("timed out");

const ok = (response: Response) => response.status >= 200 && response.status < 300 && response.type !== "opaqueredirect";
const proves = (what: string): never => { throw new Error(`no evidence: ${what}`); };

/** Ollama's per-request limit for the exact request model, as `/api/show` states it with no options. Throws unless definitive. */
export async function ollamaShow(endpoint: Endpoint, fetchImpl: Fetch, signal?: AbortSignal): Promise<Evidence> {
    const response = await fetchImpl(`${endpoint.root}/api/show`, { method: "POST", headers: { ...endpoint.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ model: endpoint.id }), redirect: "manual", signal });
    // Only a complete answer: a 206 is partial, so even a parseable body in it proves nothing.
    if (response.status !== 200 || response.type === "opaqueredirect") proves(`/api/show ${response.status}`);
    const body = JSON.parse(await response.text()) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return proves("/api/show body");
    const show = body as Record<string, unknown>;
    // An error answer proves nothing, whatever else it carries.
    if (show.error !== undefined) return proves("/api/show error");
    // A remote model is named by a non-blank string. Ollama omits the fields when empty, so only an absent field is no claim; anything
    // else (null, blank, whitespace, not a string) is malformed.
    const remote = [show.remote_host, show.remote_model].filter(v => v !== undefined);
    if (remote.some(v => typeof v !== "string" || !v.trim())) return proves("remote fields");
    if (remote.length) return { kind: "remote" };
    const limit = show.serving_context_length;
    // Ollama omits the field when it states no fixed limit (a 0, automatic sizing, or a server from before the field). Omission counts
    // only in a real model description; an empty, error or unrelated object proves nothing.
    if (limit === 0 || limit === undefined && describesModel(show)) return { kind: "unknown" };
    if (Number.isSafeInteger(limit) && (limit as number) > 0) return { kind: "verified", limit: limit as number };
    return proves("serving_context_length");
}

/** True for a body shaped like a real Ollama /api/show: a details object with its format string, and a model_info object. Ollama
 * always sends both (format and model_info carry no omitempty; model_info is never null), on every version that has the endpoint. */
function describesModel(show: Record<string, unknown>): boolean {
    const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    return plain(show.details) && typeof show.details.format === "string" && plain(show.model_info);
}

/** Identify Ollama by its root's exact text, then read the limit. Throws unless definitive. Once a limit is `verified` for the
 * endpoint, the root can no longer end it: only a complete /api/show changes a verified state, so any other root answer proves nothing. */
export async function ollamaEvidence(endpoint: Endpoint, fetchImpl: Fetch, signal?: AbortSignal, verified = false): Promise<Evidence> {
    const response = await fetchImpl(`${endpoint.root}/`, { headers: endpoint.headers, redirect: "manual", signal });
    if (!ok(response)) proves(`root ${response.status}`);
    if (await response.text() !== "Ollama is running") return verified ? proves("root text after a verified limit") : { kind: "notOllama" };
    return ollamaShow(endpoint, fetchImpl, signal);
}

/** A body's reply cap moved to max_tokens, the one cap field Ollama enforces; undefined when there is nothing to move. */
function translate(payload: unknown): Record<string, unknown> | undefined {
    const body = payload as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || typeof body.max_completion_tokens !== "number") return undefined;
    const { max_completion_tokens: cap, ...rest } = body;
    return { ...rest, max_tokens: typeof body.max_tokens === "number" ? Math.min(body.max_tokens, cap as number) : cap };
}

/** Everything a verification belongs to that needs no network: provider, model, API, declared window, base URL and the models.json
 * text. Undefined (out of scope: never asked, never warned) unless the model is openai-completions and models.json lists its id under
 * its provider with a baseUrl. A models.json that names the provider but cannot be read as JSON keeps the identity: the endpoint
 * lookup then fails, and the user is warned. */
function configIdentity(model: Model, agentDir: string): string | undefined {
    if (model.api !== "openai-completions") return undefined;
    let text: string;
    try { text = readFileSync(join(agentDir, "models.json"), "utf8"); } catch { return undefined; }
    if (!text.includes(JSON.stringify(model.provider))) return undefined;
    let file: { providers?: Record<string, { baseUrl?: unknown; models?: { id?: unknown }[] }> } | undefined;
    try { file = JSON.parse(stripComments(text)); } catch { file = undefined; }
    const provider = file?.providers?.[model.provider];
    if (file && (typeof provider?.baseUrl !== "string" || !Array.isArray(provider.models) || !provider.models.some(m => m?.id === model.id))) return undefined;
    return JSON.stringify([model.provider, model.id, model.api, model.contextWindow, model.baseUrl, createHash("sha256").update(text).digest("hex")]);
}

export interface CapacityDeps {
    agentDir: string;
    fetch?: Fetch;
    /** The bound on an awaited check, registry lookup included; tests shorten it. */
    waitMs?: number;
    appendEntry?: (customType: string, data: unknown) => void;
}

/** What is known about one full identity: its config and resolved endpoint. */
interface Known { key: string; endpoint: Endpoint; last?: Evidence; failures: number; retryAt: number; confirmedRun: number; pending?: Promise<void> }
/** One run's frozen view; consumers on another generation, model or base get nothing. `base` is Pi's raw model base, which planning
 * reads; `wire` is the resolved endpoint base the verification came from, which the provider receives once Pi applies the auth's base. */
interface Snapshot { generation: number; ref: string; api: string; base: string | undefined; wire: string; declared: number; server: number; limit: number; lowered: boolean; stale: boolean }
/** What the user is told for the current model: nothing, a stale verified window, or a window that is not confirmed. */
type Condition = "verified" | "stale" | "unconfirmed" | "unknown" | "none";

export class ServerCapacity {
    private record: Known | undefined;
    private generation = 0;
    private runs = 0;
    private snapshot: Snapshot | undefined;
    /** The condition last shown, with the identity and model it was for; a notice comes once per stretch of one condition. */
    private shown: { key: string; condition: Condition; ref: string; declared: number } | undefined;
    private status: string | undefined;
    private readonly views = new WeakMap<object, { limit: number; model: Model }>();
    /** Every model this owner made: read only by consumers, never projected again. */
    private readonly projections = new WeakSet<object>();

    constructor(private readonly deps: CapacityDeps) {}

    /** A new session: nothing carries over, and the window is verified again. */
    resetSession(ctx?: ExtensionContext): void { this.forget(); this.show(ctx, undefined); }
    /** A model switch: results begun before it are discarded, and the window is verified again. */
    resetModel(ctx?: ExtensionContext): void { this.forget(); this.show(ctx, undefined); }

    /** Before a run's planning: resolve the endpoint, check the limit, then freeze this run's snapshot. Waits at most `waitMs` in all,
     * endpoint lookup and check together, and waits for a check only when it is an identity's first or the re-check of a verified limit.
     * Never throws. */
    async prepare(view: ExtensionContext): Promise<void> {
        const ctx = raw(view), model = ctx.model, run = ++this.runs, deadline = Date.now() + (this.deps.waitMs ?? WAIT_MS);
        let config: string | undefined;
        try { config = model ? configIdentity(model, this.deps.agentDir) : undefined; } catch { config = undefined; }
        if (!model || !config) { this.forget(); this.show(ctx, undefined); return; }
        let generation = this.generation;
        const endpoint = await this.bounded(customEndpoint(ctx, this.deps.agentDir).catch(() => undefined), deadline);
        if (generation !== this.generation) return;
        // No endpoint (a failed or slow registry, a changed file): no identity, so no verification is borrowed; the user is told.
        if (!endpoint || endpoint === TIMED_OUT) { this.forget(); this.show(ctx, { key: config, condition: "unconfirmed", model }); return; }
        const key = `${config}|${endpoint.key}`;
        if (key !== this.record?.key) { this.forget(); this.record = { key, endpoint, failures: 0, retryAt: 0, confirmedRun: -1 }; }
        else this.record.endpoint = endpoint;
        const record = this.record!;
        generation = this.generation;
        // Wait only for a check this run starts: a first check of the identity, or the re-check of a verified or unknown limit (an unknown
        // one is asked again every run, so a fixed size set later is found). A check still running from an earlier run, or a retry after
        // failures, is not waited for.
        const last = record.last, starts = !record.pending;
        if (starts && (!last && record.failures === 0 || last?.kind === "verified" || last?.kind === "unknown")) await this.bounded(this.discover(record, generation), deadline);
        else if (!last && run >= record.retryAt) void this.discover(record, generation);
        if (generation !== this.generation) return;
        const now = record.last;
        this.snapshot = now?.kind === "verified" ? { generation, ref: `${model.provider}/${model.id}`, api: model.api, base: model.baseUrl, wire: record.endpoint.base,
            declared: model.contextWindow, server: now.limit, limit: Math.min(now.limit, model.contextWindow), lowered: now.limit < model.contextWindow,
            stale: record.confirmedRun !== run } : undefined;
        const condition: Condition = this.snapshot ? this.snapshot.stale ? "stale" : "verified"
            : !now ? "unconfirmed" : now.kind === "unknown" ? "unknown" : "none";
        this.show(ctx, { key, condition, model });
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

    /** The provider boundary: `stream` as Pi's provider call. A request whose actual base is the verified endpoint gets the window
     * clamp and its reply cap in max_tokens; any other request (another base, model or run) passes through unchanged. */
    provider<F extends (model: never, context: never, options?: never) => unknown>(stream: F): F {
        return ((model: Model, context: never, options?: { onPayload?: (payload: unknown, model: Model) => unknown }) => {
            const s = this.wire(model);
            if (!s) return stream(model as never, context, options as never);
            // One request, one snapshot: the clamp and the translation both use `s`, captured now. A reset during the hooks' await
            // applies to later requests, never half of this one.
            const sent = s.lowered ? { ...model, contextWindow: s.limit } : model;
            return stream(sent as never, context, { ...options, onPayload: async (payload: unknown, actual: Model) => {
                const next = await options?.onPayload?.(payload, actual);
                return (this.covers(actual, s) ? translate(next ?? payload) : undefined) ?? next;
            } } as never);
        }) as unknown as F;
    }

    /** A stream that bypasses `continued` (llama.cpp's continuation) for a request on the verified endpoint: one request through
     * `native` behind `provider` (idempotent, so a native already behind it is unchanged), which carries the clamp and the translated
     * cap. Other requests go through `continued`. */
    stream<F extends (model: never, context: never, options?: never) => unknown>(continued: F, native: F): F {
        const guarded = this.provider(native);
        return ((model: Model, context: never, options?: never) => this.wire(model) ? guarded(model as never, context, options)
            : continued(model as never, context, options)) as unknown as F;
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

    /** A request on the verified endpoint, lowered or not, gets its reply cap in max_tokens, the one cap field Ollama enforces; Pi's
     * max_completion_tokens alone would reach Ollama as no cap at all. Every other payload is unchanged. */
    payload(payload: unknown, model: Model | undefined): Record<string, unknown> | undefined {
        return this.wire(model) ? translate(payload) : undefined;
    }

    /** For /tuck: the window state for this model now, if there is one to report. */
    describe(model: Model | undefined): string | undefined {
        const n = (v: number) => v.toLocaleString("en-US");
        const s = this.applies(model);
        if (s) return `Server window: ${n(s.server)} tokens, verified from Ollama` +
            (s.lowered ? ` (models.json says ${n(s.declared)}). Planning uses ${n(s.limit)}.` : `; models.json's ${n(s.declared)} fits.`) +
            (s.stale ? ` The last check did not answer: verification is stale, the last verified window holds.` : "");
        const shown = this.shown;
        if (!model || !shown || shown.ref !== `${model.provider}/${model.id}` || shown.declared !== model.contextWindow) return undefined;
        if (shown.condition === "unconfirmed") return `Server window: not confirmed; the check did not complete. Planning uses models.json's ${n(shown.declared)}.`;
        if (shown.condition === "unknown") return `Server window: Ollama did not state a fixed limit. Planning uses models.json's ${n(shown.declared)}.`;
        return undefined;
    }

    /** This run's snapshot when it is for this model: Pi's raw model, or one this owner lowered, on the snapshot's base. */
    private applies(model: Model | undefined): Snapshot | undefined {
        const s = this.snapshot;
        if (!model || !s || s.generation !== this.generation || s.ref !== `${model.provider}/${model.id}` || s.api !== model.api || s.base !== model.baseUrl) return undefined;
        return model.contextWindow === s.declared || this.projections.has(model) && model.contextWindow === s.limit ? s : undefined;
    }

    /** This run's snapshot when a provider request is for it: the same model and run, sent to the verified endpoint's base. */
    private wire(model: Model | undefined): Snapshot | undefined {
        const s = this.snapshot;
        return s && s.generation === this.generation && this.covers(model, s) ? s : undefined;
    }

    /** True when a provider request's model is for snapshot `s`: the same model and API, sent to its verified base, with its window. */
    private covers(model: Model | undefined, s: Snapshot): boolean {
        return !!model && s.ref === `${model.provider}/${model.id}` && s.api === model.api && (model.baseUrl ?? "").replace(/\/+$/, "") === s.wire
            && (model.contextWindow === s.declared || model.contextWindow === s.limit);
    }

    private forget(): void {
        this.generation++;
        this.record = undefined; this.snapshot = undefined;
    }

    /** The footer status and, once per stretch of one condition, a notice. Undefined: nothing to show (no candidate, or a reset). */
    private show(ctx: ExtensionContext | undefined, next: { key: string; condition: Condition; model: Model } | undefined): void {
        const status = next?.condition === "stale" ? "window check stale" : next?.condition === "unconfirmed" || next?.condition === "unknown" ? "window unconfirmed" : undefined;
        if (ctx?.hasUI && status !== this.status) try { ctx.ui.setStatus(WINDOW_STATUS, status); } catch { /* an ended session */ }
        if (ctx) this.status = status;
        const before = this.shown;
        this.shown = next && { key: next.key, condition: next.condition, ref: `${next.model.provider}/${next.model.id}`, declared: next.model.contextWindow };
        if (!ctx || !next || before?.key === next.key && before.condition === next.condition) return;
        const { model } = next, n = (v: number) => v.toLocaleString("en-US");
        const text = next.condition === "stale" ? `pi-tuck: Ollama did not answer the context-limit check for ${model.id} in time. ` +
                `Pi keeps planning for the last verified ${n(this.snapshot!.limit)} tokens until the check answers.`
            : next.condition === "unconfirmed" ? `pi-tuck: the context-limit check for ${model.id} did not complete. Pi is planning for ` +
                `${n(model.contextWindow)} tokens from models.json. If the server's window is smaller, it may silently drop earlier messages.`
            : next.condition === "unknown" ? `pi-tuck: the context limit Ollama uses for ${model.id} is unknown. Pi is planning for ` +
                `${n(model.contextWindow)} tokens from models.json; if the server's window is smaller, it may silently drop earlier messages. ` +
                `Set a fixed context size on the server (OLLAMA_CONTEXT_LENGTH or num_ctx), or set contextWindow in models.json to match it: ` +
                `${OLLAMA_CONTEXT_DOCS}`
            : undefined;
        if (!text) return;
        notify(ctx, text, "warning");
        this.deps.appendEntry?.(SERVER_WINDOW_ENTRY, { model: `${model.provider}/${model.id}`, text });
    }

    /** One check for the record, shared while it runs. Its result counts only for the record's generation and later runs. */
    private discover(record: Known, generation: number): Promise<void> {
        if (record.pending) return record.pending;
        const job = ollamaEvidence(record.endpoint, this.deps.fetch ?? fetch, AbortSignal.timeout(READ_TIMEOUT_MS), record.last?.kind === "verified").then(
            found => {
                if (generation !== this.generation) return;
                record.last = found; record.failures = 0;
                if (found.kind === "verified") record.confirmedRun = this.runs;
            },
            () => {
                if (generation !== this.generation || record.last) return; // after a definitive answer, a failed check proves nothing new
                record.failures++;
                record.retryAt = this.runs + Math.min(2 ** (record.failures - 1), MAX_BACKOFF_RUNS);
            }).finally(() => { if (record.pending === job) record.pending = undefined; });
        record.pending = job;
        return job;
    }

    /** The job, or TIMED_OUT at `deadline`: one deadline spans every stage of a preparation. */
    private bounded<T>(job: Promise<T>, deadline: number): Promise<T | typeof TIMED_OUT> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wait = new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now())); timer.unref?.(); });
        return Promise.race([job, wait]).finally(() => clearTimeout(timer));
    }
}
