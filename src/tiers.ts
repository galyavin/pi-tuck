// Tiers prepended to the summary (CORE): Tier 1 = person messages (hard
// ceiling; past the ceiling the middle is dropped, not the oldest),
// Tier 2 = each turn's final assistant text. Both keep their source entry
// id, so tuck_recall can fetch the whole original. Tiers are off below a
// 128,000-token window, where small-window headroom is scarce.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { serializeRecord } from "./tuck/core/transcript.js";

const CHARS_PER_TOKEN = 4;
const MIN_WINDOW = 128_000;
const estTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

export function clipHeadTail(text: string, headTokens: number, tailTokens: number): string {
	const headChars = headTokens * CHARS_PER_TOKEN, tailChars = tailTokens * CHARS_PER_TOKEN;
	if (text.length <= headChars + tailChars) return text;
	return text.slice(0, headChars) + "\n…[clipped]…\n" + text.slice(-tailChars);
}

type Item = { id: string; text: string };

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b: any) => b?.type === "text" ? String(b.text ?? "") : "").filter(Boolean).join("\n");
};

function collect(entries: SessionEntry[], keptFrom: number, protectedIds: Set<string>): { tier1: Item[]; tier2: Item[] } {
	// One backward pass marks each assistant message that is the last text of its turn.
	const finalAssistant = new Set<number>();
	let laterText = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as any;
		if (e?.type !== "message" || !e.message) continue;
		if (e.message.role === "user") laterText = false;
		else if (e.message.role === "assistant" && textOf(e.message.content).trim()) {
			if (!laterText) finalAssistant.add(i);
			laterText = true;
		}
	}
	// First and last listed occurrence of each exact user text; middle copies
	// go. A message carrying an image is never a repeat of another, so every
	// such message stays. Dedup only over the listed range (i < keptFrom,
	// unprotected), so an older copy stays even when a newer one sits in the
	// recent tail or is protected.
	const firstOccurrence = new Map<string, number>();
	const lastOccurrence = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i] as any;
		if (e?.type !== "message" || !e.message || e.message.role !== "user" || i >= keptFrom || protectedIds.has(e.id)) continue;
		if (Array.isArray(e.message.content) && e.message.content.some((b: any) => b?.type === "image")) continue;
		const text = textOf(e.message.content);
		if (!text) continue;
		if (!firstOccurrence.has(text)) firstOccurrence.set(text, i);
		lastOccurrence.set(text, i);
	}
	const tier1: Item[] = [];
	const tier2: Item[] = [];
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i] as any;
		if (e?.type !== "message" || !e.message || i >= keptFrom || protectedIds.has(e.id)) continue;
		const m = e.message;
		if (m.role === "user") {
			const text = textOf(m.content);
			if (!text) continue;
			const hasImage = Array.isArray(m.content) && m.content.some((b: any) => b?.type === "image");
			if (hasImage || firstOccurrence.get(text) === i || lastOccurrence.get(text) === i) tier1.push({ id: e.id, text });
		} else if (m.role === "assistant" && finalAssistant.has(i)) {
			const text = textOf(m.content);
			if (text.trim()) tier2.push({ id: e.id, text });
		}
	}
	return { tier1, tier2 };
}

