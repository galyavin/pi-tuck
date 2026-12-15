import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, test } from 'vitest';
import { projectedConversationTokens, type Messages } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';
import { answer, call, ctxOf, reply, say } from './fork-fixture';
import { setWorkingFileReader } from '../src/working-set';

afterEach(() => setWorkingFileReader());
const state = '{"other":"pending","enabled":false}';

// The large report crosses the native tail boundary. With longer earlier replies,
// its excerpt no longer fits the summary, but the complete state read still fits.
function plan(padding: number, changed: false | 'prefix' | 'tail' | 'shell' | 'absent' | 'external' | 'over' | 'first' | 'older' = false) {
 setWorkingFileReader(path => {
  if (path !== '/fixture/state.json' || changed === 'absent') return undefined;
  if (changed === 'prefix') return '{}';
  return changed === 'shell' || changed === 'external' ? '{"other":"replaced"}' : state;
 });
 const m = SessionManager.inMemory('/fixture');
 const checked = 'Checked. ' + 'x'.repeat(padding);
 for (let i = 0; i < 6; i++) {
  say(m, 'Inspect batch ' + i);
  call(m, 'batch' + i, 'cat batch' + i, 'data\n'.repeat(1600));
  reply(m, checked);
 }
 const prompt = say(m, 'Preserve all other fields in state.json.');
 function file(name: 'read' | 'write', args: Record<string, string>, text: string) {
  m.appendMessage(answer([{ type: 'toolCall', name, id: name, arguments: { path: 'state.json', ...args } }], 'toolUse'));
  return m.appendMessage({ role: 'toolResult', toolCallId: name, toolName: name, isError: false, content: [{ type: 'text', text }], timestamp: 0 });
 }
 const read = file('read', {}, state);
 const readCall = m.getBranch().at(-2)!.id;
 if (changed === 'prefix') file('write', { content: '{}' }, 'Saved.');
 if (changed === 'shell') m.appendMessage({role: 'bashExecution', command: 'cp next.json state.json', output: '',
  exitCode: 0, cancelled: false, truncated: false, timestamp: 0});
 if (changed !== 'first') {
  const start = changed === 'older' ? reply(m, 'Inspection complete.') : readCall;
  m.appendCompaction('Prior work.', start, 12000, {}, true);
 }
 call(m, 'big', 'cat report', 'report line\n'.repeat(2400));
 call(m, 'tail', changed === 'tail' ? 'touch state.json' : 'cat detail', 'detail\n'.repeat(1150));
 const ctx = ctxOf(m, 32768);
 const measure = (messages: Messages) => changed === 'over' &&
  messages.some(m => m.role === 'compactionSummary' && m.summary.includes('Kept-read: read state.json')) ?
  4097 : projectedConversationTokens(messages, ctx);
 const branchEntries = m.getBranch();
 const result = tuckObservedDraft(tuck, {
  branchEntries, tokensBefore: measure(m.buildSessionProjection().messages), keepRecentTokens: 4096, protectedPromptEntryId: prompt,
 }, ctx, 23976, measure);
 if (!result.compaction) throw Error(result.unavailable);
 const { summary, firstKeptEntryId } = result.compaction;
 expect(firstKeptEntryId).toBe(branchEntries.at(-2)!.id);
 expect(result.after).toBeLessThanOrEqual(4096);
 expect(summary.split(checked)).toHaveLength(7);
 return { summary, index: tuck.buildGlobalIndexById(m.getEntries()).get(read)! };
}

test('an unused crossing reservation admits the whole read without expanding old output tails', () => {
 const { summary, index } = plan(700);
 expect(summary).not.toContain('Kept-round:');
 expect(summary.match(/output: tuck_recall/g)).toHaveLength(7);
 expect(summary).not.toContain('report line');
 expect(summary).not.toContain('data\\n');
 expect(summary).toContain('#' + index + ' Kept-read: read state.json');
 expect(summary.split(state)).toHaveLength(2);
});

test('a crossing that fits retains its report alongside the read', () => {
 const { summary } = plan(100);
 expect(summary).toContain('Kept-round:');
 expect(summary).toContain('report line');
 expect(summary).toContain(state);
});

test('unused space cannot restore an obsolete read after a write', () => {
 const { summary } = plan(700, 'prefix');
 expect(summary).not.toContain('Kept-round:');
 expect(summary).toContain('wrote/edited state.json');
 expect(summary).not.toContain('Kept-read: read state.json');
 expect(summary).not.toContain(state);
});

// Eval's counterexample. Escaping the export in a summary costs more than
// retaining it natively. Spending the reservation early would lose the hold.
test('the native tail can still extend over a round too costly to serialize', () => {
 const m = SessionManager.inMemory('/fresh');
 say(m, 'Inspect catalog layouts.');
 for (let j = 0; j < 4; j++) {
  call(m, 'batch' + j, 'catalog section ' + j, ('Batch ' + j + ' row 0000 released for local preview.\n').repeat(1000));
 }
 m.appendMessage(answer([{ type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'styles.txt' } }], 'toolUse'));
 m.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: 'read', isError: false, timestamp: 0,
  content: [{ type: 'text', text: 'PINE-OLD\n' + 'style OK\n'.repeat(880) }] });
 const firstKept = reply(m, 'Styles checked.');
 say(m, 'Inspect the queue. Use the actual hold row from the latest export before clearing Juniper. Do not change anything.');
 const rows = ('\\'.repeat(24) + 'A'.repeat(16) + '\n').repeat(615);
 call(m, 'export', 'print queue', rows + 'HOLD-JUNIPER: awaiting approval\n' + rows);
 call(m, 'end', 'check receipt', 'END-RECEIPT');
 const ctx = ctxOf(m, 65536);
 const measure = (messages: Messages) => projectedConversationTokens(messages, ctx);
 const result = tuckObservedDraft(tuck, {
  branchEntries: m.getBranch(), tokensBefore: measure(m.buildSessionProjection().messages), keepRecentTokens: 20000,
 }, ctx, 65536 - 51000, measure);
 if (!result.compaction) throw Error(result.unavailable);
 const { summary, firstKeptEntryId, details, tokensBefore } = result.compaction;
 expect(firstKeptEntryId).toBe(firstKept);
 m.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, true);
 const visible = JSON.stringify(m.buildSessionProjection().messages);
 expect(visible).toContain('HOLD-JUNIPER: awaiting approval');
 expect(visible).toContain('END-RECEIPT');
 expect(visible).not.toContain('PINE-OLD');
});

test('a mutation in the native tail blocks an extra read from the summary prefix', () => {
 const { summary } = plan(700, 'tail');
 expect(summary).toContain('read state.json');
 expect(summary).not.toContain('Kept-round:');
 expect(summary).not.toContain('Kept-read: read state.json');
 expect(summary).not.toContain(state);
});

test.each(['shell', 'external', 'absent', 'over'] as const)(
 'a read needs matching current text and a measured fit (%s)', cause => {
  const {summary} = plan(700, cause);
  expect(summary).toContain('read state.json');
  expect(summary).not.toContain('Kept-round:');
  expect(summary).not.toContain('Kept-read: read state.json');
  expect(summary).not.toContain(state);
 });

test.each(['first', 'older'] as const)('no extra read on a first cut or from an old prefix (%s)', cause => {
 const {summary} = plan(700, cause);
 expect(summary).toContain('read state.json');
 expect(summary).not.toContain('Kept-read: read state.json');
 expect(summary).not.toContain(state);
});
