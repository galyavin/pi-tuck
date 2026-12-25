import { createAssistantMessageEventStream, type Api, type AssistantMessageEvent, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ApiStreamSimpleFunction } from "@earendil-works/pi-ai/compat";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { cutEpochs, promptTokens } from "./epochs";
import { rereadsAfterCuts } from "./thrash";

/**
 * Cold-cache cut. On a server that usually serves the carried prefix from its cache, a large request that starts cold re-processes the
 * whole prompt anyway: a cut at that moment loses no cache, and the request processes what the cut keeps instead of the full context.
 * The server's first progress report (total against cached prompt tokens) shows the cold start before any token is out.
 */

/** Guard 1: the least recent hit share on the branch. Below it every request looks cold, and the rule would cut on every turn. */
export const COLD_HIT_SHARE = 0.8;
/** The hit share reads the last this-many in-epoch reply pairs, and needs at least COLD_MIN_PAIRS of them. */
export const COLD_PAIRS = 8;
export const COLD_MIN_PAIRS = 3;
/** A reply whose prompt is below this share of the previous one carried a cut: its low cache read is no cold cache. */
export const COLD_SHRINK = 0.9;
/** A request whose server sends no progress report in this time is passed on unchanged. */
export const COLD_REPORT_MS = 15_000;
/** Guard 3: a cold cut fires only once the prompt reaches this share of the normal trigger line. Below it the rebuild is short, and a deep
 * cut would cost more context than the prefill it saves. */
export const COLD_FLOOR_SHARE = 0.5;
/** The receipt reason of a cold-cache cut. */
export const COLD_CUT_REASON = "cold-cut";

/** Holding cost of a context token per request, as a share of its fresh price: a cached re-send costs about a tenth. */
export const COLD_HOLDING = 0.1;
/** Extra requests one cut causes before the work is back where it was, measured as the paired turn gap per extra cut on long sessions. */
export const COLD_REWORK_TURNS = 4.3;

export interface ColdInputs { kept: number; growth: number; rereads: number; output: number }
/** The quantities the cold-cache charge is built from, read from the branch's recorded usage only. `kept` (K): the prompt of the first reply after
 * the latest cut, what that cut left (system, summary, kept turns, carried files). `growth` (δ): the mean rise of the prompt between
 * consecutive replies with no cut between. `rereads` (R): the mean tokens per cut of unchanged files re-read soon after it (thrash.ts).
 * `output`: the mean output tokens per reply. */
export function coldInputs(branch: readonly SessionEntry[]): ColdInputs {
	// Epochs place each reply under the cut it was sent with (epochs.ts): growth is measured only inside an epoch, never across a cut.
	const { epoch, opens } = cutEpochs(branch);
	let kept = 0, previous: number | undefined, previousEpoch = -1, sum = 0, samples = 0, out = 0, replies = 0;
	branch.forEach((entry, i) => {
		if (entry.type === "compaction" && epoch[i] !== previousEpoch && previousEpoch >= 0) { kept = 0; previous = undefined; }
		const prompt = promptTokens(entry);
		if (prompt === undefined) return;
		if (entry.type === "message" && entry.message.role === "assistant") { out += entry.message.usage?.output ?? 0; replies++; }
		if (opens[i]) kept = prompt;
		else if (previous !== undefined && epoch[i] === previousEpoch) { sum += prompt - previous; samples++; }
		previous = prompt; previousEpoch = epoch[i];
	});
	const { cuts, tokens } = rereadsAfterCuts(branch);
	return { kept, growth: samples ? sum / samples : 0, rereads: cuts ? tokens / cuts : 0, output: replies ? out / replies : 0 };
}

/** W: the rework one cut causes, in fresh input tokens: COLD_REWORK_TURNS requests of h·K + δ + output at `outputPrice`. */
export const coldRework = ({ kept, growth, output }: ColdInputs, outputPrice: number) =>
	COLD_REWORK_TURNS * (COLD_HOLDING * kept + growth + outputPrice * output);

const usage = (entry: SessionEntry) => entry.type === "message" && entry.message.role === "assistant" ? entry.message.usage : undefined;

