import { inertText } from "./tuck/core/transcript";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { classifyBash } from "./bash-command";
import { conversationTokens, type Messages } from "./budget";
import { clipText } from "./clip";
import { pathKey } from "./path-key";
import { isDiscardedResponse } from "./protocol";
import { isTextOnly, textOf } from "./tuck/core/content";
import { readableContentParts } from "./tuck/core/readable-content";
import { extractPath } from "./tuck/core/tool-args";
import { serializeRecord, type TranscriptRecord } from "./tuck/core/transcript";
import { hasCredentialPattern, isSensitivePath } from "./content-observations";

/** Whole successful text reads, newest result first. Mutations invalidate earlier calls even when they fail or have no result. */
export function keptReadCandidates(entries: readonly (SessionEntry | SessionHeader)[], indices: ReadonlyMap<string, number>,
	resolvable: (entry: SessionEntry) => boolean, exclude: ReadonlySet<string> = new Set()): TranscriptRecord[] {
	const cwd = entries.find((entry): entry is SessionHeader => entry.type === "session")?.cwd;
	const reads = new Map<string, { path: string; key: string; order: number }>(), mutations = new Map<string, number>();
	let allMutated = -1;
	let order = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) {
			if (block.type !== "toolCall" || !["read", "write", "edit", "bash"].includes(block.name) ||
				!block.arguments || typeof block.arguments !== "object") continue;
			const args = block.arguments as Record<string, unknown>;
			order++;
			if (block.name === "bash") {
				if (!reads.size || typeof args.command !== "string") continue;
				const command = classifyBash(args.command, cwd), { words } = command;
				if (command.readOnly) continue;
				if (command.mutatesAll) { allMutated = order; continue; }
				const base = command.directory === undefined ? cwd : pathKey(command.directory, cwd);
				const names = [...words, ...args.command.split(/[\s'"`=;|&()<>{},]+/u)];
				for (const name of names) if (name) { mutations.set(pathKey(name), order); mutations.set(pathKey(name, base), order); }
				continue;
			}
			const path = extractPath(args);
			if (!path || /[\r\n]/u.test(path)) continue;
			const key = pathKey(path, cwd);
			if (block.name === "read") {
				if (!("offset" in args) && !("limit" in args)) reads.set(block.id, { path, key, order });
			} else mutations.set(key, order);
		}
	}
	const seen = new Set<string>(), records: TranscriptRecord[] = [];
	for (let at = entries.length - 1; at >= 0; at--) {
		const entry = entries[at]!;
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.isError || !isTextOnly(entry.message.content)) continue;
		const read = reads.get(entry.message.toolCallId), sourceIndex = indices.get(entry.id);
		if (!read || seen.has(read.key) || exclude.has(read.key) || Math.max(allMutated, mutations.get(read.key) ?? -1, mutations.get(pathKey(read.path)) ?? -1) > read.order) continue;
		const text = textOf(entry.message.content);
		// Shared disclosure eligibility: sensitive paths and credential-shaped content keep
		// their locator only; the full read text is never newly disclosed.
		if (!text.length || sourceIndex === undefined || !resolvable(entry) || isSensitivePath(read.path) || hasCredentialPattern(text)) continue;
		seen.add(read.key);
		records.push({ kind: "section", title: "Kept-read", sourceIndex,
			text: `read ${read.path} (as recorded at #${sourceIndex}; text returned by this file read):\n${text}` });
	}
	return records;
}

/** At most this many outputs, newest first, holding at most this much output text in all; the rest is cut with a pointer. */
const MAX_PROMPT_OUTPUTS = 4, MAX_PROMPT_OUTPUT_CHARACTERS = 8000;
/** At most this many outputs past the shared cap are listed by their recall index. */
const MAX_ORDER_LOCATORS = 8;
const words = (text: string) => text.replace(/\s+/gu, " ").trim();
/** The commands that user turns name on a "Run: COMMAND" line (to the end of the line, backticks removed), anywhere on the branch. A session with
 * one has a channel: the agent's orders arrive as that command's output, from the call the turn asked for and from the agent's own later calls. */
