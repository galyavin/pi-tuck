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
import type { TranscriptRecord } from "./tuck/core/transcript";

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
		if (!text.length || sourceIndex === undefined || !resolvable(entry)) continue;
		seen.add(read.key);
		records.push({ kind: "section", title: "Kept-read", sourceIndex,
			text: `read ${read.path} (as recorded at #${sourceIndex}; no write or edit recorded since):\n${text}` });
	}
	return records;
}

/** At most this many outputs, newest first, holding at most this much output text in all; the rest is cut with a pointer. */
const MAX_PROMPT_OUTPUTS = 4, MAX_PROMPT_OUTPUT_CHARACTERS = 8000;
const words = (text: string) => text.replace(/\s+/gu, " ").trim();
/** The output of a command a user prompt names ("New telex. Run: telex read NAME"), from the first response after that prompt, newest
 * first. A message-driven agent receives its tasks this way, as tool results, so these stay whole while older observations go. */
export function promptOutputCandidates(entries: readonly (SessionEntry | SessionHeader)[], indices: ReadonlyMap<string, number>,
	resolvable: (entry: SessionEntry) => boolean): TranscriptRecord[] {
	const results = new Map<string, SessionEntry>(), named = new Map<string, string>();
	let prompt: string | undefined;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") { prompt = words(textOf(message.content)); continue; }
		if (message.role === "toolResult") { results.set(message.toolCallId, entry); continue; }
		if (message.role !== "assistant" || prompt === undefined || isDiscardedResponse(message)) continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== "bash" || typeof (block.arguments as { command?: unknown })?.command !== "string") continue;
			const command = (block.arguments as { command: string }).command;
			// A leading "cd DIR &&" is not what the prompt names; classifyBash already recognizes it.
			const rest = classifyBash(command).directory === undefined ? command : command.slice(command.indexOf("&&") + 2);
			const lead = words(rest.split(/[|;&<>]|\d>/u)[0]!);
			if (lead.includes(" ") && prompt.includes(lead)) named.set(block.id, command);
		}
		prompt = undefined;
	}
	const records: TranscriptRecord[] = [];
	let room = MAX_PROMPT_OUTPUT_CHARACTERS;
	for (const [id, command] of [...named].reverse()) {
		const entry = results.get(id), sourceIndex = entry && indices.get(entry.id);
		if (entry?.type !== "message" || entry.message.role !== "toolResult" || entry.message.isError || !isTextOnly(entry.message.content) ||
			sourceIndex === undefined || !resolvable(entry)) continue;
		const text = textOf(entry.message.content);
		if (!text.length) continue;
		const kept = text.length <= room ? text : `${text.slice(0, room)}\n… (truncated; whole output: tuck_recall {"index":${sourceIndex}})`;
		records.push({ kind: "section", title: "Kept-prompt-output", sourceIndex,
			text: `bash ${words(command)} (run as a user prompt asked; output as recorded at #${sourceIndex}):\n${kept}` });
		room -= Math.min(room, text.length);
		if (!room || records.length === MAX_PROMPT_OUTPUTS) break;
	}
	return records;
}

/** The tool round just older than a tail boundary (the assistant's calls and their text results), as one closing-section record whose calls and
 * results fit `budget` tokens together: the smallest go whole, the rest share what is left and are clipped as a fresh result is (clip.ts), so that
 * tuck_recall reads the rest from the untouched entries by their summary index (the arguments of a call at their place in the assistant entry's readable text).
 * Nothing when no round ends at the boundary, a result is not text, a result cannot be recalled, or the budget cannot hold even the locators. */
export function crossingRoundRecord(entries: readonly SessionEntry[], boundary: number, indices: ReadonlyMap<string, number>,
	resolvable: (entry: SessionEntry) => boolean, budget: number): TranscriptRecord | undefined {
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
		const args = callLocatable ? { text: part.args, locator: { index: callIndex } as { index: number } | undefined, base: part.offset }
			: { text: part.args.length > 400 ? `${part.args.slice(0, 400)}…` : part.args, locator: undefined, base: 0 };
		return [args, { text: textOf(message.content), locator: { index: indices.get(entry.id)! }, base: 0 }];
	}).map((item, index) => ({ ...item, index, size: size(item.text) }));
	const shown: string[] = [];
	let left = budget - Math.ceil(results.reduce((n, { message }) => n + parts.get(message.toolCallId)!.name.length + 4, 0) / 4);
	const order = [...items].sort((a, b) => a.size - b.size);
	for (const [rank, item] of order.entries()) {
		const share = Math.floor(left / (order.length - rank));
		if (item.size <= share || !item.locator) { shown[item.index] = item.text; left -= item.size; continue; }
		const locator = item.locator, clip = (keep: number) => clipText(item.text, keep, locator, item.base);
		if (size(clip(0)) > share) return undefined;
		let low = 0, high = item.text.length;
		while (low < high) { const mid = Math.ceil((low + high) / 2); if (size(clip(mid)) <= share) low = mid; else high = mid - 1; }
		shown[item.index] = clip(low); left -= size(shown[item.index]!);
	}
	if (left < 0) return undefined;
	const body = results.map(({ message }, i) => `${parts.get(message.toolCallId)!.name} ${shown[2 * i]}:\n${shown[2 * i + 1]}`).join("\n\n");
	return { kind: "section", title: "Kept-round", sourceIndex,
		text: `the tool round just before the kept tail (as recorded at #${sourceIndex}; clipped where a recall locator says so):\n${body}` };
}
