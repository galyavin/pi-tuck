import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isLookupTool } from "./tuck/core/recall-operation";
import { isDiscardedResponse } from "./protocol";
import { extractPath } from "./tuck/core/tool-args";
import type { TranscriptRecord } from "./tuck/core/transcript";
import { pathKey } from "./path-key";
import { outputTail, hasCredentialPattern, redactCredentialPatterns, isSensitivePath, type FileObservation } from "./content-observations";
import { textOf } from "./tuck/core/content";
import type { Message } from "@earendil-works/pi-ai";

/** Owner default; older distinct paths are counted, not listed. */
export const MAX_LEDGER_LINES = 60;
const LEDGER_TITLE = "Files";
export const LEDGER_HEADING = "Files touched by read, write and edit before this summary, newest first, with the last operation:";
const OPERATIONS = new Map<string, LedgerItem["operation"]>([["write", "wrote/edited"], ["edit", "wrote/edited"], ["read", "read"]]);

/** Never ends inside a surrogate pair, so the head is an exact prefix of whole code points. */
export const head = (text: string, max: number): string => {
	if (text.length <= max) return text;
	return text.slice(0, /[\uD800-\uDBFF]/u.test(text[max - 1]!) ? max - 1 : max);
};

/** One distinct path and its last recorded operation. `sourceIndex` is the entry holding that call (the line's own index, so a native
 * omission of the call removes the line). `locatorIndex` is the entry an agent wants back: for a read, the one holding its result (what
 * the file showed; a live check, 2026-11-12: an agent asked for "#13" and got the call); for a write or edit, the call (what was written).
 * `resolvable` says tuck_recall {index} reads the locator, so only then is it shown. A read whose result is missing points at its call. */
export interface LedgerItem { path: string; operation: "wrote/edited" | "read"; sourceIndex?: number; locatorIndex?: number; recallEntryId?: string; resolvable: boolean; definitions?: FileObservation }

const resultsByCall = (entries: readonly SessionEntry[]): Map<string, SessionEntry> => {
	const results = new Map<string, SessionEntry>();
	for (const entry of entries) if (entry.type === "message" && entry.message.role === "toolResult") results.set(entry.message.toolCallId, entry);
	return results;
};

/** Paths exactly as recorded in read/write/edit tool-call arguments before the cut, newest last operation first. Nothing is inferred.
 * A call from a failed or aborted response, a write/edit whose result is an error, and a path with a line break are not listed. */
export function ledgerItems(entries: readonly SessionEntry[], indices: ReadonlyMap<string, number>, resolvable: (entry: SessionEntry) => boolean,
	failedCalls: ReadonlySet<string>, cwd?: string, copied = false): LedgerItem[] {
	const results = resultsByCall(entries);
	const last = new Map<string, { path: string; operation: LedgerItem["operation"]; entry: SessionEntry; target: SessionEntry }>();
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (isDiscardedResponse(entry.message)) continue;
		for (const block of entry.message.content) {
			if (block.type !== "toolCall" || !block.arguments || typeof block.arguments !== "object") continue;
			const operation = OPERATIONS.get(block.name);
			const path = operation && extractPath(block.arguments as Record<string, unknown>);
			if (!operation || !path || /[\r\n]/u.test(path) || operation === "wrote/edited" && failedCalls.has(block.id)) continue;
			const key = pathKey(path, cwd);
			last.delete(key);
			last.set(key, { path, operation, entry, target: operation === "read" ? results.get(block.id) ?? entry : entry });
		}
	}
	// Only listed lines show a locator, so resolvability (which renders the entry) is checked for those alone.
	return [...last.values()].reverse().map(({ path, operation, entry, target }, rank) => {
		const sourceIndex = indices.get(entry.id), locatorIndex = indices.get(target.id);
		return { path, operation, ...(sourceIndex !== undefined ? { sourceIndex } : {}), ...(locatorIndex !== undefined ? { locatorIndex } : {}),
			...(copied ? { recallEntryId: target.id } : {}),
			resolvable: rank < MAX_LEDGER_LINES && sourceIndex !== undefined && locatorIndex !== undefined && resolvable(target) };
	});
}

