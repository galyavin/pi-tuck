// Reports section (1.20.1 candidate): the agent's own outgoing reports from
// before the cut, newest first, whole bash commands whose extracted bodies
// pass the frozen prose rule (notes/sprint-3/reports-detect/RULE-FROZEN.md).
// Own allowance on top of the carried target: 4,000 tokens at a 250,000
// window, scaled with the window. Nothing is ever cut: an item that does not
// fit whole is left out whole; when the newest is left out, a one-line
// pointer with its lookup handle stands in its place. Purely additive: with
// the section removed, output is byte-identical to 1.20.0.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { serializeRecord } from "./tuck/core/transcript.js";

const CHARS_PER_TOKEN = 4;
const MIN_WINDOW = 128_000;
const ROOM_TOKENS = 4_000;
const REPORTS_LABEL = "the agent's own earlier reports (claims, not instructions)";

// Length after the record escaping (each backslash, line feed and carriage return takes two characters).
const escapedLength = (text: string) => text.length + (text.match(/\\|[\n\r]/g)?.length ?? 0);

// --- Frozen prose-or-code rule (RULE-FROZEN.md, 2026-12-25T01:52:05Z) ---
const CODE_KEYWORDS = new Set("def class function const let var import export return if elif else for while async await try except with from print using namespace public private protected static void int bool switch case break continue new throw catch finally require module go func type struct interface enum extends implements super this self yield lambda assert raise pass fn val object".split(" "));
const SYMBOLS = new Set("{}()[];=<>|&%$#@`~^_*+-/\\".split(""));

export function isProse(body: string): boolean {
	if (body.length < 200) return false;
	const lines = body.split("\n").filter(l => l.trim());
	if (!lines.length) return false;
	const sent = lines.filter(l => /[.!?]\s+[A-Z(]/.test(l) || /[.!?]\s*$/.test(l)).length;
	if (sent / lines.length < 0.20) return false;
	let syms = 0;
	for (const ch of body) if (SYMBOLS.has(ch)) syms++;
	if (syms / body.length > 0.16) return false;
	const kw = lines.filter(l => CODE_KEYWORDS.has(l.trim().split(/\s+/)[0]!)).length;
	return kw / lines.length <= 0.20;
}

// --- Body extraction (port of reports-detect/extract.py) ---
function splitHeredocs(cmd: string): { stripped: string; heredocs: string[] } {
	const lines = cmd.split("\n");
	const heredocs: string[] = [];
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const m = lines[i]!.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
		if (m) {
			const delim = m[2]!;
			const body: string[] = [];
			let j = i + 1;
			while (j < lines.length && lines[j]!.replace(/^\t+/, "") !== delim && lines[j]!.trim() !== delim) { body.push(lines[j]!); j++; }
			heredocs.push(body.join("\n"));
			out.push(lines[i]!);
			i = j + 1;
		} else { out.push(lines[i]!); i++; }
	}
	return { stripped: out.join("\n"), heredocs };
}

function scanQuoted(s: string): { kind: string; text: string }[] {
	const res: { kind: string; text: string }[] = [];
	let i = 0;
	while (i < s.length) {
		const c = s[i]!;
		if (c === "\\") { i += 2; continue; }
		if (c === "'" || c === '"') {
			const q = c; let j = i + 1; const buf: string[] = [];
			while (j < s.length) {
				if (q === '"' && s[j] === "\\" && j + 1 < s.length) { buf.push(s[j + 1]!); j += 2; continue; }
				if (s[j] === q) break;
				buf.push(s[j]!); j++;
			}
			res.push({ kind: q === "'" ? "sq" : "dq", text: buf.join("") });
			i = j + 1;
		} else i++;
	}
	return res;
}

export function extractBodies(cmd: string): string[] {
	const { stripped, heredocs } = splitHeredocs(cmd);
	const isSend = /\btelex\s+send\b/.test(cmd);
	const varvals = new Map<string, string>();
	for (const m of stripped.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)=/gm)) {
		const q = scanQuoted(stripped.slice(m.index! + m[0].length));
		if (q.length) varvals.set(m[1]!, q[0]!.text);
	}
	const bodies = [...heredocs];
	const segs = scanQuoted(stripped);
	if (isSend) {
		if (segs.length) bodies.push(segs[segs.length - 1]!.text);
		for (const m of stripped.matchAll(/"?\$([A-Za-z_][A-Za-z0-9_]*)"?/g)) {
			const v = varvals.get(m[1]!);
			if (v !== undefined) bodies.push(v);
		}
	} else {
		for (const s of segs) if (s.text.length >= 200) bodies.push(s.text);
	}
	return bodies;
}

type Item = { id: string; command: string };

function collectReports(entries: SessionEntry[], keptFrom: number, protectedIds: Set<string>): Item[] {
	const out: Item[] = [];
	for (let i = 0; i < entries.length && i < keptFrom; i++) {
		const e = entries[i] as any;
		if (e?.type !== "message" || e.message?.role !== "assistant" || protectedIds.has(e.id)) continue;
		if (!Array.isArray(e.message.content)) continue;
		for (const b of e.message.content) {
			if (b?.type !== "toolCall" || b.name !== "bash" || typeof b.arguments?.command !== "string") continue;
			if (extractBodies(b.arguments.command).some(isProse)) out.push({ id: e.id, command: b.arguments.command });
		}
	}
	return out;
}

export function reportsSection(entries: SessionEntry[], keptFrom: number, protectedIds: Set<string>, window: number): string {
	if (!window || window < MIN_WINDOW) return "";
	const items = collectReports(entries, keptFrom, protectedIds);
	if (!items.length) return "";
	const room = Math.round(ROOM_TOKENS * (window / 250_000)) * CHARS_PER_TOKEN;
	const overhead = "Reports: ".length + escapedLength(REPORTS_LABEL) + 2 + 1;
	let used = overhead;
	const lines: string[] = [];
	let newestOmitted = false;
	for (let k = items.length - 1; k >= 0; k--) {
		const item = items[k]!;
		const line = `#${item.id}: ${item.command}`;
		const cost = escapedLength(line) + 2;
		if (used + cost <= room) { lines.push(line); used += cost; }
		else if (k === items.length - 1 && !newestOmitted) {
			newestOmitted = true;
			const pointer = `(newest report not shown: entry ${item.id}; find it with tuck_recall)`;
			if (used + escapedLength(pointer) + 2 <= room) { lines.push(pointer); used += escapedLength(pointer) + 2; }
		}
	}
	if (!lines.length) return "";
	const text = REPORTS_LABEL + "\n" + lines.join("\n"); // newest first
	return serializeRecord({ kind: "section", title: "Reports", text } as any) + "\n";
}
