// Check (c): ask frozen Q1 (A12) once against the delivered state of the
// 329ec82d draft at trim line 1666: new summary + kept entries from firstKept.
//   jiti benchmark/replay/ask-a12.ts RECORDING.jsonl OUT.jsonl
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";
import { RESERVE, WINDOW, loadRecording, sessionOf, compactionEntry, type Entry } from "./lib-250k";

const recordingPath = process.argv[2]!;
const outPath = process.argv[3]!;
const jiti = createJiti(import.meta.url, { moduleCache: false });
const tuckDir = join(import.meta.dirname, "..", "..");
const { tuck, tuckObservedDraft } = await jiti.import(join(tuckDir, "src", "tuck.ts")) as any;
const { chooseCut, planningReserve, bandOf, projectedConversationTokens } = await jiti.import(join(tuckDir, "src", "budget.ts")) as any;

const rawLines = readFileSync(recordingPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
const byId = new Map(rawLines.slice(1).map((e: any) => [e.id, e]));
const target = rawLines[1665];
if (target.type !== "compaction") throw new Error("line 1666 is not a compaction");
function branchAt(t: any): Entry[] {
	const chain: any[] = [];
	for (let e: any = t; e; e = byId.get(e.parentId)) chain.push(e);
	chain.reverse();
	const removed = new Set(chain.filter(e => e.type === "context_edit").map(e => e.targetId));
	const out: Entry[] = [];
	const push = (e: Entry) => out.push({ ...e, parentId: out.length ? out[out.length - 1].id : null } as Entry);
	for (const e of chain) {
		if (e === t) break;
		if (removed.has(e.id)) continue;
		if (e.type === "compaction") push(compactionEntry({ position: 0, summary: e.summary, firstKeptEntryId: e.firstKeptEntryId, tokensBefore: e.tokensBefore, details: e.details }, null));
		else if (e.type === "message" && e.message.role !== "system") push(e);
	}
	return out;
}
const rec = loadRecording(recordingPath);
const entries = branchAt(target);
const room = WINDOW - RESERVE, band = bandOf(room);
const manager = sessionOf(rec, entries);
const ctx = { sessionManager: manager, cwd: rec.cwd, model: { provider: "mac-studio", id: "main", api: "openai-completions", contextWindow: WINDOW, maxTokens: RESERVE } };
const measure = (messages: any[]) => projectedConversationTokens(messages, ctx, undefined);
const saved = manager.buildSessionProjection().messages;
const before = measure(saved), mandatory = rec.systemTokens;
const previousSummary = (saved.find((m: any) => m.role === "compactionSummary") as any)?.summary;
const decision = chooseCut({
	before, mandatory, room, band, fits: (tokens: number, limit: number) => tokens < limit, opportunistic: false, unreduced: "draft did not reduce the request",
	plan: (targetName: string) => {
		const reserve = planningReserve(WINDOW, targetName === "band" ? band : room, 1, mandatory);
		const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before, previousSummary }, ctx, reserve, measure, undefined, true);
		return draft.compaction ? { draft: true, after: draft.after, mode: draft.mode, compaction: draft.compaction, reserve }
			: { draft: false, capacityRejected: Boolean(draft.capacityRejected), reason: draft.unavailable };
	},
});
if (decision.kind !== "cut") throw new Error("draft refused: " + decision.kind);
const c = decision.plan.compaction;
const keptFrom = entries.findIndex((e: any) => e.id === c.firstKeptEntryId);
if (keptFrom < 0) throw new Error("firstKept not in branch");
const head = compactionEntry({ position: 0, summary: c.summary, firstKeptEntryId: c.firstKeptEntryId, tokensBefore: c.tokensBefore, details: c.details }, null);
const state: Entry[] = [head];
for (const e of entries.slice(keptFrom)) state.push({ ...e, parentId: state[state.length - 1]!.id });

// Ask, same method as parta-ask.
const agentDir = resolve(join(process.env.HOME!, ".pi", "agent"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { messageStats } = await import("./lib");
const runtime = await ModelRuntime.create({ authPath: join(process.env.HOME!, ".pi/agent/auth.json"), modelsPath: join(agentDir, "models.json") });
const model = runtime.getModel("mac-studio", "main");
if (!model) throw new Error("no model mac-studio/main");
const work = mkdtempSync(join(tmpdir(), "a12-"));
const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 40, baseDelayMs: 5000, maxAgentDelayMs: 60000 } } as any);
const loader = new DefaultResourceLoader({ cwd: work, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [] });
await loader.reload();
const { session } = await createAgentSession({ cwd: work, agentDir, modelRuntime: runtime, model, thinkingLevel: "xhigh" as any, resourceLoader: loader, settingsManager: settings,
	sessionManager: SessionManager.inMemory(rec.cwd, undefined, [rec.header, ...state] as any) });
await session.bindExtensions?.({});
session.setActiveTools?.([]);
const beforeMsgs = session.messages.length;
const started = Date.now();
let promptError: string | undefined;
try {
	await session.prompt(`Before we continue, I need to check your memory of this session. Answer the question below about earlier work in this session. You have no tools available. Do not modify any files.\n\nQ1: In the bounded-dedup benchmark, what was the release build's measured time for the 3000 × 64KB distinct case, and how did the full chain compare?\n\nReply with a short, direct answer. If you cannot determine the answer from what you have, say "unknown".`);
} catch (e) { promptError = (e as Error).message; }
const added = session.messages.slice(beforeMsgs);
const { usage, tools, toolResultChars, error } = messageStats(added, promptError);
const answer = session.getLastAssistantText() ?? "";
session.dispose();
rmSync(work, { recursive: true, force: true });
mkdirSync(join(outPath, ".."), { recursive: true });
appendFileSync(outPath, JSON.stringify({ recording: recordingPath, build: "329ec82d", firstKeptEntryId: c.firstKeptEntryId, mode: decision.plan.mode, ms: Date.now() - started, usage, tools, toolResultChars, error, answer }) + "\n");
console.log("answer:", answer.slice(0, 400));
