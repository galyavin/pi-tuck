import { expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { buildGlobalIndexById } from '../src/tuck/core/global-indices';
import { actionItems, actionRecords, ledgerItems, ledgerRecords } from '../src/ledger';
import { fileObservations } from '../src/content-observations';
import { projectedConversationTokens, planningReserve, bandOf, DEFAULT_CUT_AT } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

type Call = { name: string; args: Record<string, unknown>; result?: string; isError?: boolean };

/** Build a branch from tool-call rounds, newest last. */
function build(calls: Call[]) {
  const manager = SessionManager.inMemory('/shared-disclosure');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[]) => manager.appendMessage({ role: 'assistant', content, stopReason: 'toolUse',
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: stamp() });
  calls.forEach((c, i) => {
    answer([{ type: 'toolCall', id: `c${i}`, name: c.name, arguments: c.args }]);
    if (c.result !== undefined) manager.appendMessage({ role: 'toolResult', toolCallId: `c${i}`, toolName: c.name,
      isError: c.isError ?? false, content: [{ type: 'text', text: c.result }], timestamp: stamp() });
  });
  const indices = buildGlobalIndexById(manager.getEntries());
  return { manager, indices };
}

const fillerCalls = (n: number, start = 0): Call[] =>
  Array.from({ length: n }, (_, i) => ({ name: 'bash', args: { command: `echo filler ${start + i}` }, result: 'Observed mechanical filler data. filler filler filler' }));

const readCall = (path: string, result: string): Call => ({ name: 'read', args: { path }, result });

const SECRET_FILE = 'export const API_KEY = "SENSITIVE-VALUE-9z9z";\nexport const OTHER = 1;\n';
const SOURCE_FILE = 'export const GREETING = "hello";\nexport const ANSWER = 42;\n';

function fileExcerpt(b: ReturnType<typeof build>, path: string): string | undefined {
  const files = ledgerItems(b.manager.getBranch(), b.indices, () => true, new Set());
  const observations = fileObservations(new Set(files.map(f => f.path)), b.manager.getBranch(), b.indices, new Set());
  for (const f of files) f.definitions = observations.get(f.path);
  return ledgerRecords(files, files.length, new Set(files)).map(r => r.text ?? '').join('\n');
}

test('read secret.txt: locator only, no definition excerpt', () => {
  const b = build([readCall('secret.txt', SECRET_FILE)]);
  const rendered = fileExcerpt(b, 'secret.txt');
  expect(rendered).toContain('secret.txt');
  expect(rendered).not.toContain('SENSITIVE-VALUE-9z9z');
  expect(rendered).not.toContain('definitions as of');
});

test('read .env with credential-shaped content: no excerpt', () => {
  const b = build([readCall('.env', 'export const API_KEY = "SENSITIVE-VALUE-9z9z";\n')]);
  const rendered = fileExcerpt(b, '.env');
  expect(rendered).not.toContain('SENSITIVE-VALUE-9z9z');
  expect(rendered).not.toContain('definitions as of');
});

test('normal source file: definitions still render (control)', () => {
  const b = build([readCall('src/app.ts', SOURCE_FILE)]);
  const rendered = fileExcerpt(b, 'src/app.ts');
  expect(rendered).toContain('definitions as of');
  expect(rendered).toContain('export const GREETING');
});

test('credential-shaped content in an innocently named file: no excerpt', () => {
  const b = build([readCall('notes.txt', 'export const note = "password=hunter2-very-secret";\n')]);
  const rendered = fileExcerpt(b, 'notes.txt');
  expect(rendered).not.toContain('hunter2-very-secret');
  expect(rendered).not.toContain('definitions as of');
});

test('cat secret.txt recent and old: no output tail (source-aware)', () => {
  const recent = build([{ name: 'bash', args: { command: 'cat secret.txt' }, result: 'SENSITIVE-VALUE-9z9z\n' }, ...fillerCalls(5)]);
  const recentItems = actionItems(recent.manager.getBranch(), recent.indices, () => true, new Set());
  const recentRendered = actionRecords(recentItems, recentItems.length, new Set(recentItems)).map(r => r.text ?? '').join('\n');
  expect(recentRendered).not.toContain('SENSITIVE-VALUE-9z9z');
  expect(recentRendered).toContain('cat secret.txt');

  const old = build([...fillerCalls(40), { name: 'bash', args: { command: 'cat secret.txt' }, result: 'SENSITIVE-VALUE-9z9z\n' }, ...fillerCalls(40, 100)]);
  const oldItems = actionItems(old.manager.getBranch(), old.indices, () => true, new Set());
  const oldRendered = actionRecords(oldItems, oldItems.length, new Set(oldItems)).map(r => r.text ?? '').join('\n');
  expect(oldRendered).not.toContain('SENSITIVE-VALUE-9z9z');
});

test('cat notes.txt with ordinary value still renders its tail (control)', () => {
  const b = build([{ name: 'bash', args: { command: 'cat notes.txt' }, result: 'ORDINARY-NOTE-1\n' }, ...fillerCalls(5)]);
  const items = actionItems(b.manager.getBranch(), b.indices, () => true, new Set());
  const rendered = actionRecords(items, items.length, new Set(items)).map(r => r.text ?? '').join('\n');
  expect(rendered).toContain('ORDINARY-NOTE-1');
});

test('carried summary after a second cut: guard re-applies, no excerpt or tail appears', () => {
  const manager = SessionManager.inMemory('/shared-disclosure-carried');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[], stopReason = 'toolUse') => manager.appendMessage({ role: 'assistant', content, stopReason,
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  const result = (id: string, text: string) => manager.appendMessage({ role: 'toolResult', toolCallId: id,
    toolName: 'bash', content: [{ type: 'text', text }], isError: false, timestamp: stamp() });
  const call = (id: string, command: string) => ({ type: 'toolCall', id, name: 'bash', arguments: { command } });
  const window = 131072, response = 16384;
  const ctx = { sessionManager: manager, cwd: '/shared-disclosure-carried', model: { contextWindow: window, maxTokens: response } } as unknown as ExtensionContext;
  const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
  const reserve = planningReserve(window, bandOf(window - response, DEFAULT_CUT_AT), 1, 12000);
  const cut = (previousSummary?: string) => {
    const before = measure(manager.buildSessionProjection().messages);
    const draft = tuckObservedDraft(tuck, { branchEntries: manager.getBranch(), tokensBefore: before, previousSummary }, ctx, reserve, measure);
    if (!draft.compaction) throw new Error(draft.unavailable);
    return draft.compaction.summary;
  };
  manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: stamp() });
  answer([{ type: 'toolCall', id: 'r0', name: 'read', arguments: { path: 'secret.txt' } }]);
  manager.appendMessage({ role: 'toolResult', toolCallId: 'r0', toolName: 'read', isError: false,
    content: [{ type: 'text', text: SECRET_FILE }], timestamp: stamp() });
  let previous: string | undefined;
  for (let stage = 0; stage < 2; stage++) {
    for (let i = 0; i < 30; i++) {
      answer([call(`f${stage}-${i}`, `echo filler ${stage}-${i}`)]);
      result(`f${stage}-${i}`, `Observed mechanical filler data. ${'filler '.repeat(400)}`);
    }
    const summary = cut(previous);
    expect(summary).not.toContain('SENSITIVE-VALUE-9z9z');
    previous = summary;
  }
});
