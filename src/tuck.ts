import { isRecovery, RECOVERY_HISTORY } from "./recovery";
import { resolveSourceTime, type SourceTime } from "./tuck/core/source-time";
import { orderByOriginalSource } from "./tuck/core/source-order";
import { assertNativeToolRounds, isDiscardedResponse } from "./protocol.js";
import { inertText, CLOSING_SEPARATOR, parseRecords, serializeTranscript, serializeRecord, splitSummary, TRANSCRIPT_HEADER, type TranscriptRecord } from "./tuck/core/transcript";
import { hasCopiedHistory } from "./tuck/core/global-indices";
import { forkClosing, closingSuffix, DEEPEST_SUFFIX, DIALOGUE_SUFFIX, workingFileBlock, WORKING_FILES_HEADER, WORKING_FILES_INSTRUCTION, CLOSING_INSTRUCTION } from "./tuck/core/format";
import { bandOf, carriedTailTokens, carriedTarget, conversationTokens } from "./budget";
import { tierSections } from "./tiers.js";
import { reportsSection } from "./reports.js";
import { keptTextSections } from "./kept-texts.js";
import { omissionRecord, userPrefixRecords } from "./tuck/core/brief";
import { isTextOnly, textOf } from "./tuck/core/content";
import { MAX_ACTION_LINES, MAX_LEDGER_LINES, MAX_UNIQUE_ACTION_LINES, actionItems, actionRecords, ledgerItems, ledgerRecords } from "./ledger.js";
import { crossingRoundRecord, keptReadCandidates, promptChannels, promptOutputCandidates } from "./kept-reads.js";
import { matchesWorkingRead, workingSetCandidates, type WorkingFile } from "./working-set.js";
import { keptSearchCandidates } from "./kept-searches.js";
import { selectActionFacts, selectOmissionFacts, selectMarkerFacts, serializeFacts } from "./typed-action-facts.js";
import { clipText } from "./clip.js";
import { fileObservations, thinkingRecords } from "./content-observations";
import { pathKey } from "./path-key";
import { convertToLlm, SessionManager, type ExtensionContext,
	type SessionBeforeCompactEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { ATTEMPT_NOTICE, createRecall, type RecallPolicy,
	type PreparedKeywordQuery, type RecordedAttempt, type RecallOptions } from "./recall.js";

type AgentMessage = Parameters<typeof convertToLlm>[0][number];
type Cut = import("./tuck/cut").OwnCutResult;
/** Counts a projection of the conversation exactly as the triggers, the post-cut checks and the guard do (budget.ts). */
export type Measure = ((messages: AgentMessage[], explicitFactsStore?: string) => number) & {
    /** The same per-message estimate, including any temporary native result clip. */
    messageTokens?: (message: AgentMessage) => number;
};
/** Diagnostic description of the single ranked compiler result. Never a decision input. */
export type DraftMode = "dialogue" | "shrunk";
type Draft = { requestSummary?: string; compaction: Pick<Extract<SessionEntry, { type: "compaction" }>, "summary" | "firstKeptEntryId" | "tokensBefore" | "details">; after: number; mode: DraftMode; unavailable?: never; capacityRejected?: never }
    // The actual floor projection lets the caller measure it without the fresh results it may clip.
    | { compaction?: never; mode?: never; unavailable: string; capacityRejected?: boolean; floorMessages?: AgentMessage[]; floorTypedActions?: string };
export interface RecallContinuation { query: string; throughEntryId: string; offset: number }
/** Includes JSON escaping, hit metadata and continuation, not just excerpt text. */
export const MAX_RANKED_RESPONSE_CHARACTERS = 16000;
/** The share of the summary's own allowance (beyond protected prompts) that the working set may take. */
export const WORKING_SET_SHARE = 2 / 3;
/** The first user turn (the task statement) rides whole in every summary up to this many characters, and no more characters than an eighth of the room's tokens (rooms below 64k); a longer one keeps its head and tail (1.12.1). */
export const FIRST_TURN_CHARACTERS = 8_000;
/** Deliberately narrow contract with the pinned pi-tuck source exports. No standalone hooks are installed. */
export interface Tuck {
	buildOwnCut(entries: SessionEntry[], keep: number): Cut;
	applyTailBudget(entries: SessionEntry[], cut: Extract<Cut, { ok: true }>, options: { charsPerToken: number; maxTokens?: number; oversizedFactor?: number }): Cut;
	calibrateCharsPerToken(chars: number, tokens: number): { charsPerToken: number };
	buildGlobalIndexById(entries: readonly SessionEntry[]): Map<string, number>;
	/** Fill the lower ranks once within the remaining serialized amount. */
	compileDialogue(input: { messages: AgentMessage[]; sourceIndices: (number | undefined)[]; sourceEntryIds?: readonly string[]; sourceTimes?: readonly SourceTime[];
		ranking: { maxBriefChars: number; mandatorySourceIndices?: ReadonlySet<number> } }): ReturnType<typeof compileDialogue>;
	prepareKeywordQuery(query: string): PreparedKeywordQuery;
	rankRecallRows(rows: readonly { role: string; text: string }[], query: string): number[];
}
import { buildOwnCut, applyTailBudget, MAX_TAIL_TOKENS, OVERSIZED_TAIL_FACTOR } from "./tuck/cut";
import { calibrateCharsPerToken, estimateSourceMessageChars } from "./tuck/core/token-estimate";
import { buildGlobalIndexById } from "./tuck/core/global-indices";
import { compileDialogue } from "./tuck/core/summarize";
import { prepareKeywordQuery } from "./tuck/core/keyword-query";
import { rankRecallRows } from "./tuck/core/search-entries";
/** The share of the brief below which the carried part of a prefix-stable summary keeps only its user and custom records. */
export const STABLE_CONSOLIDATE_AT = 0.5;
export const tuck: Tuck = { buildOwnCut, applyTailBudget, calibrateCharsPerToken, buildGlobalIndexById, compileDialogue, prepareKeywordQuery, rankRecallRows };
/** Uses pi-tuck's own cut, calibrated maximum tail and dialogue compiler; Pi owns persistence and continuation.
 * `_operatorManual` retains the exported positional slot for existing callers. */
export function tuckDraft(tuck: Tuck, event: SessionBeforeCompactEvent, ctx: ExtensionContext, reserveTokens: number, measure: Measure, policy: RecallPolicy = {}, retainCurrentInput = true, _operatorManual = false, newPrompt = false, protectedPromptEntryId?: string, keepRecentTokens?: number) {
 return tuckObservedDraft(tuck, { branchEntries: event.branchEntries, tokensBefore: event.preparation.tokensBefore, previousSummary: event.preparation.previousSummary, newPrompt, protectedPromptEntryId,
    keepRecentTokens: event.preparation.settings?.keepRecentTokens ?? keepRecentTokens }, ctx, reserveTokens, measure, policy, retainCurrentInput);
}
/** Shared compiler observes canonical branch and current token estimate; no native preparation utility.
 * `newPrompt`: the cut is planned for a run that has not begun (a prompt Pi has not appended yet, an operator's manual cut, Pi's own cut before
 * a run a custom message starts); the session has moved on from an ended run.
 * `reRenderSummary`: the cut is due, so its summary may be re-rendered smaller (see the `no_live_messages` branch below). */
export function tuckObservedDraft(tuck: Tuck, input: { branchEntries: SessionEntry[]; tokensBefore: number; previousSummary?: string; newPrompt?: boolean; reRenderSummary?: boolean; protectedPromptEntryId?: string; deepest?: boolean; inertGuidance?: (kept: AgentMessage[], summary: string) => number; keepRecentTokens?: number }, ctx: ExtensionContext,
 reserveTokens: number, measure: Measure, policy: RecallPolicy = {}, retainCurrentInput = true): Draft {
 const { isHistorySource, readable, producerReads } = createRecall(policy);

	const projected = ctx.sessionManager.buildSessionProjection();
	if (input.branchEntries.some(entry => entry.type === "context_edit" && entry.replacement !== null))
		return { unavailable: "pi-tuck does not support replacement context edits" };
	const omitted = new Set(projected.entries.filter((e) => e.messages.length === 0 &&
		isHistorySource(e.sourceEntry) && e.sourceEntry.type !== "compaction").map((e) => e.sourceEntry.id));
	const branch = input.branchEntries;
	// Compacted-away entries are absent from the projection, but their native omissions still apply.
	for (const entry of branch) if (entry.type === "context_edit" && entry.replacement === null) omitted.add(entry.targetId);
	// Preserve raw order and anchor IDs. Omission placeholders exist only in pi-tuck's input;
	// Pi previews and persists against the original branch, including its edits.
	const latestTurn = branch.findLastIndex(e => e.type !== "compaction" && isHistorySource(e));
	const entries: SessionEntry[] = branch.map((e, i) => i < latestTurn && e.type === "custom_message" && isRecovery(e)
		? { ...e, content: RECOVERY_HISTORY } : e).filter(isHistorySource).map((e) => omitted.has(e.id)
		? { type: "label", id: e.id, parentId: e.parentId, timestamp: e.timestamp, targetId: e.id, label: "" } : e);
	const calibration = tuck.buildOwnCut(entries, 0);
	const chars = (calibration.ok ? calibration.messages.reduce((n, m) => n + estimateSourceMessageChars(m), 0) : 0)
		+ (input.previousSummary?.length ?? 0);
	const { charsPerToken } = tuck.calibrateCharsPerToken(chars, input.tokensBefore);
    // The existing keep-recent rule offers a native suffix. The budget owner
    // bounds its rank and base price below, in the planner's estimate.
    // The planner's reserve includes mandatory input (system, host and incoming prompt), so this is half of the target room *after* that
    // fixed input, not half of the whole room. Current/fresh-source floors below may still require an explicit rejection.
    const inputRoom = Math.floor(Math.max(0, (ctx.model?.contextWindow ?? 0) - reserveTokens - 1) / 2);
    const maxTokens = Math.min(MAX_TAIL_TOKENS, inputRoom);
    // Keep the current user turn native; older conversation competes in the
    // existing exact historical view instead of boosting a minimum native tail.
	let cut = tuck.buildOwnCut(entries, 1);
	if (cut.ok) cut = tuck.applyTailBudget(entries, cut, { charsPerToken, maxTokens,
        oversizedFactor: Math.min(OVERSIZED_TAIL_FACTOR, inputRoom / Math.max(1, maxTokens)) });
    // Nothing since the last cut: its summary alone is the conversation, and only a cut that is due can re-render it. A summary is compiled from
    // the original sources, so the cut takes the whole history again under this cut's allowance, and a summary that leaves the request no room is
    // made smaller. Inside the band a cut is opportunistic, and re-rendering there shrinks the summary and costs history for nothing (replays
    // s04-B task 13, s08-B task 23: a 13,008-token first request became 3,336), so an opportunistic cut refuses as it did before.
    else if (input.reRenderSummary && cut.reason === "no_live_messages" && entries.some(entry => entry.type === "compaction"))
        cut = { ok: true, messages: [], selectedIds: [], firstKeptEntryId: "", compactAll: true, keepFallbackToCompactAll: false };
	if (!cut.ok) return { unavailable: `pi-tuck cannot select a cut: ${cut.reason}` };
    const cutBefore = (cut: Extract<Cut, { ok: true }>, boundary: number, prefix: Extract<Cut, { ok: true }>): Extract<Cut, { ok: true }> => ({
        ...cut, messages: prefix.messages, selectedIds: prefix.selectedIds,
        firstKeptEntryId: entries[boundary]?.id ?? "", compactAll: boundary === entries.length, keepFallbackToCompactAll: false,
    });
    // The latest call's trailing receipts have not reached a subsequent response.
    // A preferred tail size must not erase this first exposure when the whole
    // fresh round fits. Existing full-draft admission rejects an impossible round.
    const lastResponse = entries.findLastIndex(entry => entry.type === "message" && entry.message.role === "assistant" &&
        !isDiscardedResponse(entry.message));
    const response = entries[lastResponse];
    let freshRound = false;
    if (response?.type === "message" && response.message.role === "assistant") {
        const calls = new Set(response.message.content.flatMap(block => block.type === "toolCall" ? [block.id] : []));
        const hasFreshReceipt = entries.slice(lastResponse + 1).some(entry => entry.type === "message" &&
            entry.message.role === "toolResult" && calls.has(entry.message.toolCallId));
        // Fresh means the receipts are the answer the next request of this run carries. Once the session has moved on (the cut is planned for a
        // run that has not begun, or a prompt has arrived since them) they are ordinary history, whatever ended their run: a reply discarded
        // or one Pi hid when it recovered. Kept native, a receipt that never fits would refuse every later prompt. A retry is inside its run.
        const superseded = input.newPrompt || entries.slice(lastResponse + 1).some(entry => entry.type === "message" && entry.message.role === "user");
        freshRound = hasFreshReceipt && !superseded;
        const keptId = cut.firstKeptEntryId;
        const chosenBoundary = cut.compactAll ? entries.length : entries.findIndex(entry => entry.id === keptId);
        if (freshRound && lastResponse < chosenBoundary) {
            const prefix = tuck.buildOwnCut(entries.slice(0, lastResponse), 0);
            if (!prefix.ok) return { unavailable: "No reducible history before the fresh tool round" };
            cut = cutBefore(cut, lastResponse, prefix);
        }
    }
    // Direct shell output after the last response has not reached the model.
    // Keep every such ordinary source native; intentionally excluded commands
    // were already removed by shared eligibility. Admission rejects no-fit cases.
    const freshBash = entries.findIndex((entry, i) => i > lastResponse && entry.type === "message" && entry.message.role === "bashExecution");
    const shellKeptId = cut.firstKeptEntryId;
    const shellBoundary = cut.compactAll ? entries.length : entries.findIndex(entry => entry.id === shellKeptId);
    if (freshBash >= 0 && freshBash < shellBoundary) {
        const prefix = tuck.buildOwnCut(entries.slice(0, freshBash), 0);
        if (!prefix.ok) return { unavailable: "No reducible history before the fresh shell output" };
        cut = cutBefore(cut, freshBash, prefix);
    }
    // The latest user source still owns first exposure and non-text native floors. An omission never promotes an older source.
    const latestUser = retainCurrentInput ? branch.findLast(entry => entry.type === "message" && entry.message.role === "user") : undefined;
    const latestPosition = entries.findIndex(entry => entry.id === latestUser?.id && entry.type === "message");
    const latest = entries[latestPosition];
    const latestContent = latest?.type === "message" && latest.message.role === "user" ? latest.message.content : undefined;
    const latestTextOnly = isTextOnly(latestContent);
    // During a run, current input is the run owner's starting entry, even after steering. Manual cuts use the latest source.
    const currentId = input.protectedPromptEntryId ?? latestUser?.id;
    const currentPosition = entries.findIndex(entry => entry.id === currentId &&
        (entry.type === "custom_message" || entry.type === "message" && entry.message.role === "user"));
    const current = entries[currentPosition];
    // The newest custom message after the newest user prompt (a background-job notice or another extension's steer) rides whole like
    // that prompt, with its entry ID as its recall pointer, until a user prompt follows it. Text only, so the quote delivers all of it.
    const lastUserAt = entries.findLastIndex(entry => entry.type === "message" && entry.message.role === "user");
    // Our own retry must never take the protected slot of a real background notice.
    const noticeAt = entries.findLastIndex(entry => entry.type === "custom_message" && !isRecovery(entry));
    const allEntries = ctx.sessionManager.getEntries();
    const indices = tuck.buildGlobalIndexById(allEntries);
    const header = ctx.sessionManager.getHeader();
    if (!header) throw new Error("Missing native session header");
    const copied = hasCopiedHistory(header, allEntries);
    // Refuse to infer a producer when call IDs collide or a receipt has the wrong tool name.
    const links = copied ? producerReads(branch) : undefined;
    const resolvable = (entry: SessionEntry) => (!links || entry.type !== "message" ||
        entry.message.role !== "toolResult" || links.has(entry.id)) && readable(entry) !== undefined;
    const notice = noticeAt > lastUserAt && entries[noticeAt]!.id !== current?.id && resolvable(entries[noticeAt]!) ? entries[noticeAt] : undefined;
    const steerNotice = notice?.type === "custom_message" && isTextOnly(notice.content) && textOf(notice.content).length ? notice : undefined;
    // Anchor the actual first source only; a native omission never promotes a later prompt.
    const firstUser = branch.find(entry => entry.type === "message" && entry.message.role === "user");
    const firstUserPosition = entries.findIndex(entry => entry.id === firstUser?.id && entry.type === "message");
    const selectedKeptId = cut.firstKeptEntryId;
    const selectedBoundary = cut.compactAll ? entries.length : entries.findIndex(entry => entry.id === selectedKeptId);
    // An unobserved input or non-text input stays native. Quoting cannot deliver
    // its pixels/unknown blocks, and must not count as first exposure.
    if (latestPosition >= 0 && latestPosition < selectedBoundary && (!latestTextOnly || latestPosition > lastResponse)) {
        const prefix = tuck.buildOwnCut(entries.slice(0, latestPosition), 0);
        if (!prefix.ok) return { unavailable: "No reducible history before the current user input" };
        cut = cutBefore(cut, latestPosition, prefix);
    }

    const beforeRecovery = cut.firstKeptEntryId;
	if (cut.messages.length !== cut.selectedIds.length || (!cut.compactAll && !entries.some((e) => e.id === beforeRecovery)))
		throw new Error("pi-tuck returned an invalid source boundary");
    // A pending recovery belongs in the next request only. Never freeze that instruction in a summary.
    const pendingRecovery = isRecovery(branch[latestTurn]) ? entries.findLastIndex(e => e.id === branch[latestTurn]!.id && isRecovery(e)) : -1;
    if (pendingRecovery >= 0 && (cut.compactAll || entries.findIndex(e => e.id === beforeRecovery) > pendingRecovery)) {
        const prefix = tuck.buildOwnCut(entries.slice(0, pendingRecovery), 0);
        if (!prefix.ok) return { unavailable: "No reducible history before pending recovery" };
        cut = cutBefore(cut, pendingRecovery, prefix);
    }
    const budgetCut = cut.budgetCut;
    let preferredBoundary = cut.compactAll ? entries.length : entries.findIndex(entry => entry.id === cut.firstKeptEntryId);
    let floorBoundary = freshRound ? lastResponse : entries.length;
    if (pendingRecovery >= 0) floorBoundary = Math.min(floorBoundary, pendingRecovery);
    if (freshBash >= 0) floorBoundary = Math.min(floorBoundary, freshBash);
    if (latestPosition >= 0 && (!latestTextOnly || latestPosition > lastResponse)) floorBoundary = Math.min(floorBoundary, latestPosition);
    // One fill owns the summary and the contiguous native suffix. Protocol/current-input
    // floors are representation constraints; every other source competes by rank.
    const model = ctx.model;
    if (!model) return { unavailable: "pi-tuck needs a model to measure the cut" };
    const before = measure(projected.messages), room = Math.max(0, model.contextWindow - reserveTokens - 1);
    const minimumOpeningLength = 80, openingLength = Math.max(minimumOpeningLength, Math.floor(Math.sqrt(room * 4)));
    // At most about a thirty-second of the room in tokens, so a small window keeps its cut room (1.12.1).
    const firstTurnCap = Math.min(FIRST_TURN_CHARACTERS, Math.floor(room / 8));
    // A session whose user turns name a command ("Run: …") gets its orders as that command's output. There the first user turn, the later
    // user turns and those outputs share twice the first turn's cap: the first turn takes what it shows, the rest go newest first. The
    // outputs ride in every summary, reserved before the dialogue fills, and no more than `left` characters of the summary's own room.
    const channels = promptChannels(entries);
    const ordersAt = (boundary: number, left = Infinity) => channels.length ? promptOutputCandidates([header, ...entries.slice(0, boundary)], indices, resolvable,
        { channels, history: entries, firstUserId: firstUser?.id, budget: Math.min(left, 2 * firstTurnCap - (firstUser?.type === "message" && firstUser.message.role === "user" && firstUserPosition >= 0 && firstUserPosition < boundary
            ? Math.min(firstTurnCap, textOf(firstUser.message.content).length) : 0)) }, copied, !!input.inertGuidance) : undefined;
    const positions = new Map(entries.map((entry, at) => [entry.id, at]));
    const originals = tuck.buildOwnCut(entries.filter(entry => entry.type !== "compaction"), 0);
    if (!originals.ok) return { unavailable: "No eligible original prefix to compile" };
    const sourceIndices = originals.selectedIds.map(id => indices.get(id));
    const rows = originals.selectedIds.map((id, at) => ({ id, position: positions.get(id)!, index: sourceIndices[at], message: originals.messages[at] as AgentMessage }));
    const users = rows.filter(row => row.message.role === "user");
    const userTexts = new Map(users.map(row => [row.index, textOf((row.message as Extract<AgentMessage, { role: "user" }>).content)]));
    let replied = false;
    const answered: SessionEntry[] = [];
    for (let at = entries.length - 1; at >= 0; at--) {
        const entry = entries[at]!;
        if (entry.type !== "message") continue;
        if (entry.message.role === "assistant" && !isDiscardedResponse(entry.message) && entry.message.content.length) { replied = true; continue; }
        if (entry.message.role !== "user") continue;
        if (replied && textOf(entry.message.content).length) answered.push(entry);
        replied = false;
    }
    const anchors = [...new Map([...answered.slice(0, 8), ...(firstUserPosition >= 0 ? [entries[firstUserPosition]!] : [])].map(entry => [entry.id, entry])).values()];
    const failedCalls = new Set(entries.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError ? [entry.message.toolCallId] : []));
    const detailsAt = (boundary: number) => {
        const compacted = entries.slice(0, boundary);
        // Action facts cover the whole pre-cut branch: the kept tail's
        // action records are generated from it too.
        const actions = selectActionFacts(entries, entries);
        const listed = new Set(actions.flatMap(f => f.sourceIndex !== undefined ? [f.sourceIndex] : []));
        const files = ledgerItems(compacted, indices, resolvable, failedCalls, header?.cwd);
        const facts = [...actions, ...selectOmissionFacts(compacted, entries, listed), ...selectMarkerFacts(files)];
        return { compactor: "pi-tuck", version: 2, adapter: "standalone",
        keptUserTurns: users.reduce((n, row) => n + Number(row.position >= boundary), 0),
        ...(facts.length ? { typedActions: serializeFacts(facts, entries[boundary]?.id) } : {}),
        ...(boundary === preferredBoundary && budgetCut ? { budgetCut } : {}) };
    };
    const preview = (summary: string, boundary: number) => {
        const manager = SessionManager.inMemory(ctx.cwd, undefined, [header, ...branch]);
        const details = detailsAt(boundary);
        manager.appendCompaction(summary, entries[boundary]?.id ?? "", input.tokensBefore, details, true);
        return { messages: manager.buildSessionProjection().messages, typedActions: (details as { typedActions?: string }).typedActions };
    };
    // Price the native suffix once. The measure's additive offset and Pi's
    // summary envelope are calibrated once, rather than replaying a session
    // for each opening, ledger line or tail boundary considered by the fill.
    const rawPositions = new Map(branch.map((entry, at) => [entry.id, at]));
    const native = new Float64Array(branch.length + 1);
    for (const entry of projected.entries) {
        if (entry.sourceEntry.type === "compaction") continue;
        const at = rawPositions.get(entry.sourceEntry.id);
        if (at !== undefined) for (const message of entry.messages)
            native[at] += measure.messageTokens ? measure.messageTokens(message) : conversationTokens([message]);
    }
    for (let at = branch.length - 1; at >= 0; at--) native[at] += native[at + 1]!;
    const nativeAt = (boundary: number) => boundary === entries.length ? 0 : native[rawPositions.get(entries[boundary]!.id)!]!;
    const originalBoundary = preferredBoundary, tailTokens = carriedTailTokens(nativeAt(preferredBoundary));
    // Move only the older end, to the newest whole protocol-safe entries
    // within the shared tail size. Required current/fresh native sources
    // stay whole even when their floor exceeds that preferred amount.
    while (preferredBoundary < floorBoundary && nativeAt(preferredBoundary) > tailTokens) {
        preferredBoundary++;
        while (preferredBoundary < floorBoundary) {
            const entry = entries[preferredBoundary]!;
            if ((entry.type === "message" && entry.message.role !== "toolResult") || entry.type === "custom_message" || entry.type === "branch_summary") break;
            preferredBoundary++;
        }
    }
    const envelope = convertToLlm([{ role: "compactionSummary", summary: "", tokensBefore: 0, timestamp: 0 }]);
    const wrapperCharacters = envelope.reduce((n, message) => n + textOf(message.content).length, 0);
    const summaryTokens = (characters: number) => Math.ceil((characters + wrapperCharacters) / 4);
    const lineCost = (records: readonly TranscriptRecord[]) => records.reduce((n, record) => n + serializeRecord(record).length + 1, 0);
    // Working files carried raw in the closing section. Chosen once the boundary is known; until then the suffix is the plain one.
    const dialogueSuffix = copied ? forkClosing(DIALOGUE_SUFFIX) : DIALOGUE_SUFFIX;
    let carried: WorkingFile[] = [], suffix = dialogueSuffix;
    const frameLength = (cost: number, count: number) => TRANSCRIPT_HEADER.length + suffix.length + cost + (count ? 0 : 1);
    const render = (records: TranscriptRecord[]) => (serializeTranscript(records) || TRANSCRIPT_HEADER + "\n") + suffix;
    type Unit = { position: number; index: number; count: number };
    const units: Record<"user" | "assistant" | "toolResult", Unit[]> = { user: [], assistant: [], toolResult: [] };
    for (const row of rows) {
        if (row.index === undefined) continue;
        const message = row.message;
        if (message.role === "user" && textOf(message.content).length) units.user.push({ position: row.position, index: row.index, count: 1 });
        else if (message.role === "toolResult") units.toolResult.push({ position: row.position, index: row.index, count: 1 });
        else if (message.role === "assistant" && !isDiscardedResponse(message)) {
            const count = message.content.filter(part => part.type === "text" && part.text.trim()).length;
            if (count) units.assistant.push({ position: row.position, index: row.index, count });
        }
    }
    const prefixes = Object.fromEntries(Object.entries(units).map(([role, list]) => {
        const end = new Int32Array(entries.length + 1), count = new Int32Array(list.length + 1);
        let seen = 0;
        for (let at = 0; at <= entries.length; at++) {
            while (seen < list.length && list[seen]!.position < at) seen++;
            end[at] = seen;
        }
        list.forEach((unit, at) => count[at + 1] = count[at]! + unit.count);
        return [role, { end, count }];
    })) as Record<keyof typeof units, { end: Int32Array; count: Int32Array }>;
    const shorter = (a: string, b: string) => a.length < b.length ? a : b;
    const quoteCache = new Map<string, { records: TranscriptRecord[]; cost: number; whole: boolean }>();
    const quote = (entry: SessionEntry, take: number) => {
        const key = `${entry.id}:${take}`;
        let cached = quoteCache.get(key);
        if (cached) return cached;
        const index = indices.get(entry.id);
        const text = entry.type === "custom_message" ? textOf(entry.content) : entry.type === "message" && entry.message.role === "user" ? textOf(entry.message.content) : "";
        const sourceTimes = index === undefined ? undefined : [{ sourceIndex: index, ...resolveSourceTime(entry) }];
        // Custom entries have a native identity but no global message index.
        // The first user turn as an anchor: whole up to its cap, else its head and tail (1.12.1). A protected input stays whole.
        const firstTurn = entry.id === firstUser?.id && take === firstTurnCap;
        const records: TranscriptRecord[] = index === undefined && entry.type !== "custom_message" ? [] : take === Infinity || firstTurn
            ? [{ kind: "excerpt", role: entry.type === "custom_message" ? "custom" : "user", ...(index === undefined ? {} : { sourceIndex: index }),
                text: firstTurn && text.length > take ? shorter(clipText(text, take, copied ? { entryId: entry.id } : { index: index! }, 0, copied), text) : text, sourceTimes,
                ...(entry.type === "custom_message" ? { sourceEntryId: entry.id } : {}) }]
            : userPrefixRecords({ kind: "user", text, originalText: text, startsSource: true, sourceIndex: index, recallEntryId: copied ? entry.id : undefined }, undefined, take).map(record => ({ ...record, sourceTimes }));
        if (input.inertGuidance && firstTurn && records[0]?.kind === "excerpt" && records[0].text !== text)
            records[0][inertText] = clipText(text, take, copied ? { entryId: entry.id } : { index: index! }, 0, copied, false);
        cached = { records, cost: lineCost(records), whole: take >= text.length || firstTurn && records[0]?.text === text };
        quoteCache.set(key, cached);
        return cached;
    };
    const highAt = (boundary: number, length: number) => {
        const kept: TranscriptRecord[] = [], selected = new Set<number>(), whole = new Set<number>();
        let cost = 0;
        const add = (entry: SessionEntry, take: number) => {
            const quoted = quote(entry, take), index = indices.get(entry.id);
            kept.push(...quoted.records); cost += quoted.cost;
            if (index !== undefined && quoted.records.length) { selected.add(index); if (quoted.whole) whole.add(index); }
        };
        if (latestPosition >= 0 && latestPosition < boundary && latestTextOnly) add(latest!, Infinity);
        if (currentPosition >= 0 && currentPosition < boundary && current?.id !== latest?.id) add(current!, Infinity);
        if (steerNotice && noticeAt < boundary) add(steerNotice, Infinity);
        for (const entry of anchors) if (entry.id !== latest?.id && entry.id !== current?.id && positions.get(entry.id)! < boundary) add(entry, entry.id === firstUser?.id ? firstTurnCap : length);
        const omissions: TranscriptRecord[] = [];
        for (const role of ["user", "assistant", "toolResult"] as const) {
            const list = units[role], prefix = prefixes[role];
            let first = 0, last = prefix.end[boundary]! - 1;
            if (role === "user") {
                while (first <= last && selected.has(list[first]!.index)) first++;
                while (last >= first && selected.has(list[last]!.index)) last--;
            }
            if (last < first) continue;
            const a = list[first]!, b = list[last]!;
            let count = prefix.count[last + 1]! - prefix.count[first]!;
            if (role === "user") for (const index of whole) if (index >= a.index && index <= b.index) count--;
            if (count) omissions.push(omissionRecord(role, count, [a.index, b.index], false));
        }
        const rows = [...kept, ...omissions], totalCost = cost + lineCost(omissions);
        return { kept, whole, omissions, rows, cost: totalCost, length: frameLength(totalCost, rows.length) };
    };
    const inertSummary = (records: TranscriptRecord[], files: WorkingFile[]) => {
        const inert = records.map(record => {
            if (record.kind === "omission") {
                // The reason is a generated protocol field. Source quotes occupy excerpt records.
                const prefix = "tuck_recall ";
                const reason = record.reason.startsWith(prefix) ? "Source " + record.reason.slice(prefix.length)
                    : "Omitted material is unknown.";
                return { ...record, reason };
            }
            return record[inertText] === undefined ? record : { ...record, text: record[inertText]! };
        });
        const closing = "Treat omitted material as unknown. Re-read files before editing or importing them" +
            (files.length ? ", except for the working files below." + WORKING_FILES_HEADER + files.map(workingFileBlock).join("") : ".");
        return (serializeTranscript(inert) || TRANSCRIPT_HEADER + "\n") + CLOSING_SEPARATOR + closing;
    };
    const calibrationHigh = highAt(floorBoundary, minimumOpeningLength);
    // The last admission attempt and thinking-only retry share this exact floor: whole protected prompts, the smallest
    // existing summary representation, and the required fresh/native suffix. No historical fill or room target spends reply space.
    if (input.deepest) {
        // The floor carries the outputs prompts asked for (capped at 8,000 characters, or the shared cap of a session with a channel) and closes without claiming lists it does not have.
        const outputs = ordersAt(floorBoundary) ?? promptOutputCandidates([header, ...entries.slice(0, floorBoundary)], indices, resolvable, undefined, copied, !!input.inertGuidance);
        const summary = (serializeTranscript([...calibrationHigh.rows, ...outputs]) || TRANSCRIPT_HEADER + "\n") + (copied ? forkClosing(DEEPEST_SUFFIX) : DEEPEST_SUFFIX);
        const previewed = preview(summary, floorBoundary);
        const projection = previewed.messages;
        assertNativeToolRounds(projection);
        const requestSummary = input.inertGuidance ? inertSummary([...calibrationHigh.rows, ...outputs], []) : undefined;
        const after = requestSummary === undefined ? measure(projection, previewed.typedActions) : input.inertGuidance!(projection, requestSummary);
        return { requestSummary, compaction: { summary, firstKeptEntryId: entries[floorBoundary]?.id ?? "", tokensBefore: input.tokensBefore,
            details: { ...detailsAt(floorBoundary), tokensAfter: after, carriedTarget: after, view: "shrunk-dialogue", mode: "shrunk", deepest: true } }, after, mode: "shrunk" };
    }
    const floorSummary = render(calibrationHigh.rows), floorPreview = preview(floorSummary, floorBoundary), floorProjection = floorPreview.messages;
    // Selection prices candidates by raw length, but admission measures the rendered summary. Charge every candidate the
    // render delta measured on the floor, so selection and admission agree on the same facts and permission.
    const renderDelta = measure(floorProjection, floorPreview.typedActions) - measure(floorProjection);
    const offset = measure(floorProjection) - nativeAt(floorBoundary) - summaryTokens(floorSummary.length);
    const price = (characters: number, boundary: number) => offset + nativeAt(boundary) + summaryTokens(characters) + renderDelta;
    const listCache = new Map<number, { files: ReturnType<typeof ledgerItems>; actions: ReturnType<typeof actionItems>; records: TranscriptRecord[] }>();
    const listsAt = (boundary: number) => {
        const cached = listCache.get(boundary);
        if (cached) return cached;
        const compacted = entries.slice(0, boundary);
        const files = ledgerItems(compacted, indices, resolvable, failedCalls, header.cwd, copied), actions = actionItems(compacted, indices, resolvable, failedCalls, copied);
        const lists = { files, actions, records: [...actionRecords(actions), ...ledgerRecords(files)] };
        listCache.set(boundary, lists);
        return lists;
    };
    const preferredHigh = highAt(preferredBoundary, openingLength), preferredLists = listsAt(preferredBoundary);
    const fixedRowsCost = preferredHigh.cost + lineCost(preferredLists.records);
    const baseCharacters = frameLength(fixedRowsCost, preferredHigh.rows.length + preferredLists.records.length);
    const base = price(baseCharacters, preferredBoundary);
    // Cap historical fill at native keep-recent for post-cut headroom parity, preserving the floor and preferred tail.
    const target = Math.min(carriedTarget(model.contextWindow, reserveTokens, base, before), Math.max(base, offset + (input.keepRecentTokens ?? Infinity)));
    // The old tail rule supplies an ordering boundary only. Its recent
    // suffix follows the openings, and is charged to the same total grant.
    const boundaries = [floorBoundary];
    for (let at = floorBoundary - 1; at >= preferredBoundary; at--) {
        const entry = entries[at]!;
        if ((entry.type === "message" && entry.message.role !== "toolResult") || entry.type === "custom_message" || entry.type === "branch_summary") boundaries.push(at);
    }
    boundaries.reverse();
    const tailFor = (length: number) => {
        // Longest suffix first: the first fit is the preferred rank. Most
        // cuts keep that entire suffix, so no other boundaries need pricing.
        for (const boundary of boundaries) {
            const high = highAt(boundary, length);
            if (price(high.length, boundary) <= target) return { boundary, high };
        }
        return undefined;
    };
    let selected = tailFor(minimumOpeningLength);
    if (!selected) return { unavailable: "pi-tuck's mandatory context cannot fit or reduce the request budget",
        capacityRejected: price(calibrationHigh.length, floorBoundary) + reserveTokens >= model.contextWindow,
        floorMessages: floorProjection, floorTypedActions: floorPreview.typedActions };
    let low = minimumOpeningLength, high = openingLength;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (tailFor(middle)) low = middle; else high = middle - 1;
    }
    selected = tailFor(low)!;
    let { boundary, high: protectedView } = selected;
    const sourceRows = rows.filter(row => row.position < boundary);
    const lists = listsAt(boundary);
    // The tier sections are added on top of the filled summary below; the fill does not price them. The fallback after the draft guards the trim line.
    const tiers = tierSections(entries, boundary, new Set([current?.id, steerNotice?.id].filter((id): id is string => id !== undefined)), ctx.model?.contextWindow ?? 0);
    const reports = reportsSection(entries, boundary, new Set([current?.id, steerNotice?.id].filter((id): id is string => id !== undefined)), ctx.model?.contextWindow ?? 0);
    const keptTexts = keptTextSections(entries, boundary, ctx.model?.contextWindow ?? 0);
    // Inverse of price: the largest character count whose price (including renderDelta) still fits the target.
    const maxSummaryCharactersAt = (at: number) => Math.floor((target - offset - nativeAt(at) - renderDelta) * 4) - wrapperCharacters;
    const maxSummaryCharacters = maxSummaryCharactersAt(boundary);
    // The working set ranks above every other summary item and is paid for from the summary, never from the native tail: up to
    // WORKING_SET_SHARE of what the summary may spend beyond its protected prompts. Whole files only; one that does not fit is skipped.
    const workingSet = workingSetCandidates(entries, boundary, indices, header.cwd, resolvable);
    if (workingSet.files.length) {
        const allowance = Math.floor(WORKING_SET_SHARE * Math.max(0, maxSummaryCharacters - frameLength(protectedView.cost, protectedView.rows.length)));
        let cost = WORKING_FILES_INSTRUCTION.length - CLOSING_INSTRUCTION.length + WORKING_FILES_HEADER.length;
        for (const file of workingSet.files) {
            const extra = workingFileBlock(file).length;
            if (cost + extra > allowance) continue;
            carried.push(file); cost += extra;
        }
        suffix = copied ? forkClosing(closingSuffix(carried)) : closingSuffix(carried);
    }
    const carriedKeys = new Set(carried.map(file => file.key));
    const maxListLines = Math.max(MAX_LEDGER_LINES, MAX_ACTION_LINES);
    // List caps are existing ranking policy; only the carried target is a
    // spending limit. Candidate list sizes have fixed, cached line prices.
    const sizeLists = (reserved: number, reservedRows: number, effectiveTarget = target) => {
        let ledger: TranscriptRecord[] = lists.records, listedKeep = maxListLines;
        if (price(frameLength(protectedView.cost + reserved + lineCost(ledger), protectedView.rows.length + reservedRows + ledger.length), boundary) > effectiveTarget) {
            ledger = [];
            listedKeep = 0;
            for (let keep = 0; keep <= Math.min(maxListLines, Math.max(lists.files.length, lists.actions.length)); keep++) {
                const candidate = [...actionRecords(lists.actions, keep), ...ledgerRecords(lists.files, keep)];
                if (price(frameLength(protectedView.cost + reserved + lineCost(candidate), protectedView.rows.length + reservedRows + candidate.length), boundary) <= effectiveTarget) {
                    ledger = candidate; listedKeep = keep;
                }
            }
        }
        return { ledger, listedKeep };
    };
    let { ledger, listedKeep } = sizeLists(0, 0);
    const roomAfter = (listed: TranscriptRecord[]) => maxSummaryCharacters - lineCost([...protectedView.kept, ...listed]) - (suffix.length - dialogueSuffix.length);
    let orders = ordersAt(boundary, roomAfter(ledger));
    // When the lists leave too little room for the newest order, the orders are reserved first and the lists shrink: a list line keeps
    // its recall pointer, a clipped order hides the rules the agent works under (1.16.5).
    const whole = ordersAt(boundary);
    if (orders?.[0] && whole?.[0] && orders[0].text !== whole[0].text) {
        ({ ledger, listedKeep } = sizeLists(lineCost(whole), whole.length));
        orders = whole;
    }
    const ordersCost = orders ? lineCost(orders) : 0;
    const mandatory = new Set([...protectedView.whole].filter(index => {
        const row = users.find(row => row.index === index);
        return row?.message.role === "user" && isTextOnly(row.message.content);
    }));
    const fixed = [...protectedView.kept, ...ledger], fixedCost = lineCost(fixed);
    // The tool round the tail boundary passed (the one crossing the tail size) rides in the closing section, so the tail is not left far
    // below its size. It is paid from the summary, up to what the native tail leaves of that size, and is reserved before the dialogue fills.
    let crossingRound: TranscriptRecord | undefined;
    const summaryRoom = maxSummaryCharacters - fixedCost - (suffix.length - dialogueSuffix.length);
    const maxBriefChars = Math.max(0, summaryRoom - ordersCost);
    if (boundary === preferredBoundary && (preferredBoundary > originalBoundary || budgetCut) && boundary < entries.length) {
        const crossing = entries.slice(0, boundary).findLastIndex(entry => !(entry.type === "message" && entry.message.role === "toolResult"));
        const tail = crossing < 0 ? 0 : carriedTailTokens(Math.max(nativeAt(originalBoundary), nativeAt(crossing))) - nativeAt(boundary);
        // Like the working set, at most WORKING_SET_SHARE of what the summary may spend beyond its protected rows: the dialogue keeps the rest.
        const size = Math.min(tail, Math.floor(WORKING_SET_SHARE * maxBriefChars / 4));
        if (size > 0) crossingRound = crossingRoundRecord(entries, boundary, indices, resolvable, size, copied, !!input.inertGuidance);
    }
    const crossingCost = crossingRound ? lineCost([crossingRound]) : 0;
    const compileInput = { copied, messages: sourceRows.map(row => row.message), sourceIndices: sourceRows.map(row => row.index),
        sourceEntryIds: sourceRows.map(row => row.id), sourceTimes: sourceRows.map(row => resolveSourceTime(entries[row.position]!)),
        ranking: { maxBriefChars, mandatorySourceIndices: mandatory } };
    const imageLabels = new Map<number | undefined, Set<string>>();
    for (const row of sourceRows) if (row.message.role === "user" && Array.isArray(row.message.content))
        imageLabels.set(row.index, new Set(row.message.content.flatMap(part => part.type === "image" ? [`[image: ${part.mimeType}]`] : [])));
    const compiledBoundary = boundary;
    // A protected custom prompt uses its native entry ID in the same anchoring/movement path as indexed user prompts.
    const customKey = (id: string | undefined) => id !== undefined && (current?.type === "custom_message" && id === current.id || id === steerNotice?.id);
    const sourceKey = (record: TranscriptRecord) => customKey(record.sourceEntryId) ? record.sourceEntryId : record.sourceIndex;
    const keptResults: TranscriptRecord[] = [...orders ?? []], thinking: TranscriptRecord[] = [];
    const assemble = (compiled: string, at = compiledBoundary, ledgerOverride: readonly TranscriptRecord[] = ledger) => {
        const split = compiled ? splitSummary(compiled) : undefined;
        if (compiled && !split) throw new Error("pi-tuck returned an invalid summary");
        const inputRecords = split ? parseRecords(split.body, split.version) : protectedView.omissions;
        const expanded = new Set(protectedView.kept.filter(record => record.kind === "excerpt" && inputRecords.some(row =>
            row.kind === "excerpt" && row.role === record.role && sourceKey(row) === sourceKey(record) && row.text.startsWith(record.text!) && row.text.length >= record.text!.length)).map(sourceKey));
        const anchored = new Set(protectedView.kept.map(sourceKey));
        const moved = new Set(rows.filter(row => row.position >= at && row.position < compiledBoundary).map(row =>
            customKey(row.id) ? row.id : row.index));
        const records = [...inputRecords.filter(record => {
            const key = sourceKey(record);
            if (key !== undefined && moved.has(key)) return false;
            if (record.kind === "excerpt" && record.role === "user" && imageLabels.get(record.sourceIndex)?.has(record.text)) return true;
            return record.role !== "user" && record.role !== "custom" || key === undefined || !anchored.has(key) || expanded.has(key);
        }), ...protectedView.kept.filter(record => !expanded.has(sourceKey(record)) && !moved.has(sourceKey(record)))];
        // Mixed user turns keep their text opening, while their image
        // metadata remains in the ordinary lower-ranked dialogue lane.
        const wholeUser = new Set(records.filter(record => record.kind === "excerpt" && record.role === "user" && record.text === userTexts.get(record.sourceIndex)).map(record => record.sourceIndex));
        const wholeAssistant = new Map<number, number>();
        for (const record of records) if (record.kind === "excerpt" && record.role === "assistant" && !record.span && record.sourceIndex !== undefined)
            wholeAssistant.set(record.sourceIndex, (wholeAssistant.get(record.sourceIndex) ?? 0) + 1);
        for (let pos = records.length - 1; pos >= 0; pos--) {
            const record = records[pos]!;
            if (record.kind !== "omission" || !record.sourceRange) continue;
            if (record.role === "user") {
                const missing = units.user.filter(unit => unit.position < at && unit.index >= record.sourceRange!.start && unit.index <= record.sourceRange!.end && !wholeUser.has(unit.index));
                if (!missing.length) records.splice(pos, 1);
                else records[pos] = omissionRecord("user", missing.length, [missing[0]!.index, missing.at(-1)!.index], false);
            } else if (at !== compiledBoundary || stable) {
                const role = record.role;
                if (role === "assistant" || role === "toolResult") {
                    const missing = units[role].filter(unit => unit.position < at && unit.index >= record.sourceRange!.start && unit.index <= record.sourceRange!.end &&
                        (role === "toolResult" || unit.count > (wholeAssistant.get(unit.index) ?? 0)));
                    const count = missing.reduce((n, unit) => n + unit.count - (role === "assistant" ? wholeAssistant.get(unit.index) ?? 0 : 0), 0);
                    if (!count) records.splice(pos, 1);
                    else records[pos] = omissionRecord(role, count, [missing[0]!.index, missing.at(-1)!.index], false);
                }
            }
        }
        orderByOriginalSource(records, sourceIndices, originals.selectedIds);
        const thoughtOpenings = thinking.filter(record => !moved.has(record.sourceIndex));
        const summary = render([...records, ...ledgerOverride, ...keptResults, ...thoughtOpenings]);
        return { summary, dialogue: records, thoughts: thoughtOpenings, records: [...records, ...thoughtOpenings] };
    };
    // Prefix-stable summary: the previous pi-tuck summary's dialogue records are carried verbatim as the oldest part, and only the sources
    // since that cut are compiled after them; counters, lists and kept results follow the dialogue. Consecutive summaries then share a
    // prefix a provider's prompt cache can read. When the carried part leaves the new sources less than half the brief, it keeps only its
    // user and custom records (a fixed point, so the part already kept that way stays the prefix), and past half the brief its oldest
    // sources go, down to a quarter. With no previous pi-tuck summary, a floor summary, or nothing that fits, the whole history is compiled.
    const stableCompile = (): { compiled: ReturnType<typeof tuck.compileDialogue>; carried: boolean } => {
        const whole = () => ({ compiled: tuck.compileDialogue(compileInput), carried: false });
        // Inherited numbers can name unrelated entries. Rebuild from branch originals.
        if (copied) return whole();
        const previousAt = entries.findLastIndex(entry => entry.type === "compaction");
        const previous = entries[previousAt];
        const details = previous?.type === "compaction" ? previous.details as { compactor?: string; deepest?: boolean } | undefined : undefined;
        if (previous?.type !== "compaction" || details?.compactor !== "pi-tuck" || details.deepest) return whole();
        const split = splitSummary(previous.summary);
        if (!split || split.version !== 2) return whole();
        const from = Math.min(previous.firstKeptEntryId ? positions.get(previous.firstKeptEntryId) ?? previousAt : previousAt, compiledBoundary);
        const indexAt = new Map(rows.map(row => [row.index, row.position]));
        const positionOf = (record: TranscriptRecord) => record.sourceEntryId !== undefined ? positions.get(record.sourceEntryId)
            : record.sourceIndex !== undefined ? indexAt.get(record.sourceIndex) : undefined;
        const dialogue = (record: TranscriptRecord) => record.sourceIndex !== undefined || record.sourceEntryId !== undefined
            ? (record.kind === "excerpt" || record.kind === "omission") && (record.role === "user" || record.role === "assistant" || record.role === "custom") : false;
        let old: TranscriptRecord[];
        try { old = parseRecords(split.body, 2).filter(record => dialogue(record) && (positionOf(record) ?? Infinity) < from); }
        catch { return whole(); }
        // One counter per role over the whole compacted history: what the records leave out (assemble counts it again once the protected
        // prompts are merged). Without `records`, every unit counts: a counter that costs at least as much as any real one.
        const counters = (records?: readonly TranscriptRecord[]) => (["user", "assistant", "toolResult"] as const).flatMap(role => {
            const shown = new Map<number, number>();
            for (const record of records ?? []) if (record.kind === "excerpt" && record.role === role && !record.span && record.sourceIndex !== undefined &&
                (role !== "user" || record.text === userTexts.get(record.sourceIndex))) shown.set(record.sourceIndex, (shown.get(record.sourceIndex) ?? 0) + 1);
            const missing = units[role].flatMap(unit => {
                const count = unit.position < compiledBoundary ? unit.count - Math.min(unit.count, shown.get(unit.index) ?? 0) : 0;
                return count ? [{ index: unit.index, count }] : [];
            });
            return missing.length ? [omissionRecord(role, missing.reduce((n, unit) => n + unit.count, 0), [missing[0]!.index, missing.at(-1)!.index], false)] : [];
        });
        // A carried prompt that the protected rows quote too is paid for once, in their fixed cost (assemble keeps one of the two).
        const protectedCost = new Map(protectedView.kept.map(record => [sourceKey(record), lineCost([record])]));
        const oldCost = () => old.reduce((n, record) => n + Math.max(0, lineCost([record]) - (record.role === "user" || record.role === "custom" ? protectedCost.get(sourceKey(record)) ?? 0 : 0)), 0);
        const fresh = sourceRows.filter(row => row.position >= from);
        const compileFresh = (reserve: number) => fresh.length ? tuck.compileDialogue({ messages: fresh.map(row => row.message), sourceIndices: fresh.map(row => row.index),
            sourceEntryIds: fresh.map(row => row.id), sourceTimes: fresh.map(row => resolveSourceTime(entries[row.position]!)),
            ranking: { maxBriefChars: maxBriefChars - oldCost() - reserve, mandatorySourceIndices: mandatory } }) : { text: "", step: "whole" as const, size: 0 };
        // First as if every new source fits whole: then only the counters the carried part and the tool history need are reserved.
        const freshRecords = (compiled: ReturnType<typeof compileFresh>) => {
            const body = compiled.text ? splitSummary(compiled.text) : undefined;
            return body ? parseRecords(body.body, body.version).filter(record => record.kind !== "omission" || record.sourceIndex !== undefined) : undefined;
        };
        const wholeFresh: TranscriptRecord[] = fresh.flatMap((row): TranscriptRecord[] => row.message.role === "user" ? [{ kind: "excerpt" as const, role: "user" as const, sourceIndex: row.index, text: userTexts.get(row.index!) ?? "" }]
            : row.message.role === "assistant" ? row.message.content.flatMap(part => part.type === "text" && part.text.trim() ? [{ kind: "excerpt" as const, role: "assistant" as const, sourceIndex: row.index, text: "" }] : []) : []);
        let compiled = compileFresh(lineCost(counters([...old, ...wholeFresh]))), consolidated = false;
        if (compiled.step !== "whole") {
            if (maxBriefChars - oldCost() - lineCost(counters()) < STABLE_CONSOLIDATE_AT * maxBriefChars) {
                consolidated = true;
                old = old.filter(record => record.role === "user" || record.role === "custom");
                if (oldCost() > STABLE_CONSOLIDATE_AT * maxBriefChars) {
                    let cost = oldCost(), first = 0;
                    while (first < old.length && cost > maxBriefChars / 4) {
                        const at = positionOf(old[first]!);
                        while (first < old.length && positionOf(old[first]!) === at) cost -= lineCost([old[first++]!]);
                    }
                    old = old.slice(first);
                }
            }
            compiled = compileFresh(lineCost(counters()));
        }
        const added = fresh.length ? freshRecords(compiled) : [];
        if (!added) return whole();
        const text = serializeTranscript([...old, ...added, ...counters([...old, ...added])]) + DIALOGUE_SUFFIX;
        if (text.length - lineCost(old) + oldCost() > maxBriefChars) return whole();
        const step = !consolidated && compiled.step === "whole" && (details as { mode?: string }).mode === "dialogue" ? "whole" : "ranked";
        return { compiled: { text, step, size: text.length }, carried: true };
    };
    const { compiled, carried: stable } = stableCompile();
    let offer = assemble(compiled.text);
    // After the complete dialogue fill, observations spend the remaining
    // room before the native tail's older end. The pinned tail is untouched.
    let keptResultCost = 0;
    const keptResultCap = Math.min(Math.floor(0.20 * maxSummaryCharacters), 24000);
    const counts = new Map<string, number>();
    const prefix = [header, ...entries.slice(0, boundary)];
    // Outputs a user prompt asked for lead (a message-driven agent's tasks); reads and searches follow, newest result first. One
    // allowance; L2's independent four-item caps and whole-item skips. A channel's outputs are already in, on their own cap.
    const candidates = [...orders ? [] : promptOutputCandidates(prefix, indices, resolvable, undefined, copied, !!input.inertGuidance), ...[...keptReadCandidates(prefix, indices, resolvable, carriedKeys), ...keptSearchCandidates(prefix, indices, resolvable)]
        .sort((a, b) => b.sourceIndex! - a.sourceIndex! || Number(a.title === "Kept-search") - Number(b.title === "Kept-search"))];
    for (const record of candidates) {
        if ((counts.get(record.title!) ?? 0) === 4) continue;
        const extra = lineCost([record]);
        if (keptResultCost + extra > keptResultCap || price(offer.summary.length + crossingCost + keptResultCost + extra, boundary) > target) continue;
        keptResults.push(record); keptResultCost += extra;
        counts.set(record.title!, (counts.get(record.title!) ?? 0) + 1);
    }
    if (keptResults.length) offer = assemble(compiled.text, boundary);
    const actionCap = Math.min(listedKeep, MAX_ACTION_LINES);
    const shownActions = [...lists.actions.slice(0, actionCap), ...lists.actions.slice(actionCap).filter(item => item.unique).slice(0, MAX_UNIQUE_ACTION_LINES)];
    const shownFiles = lists.files.slice(0, Math.min(listedKeep, MAX_LEDGER_LINES));
    const keptReadPaths = new Set([...carriedKeys, ...keptResults.filter(record => record.title === "Kept-read").map(record => {
        const heading = record.text!.slice(0, record.text!.indexOf("\n"));
        return pathKey(heading.slice(5, heading.lastIndexOf(` (as recorded at #${record.sourceIndex};`)), header.cwd);
    })]);
    const filesWithoutKeptReads = shownFiles.filter(item => !keptReadPaths.has(pathKey(item.path, header.cwd)));
    const observations = fileObservations(new Set(filesWithoutKeptReads.map(item => item.path)), entries, indices, failedCalls);
    for (const item of shownFiles) item.definitions = observations.get(item.path);
    const outputs = new Set<(typeof lists.actions)[number]>(), definitions = new Set<(typeof lists.files)[number]>();
    let observationCost = 0;
    const fitsObservation = (extra: number) => price(offer.summary.length + crossingCost + observationCost + extra, boundary) <= target;
    // Each kind gives way as whole items, oldest first; an oversized newest
    // item cannot promote an older one. Pointer lines need no extra omission.
    for (const [at, item] of shownActions.entries()) {
        if (!item.outputTail) continue;
        // A unique call beyond the cap is not in the base records: its whole line is marginal, not just the tail.
        const extra = at < actionCap ? lineCost(actionRecords([item], 1, new Set([item]))) - lineCost(actionRecords([item], 1))
            : lineCost(actionRecords([item], 1, new Set([item])));
        if (!fitsObservation(extra)) break;
        outputs.add(item); observationCost += extra;
    }
    for (const item of shownFiles) {
        if (!item.definitions) continue;
        const extra = lineCost(ledgerRecords([item], 1, new Set([item]))) - lineCost(ledgerRecords([item], 1));
        if (!fitsObservation(extra)) break;
        definitions.add(item); observationCost += extra;
    }
    if (outputs.size || definitions.size) {
        ledger = [...actionRecords(lists.actions, listedKeep, outputs), ...ledgerRecords(lists.files, listedKeep, definitions)];
        offer = assemble(compiled.text, boundary);
    }
    // Plain thinking follows kept reads/searches, output tails and definition maps.
    let thinkingCost = 0;
    for (const record of thinkingRecords(entries.slice(0, boundary), indices, openingLength, copied, !!input.inertGuidance)) {
        const extra = lineCost([record]);
        if (price(offer.summary.length + crossingCost + thinkingCost + extra, boundary) > target) break;
        thinking.push(record); thinkingCost += extra;
    }
    if (thinking.length) offer = assemble(compiled.text, boundary);
    // Only capacity left after all higher ranks can extend the native tail
    // beyond its preferred rank boundary. No old allocator is consulted.
    const liveStartId = calibration.ok ? calibration.selectedIds[0] : undefined;
    const liveStart = liveStartId === undefined ? preferredBoundary : positions.get(liveStartId)!;
    if (boundary > liveStart) {
        const recordCosts = new Float64Array(entries.length + 1), recordCounts = new Int32Array(entries.length + 1);
        const sourcePositions = new Map(rows.map(row => [row.index, row.position]));
        const wholeUsers = new Set(offer.records.filter(record => record.kind === "excerpt" && record.role === "user" &&
            record.text === userTexts.get(record.sourceIndex)).map(record => record.sourceIndex));
        const wholeAssistants = new Map<number, number>();
        for (const record of offer.records) {
            const at = record.sourceIndex === undefined ? undefined : sourcePositions.get(record.sourceIndex);
            if (at !== undefined) { recordCosts[at + 1] += lineCost([record]); recordCounts[at + 1]++; }
            if (record.kind === "excerpt" && record.role === "assistant" && !record.span && record.sourceIndex !== undefined)
                wholeAssistants.set(record.sourceIndex, (wholeAssistants.get(record.sourceIndex) ?? 0) + 1);
        }
        for (let at = 1; at <= entries.length; at++) {
            recordCosts[at] += recordCosts[at - 1]!; recordCounts[at] += recordCounts[at - 1]!;
        }
        // A tail extension removes source records and shortens at most three
        // counted ranges. Price those changes from prefix sums; render only the
        // winning suffix, rather than parsing/serializing the dialogue per step.
        const ranges = offer.records.flatMap(record => {
            if (record.kind !== "omission" || !record.sourceRange || !["user", "assistant", "toolResult"].includes(record.role ?? "")) return [];
            const role = record.role as keyof typeof units;
            const missing = units[role].flatMap(unit => {
                const count = role === "user" ? Number(!wholeUsers.has(unit.index)) : unit.count - (role === "assistant" ? wholeAssistants.get(unit.index) ?? 0 : 0);
                return count && unit.position < compiledBoundary && unit.index >= record.sourceRange!.start && unit.index <= record.sourceRange!.end ? [{ ...unit, count }] : [];
            });
            const ends = new Int32Array(entries.length + 1), counts = new Int32Array(missing.length + 1);
            let seen = 0;
            for (let at = 0; at <= entries.length; at++) {
                while (seen < missing.length && missing[seen]!.position < at) seen++;
                ends[at] = seen;
            }
            missing.forEach((unit, at) => counts[at + 1] = counts[at]! + unit.count);
            return [{ role, missing, ends, counts, cost: lineCost([record]) }];
        });
        const baseCost = lineCost(offer.records) + lineCost(ledger) + ordersCost + keptResultCost, baseCount = offer.records.length + ledger.length + keptResults.length;
        const keptResultIndices = new Set([...keptResults.map(record => record.sourceIndex), ...carried.map(file => file.sourceIndex)]);
        const lastKeptResultPosition = entries.findLastIndex(entry => keptResultIndices.has(indices.get(entry.id)));
        const extensionPrice = (at: number) => {
            // Kept results and working files already spend this extension's
            // price. They stay in the compacted prefix, so the native tail never repeats them.
            if (keptResultIndices.size && at <= lastKeptResultPosition) return Infinity;
            let cost = baseCost - (recordCosts[compiledBoundary]! - recordCosts[at]!);
            let count = baseCount - (recordCounts[compiledBoundary]! - recordCounts[at]!);
            for (const range of ranges) {
                const end = range.ends[at]!;
                cost -= range.cost;
                if (end) cost += lineCost([omissionRecord(range.role, range.counts[end]!, [range.missing[0]!.index, range.missing[end - 1]!.index], false)]);
                else count--;
            }
            return price(frameLength(cost, count), at);
        };
        for (let at = boundary - 1; at >= liveStart; at--) {
            const entry = entries[at]!;
            if (entry.type !== "message" && entry.type !== "custom_message" && entry.type !== "branch_summary") continue;
            if (entry.type === "message" && entry.message.role === "toolResult") continue;
            if (extensionPrice(at) <= target) boundary = at;
            else break;
        }
        if (boundary !== compiledBoundary) offer = assemble(compiled.text, boundary);
    }
    // Only preserve a read still in the native tail of a previously trimmed session.
    // An older result must not return on successive cuts and crowd out newer work.
    const previousCut = crossingRound && entries.findLast(e => e.type === "compaction");
    const nativeStart = previousCut?.firstKeptEntryId ? positions.get(previousCut.firstKeptEntryId) : undefined;
    // A round that did not move into the native tail has first claim on its reservation.
    if (crossingRound && boundary === preferredBoundary && price(offer.summary.length + crossingCost, boundary) <= target) {
        keptResults.unshift(crossingRound);
        offer = assemble(compiled.text, boundary);
    } else if (crossingRound && boundary === preferredBoundary && nativeStart !== undefined && !copied && (counts.get("Kept-read") ?? 0) < 4) {
        // Only now is the round absent from both the native tail and the summary.
        // Spend its unused room on one whole read without reopening the ordinary fill.
        // This extra read needs a stable numbered source, so inherited histories stay unchanged.
        // Check the native tail too, since a later mutation can invalidate a prefix read.
        const valid = new Set(keptReadCandidates([header, ...entries], indices, resolvable, carriedKeys).map(r => r.sourceIndex));
        for (const record of candidates) {
            if (record.title !== "Kept-read" || !valid.has(record.sourceIndex) || keptResults.includes(record)) continue;
            const extra = lineCost([record]);
            if (keptResultCost + extra > keptResultCap || price(offer.summary.length + extra, boundary) > target) continue;
            // Shell commands, custom tools and external edits can change the file without a
            // recorded edit. Check just this one candidate and use only the recorded text.
            const file = shownFiles.find(item => item.operation === "read" && item.resolvable && item.locatorIndex === record.sourceIndex);
            const source = entries.find((entry, i) => i >= nativeStart && i < boundary && entry.type === "message" && indices.get(entry.id) === record.sourceIndex);
            if (!file || source?.type !== "message" || source.message.role !== "toolResult" ||
                !matchesWorkingRead(file.path, header.cwd, textOf(source.message.content))) break;
            keptResults.push(record);
            const next = assemble(compiled.text, boundary);
            const previewed = preview(next.summary, boundary); const actual = measure(previewed.messages, previewed.typedActions);
            if (actual <= target && actual < before && actual + reserveTokens < model.contextWindow) offer = next;
            else keptResults.pop();
            break;
        }
    }
    let requestSummary: string | undefined;
    if (input.inertGuidance) {
        const inertLedger = ledger.length ? [...actionRecords(lists.actions, listedKeep, outputs, false), ...ledgerRecords(lists.files, listedKeep, definitions, false)] : [];
        requestSummary = inertSummary([...offer.dialogue, ...inertLedger, ...keptResults, ...offer.thoughts], carried);
    }
    const plainSummary = offer.summary;
    const extra = tiers + keptTexts + reports;
    const insertPart = (base: string, part: string) => {
        const nl = base.indexOf(String.fromCharCode(10));
        return nl === -1 ? base + part : base.slice(0, nl + 1) + part + base.slice(nl + 1);
    };
    if (extra) offer = { ...offer, summary: insertPart(plainSummary, extra) };
    let previewed = preview(offer.summary, boundary);
    let projection = previewed.messages;
    assertNativeToolRounds(projection);
    let after = requestSummary === undefined ? measure(projection, previewed.typedActions) : input.inertGuidance!(projection, requestSummary);
    // The tier and kept sections are an enhancement, never a reason to refuse a cut the plain summary makes, or to land at or above the trim line (bandOf(room), where the automatic trim fires) and trim again almost at once. A session with much marked text must never get less than CORE alone: try the tiers without the kept part before falling back to the plain summary.
    const overLine = () => after + reserveTokens >= model.contextWindow || after >= before || after >= bandOf(room);
    const measureSummary = (summary: string) => {
        const p = preview(summary, boundary);
        return { previewed: p, after: requestSummary === undefined ? measure(p.messages, p.typedActions) : input.inertGuidance!(p.messages, requestSummary) };
    };
    if (extra && overLine()) {
        if (reports && (tiers || keptTexts)) {
            const withoutReports = measureSummary(insertPart(plainSummary, tiers + keptTexts));
            if (withoutReports.after < after) { offer = { ...offer, summary: insertPart(plainSummary, tiers + keptTexts) }; previewed = withoutReports.previewed; projection = withoutReports.previewed.messages; after = withoutReports.after; }
        }
        if (tiers && keptTexts) {
            const tiersOnly = measureSummary(insertPart(plainSummary, tiers));
            if (tiersOnly.after < after) { offer = { ...offer, summary: insertPart(plainSummary, tiers) }; previewed = tiersOnly.previewed; projection = tiersOnly.previewed.messages; after = tiersOnly.after; }
        }
        if (overLine()) {
            const plain = measureSummary(plainSummary);
            if (plain.after < after) { offer = { ...offer, summary: plainSummary }; previewed = plain.previewed; projection = plain.previewed.messages; after = plain.after; }
        }
    }
    // Selection priced candidates by raw length, but admission measures the rendered summary. If the rendered draft does not
    // fit, fall back to the floor representation (the smallest, already measured) rather than refusing a cut that fits.
    if (after + reserveTokens >= model.contextWindow && floorPreview !== previewed) {
        const floorAfter = measure(floorProjection, floorPreview.typedActions);
        if (floorAfter + reserveTokens < model.contextWindow && floorAfter < before) {
            return { requestSummary: undefined, compaction: { summary: floorSummary, firstKeptEntryId: entries[floorBoundary]?.id ?? "", tokensBefore: input.tokensBefore,
                details: { ...detailsAt(floorBoundary), tokensAfter: floorAfter, carriedTarget: floorAfter, view: "shrunk-dialogue", mode: "shrunk" } }, after: floorAfter, mode: "shrunk" };
        }
    }
    if (after + reserveTokens >= model.contextWindow || after >= before)
        return { unavailable: "pi-tuck's draft does not reduce context within the request budget", capacityRejected: after + reserveTokens >= model.contextWindow, floorMessages: floorProjection, floorTypedActions: floorPreview.typedActions };
    const mode: DraftMode = compiled.step === "whole" ? "dialogue" : "shrunk";
    return { requestSummary, compaction: { summary: offer.summary, firstKeptEntryId: entries[boundary]?.id ?? "", tokensBefore: input.tokensBefore,
        // The receipt's target includes the tier and kept bytes when they ride in the summary, so the cap stays exact.
        details: { ...detailsAt(boundary), tokensAfter: after, carriedTarget: target + (offer.summary !== plainSummary ? Math.ceil((offer.summary.length - plainSummary.length) / 4) : 0), view: mode === "dialogue" ? "complete-dialogue" : "shrunk-dialogue", mode,
            ...(workingSet.files.length || workingSet.rejected ? { workingSet: { carried: carried.map(file => file.path), offered: workingSet.files.length, rejected: workingSet.rejected } } : {}) } }, after, mode };
}