/** The ledger: a heading, one record per listed path (at most `keep` and the line cap, newest first), then a count of the older ones.
 * Each line carries its own source index, so a later native omission of that entry removes that line only. */
export function ledgerRecords(items: readonly LedgerItem[], keep = items.length, observations: ReadonlySet<LedgerItem> = new Set(), available = true): TranscriptRecord[] {
	const listed = items.slice(0, Math.max(0, Math.min(keep, MAX_LEDGER_LINES)));
	const line = (text: string, sourceIndex?: number): TranscriptRecord => ({ kind: "section", title: LEDGER_TITLE, text, ...(sourceIndex !== undefined ? { sourceIndex } : {}) });
	return [line(LEDGER_HEADING),
		...listed.map(item => line(`- ${item.operation} ${item.path}` + (item.resolvable ? ` (${available ? "tuck_recall" : "source"} ${JSON.stringify(item.recallEntryId ? { entryId: item.recallEntryId } : { index: item.locatorIndex })})` : "") +
			(observations.has(item) && item.definitions ? ` (definitions as of #${item.definitions.sourceIndex}):\n${item.definitions.text}` : ""), item.sourceIndex)),
		...(items.length ? [] : [line("(none)")]),
		...(listed.length < items.length ? [line(`+${items.length - listed.length} older files${available ? ": use tuck_recall" : " omitted"}`)] : [])];
}

/** Owner defaults: the newest calls are listed, each on one line of at most this many characters; older ones are counted. */
export const MAX_ACTION_LINES = 30;
export const MAX_ACTION_CHARACTERS = 200;
const ACTIONS_TITLE = "Actions";
export const ACTIONS_HEADING = "Tool calls other than read, write, edit and history lookups before this summary, newest first; command output tails when room permits:";

/** One tool call other than a read, write, edit or history lookup: the file ledger and the dialogue cover those. `sourceIndex` is
 * the entry holding its result, shown as a locator only where tuck_recall {index} reads it. */
export interface ActionItem { text: string; failed: boolean; sourceIndex?: number; recallEntryId?: string; resolvable: boolean; outputTail?: string; unique?: boolean }

/** The calls exactly as recorded, newest first, with the command (or else the arguments) flattened to one line. A call from a failed or
 * aborted response is not listed; a call whose result is an error is marked. */
