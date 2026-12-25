// Leaf module: imports nothing but the content helper, so compaction.ts, tuck.ts, working-set.ts and kept-reads.ts can all import it
// without an import cycle (compaction -> tuck -> working-set -> compaction).

/** The follow-up turn sent after a reply that spent its whole output on thinking, with no text or tool call. Any new synthetic user turn
 * pi-tuck adds must be recognised in `isOperatorInput`, or it will count as something the operator typed. */
export const ACT_NOW = "pi-tuck automatic recovery for this reply only. The last reply exhausted its budget on thinking. Keep the current task and limits. Answer briefly or take the next permitted action.";

type Part = { readonly type: string; readonly text?: string };
/** True when `content` is exactly pi-tuck's act-now turn: the string, or one text block with exactly that text. Anything added (an image,
 * a second block, extra text) is not. The one matcher for saved messages and for request payloads. */
export function isActNowContent(content: unknown): boolean {
    if (content === ACT_NOW) return true;
    if (!Array.isArray(content) || content.length !== 1) return false;
    const part = content[0] as Part | null;
    return part?.type === "text" && part.text === ACT_NOW;
}
/** True for a user message the operator sent (typed, steered or queued): any user-role message except pi-tuck's own act-now follow-up
 * (see `isActNowContent`). False for every other role. An operator who types the exact act-now sentence alone is treated as the
 * follow-up. Takes a message (`entry.message`), not an entry. */
export function isOperatorInput(message: { readonly role: string; readonly content?: string | readonly Part[] }): boolean {
    return message.role === "user" && !isActNowContent(message.content);
}