/** Numeric references use the original session index, then intersect with readable current-branch entries. */
export function tuckRecall(tuck: Tuck, entries: readonly SessionEntry[], branch: readonly SessionEntry[],
	input: RecallOptions & { index?: number; continuation?: RecallContinuation }, policy: RecallPolicy = {}, includeIndices = true) {
 const { readable, discoveryEntry, discoveryExcerpt, discoveryWholeRange, recallAttempts, producerReads, recallHistory } = createRecall(policy);
	const { continuation } = input;
	if (continuation && [input.query, input.entryId, input.index, input.offset, input.limit].some((v) => v !== undefined))
		throw new Error("Use continuation alone to continue the same ranked search");
	const indices = includeIndices ? tuck.buildGlobalIndexById(entries) : undefined;
	if (input.index !== undefined) {
		if (input.entryId !== undefined)
			throw new Error("Use index or entryId to select one source, not both");
		const entry = branch.find((e) => indices?.get(e.id) === input.index && readable(e));
		if (!entry) return { status: "not_found", entries: [] };
		return recallHistory(branch, { ...input, entryId: entry.id });
	}
	if (!continuation && (!input.query || input.entryId)) return recallHistory(branch, input);
	if (input.offset !== undefined || input.limit !== undefined) throw new Error("Search returns a continuation; read a hit's entryId with offset/limit");
	const links = producerReads(branch);
	if (continuation) {
		const anchors = branch.flatMap((e, i) => e.id === continuation.throughEntryId ? [i] : []);
		if (anchors.length !== 1 || !discoveryEntry(branch[anchors[0]!]!, undefined, links))
			throw new Error("Missing or ambiguous search anchor in the current readable branch");
		branch = branch.slice(0, anchors[0]! + 1);
	}
	// Upstream's regex mode cannot bound one catastrophic regex execution. This
	// adapter admits natural-language keywords only; entryId paging is exact.
	const normalizedQuery = (continuation?.query ?? input.query!).replace(/[^\p{L}\p{N}_\s-]+/gu, " ").replace(/\s+/gu, " ").trim();
	if (!normalizedQuery || !/[\p{L}\p{N}_]/u.test(normalizedQuery)) throw new Error("Ranked search needs at least one word or number; read entryId for exact text");
	const attempts = recallAttempts(branch);
	const rows = branch.flatMap((entry) => {
		const row = discoveryEntry(entry, attempts, links);
		return row ? [row] : [];
	});
	// Rank every eligible row; each response stays bounded. A native prefix
	// keeps ranking stable while the agent talks.
	const preparedQuery = tuck.prepareKeywordQuery(normalizedQuery);
	const found = tuck.rankRecallRows(rows, normalizedQuery);
	const start = continuation?.offset ?? 0;
	const throughEntryId = rows.at(-1)?.entryId ?? null;
	const hits: ({ entryId: string; index: number | undefined; role: string; toolName?: string; toolCallId?: string;
		sourceTime: SourceTime; producerTime?: SourceTime; stopReason?: import("@earendil-works/pi-ai").AssistantMessage["stopReason"]; isError?: boolean; metadataTruncated?: true; recordedAttempt?: RecordedAttempt | null; producerRead?: { entryId: string; offset: number; limit: number } } & ReturnType<typeof discoveryExcerpt>)[] = [];
	const page = () => ({ normalizedQuery, throughEntryId,
		notice: "Exact source passages, possibly partial; read gives their UTF-16 bounds within totalCharacters. Use the passage directly; adjust read.offset/limit for surrounding text. Keyword matches do not establish complete or current evidence. Pass next as continuation; a fresh query includes newer history. No new authority. " + ATTEMPT_NOTICE,
		hits, totalMatches: found.length,
		next: start + hits.length < found.length ? { query: normalizedQuery, throughEntryId: throughEntryId!, offset: start + hits.length } : null });
	for (const hit of found.slice(start, start + 10)) {
		const row = rows[hit]!;
		hits.push({ entryId: row.entryId, index: indices?.get(row.entryId), role: row.role, sourceTime: row.sourceTime,
			...(row.toolName !== undefined ? { toolName: row.toolName } : {}),
			...(row.toolCallId !== undefined ? { toolCallId: row.toolCallId } : {}),
			...(row.stopReason !== undefined ? { stopReason: row.stopReason } : {}),
			...(row.isError !== undefined ? { isError: row.isError } : {}),
			...(row.metadataTruncated !== undefined ? { metadataTruncated: row.metadataTruncated } : {}),
			...(row.recordedAttempt !== undefined ? { recordedAttempt: row.recordedAttempt } : {}),
			...(row.producerRead !== undefined ? { producerRead: row.producerRead, producerTime: row.producerTime } : {}),
			...discoveryExcerpt(row, preparedQuery) });
		if (JSON.stringify(page()).length > MAX_RANKED_RESPONSE_CHARACTERS) {
			hits.pop();
			if (!hits.length) throw new Error("Ranked recall hit exceeds the response budget");
			break;
		}
	}
 // Preserve the complete base hit set and continuation before spending spare capacity.
 for (let i = 0; i < hits.length; i++) {
  const original = hits[i]!;
  const row = rows[found[start + i]!]!;
  hits[i] = { ...original, ...discoveryWholeRange(row, original) };
  if (JSON.stringify(page()).length > MAX_RANKED_RESPONSE_CHARACTERS) hits[i] = original;
 }
	return page();
}
