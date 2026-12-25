import { normalizeContext } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AgentMessage, Messages } from './budget.js';
import { parseRecords, splitSummary } from './tuck/core/transcript.js';

type SimpleOptions = typeof import('@earendil-works/pi-ai/api/simple-options');
type Estimate = typeof import('@earendil-works/pi-ai/utils/estimate');
export type PiRequestMath = { clampMaxTokensToContext: SimpleOptions['clampMaxTokensToContext']; estimateContextTokens: Estimate['estimateContextTokens'] };

/** Pi's own request arithmetic: its reply clamp and the estimator behind it, as the running Pi has them.
 * An installed extension cannot import these subpaths by name: Pi's extension loader aliases only pi-ai's root, compat, models, oauth and
 * providers/all, and an installed package has no node_modules of its own. So resolve them first by name (tests, the eval harness, a dev
 * checkout), then from the running Pi's own install, beside its executable. If neither works (an SDK host), there is none, and callers
 * keep their fallbacks. */
export async function loadPiRequestMath(): Promise<PiRequestMath | undefined> {
    try {
        const [simple, estimate] = await Promise.all([import('@earendil-works/pi-ai/api/simple-options'), import('@earendil-works/pi-ai/utils/estimate')]);
        return { clampMaxTokensToContext: simple.clampMaxTokensToContext, estimateContextTokens: estimate.estimateContextTokens };
    } catch { /* not resolvable by name: an installed extension */ }
    try {
        // pi-ai's exports map these subpaths for `import` only (./api/* -> ./dist/api/*.js), so find the package beside Pi's executable and
        // import the files that map names.
        const [{ existsSync, realpathSync }, { dirname, join }, { pathToFileURL }] = await Promise.all([import('node:fs'), import('node:path'), import('node:url')]);
        const entry = process.argv[1];
        if (!entry) return undefined;
        let dir = dirname(realpathSync(entry)), root: string | undefined;
        for (let up = 0; up < 12 && !root; up++, dir = dirname(dir)) {
            const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-ai');
            if (existsSync(join(candidate, 'dist', 'api', 'simple-options.js'))) root = candidate;
            if (dirname(dir) === dir) break;
        }
        if (!root) return undefined;
        const [simple, estimate] = await Promise.all([
            import(pathToFileURL(join(root, 'dist', 'api', 'simple-options.js')).href) as Promise<SimpleOptions>,
            import(pathToFileURL(join(root, 'dist', 'utils', 'estimate.js')).href) as Promise<Estimate>]);
        if (typeof simple.clampMaxTokensToContext !== 'function' || typeof estimate.estimateContextTokens !== 'function') return undefined;
        return { clampMaxTokensToContext: simple.clampMaxTokensToContext, estimateContextTokens: estimate.estimateContextTokens };
    } catch { return undefined; }
}

/** Read Pi's private safety allowance through its public clamp, rather than copying it.
 * Without Pi's request arithmetic, fall back to Pi 1.2–1.5's documented 4,096-token allowance.
 */
export async function piContextSafetyMargin(math?: PiRequestMath): Promise<number> {
    try {
        const { clampMaxTokensToContext, estimateContextTokens } = math ?? await loadPiRequestMath() ?? (() => { throw new Error('No Pi request math'); })();
        const window = 1_000_000, context = normalizeContext({ messages: [] });
        const margin = window - estimateContextTokens(context).tokens - clampMaxTokensToContext({ contextWindow: window, maxTokens: window } as never, context, window);
        if (!Number.isSafeInteger(margin) || margin < 0 || margin >= window) throw new Error('Invalid Pi context margin');
        return margin;
    } catch { return 4_096; }
}

/** The largest input Pi still gives a reply of `reply` tokens, read from Pi's own clamp rather than a copied formula. Pi 1.2-1.6 keep a fixed
 * margin, so this is window - margin - reply. Pi 1.7 keeps 15% of the input while that leaves 32,768 output, so at long context with a large
 * maxTokens it is lower. The clamp only reads the window and the estimate, and an estimate is a reply's usage plus what follows it, so a
 * context of one assistant reply whose usage is `input` asks Pi about any input size. Pi's cap never grows with the input, so search.
 * Without Pi's request arithmetic: window - margin - reply. */
