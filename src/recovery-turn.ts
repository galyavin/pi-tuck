// Leaf module: imports nothing but the content helper, so compaction.ts, tuck.ts, working-set.ts and kept-reads.ts can all import it
// without an import cycle (compaction -> tuck -> working-set -> compaction).

/** The follow-up turn sent after a reply that spent its whole output on thinking, with no text or tool call. Any new synthetic user turn
 * pi-tuck adds must be recognised in `isOperatorInput`, or it will count as something the operator typed. */
export const ACT_NOW = "Your last reply used the whole output budget on thinking. Act now: make the next tool call or give the answer, with brief reasoning.";

type Part = { readonly type: string; readonly text?: string };
/** True for a user message the operator sent (typed, steered or queued): any user-role message except pi-tuck's own act-now follow-up.
 * That follow-up is recognised by its exact text, as a string or as one text block; anything more (an image, extra text, a changed word) is
 * operator input. False for every other role. An operator who types the exact act-now sentence alone is treated as the follow-up. Takes a
 * message (`entry.message`), not an entry. */
export function isOperatorInput(message: { readonly role: string; readonly content?: string | readonly Part[] }): boolean {
    if (message.role !== "user") return false;
    const { content } = message;
    if (typeof content === "string") return content !== ACT_NOW;
    if (Array.isArray(content) && content.length === 1) return !(content[0]!.type === "text" && content[0]!.text === ACT_NOW);
    return true;
}
