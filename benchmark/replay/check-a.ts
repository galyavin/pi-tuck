// Check (a)/(b): replay every recorded compaction in a session copy with this
// build's tuckObservedDraft at 250k, on the TRUE branch state: the parentId
// chain of the compaction entry, prior compactions inserted where made.
//   jiti benchmark/replay/check-a.ts RECORDING.jsonl OUT.json
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJiti } from "jiti";
import { RESERVE, WINDOW, loadRecording, sessionOf, compactionEntry, type Compaction, type Entry } from "./lib-250k";

const recordingPath = process.argv[2]!;
const jiti = createJiti(import.meta.url, { moduleCache: false });
const tuckDir = join(import.meta.dirname, "..", "..");
const { tuck, tuckObservedDraft } = await jiti.import(join(tuckDir, "src", "tuck.ts")) as any;
const { chooseCut, planningReserve, bandOf, projectedConversationTokens } = await jiti.import(join(tuckDir, "src", "budget.ts")) as any;

const rec = loadRecording(recordingPath);
const rawLines = readFileSync(recordingPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
const byId = new Map(rawLines.slice(1).map((e: any) => [e.id, e]));

// True branch state at a compaction entry: its parentId chain, messages only
// (prior compactions re-inserted), context_edit removals applied.
function branchAt(target: any): Entry[] {
	const chain: any[] = [];
	for (let e: any = target; e; e = byId.get(e.parentId)) chain.push(e);
	chain.reverse();
	const removed = new Set(chain.filter(e => e.type === "context_edit").map(e => e.targetId));
	const out: Entry[] = [];
	const push = (e: Entry) => out.push({ ...e, parentId: out.length ? out[out.length - 1].id : null } as Entry);
	for (const e of chain) {
		if (e === target) break;
		if (removed.has(e.id)) continue;
		if (e.type === "compaction") {
			push(compactionEntry({ position: 0, summary: e.summary, firstKeptEntryId: e.firstKeptEntryId, tokensBefore: e.tokensBefore, details: e.details }, null));
		} else if (e.type === "message" && e.message.role !== "system") {
			push(e);
		}
	}
	return out;
}

const out: any[] = [];
for (let ti = 0; ti < rawLines.length; ti++) {
	const target = rawLines[ti]!;
	if (target.type !== "compaction") continue;
	let entries = branchAt(target);
	if (process.env.CHECK_A_SHIFT === "1") {
		const next = rawLines.slice(ti + 1).find((e: any) => e.type === "compaction");
		if (next) entries = branchAt(next); // deliberate wrong index: next trim's branch
	}
	if (!entries.length || entries[entries.length - 1]!.id !== target.parentId)
		throw new Error(`branch assertion failed at trimLine ${ti + 1}: last branch entry ${entries[entries.length - 1]?.id} != recorded parent ${target.parentId}`);
	const room = WINDOW - RESERVE, band = bandOf(room);
	const manager = sessionOf(rec, entries);
	const ctx = { sessionManager: manager, cwd: rec.cwd, model: { provider: "mac-studio", id: "main", api: "openai-completions", contextWindow: WINDOW, maxTokens: RESERVE } };
	const measure = (messages: any[]) => projectedConversationTokens(messages, ctx, undefined);
	const saved = manager.buildSessionProjection().messages;
	const before = measure(saved), mandatory = rec.systemTokens;
	const previousSummary = (saved.find((m: any) => m.role === "compactionSummary") as any)?.summary;
	try {
		const decision = chooseCut({
			before, mandatory, room, band, fits: (tokens: number, limit: number) => tokens < limit, opportunistic: false, unreduced: "draft did not reduce the request",
			plan: (targetName: string) => {
				const reserve = planningReserve(WINDOW, targetName === "band" ? band : room, 1, mandatory);
				const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before, previousSummary }, ctx, reserve, measure, undefined, true);
				return draft.compaction ? { draft: true, after: draft.after, mode: draft.mode, compaction: draft.compaction, reserve }
					: { draft: false, capacityRejected: Boolean(draft.capacityRejected), reason: draft.unavailable };
			},
		});
		if (decision.kind !== "cut") { out.push({ trimLine: ti + 1, refused: decision.kind }); continue; }
		const c = decision.plan.compaction;
		out.push({ trimLine: ti + 1, mode: decision.plan.mode, target: decision.target, firstKeptEntryId: c.firstKeptEntryId, tokensBefore: c.tokensBefore, summary: c.summary });
	} catch (err: any) {
		if (String(err?.message ?? err).includes("branch assertion failed")) throw err;
		out.push({ trimLine: ti + 1, error: String(err?.message ?? err) });
	}
}
writeFileSync(process.argv[3]!, JSON.stringify(out));
console.log(recordingPath, "trims:", out.length);