/** The in-epoch reply pairs whose prompt did not shrink: [cache read of the later reply, prompt of the earlier one], oldest first. */
function warmPairs(branch: readonly SessionEntry[]): [number, number][] {
	const { epoch } = cutEpochs(branch), pairs: [number, number][] = [];
	let previous: number | undefined, previousEpoch = -1;
	branch.forEach((entry, i) => {
		const prompt = promptTokens(entry);
		if (prompt === undefined) return;
		if (previous !== undefined && epoch[i] === previousEpoch && prompt >= COLD_SHRINK * previous)
			pairs.push([Math.max(0, usage(entry)?.cacheRead ?? 0), previous]);
		previous = prompt; previousEpoch = epoch[i]!;
	});
	return pairs;
}

/** s: the share of the carried prefix the server served from its cache over the last COLD_PAIRS in-epoch pairs; undefined with too few. */
export function hitShare(branch: readonly SessionEntry[]): number | undefined {
	const pairs = warmPairs(branch).slice(-COLD_PAIRS);
	if (pairs.length < COLD_MIN_PAIRS) return undefined;
	const carried = pairs.reduce((n, [, p]) => n + p, 0);
	return carried > 0 ? Math.min(1, pairs.reduce((n, [c]) => n + c, 0) / carried) : undefined;
}

const reasonOf = (entry: SessionEntry) => entry.type === "compaction"
	? ((entry.details as { diagnosticReceipt?: { reason?: unknown } } | undefined)?.diagnosticReceipt?.reason) : undefined;

/** Guard 2: at most one cold-cut per epoch. After a cold-cut, a request must have been warm before another can fire. */
export function warmSinceColdCut(branch: readonly SessionEntry[]): boolean {
	const at = branch.findLastIndex(entry => entry.type === "compaction");
	if (at < 0 || reasonOf(branch[at]!) !== COLD_CUT_REASON) return true;
	return warmPairs(branch.slice(at)).some(([cache, prompt]) => cache >= COLD_HIT_SHARE * prompt);
}

/** Whether the last pi-tuck cut on the branch was a cold-cache cut, for `/tuck`. */
export const lastCutWasCold = (branch: readonly SessionEntry[]) => {
	const last = branch.findLast(entry => entry.type === "compaction");
	return last !== undefined && reasonOf(last) === COLD_CUT_REASON;
};

/** The mark of a llama-server-compatible stream: a `timings` object with `prompt_n` and `cache_n`, which every chat stream ends with. */
export function serverTimings(event: unknown): boolean {
	const timings = event && typeof event === "object" ? (event as { timings?: unknown }).timings : undefined;
	return Boolean(timings && typeof timings === "object" && typeof (timings as { prompt_n?: unknown }).prompt_n === "number" &&
		typeof (timings as { cache_n?: unknown }).cache_n === "number");
}

/** A selected cut waits this long for the stopped request to close before it is dropped: an adapter honours the stop in milliseconds,
 * so only a stream that ignores it waits here. Provisional (stefan, 2026-12-12), pending the stop-to-close measurement. */
export const COLD_DRAIN_MS = 5_000;

/**
 * A request the compactor may cut once its server reports a cold start: `decide` returns the cut request, or nothing to let it run.
 * `saved`: the branch records that this model's server sent progress reports before (so a resumed branch asks at once); `report` is
 * called on the first report, so the compactor can record it. `live`, when given, is asked once the payload is built, after the stopped
 * request closes and before the cut request is sent: false (compaction switched off, the host inactive, another request or run) releases
 * the stream and leaves the payload unchanged, or drops the cut. `skip`: the provider hooks changed the request beyond the known fields,
 * so it goes out as they made it and its calibration sample no longer matches. `accept`: the cut request's server answered 2xx; true once
 * the cut is installed, false when the attempt is no longer current; it throws when the install failed. Without it, a cut request is
 * never trusted. `mark`, when given, records the server's mark for this request.
 */
export interface ColdArm {
	saved: boolean; live?(): boolean; report(): void; decide(progress: { total: number; cache: number }): TranscriptContext | undefined;
	skip?(): void; accept?(): boolean; mark?(): void;
}
/** `sessionId`: the stream call's own (Pi sets it from the session that built the request). */
export type ColdArmFn = (model: Model<Api>, context: TranscriptContext, sessionId?: string) => ColdArm | undefined;

