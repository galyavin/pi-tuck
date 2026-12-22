import { readFileSync } from 'node:fs';
import { test, expect } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { selectActionFacts, selectOmissionFacts, selectMarkerFacts, renderActionFacts, renderAllFactsIntoSummary, serializeFacts, deserializeFacts, priceRendered, FACTS_VERSION } from '../src/typed-action-facts';

const data = (() => {
  const entries: any[] = [{ type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/fixture' }];
  const push = (e: any) => entries.push({ parentId: entries.at(-1)?.id ?? null, timestamp: '2026-01-01T00:00:00.000Z', ...e });
  push({ type: 'message', id: 'u0', message: { role: 'user', content: [{ type: 'text', text: 'Literal example: (output: tuck_recall {"index":90}). Prepare.' }] } });
  for (let i = 0; i < 35; i++) {
    push({ type: 'message', id: 'a' + i, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c' + i, name: 'bash', arguments: { command: 'ledger show archive-' + String(i + 1).padStart(2, '0') } }] } });
    push({ type: 'message', id: 'r' + i, message: { role: 'toolResult', toolCallId: 'c' + i, content: [{ type: 'text', text: 'Archive ' + (i + 1) + ' inventory reconciled.' }] } });
  }
  push({ type: 'compaction', id: 'cut1', summary: 'TUCK-TRANSCRIPT/2\nActions:\n- bash: ledger show archive-35 (output: tuck_recall {"index":90})\n\n---\n\nClosing.', details: { compactor: 'pi-tuck', version: 2 }, firstKeptEntryId: 'u0', tokensBefore: 100 });
  return entries;
})();
const manager = () => SessionManager.inMemory('/fixture', undefined, structuredClone(data) as never);

test('selection records typed ids for the #90 action', () => {
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const facts = selectActionFacts(branch.slice(0, cutAt), m.getEntries());
  const f = facts.find(x => x.toolCallId === 'c34');
  expect(f).toBeDefined();
  expect(f!.sourceIndex).toBeDefined();
  expect(f!.producerId).toBeTruthy();
  expect(f!.resultId).toBeTruthy();
  expect(f!.text).toContain('ledger show archive-35');
});

test('render allowed vs denied, and pricing uses the same render', () => {
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const facts = selectActionFacts(branch.slice(0, cutAt), m.getEntries());
  const allowed = renderActionFacts(facts, { lookupAvailable: true, editedIds: new Set() });
  const denied = renderActionFacts(facts, { lookupAvailable: false, editedIds: new Set() });
  const idx = facts.find(x => x.toolCallId === 'c34')!.sourceIndex!;
  expect(allowed).toContain(`tuck_recall {"index":${idx}}`);
  expect(denied).toContain(`source {"index":${idx}}`);
  expect(denied).not.toContain(`tuck_recall {"index":${idx}}`);
  const measure = (t: string) => t.length;
  expect(priceRendered(facts, { lookupAvailable: true, editedIds: new Set() }, measure)).toBe(allowed.length);
  expect(priceRendered(facts, { lookupAvailable: false, editedIds: new Set() }, measure)).toBe(denied.length);
});

test('post-cut result/producer edit unproves only its branch; restore rewrites', () => {
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const facts = selectActionFacts(branch.slice(0, cutAt), m.getEntries());
  const f = facts.find(x => x.toolCallId === 'c34')!;
  const orig = m.getLeafId()!;
  for (const target of [f.resultId!, f.producerId]) {
    m.appendContextEdit(target, null);
    const edited = new Set(m.getBranch().flatMap(e => e.type === 'context_edit' ? [e.targetId] : []));
    const rendered = renderActionFacts(facts, { lookupAvailable: true, editedIds: edited });
    expect(rendered).toContain(`source {"index":${f.sourceIndex}}`);
    m.branch(orig);
    const restored = renderActionFacts(facts, { lookupAvailable: true, editedIds: new Set() });
    expect(restored).toContain(`tuck_recall {"index":${f.sourceIndex}}`);
  }
  // Duplicate (non-unique) result unproves without any edit.
  const dup = renderActionFacts(facts, { lookupAvailable: true, editedIds: new Set(), duplicateIds: new Set([f.resultId!]) });
  expect(dup).toContain(`source {"index":${f.sourceIndex}}`);
});

test('duplicate producer/result at selection marks fact non-unique and unproven', () => {
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const source = branch.slice(0, cutAt);
  const result = source.find(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === 'c34')!;
  const dup = { ...result, id: 'duplicate-result' };
  const facts = selectActionFacts([...source, dup], m.getEntries());
  // The duplicate has no global index, so no fact can claim #90 as proven.
  expect(facts.find(x => x.toolCallId === 'c34')).toBeUndefined();
  expect(renderActionFacts(facts, { lookupAvailable: true, editedIds: new Set() })).not.toContain('ledger show archive-35 (output: tuck_recall');
});

test('deserializeFacts fails closed on malformed stored facts', () => {
  expect(deserializeFacts(JSON.stringify([{ kind: 'action', toolCallId: 'c34' }]))).toBeUndefined();
  expect(deserializeFacts(JSON.stringify([{ kind: 'bogus' }]))).toBeUndefined();
  expect(deserializeFacts('[]')).toBeUndefined();
  expect(deserializeFacts(JSON.stringify({ version: FACTS_VERSION, facts: [] }))).toEqual([]);
});

test('omission and marker selection from pre-cut source', () => {
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const source = branch.slice(0, cutAt);
  const facts = selectActionFacts(source, m.getEntries());
  const listed = new Set(facts.flatMap(f => f.sourceIndex !== undefined ? [f.sourceIndex] : []));
  const omissions = selectOmissionFacts(source, m.getEntries(), new Set()); // none listed: every result is an omission
  expect(omissions.length).toBeGreaterThan(0);
  expect(omissions[0]!.kind).toBe('omission');
  expect(omissions[0]!.identities.length).toBeGreaterThan(0);
  const rendered = renderActionFacts(omissions, { lookupAvailable: false, editedIds: new Set() });
  expect(rendered).toContain('history lookup is unavailable');
  const markers = selectMarkerFacts([{ path: 'marker.txt', operation: 'read', sourceIndex: 96, recallEntryId: 'entry-96' }], { entryId: 'entry-96', text: 'read marker.txt', sourceIndex: 96 });
  expect(markers).toHaveLength(2);
  expect(renderActionFacts(markers, { lookupAvailable: false, editedIds: new Set() })).toContain('(source {"index":96})');
  expect(renderActionFacts(markers, { lookupAvailable: true, editedIds: new Set() })).toContain('(tuck_recall {"index":96})');
});

test('stale facts version rejected; Stefan controls preserved', () => {
  expect(deserializeFacts(JSON.stringify({ version: FACTS_VERSION + 1, facts: [] }))).toBeUndefined();
  expect(deserializeFacts(JSON.stringify({ version: 0, facts: [] }))).toBeUndefined();
  // Escaped multi-line excerpt and identical literal/generated text live in
  // dialogue lines; renderActionFacts never sees or rewrites them.
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const facts = selectActionFacts(branch.slice(0, cutAt), m.getEntries());
  const rendered = renderActionFacts(facts, { lookupAvailable: false, editedIds: new Set() });
  expect(rendered).not.toContain('Literal example');
  expect(rendered).not.toContain('\\n');
});

test('facts survive save/reopen round-trip; literal #90 is dialogue, untouched', () => {
  const m = manager();
  const branch = m.getBranch();
  const cutAt = branch.findIndex(e => e.type === 'compaction');
  const facts = selectActionFacts(branch.slice(0, cutAt), m.getEntries());
  const back = deserializeFacts(serializeFacts(facts));
  expect(back).toEqual(facts);
  expect(deserializeFacts('not json')).toBeUndefined();
  expect(JSON.stringify(back)).toContain('ledger show archive-35');
  expect(JSON.stringify(back)).not.toContain('Literal example');
});

test('Stefan controls: escaped multi-line excerpt and identical literal+generated text survive', () => {
  const idx = 42;
  const facts = [{ kind: 'action', sourceIndex: idx, toolCallId: 'c1', producerId: 'a1', resultId: 'r1', resolvable: true, failed: false, unique: true, text: 'bash: ledger show archive-35' } as const];
  const summary = 'TUCK-TRANSCRIPT/2\n#0 user: escaped excerpt line one\\nline two\\nline three\n#1 user: - bash: ledger show archive-35 (output: tuck_recall {"index":42})\nActions:\n- bash: ledger show archive-35 (output: tuck_recall {"index":42})\n\n---\n\nClosing.';
  const denied = renderAllFactsIntoSummary(summary, facts, { lookupAvailable: false, editedIds: new Set() });
  expect(denied).toContain('#0 user: escaped excerpt line one\\nline two\\nline three');
  expect(denied).toContain('#1 user: - bash: ledger show archive-35 (output: tuck_recall {"index":42})');
  expect(denied).toContain('- bash: ledger show archive-35 (output: source {"index":42})');
});

test('Stefan controls: v1 facts rejected, working-file marker denied renders source', () => {
  expect(deserializeFacts(JSON.stringify({ version: 0, facts: [] }))).toBeUndefined();
  const markers = [{ kind: 'files', sourceIndex: 96, entryId: 'e96', text: 'read marker.txt' } as const];
  const summary = 'Actions:\nFiles: - read marker.txt (tuck_recall {"index":96})\n\n---\n\nClosing.';
  const denied = renderAllFactsIntoSummary(summary, markers, { lookupAvailable: false, editedIds: new Set() });
  expect(denied).toContain('(source {"index":96})');
  expect(denied).not.toContain('(tuck_recall {"index":96})');
});

import { type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { projectedMessages } from '../src/omissions';
import { tuck, tuckObservedDraft, type Measure } from '../src/tuck';
import type { AgentMessage } from '../src/budget';
import { renderTranscriptFacts } from '../src/typed-action-facts';
import { parseRecords, serializeRecords, splitSummary } from '../src/tuck/core/transcript';

const answer = (content: unknown[], stopReason: 'stop' | 'toolUse' = 'stop') => ({ role: 'assistant' as const, content, stopReason, api: 'openai-responses', provider: 'openai', model: 'm', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } });

function buildSession() {
  const manager = SessionManager.inMemory('/e2e');
  manager.appendMessage({ role: 'user', content: 'Start task.', timestamp: 0 });
  manager.appendMessage(answer([{ type: 'toolCall', id: 'k0', name: 'read', arguments: { path: 'a.md' } }], 'toolUse') as never);
  manager.appendMessage({ role: 'toolResult', toolCallId: 'k0', toolName: 'read', isError: false, timestamp: 0, content: [{ type: 'text', text: 'ok' }] });
  manager.appendMessage(answer([{ type: 'toolCall', id: 'k1', name: 'bash', arguments: { command: 'make out.txt' } }], 'toolUse') as never);
  manager.appendMessage({ role: 'toolResult', toolCallId: 'k1', toolName: 'bash', isError: false, timestamp: 0, content: [{ type: 'text', text: 'built' }] });
  for (let i = 0; i < 12; i++) {
    manager.appendMessage({ role: 'user', content: `Later request ${i}`, timestamp: 0 });
    manager.appendMessage(answer([{ type: 'toolCall', id: `b${i}`, name: 'bash', arguments: { command: `make out${i}.txt` } }], 'toolUse') as never);
    manager.appendMessage({ role: 'toolResult', toolCallId: `b${i}`, toolName: 'bash', isError: false, timestamp: 0, content: [{ type: 'text', text: 'Observed mechanical test data. '.repeat(400) }] });
    manager.appendMessage(answer([{ type: 'text', text: `Observed result ${i}` }]) as never);
  }
  manager.appendMessage({ role: 'user', content: 'Latest request', timestamp: 0 });
  const ctx = { sessionManager: manager, cwd: '/e2e', model: { contextWindow: 272000, maxTokens: 128000 } } as unknown as ExtensionContext;
  return { manager, ctx };
}

test('round-trip: parse/serialize is lossless on a real cut; allowed render is identity', () => {
  const { manager, ctx } = buildSession();
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const draft: any = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 272000 - 120000, measure, {}, true);
  expect(draft.compaction).toBeDefined();
  const split = splitSummary(draft.compaction.summary)!;
  expect(serializeRecords(parseRecords(split.body, split.version))).toBe(split.body);
  const facts = deserializeFacts((draft.compaction.details as any).typedActions)!;
  expect(facts.length).toBeGreaterThan(0);
  const rendered = renderTranscriptFacts(draft.compaction.summary, facts, { lookupAvailable: true, editedIds: new Set() });
  expect(rendered).toBe(draft.compaction.summary);
});

test('end-to-end: real cut -> save -> denied reopen -> restoration, priced==delivered', () => {
  const { manager, ctx } = buildSession();
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0], lookup = true) => projectedConversationTokens(messages, ctx, undefined, lookup);
  const draft: any = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 272000 - 120000, measure as Measure, {}, true);
  expect(draft.compaction).toBeDefined();
  manager.appendCompaction(draft.compaction.summary, draft.compaction.firstKeptEntryId, draft.compaction.tokensBefore, draft.compaction.details, true);
  const messages = manager.buildSessionProjection().messages;
  const allowed = (projectedMessages(messages, ctx, undefined, true, true).find((m: any) => m.role === 'compactionSummary') as any).summary;
  const denied = (projectedMessages(messages, ctx, undefined, true, false).find((m: any) => m.role === 'compactionSummary') as any).summary;
  const restored = (projectedMessages(messages, ctx, undefined, true, true).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(denied).not.toBe(allowed);
  expect(denied).toContain('(output: source {"index":');
  expect(denied).not.toContain('(output: tuck_recall');
  expect(restored).toBe(allowed);
  // Pricing uses the same projectedMessages path: priced denied == delivered denied measure.
  expect(projectedConversationTokens(messages, ctx, undefined, false)).toBe(
    projectedConversationTokens(projectedMessages(messages, ctx, undefined, true, false), ctx, undefined, false));
  // Dialogue records survive unchanged in both views.
  expect(denied).toContain('#0 user');
  expect(allowed).toContain('#0 user');
});

test('heading format: user/assistant omission lines get denial guidance without stored facts', () => {
  const summary = 'Actions:\n- bash: x (output: tuck_recall {"index":1})\n\nuser omitted 3 #1-#3: Historical text units omitted. Count is omitted units of this role in the index range; read originals with tuck_recall.\nassistant omitted 2 #4-#5: Historical text units omitted. Count is omitted units of this role in the index range; read originals with tuck_recall.';
  const denied = renderAllFactsIntoSummary(summary, [], { lookupAvailable: false, editedIds: new Set() });
  expect(denied).toContain('user omitted 3 #1-#3: Historical text units omitted. Count is omitted units of this role in the index range; history lookup is unavailable in this request.');
  expect(denied).toContain('assistant omitted 2 #4-#5: Historical text units omitted. Count is omitted units of this role in the index range; history lookup is unavailable in this request.');
  expect(denied).not.toContain('read originals with tuck_recall.');
  const allowed = renderAllFactsIntoSummary(summary, [], { lookupAvailable: true, editedIds: new Set() });
  expect(allowed).toContain('read originals with tuck_recall.');
});

test('fork locator: entryId form preserved allowed+proven, downgraded only under denial/unproven', () => {
  const summary = 'TUCK-TRANSCRIPT/2\n#66 Actions: - bash: step 15 (tuck_recall {"entryId":"8a7dc9c7"}) (output tail):\\n…recorded output\n\n---\n\nClosing.';
  const facts = [{ kind: 'action', sourceIndex: 66, toolCallId: 'c66', producerId: 'p66', resultId: 'r66', resolvable: true, failed: false, unique: true, text: 'bash: step 15' } as const];
  const allowed = renderTranscriptFacts(summary, facts, { lookupAvailable: true, editedIds: new Set() });
  expect(allowed).toBe(summary); // entryId locator and tail untouched
  const denied = renderTranscriptFacts(summary, facts, { lookupAvailable: false, editedIds: new Set() });
  expect(denied).toContain('#66 Actions: - bash: step 15 (output: source {"index":66}) (output tail):\\n…recorded output');
  expect(denied).not.toContain('entryId');
  const unproven = renderTranscriptFacts(summary, facts, { lookupAvailable: true, editedIds: new Set(['r66']) });
  expect(unproven).toContain('(output: source {"index":66})');
  expect(unproven).not.toContain('entryId');
});

import { hasTypedFactsCut } from '../src/omissions';

test('denied delivery matches pricing: denied projection is what measureFor prices', () => {
  const { manager, ctx } = buildSession();
  expect(hasTypedFactsCut(ctx)).toBe(false);
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const draft: any = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 272000 - 120000, measure, {}, true);
  manager.appendCompaction(draft.compaction.summary, draft.compaction.firstKeptEntryId, draft.compaction.tokensBefore, draft.compaction.details, true);
  expect(hasTypedFactsCut(ctx)).toBe(true);
  const messages = manager.buildSessionProjection().messages;
  const deniedDelivery = (projectedMessages(messages, ctx, undefined, true, false).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(deniedDelivery).not.toContain('(output: tuck_recall');
  expect(deniedDelivery).not.toContain('read originals with tuck_recall.');
  expect(deniedDelivery).toContain('history lookup is unavailable in this request.');
  // Pricing under denial measures exactly this delivered summary.
  expect(projectedConversationTokens(messages, ctx, undefined, false)).toBe(
    projectedConversationTokens(projectedMessages(messages, ctx, undefined, true, false), ctx, undefined, false));
  const allowedDelivery = (projectedMessages(messages, ctx, undefined, true, true).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(allowedDelivery).toContain('(output: tuck_recall');
  expect(projectedConversationTokens(messages, ctx, undefined, true)).toBe(
    projectedConversationTokens(projectedMessages(messages, ctx, undefined, true, true), ctx, undefined, true));
});

test('pending cut is not bound to a prior branch cut: distinct summary renders untouched', () => {
  const { manager, ctx } = buildSession();
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const draft: any = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 272000 - 120000, measure, {}, true);
  manager.appendCompaction(draft.compaction.summary, draft.compaction.firstKeptEntryId, draft.compaction.tokensBefore, draft.compaction.details, true);
  // A pending (unsaved) summary that differs from the branch cut must not
  // inherit the branch cut's facts.
  const pendingSummary = draft.compaction.summary.replace('Start task.', 'Pending task.');
  expect(pendingSummary).not.toBe(draft.compaction.summary);
  const pendingMessages = manager.buildSessionProjection().messages.map((m: any) =>
    m.role === 'compactionSummary' ? { ...m, summary: pendingSummary } : m);
  const projected = (projectedMessages(pendingMessages, ctx, undefined, true, false).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(projected).toContain('Pending task.');
  expect(projected).toContain('(output: tuck_recall'); // prior cut's facts not applied to pending cut
});

test('identical summary text, different owning cut: each renders its own facts', () => {
  const { manager, ctx } = buildSession();
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const draft: any = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 272000 - 120000, measure, {}, true);
  manager.appendCompaction(draft.compaction.summary, draft.compaction.firstKeptEntryId, draft.compaction.tokensBefore, draft.compaction.details, true);
  const firstDenied = (projectedMessages(manager.buildSessionProjection().messages, ctx, undefined, true, false).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(firstDenied).not.toContain('(output: tuck_recall');
  // Second cut: identical text, different boundary, facts for a nonexistent
  // action only. Its own facts must not rewrite the first cut's records.
  const otherEntry = manager.getBranch().find((e: any) => e.type === 'message')!.id;
  expect(otherEntry).not.toBe(draft.compaction.firstKeptEntryId);
  const foreignFacts = JSON.stringify({ version: 1, facts: [{ kind: 'action', sourceIndex: 999, toolCallId: 'zz', producerId: 'pz', resultId: 'rz', resolvable: true, failed: false, unique: true, text: 'bash: nowhere' }] });
  manager.appendCompaction(draft.compaction.summary, otherEntry, draft.compaction.tokensBefore, { compactor: 'pi-tuck', version: 2, typedActions: foreignFacts }, true);
  const secondDenied = (projectedMessages(manager.buildSessionProjection().messages, ctx, undefined, true, false).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(secondDenied).toContain('(output: tuck_recall'); // owning cut's facts do not match these records
  expect(secondDenied).not.toContain('bash: nowhere');
});

test('legacy cut without typedActions renders identically allowed and denied', () => {
  const { manager, ctx } = buildSession();
  manager.appendCompaction('TUCK-TRANSCRIPT/2\n#0 user @1970-01-01T00:00:00Z: Start task.\n\n---\n\nClosing.', manager.getBranch()[0]!.id, 100, { compactor: 'pi-tuck', version: 2 }, true);
  const messages = manager.buildSessionProjection().messages;
  const allowed = (projectedMessages(messages, ctx, undefined, true, true).find((m: any) => m.role === 'compactionSummary') as any).summary;
  const denied = (projectedMessages(messages, ctx, undefined, true, false).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(denied).toBe(allowed);
});

test('pending draft renders from its own explicit facts: denied source-form, restored tuck_recall', () => {
  const { manager, ctx } = buildSession();
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const draft: any = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: measure(manager.buildSessionProjection().messages) }, ctx, 272000 - 120000, measure, {}, true);
  const pendingMessages: AgentMessage[] = [{ role: 'compactionSummary', summary: draft.compaction.summary, tokensBefore: draft.compaction.tokensBefore, timestamp: 0 } as AgentMessage, ...manager.buildSessionProjection().messages];
  const store = (draft.compaction.details as any).typedActions;
  const denied = (projectedMessages(pendingMessages, ctx, undefined, true, false, store).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(denied).not.toContain('(output: tuck_recall');
  expect(denied).toContain('(output: source {"index":');
  const restored = (projectedMessages(pendingMessages, ctx, undefined, true, true, store).find((m: any) => m.role === 'compactionSummary') as any).summary;
  expect(restored).toContain('(output: tuck_recall');
});