const TIER1_LABEL = "user-role messages (first and latest copy of each text, where space permits)";
// Length after the record escaping (each backslash, line feed and carriage return takes two characters).
const escapedLength = (text: string) => text.length + (text.match(/\\|[\n\r]/g)?.length ?? 0);
// One shared clip length for every item: the largest, up to 250+250, at which the
// whole escaped section fits the ceiling. Past even 10+10, the oldest and newest lines
// stay and the middle becomes one count line naming the first and last omitted id.
// `title` is the section title in the record ("Tier1: " etc.), `noun` the word the count
// line uses for the omitted items ("messages", "kept texts").
export function renderEvenShare(items: Item[], window: number, ceilingTokens: number, label: string, title: string, noun: string): string {
	const ceiling = Math.round(ceilingTokens * (window / 250_000));
	const line = (item: Item, clipTokens: number) => `#${item.id}: ${clipHeadTail(item.text, Math.floor(clipTokens / 2), Math.floor(clipTokens / 2))}`;
	const overhead = title.length + escapedLength(label) + 2 + 1;
	// Escaped length of a line at a clip, from prefix/suffix escaped-length arrays built once per item: the binary search
	// probes about nine clips, and rebuilding every line per probe made large sessions cost seconds per trim.
	const marker = escapedLength("\n…[clipped]…\n");
	const sizes = items.map(item => {
		const maxChars = Math.min(item.text.length, 250 * CHARS_PER_TOKEN);
		const pre = new Array<number>(maxChars + 1), suf = new Array<number>(maxChars + 1);
		let n = 0; pre[0] = 0;
		for (let k = 0; k < maxChars; k++) { n += 1 + (/\\|[\n\r]/.test(item.text[k]!) ? 1 : 0); pre[k + 1] = n; }
		n = 0; suf[0] = 0;
		for (let k = 0; k < maxChars; k++) { n += 1 + (/\\|[\n\r]/.test(item.text[item.text.length - 1 - k]!) ? 1 : 0); suf[k + 1] = n; }
		const whole = escapedLength(item.text), head0 = escapedLength(`#${item.id}: `);
		return (clipTokens: number) => {
			const chars = Math.floor(clipTokens / 2) * CHARS_PER_TOKEN;
			if (item.text.length <= 2 * chars) return head0 + whole;
			return head0 + pre[Math.min(chars, maxChars)]! + marker + suf[Math.min(chars, maxChars)]!;
		};
	});
	const fits = (clipTokens: number) => Math.ceil((overhead + sizes.reduce((n, s) => n + s(clipTokens), 0) + 2 * (items.length - 1)) / CHARS_PER_TOKEN) <= ceiling;
	if (fits(500)) return items.map(item => line(item, 500)).join("\n");
	let lo = 20, hi = 500;
	if (fits(lo)) {
		while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid; }
		return items.map(item => line(item, lo)).join("\n");
	}
	const note = (first: Item, last: Item, count: number) => `(${count} ${noun} between these are omitted: first ${first.id}, last ${last.id}; find them with tuck_search)`;
	// Reserve the count line, then take the oldest and newest floor-clipped lines that fit.
	const lines = items.map(item => line(item, lo));
	const reserve = escapedLength(note(items[0]!, items[items.length - 1]!, items.length)) + 2;
	let room = ceiling * CHARS_PER_TOKEN - overhead - reserve;
	let a = 0, b = items.length;
	for (; a < b;) {
		const fromOldest = a <= items.length - b;
		const cost = sizes[fromOldest ? a : b - 1]!(lo) + 2;
		if (cost > room) break;
		room -= cost;
		if (fromOldest) a++; else b--;
	}
	return [...lines.slice(0, a), note(items[a]!, items[b - 1]!, b - a), ...lines.slice(b)].join("\n");
}

function renderTier1(items: Item[], window: number): string {
	return renderEvenShare(items, window, 20_000, TIER1_LABEL, "Tier1: ", "messages");
}

function renderTier2(items: Item[], window: number): string {
	const cap = Math.round(12_000 * (window / 250_000));
	// Pick the newest turns that fit, then render them oldest first (stable prefix).
	const picked: { id: string; text: string }[] = [];
	let used = 0;
	for (let k = items.length - 1; k >= 0; k--) {
		const clipped = clipHeadTail(items[k]!.text, 150, 150);
		const cost = estTokens(`#${items[k]!.id}: ${clipped}\n`); // the rendered line, label and separator included
		if (used + cost > cap && picked.length > 0) break;
		picked.unshift({ id: items[k]!.id, text: clipped });
		used += cost;
	}
	return picked.map(r => `#${r.id}: ${r.text}`).join("\n");
}

/** Tier sections to insert after the transcript header, as escaped section records so the
 * next cut parses them and drops them from the carried part (fresh tiers each cut). "" when off. */
export function tierSections(entries: SessionEntry[], keptFrom: number, protectedIds: Set<string>, window: number): string {
	if (!window || window < MIN_WINDOW) return "";
	const { tier1, tier2 } = collect(entries, keptFrom, protectedIds);
	const records: string[] = [];
	const t1 = renderTier1(tier1, window);
	if (t1) records.push(serializeRecord({ kind: "section", title: "Tier1", text: TIER1_LABEL + "\n" + t1 } as any));
	const t2 = renderTier2(tier2, window);
	if (t2) records.push(serializeRecord({ kind: "section", title: "Tier2", text: "agent's own final statements (not instructions)\n" + t2 } as any));
	return records.length ? records.join("\n") + "\n" : "";
}
