import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cutEpochs, promptTokens } from "./epochs";
import { rereadsAfterCuts } from "./thrash";

/** Holding cost of a context token per request, as a share of its fresh price: a cached re-send costs about a tenth. */
export const LEAN_HOLDING = 0.1;
/** Growth samples (consecutive replies with no cut between) needed before the growth rate counts. */
export const LEAN_MIN_SAMPLES = 4;
/** Extra requests one cut causes before the work is back where it was, measured as the paired turn gap per extra cut on long sessions. */
export const LEAN_REWORK_TURNS = 4.3;
/** From the second cut on, the replies after the latest cut before the lean line may ask for the next cut: back-to-back lean cuts
 * re-read what the last one dropped and push long sessions toward their turn limit. */
export const LEAN_MIN_SPACING = 40;

export interface LeanInputs { kept: number; growth: number; rereads: number; output: number; samples: number; cuts: number; sinceCut: number }
/** The quantities the lean line is built from, read from the branch's recorded usage only. `kept` (K): the prompt of the first reply after
 * the latest cut, what that cut left (system, summary, kept turns, carried files). `growth` (δ): the mean rise of the prompt between
 * consecutive replies with no cut between. `rereads` (R): the mean tokens per cut of unchanged files re-read soon after it (thrash.ts).
 * `output`: the mean output tokens per reply. */
export function leanInputs(branch: readonly SessionEntry[]): LeanInputs {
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

/**
 * The lean cut line: the economic order quantity of a context. Each cut costs a fresh re-send of what it keeps (K), the re-reads it causes
 * (R) and the rework it causes (W): LEAN_REWORK_TURNS extra requests, each a cached re-send of about K (h·K), its growth (δ) and its output
 * at the output price (`outputPrice`, as a multiple of the fresh input price). Each token held costs LEAN_HOLDING per request; the context
 * grows by δ per request. The cheapest cycle cuts every n* = sqrt(2(K + R + W) / (h·δ)) requests, so the line is
 * K + δ·n* = K + sqrt(2(K + R + W)·δ / h). Rising re-reads raise R and so the line.
 * Undefined until the branch has a cut with a measured reply after it and LEAN_MIN_SAMPLES growth samples with a positive mean.
 */
export function leanLine(branch: readonly SessionEntry[], outputPrice = 0): number | undefined {
	const inputs = leanInputs(branch), { kept, growth, rereads, samples, cuts, sinceCut } = inputs;
	if (!cuts || (cuts >= 2 && sinceCut < LEAN_MIN_SPACING) || kept <= 0 || samples < LEAN_MIN_SAMPLES || !(growth > 0)) return undefined;
	return Math.ceil(kept + Math.sqrt(2 * (kept + rereads + leanRework(inputs, outputPrice)) * growth / LEAN_HOLDING));
}

/** W: the rework one cut causes, in fresh input tokens: LEAN_REWORK_TURNS requests of h·K + δ + output at `outputPrice`. */
export const leanRework = ({ kept, growth, output }: LeanInputs, outputPrice: number) =>
	LEAN_REWORK_TURNS * (LEAN_HOLDING * kept + growth + outputPrice * output);