type Wire = Record<string, unknown>;
const isWire = (value: unknown): value is Wire => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Choices that carry no output yet: the empty role-only opener a llama-server sends before its reports (`delta: {role, content: ""}`). */
const opener = (choices: unknown[]) => choices.every(c => isWire(c) && c.finish_reason == null && isWire(c.delta) &&
	Object.entries(c.delta).every(([k, v]) => k === "role" || v === "" || v == null));
const carriesOutput = (event: Wire) => Array.isArray(event.choices) && event.choices.length > 0 && !opener(event.choices);
/** Whether a raw chunk ends the wait for a progress report: anything but a report or the opener. Releasing on the opener would drop every
 * report that follows. */
const startsOutput = (event: unknown) => !isWire(event) || !("prompt_progress" in event) && !(Array.isArray(event.choices) && event.choices.length > 0 && opener(event.choices));

const CAPS = ["max_tokens", "max_completion_tokens"];
/** A body's one reply limit: Infinity without one; undefined when it is not a positive integer or two cap fields disagree. */
function limit(body: Wire): number | undefined {
	const values = CAPS.map(f => body[f]).filter(v => v !== undefined);
	if (!values.every(v => Number.isSafeInteger(v) && (v as number) > 0) || new Set(values).size > 1) return undefined;
	return values.length ? values[0] as number : Infinity;
}
const without = (value: Wire, key: string) => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
/** What the provider hooks did to one request (`before` is a copy taken before they ran, so an in-place edit shows), when they changed only
 * what pi-tuck's own hooks change: the reply limit (lowered, or moved between the two fields), the reasoning effort (top level, or the
 * template's), the keep-alive ping. Undefined for anything else, a raised or removed limit, or an invalid one. */
function hookChange(before: Wire, after: Wire) {
	const from = limit(before), to = limit(after);
	if (from === undefined || to === undefined || to > from) return undefined;
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (CAPS.includes(key) || key === "reasoning_effort" || key === "sse_ping_interval" || isDeepStrictEqual(before[key], after[key])) continue;
		const a = before[key], b = after[key];
		if (key === "chat_template_kwargs" && isWire(a) && isWire(b) && isDeepStrictEqual(without(a, "reasoning_effort"), without(b, "reasoning_effort"))) continue;
		return undefined;
	}
	return { limit: to, lowered: to < from, fixed: [CAPS.filter(f => after[f] !== undefined), after.reasoning_effort, after.chat_template_kwargs, after.sse_ping_interval] };
}
type Change = NonNullable<ReturnType<typeof hookChange>>;
/** The cut request's hooks did what the original's did: the same fields and values, and a limit no higher than the original's if the hooks
 * lowered that one. A limit from Pi's clamp alone may be higher: the shorter request leaves more room. */
const sameChange = (original: Change, cut: Change) => isDeepStrictEqual(original.fixed, cut.fixed) && (!original.lowered || cut.limit <= original.limit);
const ok = (status: number) => status >= 200 && status < 300;
/** A body as it goes on the wire (JSON): symbol keys (TypeBox's), functions and undefined values are not sent, so they are not compared.
 * Undefined when the body cannot be serialized. */
const onWire = (value: unknown): Wire | undefined => {
	try { const copy: unknown = JSON.parse(JSON.stringify(value)); return isWire(copy) ? copy : undefined; } catch { return undefined; }
};

/**
 * Wraps Chat Completions streaming. A request is touched only when the compactor arms it and its server has shown the mark in this Pi
 * process or sent progress reports on this branch before: then it asks for progress reports (`return_progress`, a JSON boolean, on a
 * streamed request only) and holds the stream's events until the first report. A cut is chosen only on the observed callback order of
 * this request: the payload hook finished and added the field, then a 2xx response, then a report with no output. Then this request is
 * stopped and, once it has closed, the cut request is sent; the compactor installs the cut only when that request's server answers 2xx.
 * Every other request goes to `native` unchanged, with the same options, and its stream is returned as is; the wrapper only watches its
 * raw events for the mark.
 */
