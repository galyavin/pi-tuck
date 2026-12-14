import { SessionManager, type ExtensionContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';

type Manager = SessionManager;
type Cut = Extract<SessionEntry, { type: 'compaction' }>;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
export const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason, api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0, usage }) as never;
export const say = (m: Manager, text: string) => m.appendMessage({ role: 'user', content: text, timestamp: 0 });
export const reply = (m: Manager, text: string) => m.appendMessage(answer([{ type: 'text', text }]));
export const call = (m: Manager, id: string, command: string, value: string) => {
	m.appendMessage(answer([{ type: 'toolCall', id, name: 'bash', arguments: { command } }], 'toolUse'));
	return m.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{ type: 'text', text: value }], timestamp: 0, isError: false });
};
export const steps = (m: Manager, from: number, to: number) => {
	for (let i = from; i < to; i++) { call(m, `b${i}`, `step ${i}`, 'recorded output\n'.repeat(1500)); say(m, `next step ${i}`); reply(m, `Done ${i}`); }
};
export const ctxOf = (m: Manager, window = 131072) => ({ cwd: m.getCwd(), sessionManager: m, model: { contextWindow: window, maxTokens: 8192 } }) as unknown as ExtensionContext;
export function draft(m: Manager, window = 131072, reserve = 8192) {
	const ctx = ctxOf(m, window), measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	const previous = m.getBranch().findLast((entry): entry is Cut => entry.type === 'compaction');
	return tuckObservedDraft(tuck, { branchEntries: m.getBranch(), tokensBefore: measure(m.buildSessionProjection().messages), previousSummary: previous?.summary }, ctx, reserve, measure);
}
export function cut(m: Manager) {
	const made = draft(m);
	if (!made.compaction) throw new Error(made.unavailable);
	const { summary, firstKeptEntryId, details } = made.compaction;
	const id = m.appendCompaction(summary, firstKeptEntryId, 10000, details, true);
	return { id, summary, firstKeptEntryId, details: details as Record<string, unknown>, mode: made.mode };
}