export function piInputFor(math: PiRequestMath | undefined, window: number, reply: number, margin: number): number {
    const fixed = window - margin - reply;
    if (!math || !(window > 0) || !Number.isSafeInteger(window)) return fixed;
    const cap = (input: number) => math.clampMaxTokensToContext({ contextWindow: window, maxTokens: window } as never,
        { messages: [{ role: 'assistant', content: [], api: 'openai-completions', provider: 'pi-tuck', model: 'probe', stopReason: 'stop', timestamp: 0,
            usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }] } as never, window);
    // Pi's cap bottoms out at one token even past the window; a cap counts only while it fits beside the fixed margin.
    const gives = (input: number) => { const c = cap(input); return c >= reply && input + margin + c <= window; };
    try {
        if (!gives(0)) return fixed;
        let low = 0, high = window;
        while (low < high) { const mid = Math.ceil((low + high) / 2); if (gives(mid)) low = mid; else high = mid - 1; }
        return low;
    } catch { return fixed; }
}

/** A length stop with visible reasoning but no visible answer or work. */
export const thinkingOnlyLength = (message: AgentMessage): boolean => message.role === 'assistant' && message.stopReason === 'length' &&
    message.content.length > 0 && message.content.every(block => block.type === 'thinking');

type ReplyModel = { provider: string; api: string; id: string; maxTokens: number };

/** Reply room a cut above the room aims for before any long reply is seen. Cuts only: admission keeps the observed floor. */
export const CUT_REPLY_FLOOR = 3_584;

/** Ordinary reply demand is bounded by the reserve and model output limit.
 * Recovery compares its candidate against the interrupted attempt separately. */
export function requestReplyFloor(branch: readonly SessionEntry[], reserve: number, model: ReplyModel, minimum = 1): number {
    const reserved = Math.max(1, reserve);
    const limit = model.maxTokens > 0 ? Math.min(reserved, model.maxTokens) : reserved;
    let largest = minimum;
    for (const entry of branch) {
        if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
        const message = entry.message;
        if (message.model !== model.id || message.provider !== model.provider || message.api !== model.api ||
            message.stopReason === 'error' || message.stopReason === 'aborted') continue;
        const output = message.usage?.output;
        if (typeof output !== 'number' || !Number.isFinite(output) || output <= 0) continue;
        largest = Math.max(largest, output);
        if (largest >= limit) break;
    }
    return Math.min(limit, Math.ceil(largest));
}

/** A length stop counts as room-caused only when the reply used at least this share of the room the window left for it:
 * output >= ROOM_CAUSED_FRACTION x (window - margin - prompt), with prompt the reply's own usage. A stop below the share
 * was bounded by an output cap, and the raise cannot help it. */
export const ROOM_CAUSED_FRACTION = 0.9;

/** Reply room after a length stop on this branch (1.7.0): twice the largest stopped output of this model, bounded by its maxTokens instead of
 * the reserve, and by half of what Pi can give a request (so a small window keeps room for the conversation). Undefined with no length stop:
 * then nothing changes. Read from the branch only; nothing carries across sessions. Only a room-caused stop counts (see ROOM_CAUSED_FRACTION):
 * a stop at an output cap, or a reply without usage, does not raise. */
export function stoppedReplyRoom(branch: readonly SessionEntry[], model: ReplyModel, window: number, margin: number): number | undefined {
    let largest = 0;
    for (const entry of branch) {
        if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
        const message = entry.message;
        if (message.stopReason !== 'length' || message.model !== model.id || message.provider !== model.provider || message.api !== model.api) continue;
        const usage = message.usage;
        const output = usage?.output;
        if (typeof output !== 'number' || !Number.isFinite(output) || output <= 0) continue;
        // Without the reply's own usage the cause cannot be observed: it does not count.
        if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite].every(v => typeof v === 'number' && Number.isFinite(v))) continue;
        const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
        if (output < ROOM_CAUSED_FRACTION * (window - margin - prompt)) continue;
        if (output > largest) largest = output;
    }
    if (largest <= 0) return undefined;
    const raised = Math.ceil(2 * largest), cap = model.maxTokens > 0 ? model.maxTokens : raised;
    return Math.max(1, Math.min(raised, cap, Math.floor((window - margin) / 2)));
}

/** Check decoded starting text, native or quoted whole with its original role; never JSON-escaped substring matching. */
export function carriesPrompt(messages: Messages, prompt: string, role: 'user' | 'custom' = 'user'): boolean {
    if (!prompt.length) return true;
    return messages.some(message => {
        if (message.role === role) {
            const text = typeof message.content === 'string' ? message.content : message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
            return text.includes(prompt);
        }
        if (message.role !== 'compactionSummary') return false;
        const split = splitSummary(message.summary);
        return split !== undefined && parseRecords(split.body, split.version).some(record =>
            record.kind === 'excerpt' && record.role === role && record.text.includes(prompt));
    });
}