export function coldCutStream(native: ApiStreamSimpleFunction, arm: ColdArmFn, mark?: () => ((model: Model<Api>) => void) | undefined) {
	// The mark is held per provider/model for the process: whether the field is safe is a property of the server. A server that rejected
	// the field is not asked again in this process, whatever the mark or the branch says.
	const marked = new Set<string>(), rejected = new Set<string>();
	return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
		const key = `${model.provider}/${model.id}`;
		// The branch record is bound to its owner when the stream is created, armed or not: a callback that arrives after that owner
		// retired (a newer request, a session change) writes nothing. The process-wide `marked` set is not owner-bound.
		let record: ((model: Model<Api>) => void) | undefined;
		try { record = mark?.(); } catch { record = undefined; }
		const watch = async (event: unknown, actual: Model<Api>) => {
			if (!marked.has(key) && serverTimings(event)) {
				marked.add(key);
				// Saved on the branch, so a resumed process arms its first request: otherwise that request, the likeliest cold one, never asks.
				try { record?.(actual); } catch { /* recording is best effort */ }
			}
			await options?.onProviderStreamEvent?.(event, actual);
		};
		let armed: ColdArm | undefined;
		try { armed = arm(model, context, options?.sessionId); } catch { armed = undefined; }
		if (armed && (rejected.has(key) || !(marked.has(key) || armed.saved))) armed = undefined;
		if (!armed) return native(model, context, { ...options, onProviderStreamEvent: watch });
		const cold = armed;
		if (cold.mark) record = () => cold.mark!();
		const live = () => { try { return !cold.live || cold.live(); } catch { return false; } };
		const output = createAssistantMessageEventStream();
		let ended = false;
		// The first terminal wins: the stream ignores everything pushed after it.
		const end = (reason?: "aborted" | "error", message?: string) => {
			ended = true;
			if (reason) output.push({ type: "error", reason, error: {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: [], stopReason: reason, errorMessage: message,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			output.end();
		};
		// Once a cut is chosen, the stopped request has no rights left: none of its events reach Pi, and it records nothing. The caller's
		// cancel ends the attempt at once; a stopped request that does not close ends it at COLD_DRAIN_MS. Either way no cut request is sent.
		// Whichever ends the wait (close, cancel, deadline, a throw) removes both the deadline and the cancel listener.
		let deadline: ReturnType<typeof setTimeout> | undefined;
		const settle = () => { clearTimeout(deadline); options?.signal?.removeEventListener("abort", cancelled); };
		function cancelled() { settle(); end("aborted", "pi-tuck: cancelled while a cold-cache cut was being prepared; nothing was saved"); }
		void (async () => {
			const stop = new AbortController();
			const signal = options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
			const held: AssistantMessageEvent[] = [];
			let decided = false, asked = false, answered = false, reported = false, progressed = false, cut: TranscriptContext | undefined, change: Change | undefined;
			const release = () => {
				if (decided) return;
				decided = true; clearTimeout(timer);
				for (const event of held) output.push(event);
				held.length = 0;
			};
			const timer = setTimeout(release, COLD_REPORT_MS);
			timer.unref?.();
			const select = () => {
				decided = true; clearTimeout(timer);
				stop.abort();
				options?.signal?.addEventListener("abort", cancelled, { once: true });
				deadline = setTimeout(() => { settle(); end("error", `pi-tuck: the stopped request did not close within ${COLD_DRAIN_MS / 1000} s, so the cold-cache cut was dropped; nothing was saved`); }, COLD_DRAIN_MS);
				deadline.unref?.();
				if (options?.signal?.aborted) cancelled();
			};
			const first = native(model, context, {
				...options, signal,
				onPayload: async (value, actual) => {
					const before = onWire(value);
					const payload = (await options?.onPayload?.(value, actual)) ?? value;
					const after = isWire(payload) ? onWire(payload) : undefined;
					change = before && after ? hookChange(before, after) : undefined;
					// The hooks rewrote what the arm matched (any field outside the known ones, the stream and continuation flags and the
					// field itself included): its sample is void, whatever else keeps this request as it is. A body that cannot be compared
					// on the wire keeps its sample.
					if (before && after && !change) { try { cold.skip?.(); } catch { /* best effort */ } }
					if (!change || !live() || !isWire(payload) || payload.stream !== true || payload.continue_final_message !== undefined || "return_progress" in payload) {
						release();
						return payload;
					}
					asked = true;
					return { ...payload, return_progress: true };
				},
				onResponse: async (response, actual) => {
					// Evidence only after the payload hook finished; an error answer (a retried attempt) is none.
					if (asked && !decided && ok(response.status)) answered = true;
					await options?.onResponse?.(response, actual);
				},
				onProviderStreamEvent: async (event, actual) => {
					if (cut) return;
					// Any report, in order or not, shows the server took the field.
					if (isWire(event) && isWire(event.prompt_progress)) progressed = true;
					if (!decided && isWire(event) && isWire(event.prompt_progress)) {
						// Only a report in the observed order, with no output in it, may choose a cut; any other releases this request for good.
						if (!answered || carriesOutput(event)) release();
						else {
							if (!reported) { try { cold.report(); } catch { /* recording is best effort */ } }
							reported = true;
							const { total, cache } = event.prompt_progress;
							if (typeof total === "number" && typeof cache === "number") {
								try { cut = cold.decide({ total, cache }); } catch { cut = undefined; }
							}
							if (cut) return select();
							release();
						}
					} else if (!decided && startsOutput(event)) release();
					await watch(event, actual);
				},
			});
			for await (const event of first) {
				if (cut) continue;
				if (decided) output.push(event);
				else held.push(event);
			}
			if (!cut) {
				// A server that rejected the field loses the mark for this process, so a retry and later requests go without it.
				if (asked && !progressed && (await first.result()).stopReason === "error") { marked.delete(key); rejected.add(key); }
				release();
				end();
				return;
			}
			settle();
			if (ended) return;
			if (options?.signal?.aborted) return cancelled();
			if (!live()) return end("error", "pi-tuck: the session moved on while a cold-cache cut was being prepared, so the cut was dropped; nothing was saved");
			const expected = change!;
			const own = new AbortController();
			let checked = false, accepted = false, refused = false;
			const second = native(model, cut, {
				...options, signal: options?.signal ? AbortSignal.any([options.signal, own.signal]) : own.signal,
				onPayload: async (value, actual) => {
					const before = onWire(value);
					const payload = (await options?.onPayload?.(value, actual)) ?? value;
					if (options?.signal?.aborted) throw new Error("pi-tuck: cancelled before the cold-cache cut's request was sent");
					const after = isWire(payload) && payload.stream === true ? onWire(payload) : undefined;
					const now = before && after ? hookChange(before, after) : undefined;
					if (!now || !sameChange(expected, now)) {
						rejected.add(key);
						throw new Error("pi-tuck: a provider hook changed the cold-cache cut's request differently from the original, so the cut was dropped before it was sent; nothing was saved");
					}
					if (!live()) throw new Error("pi-tuck: the session moved on before the cold-cache cut's request was sent, so the cut was dropped; nothing was saved");
					checked = true;
					return payload;
				},
				onResponse: async (response, actual) => {
					if (checked && !accepted && !refused && !ended && ok(response.status) && !options?.signal?.aborted) {
						// false: the attempt is no longer this session's (nothing is wrong with the server); a throw: the install failed.
						try { accepted = cold.accept?.() === true; } catch { accepted = false; rejected.add(key); }
						if (!accepted) refused = true;
					}
					if (accepted || !ok(response.status)) await options?.onResponse?.(response, actual);
				},
				onProviderStreamEvent: async (event, actual) => { if (accepted) await watch(event, actual); },
			});
			for await (const event of second) {
				if (ended) continue;
				if (accepted || event.type === "error") { output.push(event); continue; }
				// Output from a cut request whose answer was never confirmed: it is not this session's request any more.
				own.abort();
				end("error", "pi-tuck: the cold-cache cut was dropped because its request's answer was not confirmed before output; nothing was saved");
			}
			end();
		})().catch(error => { settle(); end(options?.signal?.aborted ? "aborted" : "error", String(error)); });
		return output;
	};
}
