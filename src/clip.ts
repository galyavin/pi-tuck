import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { conversationTokens, type Messages } from "./budget.js";
import { MAX_RECALL_CHARACTERS } from "./recall.js";

/** What a request carries in place of one fresh tool result that the room cannot hold: its head and tail, and where the rest is. */
export interface Clip { toolCallId: string; content: ToolResultMessage["content"] }

/** The text `tuck_recall {entryId, offset}` reads from a text-only result; any other result is not clipped. */
const textOf = (message: ToolResultMessage) => message.content.every(block => block.type === "text")
    ? message.content.map(block => block.type === "text" ? block.text : "").join("\n") : undefined;

/** `keep` characters of the text, half head and half tail, with where the rest is: the `tuck_recall` locator plus the offset the gap starts at.
 * `base`: where `text` starts in the readable text the locator names (the arguments of a call inside its assistant entry). */
export const clipText = (text: string, keep: number, locator: { entryId: string } | { index: number }, base = 0, compactNotice = false, available = true): string => {
    const head = Math.ceil(keep / 2), tail = keep - head;
    const reason = compactNotice ? "" : ", to fit the context window";
    if (!available) return text.slice(0, head) +
        `\n[pi-tuck: characters ${head}-${text.length - tail} of ${text.length} omitted; source ${JSON.stringify({ ...locator, offset: base + head })}]\n` + text.slice(text.length - tail);
    return text.slice(0, head) +
        `\n[pi-tuck: characters ${head}-${text.length - tail} of ${text.length} are not shown${reason}; read them with ` +
        `tuck_recall ${JSON.stringify({ ...locator, offset: base + head })}, up to ${MAX_RECALL_CHARACTERS} characters a call]\n` + text.slice(text.length - tail);
};

const clipped = (text: string, keep: number, entryId: string): ToolResultMessage["content"] => [{ type: "text", text: clipText(text, keep, { entryId }) }];

/** The budgets to offer a fresh round the room cannot hold whole, in the units the round and the mandatory input are counted in, tried in order.
 * The room is the provider's, so it is divided by the factor the provider's counts have been running at - the same conversion the planner's own
 * reserve makes (budget.ts) - before the input no cut can remove is taken out; counting the provider's room against an estimate asks the round for
 * more than the room holds at a factor above 1. The first try is half of what that leaves. `kept` is what the smallest cut leaves the request
 * besides the fresh results - the summary floor and its quote of the prompt - measured from the planner's own preview, not a new formula: a half
 * cannot spend it, so the second try is the whole free room less it. Omit it when the planner bailed before building a preview, and only the half
 * is tried. Nothing is offered when the mandatory input alone leaves no room. */
export const clipBudgets = (room: number, factor: number, mandatory: number, kept?: number): number[] => {
    const free = Math.floor(room / Math.max(1, factor)) - mandatory;
    if (free <= 0) return [];
    return [...new Set(kept === undefined ? [Math.floor(free / 2)] : [Math.floor(free / 2), free - kept - 1])].filter(budget => budget > 0);
};

/** The round's text results within `budget` tokens together: each result smaller than an equal share of what is left stays whole, and the
 * rest are clipped to that share, keeping the most head and tail characters that fit it. None when the round already fits, or when a share
 * cannot hold even the locator. A round of one result gets the whole budget. Deterministic: the same round and budget always clip the same way. */
export function clipFor(results: readonly ToolResultMessage[], entryIdOf: (toolCallId: string) => string | undefined, budget: number): Clip[] {
    const tokens = (message: ToolResultMessage) => conversationTokens([message] as Messages);
    const round = results.flatMap(result => { const text = textOf(result), entryId = entryIdOf(result.toolCallId);
        return text === undefined || !entryId ? [] : [{ result, text, entryId, size: tokens(result) }]; })
        .sort((a, b) => a.size - b.size);
    if (round.reduce((sum, item) => sum + item.size, 0) <= budget) return [];
    const clips: Clip[] = [];
    let left = budget;
    for (const [at, { result, text, entryId, size }] of round.entries()) {
        const share = Math.floor(left / (round.length - at));
        if (size <= share) { left -= size; continue; }
        const fits = (keep: number) => tokens({ ...result, content: clipped(text, keep, entryId) }) <= share;
        if (!fits(0)) return [];
        let low = 0, high = text.length;
        while (low < high) { const mid = Math.ceil((low + high) / 2); if (fits(mid)) low = mid; else high = mid - 1; }
        const content = clipped(text, low, entryId);
        clips.push({ toolCallId: result.toolCallId, content });
        left -= tokens({ ...result, content });
    }
    return clips;
}

/** A non-ASCII symbol (one or two characters, such as a check mark) said five or more times in a row, with only spaces or tabs between;
 * fewer can be emphasis ("✓✓✓ match"). */
const RUN = /([^\s\p{L}\p{N}\p{ASCII}]{1,2})(?:[ \t]*\1){4,}/u;
/** Thinking that Chat Completions replays as plain text in this field (pi-ai openai-completions); signed thinking must be sent back as recorded. */
const PLAIN_REASONING = new Set(["reasoning_content", "reasoning", "reasoning_text"]);
type Block = { type: string; thinking?: string; thinkingSignature?: string };
const runIn = (block: Block) => block.type === "thinking" && PLAIN_REASONING.has(block.thinkingSignature ?? "") && RUN.test(block.thinking ?? "");

/** The messages as a request carries them: each clipped result replaced, and in replayed plain thinking each run of one repeated symbol
 * said once. A model that falls into such a run reads it back on every later request and tends to repeat it at greater length.
 * The same array when nothing changes. */
export const asSent = <M extends { role: string }>(messages: M[], clips: ReadonlyMap<string, Clip>): M[] => {
    if (!clips.size && !messages.some(message => message.role === "assistant" && (message as { content?: unknown }).content instanceof Array &&
        ((message as unknown as { content: Block[] }).content).some(runIn))) return messages;
    return messages.map(message => {
        if (message.role === "toolResult" && clips.has((message as unknown as ToolResultMessage).toolCallId))
            return { ...message, content: clips.get((message as unknown as ToolResultMessage).toolCallId)!.content };
        const content = (message as { content?: unknown }).content;
        if (message.role !== "assistant" || !(content instanceof Array) || !(content as Block[]).some(runIn)) return message;
        return { ...message, content: (content as Block[]).map(block => runIn(block)
            ? { ...block, thinking: block.thinking!.replace(new RegExp(RUN.source, "gu"), "$1") } : block) };
    });
};