export function promptChannels(entries: readonly (SessionEntry | SessionHeader)[]): string[] {
	return entries.flatMap(entry => entry.type === "message" && entry.message.role === "user"
		? [...textOf(entry.message.content).matchAll(/Run:([^\n]*)/gu)].map(match => words(match[1]!.replace(/`/gu, ""))).filter(Boolean) : []);
}
// Recognize a single literal delay followed by one previously declared command.
// Only a fixed stderr merge and numeric tail are allowed after that command.
function delayedChannel(command: string, channel: string): boolean {
	if (command.length > 1024 || /[\r\n]/u.test(command)) return false;
	const match = /^[ \t]*sleep[ \t]+[0-9]+[ \t]*(?:;|&&)[ \t]*([a-zA-Z0-9_./-]+(?:[ \t]+[a-zA-Z0-9_./-]+)+?)(?:[ \t]+2>&1)?(?:[ \t]*\|[ \t]*tail[ \t]+-[1-9][0-9]*)?[ \t]*$/u.exec(command);
	return !!match && words(match[1]!) === channel;
}

function commandLead(command: string) {
	// A leading "cd DIR &&" is not what the prompt names; classifyBash already recognizes it.
	const rest = classifyBash(command).directory === undefined ? command : command.slice(command.indexOf("&&") + 2);
	return words(rest.split(/[|;&<>]|\d>/u)[0]!);
}

// Follow original messages across cuts, including the native tail. Only a
// unique call followed by its own receipt can establish an open delivery.
function openDeliveries(history: readonly (SessionEntry | SessionHeader)[], waits: ReadonlyMap<string, string>,
	direct: ReadonlyMap<string, { text: string }>, named: ReadonlyMap<string, string>, failures: ReadonlySet<string>, firstUserId?: string) {
	const called = new Set<string>(), received = new Set<string>(), ambiguous = new Set<string>();
	const pending = new Set<string>(), open: { id: string; length: number }[] = [];
	let declared: string | undefined, users = 0, current = 0;
	const reset = () => { open.length = 0; pending.clear(); declared = undefined; };
	for (const entry of history) {
		if (entry.type === "custom_message") reset();
		if (entry.type !== "message") continue;
		const m = entry.message;
		if (m.role === "user") {
			const text = textOf(m.content);
			if (entry.id !== firstUserId) users += text.length;
			const channels = /(?:^|[.!?]\s+)Run:/u.test(text) ? promptChannels([entry]) : [];
			const next = channels.length === 1 ? channels[0] : undefined;
			if (!next || next !== declared) reset();
			declared = next;
		} else if (m.role === "custom") reset();
		else if (m.role === "assistant") {
			for (const part of m.content) {
				if (part.type !== "toolCall" || !part.id || !waits.has(part.id) && !named.has(part.id)) continue;
				if (called.has(part.id)) ambiguous.add(part.id);
				called.add(part.id);
				if (!declared) continue;
				const command = named.get(part.id);
				if (command !== undefined) {
					if ((!failures.has(part.id) || open.length) && command.length <= 1024 && !/[\r\n]/u.test(command) &&
						commandLead(command) === declared) pending.add(part.id);
				} else if (delayedChannel(waits.get(part.id)!, declared)) pending.add(part.id);
			}
			if (m.stopReason === "stop") { reset(); current = 0; }
		} else if (m.role === "toolResult") {
			current += direct.get(entry.id)?.text.length ?? 0;
			const id = m.toolCallId;
			if (!waits.has(id) && !named.has(id)) continue;
			if (received.has(id)) { ambiguous.add(id); continue; }
			received.add(id);
			const matched = m.isError ? named.has(id) : direct.has(entry.id) || waits.has(id);
			if (pending.delete(id) && m.toolName === "bash" && matched)
				open.push({ id, length: direct.get(entry.id)?.text.length ?? 0 });
			else if (failures.has(id)) { open.length = 0; pending.clear(); }
		}
	}
	// A duplicate discovered in the native tail cannot establish an earlier task.
	const valid: { id: string; priorDirect: number }[] = [];
	let eligible = 0;
	for (const { id, length } of open) {
		if (failures.has(id) ? !valid.length : ambiguous.has(id)) continue;
		eligible += length;
		valid.push({ id, priorDirect: eligible });
	}
	return { open: valid, ambiguous, reserved: users + current };
}

/** The output of a command a user prompt names ("New telex. Run: telex read NAME"), from the first response after that prompt, newest
 * first. A message-driven agent receives its tasks this way, as tool results, so these stay whole while older observations go.
 * With `orders` (a session with a channel): every output of a channel's command counts, a later one equal to an earlier one is skipped, and
 * the outputs share `budget` characters with the user turns after the first (`firstUserId`), newest first. A user turn takes its length. An
 * output that fits rides whole; the newest is never left out, and one that does not fit keeps the head and tail that do, with a recall
 * locator (clip.ts); once nothing is left, older ones are listed by recall index. */
export function promptOutputCandidates(entries: readonly (SessionEntry | SessionHeader)[], indices: ReadonlyMap<string, number>,
	resolvable: (entry: SessionEntry) => boolean, orders?: { channels: readonly string[]; budget: number; firstUserId?: string; history?: readonly SessionEntry[] }, copied = false, inert = false): TranscriptRecord[] {
	const results = new Map<string, SessionEntry>(), named = new Map<string, string>();
	const waits = new Map<string, string>(), failures = new Set<string>();
	let prompt: string | undefined;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") { prompt = words(textOf(message.content)); continue; }
		if (message.role === "toolResult") {
			results.set(message.toolCallId, entry);
			if (message.isError && (named.has(message.toolCallId) || waits.has(message.toolCallId))) failures.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant" || prompt === undefined && !orders || isDiscardedResponse(message)) continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== "bash" || typeof (block.arguments as { command?: unknown })?.command !== "string") continue;
			const command = (block.arguments as { command: string }).command;
			const lead = commandLead(command);
			if (lead.includes(" ") && (prompt?.includes(lead) || orders?.channels.some(channel => channel.includes(lead)))) {
				named.set(block.id, command);
			} else if (orders && !copied && block.id && /^\s*sleep\s/u.test(command)) waits.set(block.id, command);
		}
		prompt = undefined;
	}
	const output = (entry: SessionEntry | undefined, failed = false) => {
		const sourceIndex = entry && indices.get(entry.id);
		if (entry?.type !== "message" || entry.message.role !== "toolResult" || !!entry.message.isError !== failed || !isTextOnly(entry.message.content) ||
			sourceIndex === undefined || !resolvable(entry)) return undefined;
		const text = textOf(entry.message.content);
		return text.length ? { sourceIndex, text } : undefined;
	};
	const record = (command: string, sourceIndex: number, kept: string, failed = false): TranscriptRecord => ({ kind: "section", title: "Kept-prompt-output", sourceIndex,
		text: failed ? `Failed bash command (possibly mixed output as recorded at #${sourceIndex}): ${command}\n${kept}`
			: `bash ${words(command)} (matched a recorded command; output as recorded at #${sourceIndex}):\n${kept}` });
	const records: TranscriptRecord[] = [];
	if (!orders) {
		let room = MAX_PROMPT_OUTPUT_CHARACTERS;
		for (const [id, command] of [...named].reverse()) {
			const found = output(results.get(id));
			if (!found) continue;
			const { sourceIndex, text } = found;
			const locator = JSON.stringify(copied ? { entryId: results.get(id)!.id } : { index: sourceIndex });
            const display = (label: string) => record(command, sourceIndex, text.length <= room ? text : `${text.slice(0, room)}\n… (truncated; whole output: ${label} ${locator})`);
            const row = display("tuck_recall");
            if (inert && text.length > room) row[inertText] = display("source").text;
            records.push(row);
			room -= Math.min(room, text.length);
			if (!room || records.length === MAX_PROMPT_OUTPUTS) break;
		}
		return records;
	}
	const payloads = new Map<string, { command: string; sourceIndex: number; text: string; failed?: boolean; limit?: number; firstClip?: { original: string; keep: number } }>(), seen = new Set<string>();
	for (const [id, command] of named) {
		const entry = results.get(id), found = output(entry);
		if (!found || seen.has(found.text)) continue;
		seen.add(found.text); payloads.set(entry!.id, { command, ...found });
	}
	let room = Math.max(0, orders.budget);
	if (!copied && (waits.size || failures.size)) {
		const history = orders.history ?? entries;
		const { open, ambiguous, reserved } = openDeliveries(history, waits, payloads, named, failures, orders.firstUserId);
		let remaining = room - reserved;
		let amended = false, blocked = false, missing = false;
		for (const { id, priorDirect } of open.reverse()) {
			const failed = failures.has(id), result = results.get(id);
			if (!failed && named.has(id)) {
				// Protect other channels and newer direct results. A partial
				// amendment leaves only the earlier brief's index.
				const payload = result && payloads.get(result.id);
				if (amended && result && payload) {
					if (missing) payloads.delete(result.id);
					else payload.limit = blocked ? 0 : Math.max(0, remaining + priorDirect);
				}
				continue;
			}
			if (failed) amended = true;
			const available = remaining + (failed ? priorDirect : 0);
			const command = failed ? named.get(id)! : waits.get(id)!;
			// An ambiguous failure blocks its predecessors but cannot supply
			// evidence. Keep only independently resolvable earlier indices.
			if (ambiguous.has(id)) { blocked = true; continue; }
			const found = output(result, failed);
			if (blocked) {
				if (amended && !missing && result && found)
					payloads.set(result.id, { command, ...found, limit: 0 });
				continue;
			}
			if (!result || !found) {
				blocked = true;
				if (failed) missing = true;
				continue;
			}
			if (!failed && seen.has(found.text)) continue;
			seen.add(found.text);
			// Include escaping, attribution and the exact gap locator in the charge.
			const cost = (text: string) => serializeRecord(record(command, found.sourceIndex, text, failed)).length + 1;
			let kept = found.text, firstClip: { original: string; keep: number } | undefined;
			if (kept.length > available || cost(kept) > available) {
				const clip = (n: number) => clipText(found.text, n, { index: found.sourceIndex });
				let low = 0, high = failed ? Math.min(found.text.length - 1, available, MAX_PROMPT_OUTPUT_CHARACTERS / MAX_PROMPT_OUTPUTS) : 0;
				while (low < high) {
					const mid = Math.ceil((low + high) / 2);
					if (cost(clip(mid)) <= available) low = mid;
					else high = mid - 1;
				}
				kept = clip(low);
                if (inert) firstClip = { original: found.text, keep: low };
			}
			const charge = cost(kept);
			if (charge > available) {
				blocked = true;
				if (failed) missing = true;
				continue;
			}
			payloads.set(result.id, { command, failed, sourceIndex: found.sourceIndex, text: kept, firstClip });
			remaining -= charge;
			room -= charge - kept.length;
			if (kept !== found.text) blocked = true;
		}
	}
	const older: { sourceIndex: number; id: string }[] = [];
	for (let at = entries.length - 1; at >= 0; at--) {
		const entry = entries[at]!;
		if (entry.type !== "message") continue;
		if (entry.message.role === "user") { if (entry.id !== orders.firstUserId) room -= Math.min(room, textOf(entry.message.content).length); continue; }
		const payload = payloads.get(entry.id);
		if (!payload) continue;
		const { command, sourceIndex, text } = payload;
		const locator = copied ? { entryId: entry.id } : { index: sourceIndex };
		const allowance = Math.min(room, payload.limit ?? room);
		const spare = allowance - clipText(text, 0, locator, 0, copied).length;
		if (payload.limit === 0 || text.length > allowance && records.length && spare <= 0) { older.push({ sourceIndex, id: entry.id }); continue; }
		let take = Math.max(0, spare);
        let kept = text.length <= allowance ? text : clipText(text, take, locator, 0, copied);
		// Offset digits can grow after the first estimate.
		if (payload.limit !== undefined && kept.length > allowance)
			{ take = Math.max(0, spare - (kept.length - allowance)); kept = clipText(text, take, locator, 0, copied); }
		const row = record(command, sourceIndex, kept, payload.failed);
        if (inert && (kept !== text || payload.firstClip !== undefined)) {
            // Successive head/tail clips retain the smaller pair of raw source spans.
            const first = payload.firstClip;
            const sourceTake = first ? Math.min(first.keep, kept === text ? first.keep : take) : take;
            row[inertText] = record(command, sourceIndex, clipText(first?.original ?? text, sourceTake, locator, 0, copied, false), payload.failed).text;
        }
        records.push(row);
		room -= Math.min(room, kept.length);
	}
	if (older.length) records.push({
        ...(inert ? { [inertText]: `${older.length} older outputs omitted; source ${copied ? "entries" : "indices"}, newest first: ${older.slice(0, MAX_ORDER_LOCATORS).map(item => copied ? JSON.stringify(item.id) : item.sourceIndex).join(", ")}${older.length > MAX_ORDER_LOCATORS ? ", …" : ""}` } : {}), kind: "section", title: "Kept-prompt-output", sourceIndex: older[0]!.sourceIndex,
		text: `${older.length} older output${older.length === 1 ? "" : "s"} of these commands not shown; ${copied ? "tuck_recall entryId" : 'read one with tuck_recall {"index":N}'}, newest first: ${older.slice(0, MAX_ORDER_LOCATORS).map(item => copied ? JSON.stringify(item.id) : item.sourceIndex).join(", ")}${older.length > MAX_ORDER_LOCATORS ? ", …" : ""}` });
	return records;
}

/** The tool round just older than a tail boundary (the assistant's calls and their text results), as one closing-section record whose calls and
 * results fit `budget` tokens together: the smallest go whole, the rest share what is left and are clipped as a fresh result is (clip.ts), so that
 * tuck_recall reads the rest from the untouched entries by their summary index (the arguments of a call at their place in the assistant entry's readable text).
 * Nothing when no round ends at the boundary, a result is not text, a result cannot be recalled, or the budget cannot hold even the locators. */
export function crossingRoundRecord(entries: readonly SessionEntry[], boundary: number, indices: ReadonlyMap<string, number>,
	resolvable: (entry: SessionEntry) => boolean, budget: number, copied = false, inert = false): TranscriptRecord | undefined {
	const results: { entry: SessionEntry; message: ToolResultMessage }[] = [];
	let at = boundary - 1;
	for (; at >= 0; at--) {
		const entry = entries[at]!;
		if (entry.type !== "message" || entry.message.role !== "toolResult") break;
		results.unshift({ entry, message: entry.message as ToolResultMessage });
	}
	const call = entries[at];
	if (!results.length || call?.type !== "message" || call.message.role !== "assistant") return undefined;
	// Each call's arguments and their place in the readable text: {"toolCall":{"name":…,"id":…,"arguments":ARGS}}
	const parts = new Map(readableContentParts(call.message.content, true).flatMap(part => {
		if (part.kind !== "toolCall") return [];
		const args = JSON.stringify(part.arguments) ?? "";
		return [[(JSON.parse(part.text) as { toolCall: { id: string } }).toolCall.id,
			{ name: part.toolName!, args, offset: part.offset + part.text.length - args.length - 2 }] as const];
	}));
	const sourceIndex = indices.get(results[0]!.entry.id);
	if (sourceIndex === undefined || results.some(({ entry, message }) => !parts.has(message.toolCallId) || !isTextOnly(message.content) ||
		indices.get(entry.id) === undefined || !resolvable(entry))) return undefined;
	const callIndex = indices.get(call.id), callLocatable = callIndex !== undefined && resolvable(call);
	const size = (text: string) => conversationTokens([{ role: "user", content: text, timestamp: 0 }] as Messages);
	// One item per call's arguments and per result; arguments that cannot be recalled keep a fixed 400-character head.
	const items = results.flatMap(({ entry, message }) => {
		const part = parts.get(message.toolCallId)!;
		const args = callLocatable ? { text: part.args, locator: copied ? { entryId: call.id } : { index: callIndex }, base: part.offset }
			: { text: part.args.length > 400 ? `${part.args.slice(0, 400)}…` : part.args, locator: undefined, base: 0 };
		return [args, { text: textOf(message.content), locator: copied ? { entryId: entry.id } : { index: indices.get(entry.id)! }, base: 0 }];
	}).map((item, index) => ({ ...item, index, size: size(item.text) }));
	const shown: string[] = [], inertShown: string[] = [];
	let left = budget - Math.ceil(results.reduce((n, { message }) => n + parts.get(message.toolCallId)!.name.length + 4, 0) / 4);
	const order = [...items].sort((a, b) => a.size - b.size);
	for (const [rank, item] of order.entries()) {
		const share = Math.floor(left / (order.length - rank));
		if (item.size <= share || !item.locator) { shown[item.index] = item.text; left -= item.size; continue; }
		const locator = item.locator, clip = (keep: number) => clipText(item.text, keep, locator, item.base, copied);
		if (size(clip(0)) > share) return undefined;
		let low = 0, high = item.text.length;
		while (low < high) { const mid = Math.ceil((low + high) / 2); if (size(clip(mid)) <= share) low = mid; else high = mid - 1; }
		if (inert) inertShown[item.index] = clipText(item.text, low, locator, item.base, copied, false);
        shown[item.index] = clip(low); left -= size(shown[item.index]!);
	}
	if (left < 0) return undefined;
	const body = (shown: string[]) => results.map(({ message }, i) => `${parts.get(message.toolCallId)!.name} ${shown[2 * i]}:\n${shown[2 * i + 1]}`).join("\n\n");
	return { kind: "section", title: "Kept-round", sourceIndex,
        ...(inert ? { [inertText]: `the tool round just before the kept tail (as recorded at #${sourceIndex}):\n${body(shown.map((text, i) => inertShown[i] ?? text))}` } : {}),
		text: `the tool round just before the kept tail (as recorded at #${sourceIndex}; clipped where a recall locator says so):\n${body(shown)}` };
}
