import { createAssistantMessageEventStream, type Api, type AssistantMessageEvent, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ApiStreamSimpleFunction } from "@earendil-works/pi-ai/compat";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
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

export interface ColdInputs { kept: number; growth: number; rereads: number; output: number; samples: number; cuts: number; sinceCut: number }
/** The quantities the cold-cache charge is built from, read from the branch's recorded usage only. `kept` (K): the prompt of the first reply after
 * the latest cut, what that cut left (system, summary, kept turns, carried files). `growth` (δ): the mean rise of the prompt between
 * consecutive replies with no cut between. `rereads` (R): the mean tokens per cut of unchanged files re-read soon after it (thrash.ts).
 * `output`: the mean output tokens per reply. */
export function coldInputs(branch: readonly SessionEntry[]): ColdInputs {
	// Epochs place each reply under the cut it was sent with (epochs.ts): growth is measured only inside an epoch, never across a cut.
	const { epoch, opens, compactions } = cutEpochs(branch);
	let kept = 0, previous: number | undefined, previousEpoch = -1, sum = 0, samples = 0, out = 0, replies = 0, sinceCut = 0;
	branch.forEach((entry, i) => {
		if (entry.type === "compaction" && epoch[i] !== previousEpoch && previousEpoch >= 0) { kept = 0; previous = undefined; }
		const prompt = promptTokens(entry);
		if (prompt === undefined) return;
		if (entry.type === "message" && entry.message.role === "assistant") { out += entry.message.usage?.output ?? 0; replies++; }
		sinceCut = opens[i] ? 1 : sinceCut + 1;
		if (opens[i]) kept = prompt;
		else if (previous !== undefined && epoch[i] === previousEpoch) { sum += prompt - previous; samples++; }
		previous = prompt; previousEpoch = epoch[i];
	});
	const { cuts, tokens } = rereadsAfterCuts(branch);
	return { kept, growth: samples ? sum / samples : 0, rereads: cuts ? tokens / cuts : 0, output: replies ? out / replies : 0, samples, cuts: compactions, sinceCut };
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

/**
 * A request the compactor may cut once its server reports a cold start: `decide` returns the cut request, or nothing to let it run.
 * `saved`: the branch records that this model's server sent progress reports before (so a resumed branch asks at once); `report` is
 * called on the first report, so the compactor can record it.
 */
export interface ColdArm { saved: boolean; report(): void; decide(progress: { total: number; cache: number }): TranscriptContext | undefined }
export type ColdArmFn = (model: Model<Api>, context: TranscriptContext) => ColdArm | undefined;

type Wire = Record<string, unknown>;
const isWire = (value: unknown): value is Wire => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Whether a raw chunk ends the wait for a progress report: anything but a report or the empty role-only opener a llama-server sends
 * before its reports (`delta: {role, content: ""}`, no finish reason). Releasing on that opener would drop every report that follows. */
const startsOutput = (event: unknown) => !isWire(event) || !("prompt_progress" in event) && !(Array.isArray(event.choices) && event.choices.length > 0 &&
	event.choices.every(c => isWire(c) && c.finish_reason == null && isWire(c.delta) && Object.entries(c.delta).every(([k, v]) => k === "role" || v === "" || v == null)));

/**
 * Wraps Chat Completions streaming. A request is touched only when the compactor arms it and its server has shown the mark in this Pi
 * process or sent progress reports on this branch before: then it asks for progress reports (`return_progress`, a JSON boolean, on a streamed request only), holds the stream's events
 * until the first report, and if `decide` returns a cut request, stops this one and sends that instead. Every other request goes to
 * `native` unchanged, with the same options, and its stream is returned as is; the wrapper only watches its raw events for the mark.
 */
export function coldCutStream(native: ApiStreamSimpleFunction, arm: ColdArmFn, mark?: (model: Model<Api>) => void) {
	// The mark is held per provider/model for the process: whether the field is safe is a property of the server. A server that rejected
	// the field is not asked again in this process, whatever the mark or the branch says.
	const marked = new Set<string>(), rejected = new Set<string>();
	return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
		const key = `${model.provider}/${model.id}`;
		const watch = async (event: unknown, actual: Model<Api>) => {
			if (!marked.has(key) && serverTimings(event)) {
				marked.add(key);
				// Saved on the branch, so a resumed process arms its first request: otherwise that request, the likeliest cold one, never asks.
				try { mark?.(actual); } catch { /* recording is best effort */ }
			}
			await options?.onProviderStreamEvent?.(event, actual);
		};
		let armed: ColdArm | undefined;
		try { armed = arm(model, context); } catch { armed = undefined; }
		if (armed && (rejected.has(key) || !(marked.has(key) || armed.saved))) armed = undefined;
		if (!armed) return native(model, context, { ...options, onProviderStreamEvent: watch });
		const cold = armed;
		const output = createAssistantMessageEventStream();
		void (async () => {
			const stop = new AbortController();
			const signal = options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
			const held: AssistantMessageEvent[] = [];
			let decided = false, asked = false, reported = false, cut: TranscriptContext | undefined;
			const release = () => {
				if (decided) return;
				decided = true; clearTimeout(timer);
				for (const event of held) output.push(event);
				held.length = 0;
			};
			const timer = setTimeout(release, COLD_REPORT_MS);
			timer.unref?.();
			const first = native(model, context, {
				...options, signal,
				onPayload: async (value, actual) => {
					const payload = (await options?.onPayload?.(value, actual)) ?? value;
					if (!isWire(payload) || payload.stream !== true || payload.continue_final_message !== undefined || "return_progress" in payload) {
						release();
						return payload;
					}
					asked = true;
					return { ...payload, return_progress: true };
				},
				onProviderStreamEvent: async (event, actual) => {
					if (!decided && isWire(event) && isWire(event.prompt_progress)) {
						if (!reported) { try { cold.report(); } catch { /* recording is best effort */ } }
						reported = true;
						const { total, cache } = event.prompt_progress;
						if (typeof total === "number" && typeof cache === "number") {
							try { cut = cold.decide({ total, cache }); } catch { cut = undefined; }
						}
						if (cut) { decided = true; clearTimeout(timer); stop.abort(); return; }
						release();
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
				if (asked && !reported && (await first.result()).stopReason === "error") { marked.delete(key); rejected.add(key); }
				release();
				output.end();
				return;
			}
			for await (const event of native(model, cut, { ...options, onProviderStreamEvent: watch })) output.push(event);
			output.end();
		})().catch(error => {
			const reason = options?.signal?.aborted ? "aborted" : "error";
			output.push({ type: "error", reason, error: {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: [], stopReason: reason, errorMessage: String(error),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			output.end();
		});
		return output;
	};
}
