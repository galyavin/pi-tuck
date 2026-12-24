// Kept texts: passages an extension marked on a tool result with
// details.piTuckKeep. Only texts that stand word-for-word in the
// result they were marked on survive, each kept once, oldest first, under one
// hard ceiling shared by every result (12,000 estimated tokens at 250,000,
// scaled with the window, off below 128,000). Rendered like Tier 1: one shared
// clip length, even share. Credential-shaped matches are redacted.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { serializeRecord } from "./tuck/core/transcript.js";
import { textOf } from "./tuck/core/content.js";
import { redactCredentialPatterns } from "./content-observations.js";
import { renderEvenShare } from "./tiers.js";

const MAX_PER_RESULT = 64;
const CEILING_TOKENS = 12_000;
const MIN_WINDOW = 128_000;
const LABEL = "received through a tool, not the person's words";

/** The tag on a result, or null when it is not an array of at most 64
 * non-empty strings. A malformed tag is ignored whole, never partially. */
export function validKeepTag(details: unknown): string[] | null {
	if (!details || typeof details !== "object") return null;
	const tag = (details as Record<string, unknown>).piTuckKeep;
	if (!Array.isArray(tag) || tag.length > MAX_PER_RESULT) return null;
	if (!tag.every(item => typeof item === "string" && item.length > 0)) return null;
	return tag as string[];
}

/** Kept section to insert after the transcript header, as an escaped section
 * record like the tiers. "" when off or when nothing valid was tagged. */
export function keptTextSections(entries: SessionEntry[], keptFrom: number, window: number): string {
	if (!window || window < MIN_WINDOW) return "";
	const items: { id: string; text: string }[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < keptFrom; i++) {
		const e = entries[i] as any;
		if (e?.type !== "message" || e.message?.role !== "toolResult") continue;
		const tag = validKeepTag(e.message.details);
		if (!tag) continue;
		const resultText = textOf(e.message.content);
		for (const text of tag) {
			if (!resultText.includes(text) || seen.has(text)) continue;
			seen.add(text);
			items.push({ id: e.id, text: redactCredentialPatterns(text) });
		}
	}
	if (!items.length) return "";
	const rendered = renderEvenShare(items, window, CEILING_TOKENS, LABEL, "Kept: ", "kept texts");
	return rendered ? serializeRecord({ kind: "section", title: "Kept", text: LABEL + "\n" + rendered } as any) + "\n" : "";
}
