import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { classifyBash } from "./bash-command";
import { pathKey } from "./path-key";
import { isDiscardedResponse } from "./protocol";
import { isTextOnly, textOf } from "./tuck/core/content";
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