export function actionItems(entries: readonly SessionEntry[], indices: ReadonlyMap<string, number>, resolvable: (entry: SessionEntry) => boolean,
	failedCalls: ReadonlySet<string>, copied = false): ActionItem[] {
	const results = resultsByCall(entries);
	const calls: { text: string; failed: boolean; result?: SessionEntry; command: boolean }[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (isDiscardedResponse(entry.message)) continue;
		for (const block of entry.message.content) {
			if (block.type !== "toolCall" || OPERATIONS.has(block.name) || isLookupTool(block.name)) continue;
			const args = block.arguments as Record<string, unknown> | undefined;
			const what = typeof args?.command === "string" ? args.command : JSON.stringify(args ?? {});
			const line = redactCredentialPatterns(`${block.name}: ${what}`.replace(/\s+/gu, " ").trim());
			calls.push({ text: line.length > MAX_ACTION_CHARACTERS ? head(line, MAX_ACTION_CHARACTERS - 1) + "…" : line,
				failed: failedCalls.has(block.id), result: results.get(block.id), command: typeof args?.command === "string" });
		}
	}
	// Bounded dedup state: hash keys of distinct result texts, never the texts
	// themselves. Credential scan streams over blocks with a small carryover,
	// so no large output is materialized except for the bounded tail candidates.
	const seenKeys = new Set<string>();
	// Large results: fingerprint locates bounded source references only;
	// equality is decided by exact block-wise comparison. A fingerprint
	// match without exact equality is distinct (uncertain => distinct).
	const seenLarge = new Map<string, Message["content"][]>();
	const MAX_REFS_PER_KEY = 8;
	let uniqueBeyondCap = 0;
	// Cheap exact repeat check against a bounded ring of recent non-sensitive
	// result texts (count- and size-capped). A ring hit is an exact duplicate
	// and skips hashing; anything else falls back to the hash key below, so
	// dedup stays exact. Disclosure scanning is unaffected and runs first.
	const RECENT_MAX = 16, RECENT_MAX_CHARS = 8192;
	const recentTexts: string[] = [];
	const blocksOf = (content: Message["content"]): string[] =>
		typeof content === "string" ? [content] : content.filter(part => part.type === "text").map(part => part.text);
	// Joined length includes the "\n" separators, so many empty blocks count too.
	const joinedLength = (blocks: readonly string[]): number =>
		Math.max(0, blocks.length - 1) + blocks.reduce((n, block) => n + block.length, 0);
	const joinedIfSmall = (content: Message["content"]): string | undefined => {
		const blocks = blocksOf(content);
		return joinedLength(blocks) <= RECENT_MAX_CHARS ? blocks.join("\n") : undefined;
	};
	// Exact equality of the joined-with-"\n" forms, walked block-wise so
	// large strings are never copied or joined.
	const sameJoined = (a: readonly string[], b: readonly string[]): boolean => {
		if (joinedLength(a) !== joinedLength(b)) return false;
		const nextChar = (blocks: readonly string[], cur: { b: number; c: number }): number => {
			if (cur.b >= blocks.length) return -1;
			if (cur.c < blocks[cur.b].length) return blocks[cur.b].charCodeAt(cur.c++);
			cur.b++; cur.c = 0;
			return cur.b >= blocks.length ? -1 : 10;
		};
		const ca = { b: 0, c: 0 }, cb = { b: 0, c: 0 };
		for (;;) {
			const x = nextChar(a, ca), y = nextChar(b, cb);
			if (x !== y) return false;
			if (x === -1) return true;
		}
	};
	// Locator fingerprint for large results: length + hash + head/tail.
	// Never decides equality on its own; only finds candidate references.
	const fingerprintOf = (blocks: readonly string[]): string => {
		let h = 0x811c9dc5;
		for (const block of blocks)
			for (let i = 0; i < block.length; i++) h = Math.imul(h ^ block.charCodeAt(i), 0x01000193);
		let head = "", tail = "";
		for (const block of blocks) { if (head.length < 256) head += block.slice(0, 256 - head.length) + "\n"; }
		head = head.slice(0, 256);
		for (let b = blocks.length - 1; b >= 0 && tail.length < 256; b--) tail = blocks[b].slice(Math.max(0, blocks[b].length - (256 - tail.length))) + "\n" + tail;
		tail = tail.slice(-256);
		return `f:${joinedLength(blocks)}:${h >>> 0}:${head}:${tail}`;
	};
	const scanContent = (content: Message["content"]): boolean => {
		let carry = "";
		for (const block of blocksOf(content)) {
			if (hasCredentialPattern(carry + block)) return true;
			carry = (carry + block).slice(-128);
		}
		return false;
	};
	return calls.reverse().map(({ text, failed, result, command }, rank) => {
		const sourceIndex = result && indices.get(result.id);
		// Once the listed cap and the unique quota are both full, older items
		// can never render: skip all result work for them.
		const settled = rank >= MAX_ACTION_LINES && uniqueBeyondCap >= MAX_UNIQUE_ACTION_LINES;
		const isResult = !settled && result?.type === "message" && result.message.role === "toolResult";
		// Disclosure restriction applied before selection: credential-shaped content in the
		// command line or the full (unclipped) result text never becomes a retained row, so
		// failed and clipped outputs are covered as well.
		// Source-aware exclusion: a command naming a sensitive path (cat secret.txt) is
		// treated as sensitive even when the value itself has no credential shape.
		const sensitive = hasCredentialPattern(text) || (isResult && scanContent((result as { message: { content: Message["content"] } }).message.content))
			|| text.split(/\s+/u).some(token => isSensitivePath(token.replace(/^["']+|["']+$/gu, "")));
		// Distinct by result text: the newest occurrence of each text is retained, older repeats are not.
		// Sensitive results are never unique, so their (possibly large) text is not hashed.
		let unique = false;
		if (isResult && !sensitive) {
			const content = (result as { message: { content: Message["content"] } }).message.content;
			const joined = joinedIfSmall(content);
			if (joined !== undefined && recentTexts.includes(joined)) {
				// Exact repeat of a recent example: duplicate, no hash needed.
			} else {
				const blocks = blocksOf(content);
				if (joinedLength(blocks) <= 1024) {
					const key = "e:" + blocks.join("\n");
					unique = !seenKeys.has(key);
					if (unique) seenKeys.add(key);
				} else {
					const fp = fingerprintOf(blocks);
					const refs = seenLarge.get(fp) ?? [];
					unique = !refs.some(ref => sameJoined(blocksOf(ref), blocks));
					if (unique && refs.length < MAX_REFS_PER_KEY) { refs.push(content); seenLarge.set(fp, refs); }
				}
				if (joined !== undefined) { recentTexts.unshift(joined); if (recentTexts.length > RECENT_MAX) recentTexts.pop(); }
			}
			if (unique && rank >= MAX_ACTION_LINES) uniqueBeyondCap++;
		}
		// Sensitive results never render a tail: within the compacted branch they can sit
		// inside the cap, and release keeps such results locator-only.
		const tail = !sensitive && (rank < MAX_ACTION_LINES || unique) && command && isResult
			? outputTail(textOf((result as { message: { content: Message["content"] } }).message.content)) : undefined;
		return { text, failed, ...(sourceIndex !== undefined ? { sourceIndex } : {}),
			...(tail ? { outputTail: tail } : {}),
			...(copied && result ? { recallEntryId: result.id } : {}),
			...(unique ? { unique: true } : {}),
			resolvable: (rank < MAX_ACTION_LINES || unique) && sourceIndex !== undefined && resolvable(result!) };
	});
}

/** The action trail: a heading, one record per listed call (at most `keep` and the line cap), then a count of the older ones; nothing
 * when there were no such calls. Each line carries its own source index, as the file ledger's do. */
export const MAX_UNIQUE_ACTION_LINES = 10;
export function actionRecords(items: readonly ActionItem[], keep = items.length, observations: ReadonlySet<ActionItem> = new Set(), available = true): TranscriptRecord[] {
	if (!items.length) return [];
	const cap = Math.max(0, Math.min(keep, MAX_ACTION_LINES));
	const listed = items.slice(0, cap);
	// Distinct evidence survives at any position: unique older calls whose output
	// tail was budgeted into observations are rendered beyond the newest cap.
	const retained = items.slice(cap).filter(item => item.unique && observations.has(item)).slice(0, MAX_UNIQUE_ACTION_LINES);
	const all = [...listed, ...retained];
	const line = (text: string, sourceIndex?: number): TranscriptRecord => ({ kind: "section", title: ACTIONS_TITLE, text, ...(sourceIndex !== undefined ? { sourceIndex } : {}) });
	return [line(ACTIONS_HEADING),
		...all.map(item => line(`- ${item.text}` + (item.failed ? " (failed)" : "") +
			(item.resolvable ? item.recallEntryId ? ` (${available ? "tuck_recall" : "source"} ${JSON.stringify({ entryId: item.recallEntryId })})` : ` (output: ${available ? "tuck_recall" : "source"} {"index":${item.sourceIndex}})` : "") +
			(observations.has(item) && item.outputTail ? ` (output tail):\n${item.outputTail}` : ""), item.sourceIndex)),
		...(all.length < items.length ? [line(`+${items.length - all.length} older calls${available ? ": use tuck_recall" : " omitted"}`)] : [])];
}
