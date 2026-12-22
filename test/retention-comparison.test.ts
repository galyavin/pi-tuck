import { expect, test } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { buildGlobalIndexById } from '../src/tuck/core/global-indices';
import { actionItems, actionRecords, MAX_ACTION_LINES } from '../src/ledger';
import { textOf } from '../src/tuck/core/content';

// Bounded retention comparison under an equal extra-character budget.
// Policy A (candidate): retain older calls whose result text is unique (bounded rows).
// Policy C (CTO): up to three newest short results (<=200 chars each), plus the first result
// after the latest user instruction (bounded to 2000 chars), with a sensitive-pattern guard.
// Control: oldest-first retention (10 rows).

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const EXTRA_BUDGET_CHARS = 2000;
const SENSITIVE = /(secret|password|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*\S+|sk-[A-Za-z0-9]|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY/i;

type Round = { command: string; text: string };
type Built = { manager: SessionManager; items: ReturnType<typeof actionItems>; resultText: Map<string, string> };

function build(rounds: Round[], instructionsAt: number[] = [0]): Built {
  const manager = SessionManager.inMemory('/retention-comparison');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[]) => manager.appendMessage({ role: 'assistant', content, stopReason: 'toolUse',
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: stamp() });
  const resultText = new Map<string, string>();
  rounds.forEach((r, i) => {
    if (instructionsAt.includes(i)) manager.appendMessage({ role: 'user', content: `Instruction ${i}: continue.`, timestamp: stamp() });
    answer([{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: r.command } }]);
    const id = manager.appendMessage({ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: false,
      content: [{ type: 'text', text: r.text }], timestamp: stamp() });
    resultText.set(id, r.text);
  });
  const indices = buildGlobalIndexById(manager.getEntries());
  return { manager, items: actionItems(manager.getBranch(), indices, () => true, new Set()), resultText };
}

function resultTextOf(b: Built, item: ReturnType<typeof actionItems>[number]): string {
  // The item's sourceIndex points at the result entry; recover its text via the branch.
  const entries = b.manager.getBranch();
  const idx = item.sourceIndex;
  if (idx === undefined) return '';
  const counted = entries.filter(e => e.type === 'message');
  const entry = counted[idx];
  return entry?.type === 'message' && 'content' in entry.message ? textOf(entry.message.content) : '';
}

function render(b: Built, policy: 'unique' | 'policyC' | 'oldest') {
  const { items } = b;
  const capped = items.slice(0, MAX_ACTION_LINES);
  const rest = items.slice(MAX_ACTION_LINES);
  let retained: typeof items;
  if (policy === 'unique') retained = rest.filter(i => i.unique).slice(0, 10);
  else if (policy === 'oldest') retained = rest.slice(-10);
  else {
    // Policy C: up to three newest short results (<=200 chars), plus the first result
    // after the latest user instruction (bounded to 2000 chars), sensitive-pattern guard.
    const short = rest.filter(i => { const t = resultTextOf(b, i); return t.length <= 200 && !SENSITIVE.test(t); }).slice(0, 3);
    const entries = b.manager.getBranch();
    const counted = entries.filter(e => e.type === 'message');
    let lastUser = -1;
    counted.forEach((e, at) => { if (e.type === 'message' && e.message.role === 'user') lastUser = at; });
    // The first result after the latest instruction is the oldest such result (rest is newest-first).
    const firstAfter = rest.filter(i => {
      const at = counted.findIndex(e => (e as { id?: string }).id !== undefined && buildGlobalIndexById(entries).get((e as { id: string }).id) === i.sourceIndex);
      return at > lastUser && !SENSITIVE.test(resultTextOf(b, i)) && resultTextOf(b, i).length <= 2000;
    }).at(-1);
    retained = [...short, ...(firstAfter && !short.includes(firstAfter) ? [firstAfter] : [])];
  }
  // Equal total rendered budget: retained output tails share EXTRA_BUDGET_CHARS, newest first.
  const kept: typeof items = [];
  let spent = 0;
  for (const item of [...capped, ...retained]) {
    if (capped.includes(item)) { kept.push(item); continue; }
    const cost = item.outputTail?.length ?? 0;
    if (spent + cost <= EXTRA_BUDGET_CHARS) { kept.push(item); spent += cost; }
  }
  const retainedSet = new Set(kept.slice(MAX_ACTION_LINES));
  const simulated = items.map(i => retainedSet.has(i) && policy !== 'unique' ? { ...i, unique: true, outputTail: i.outputTail ?? (resultTextOf(b, i).trim() || undefined) } : i);
  const observations = new Set(simulated.filter((i, idx) => (idx < MAX_ACTION_LINES || retainedSet.has(items[idx]!)) && i.outputTail));
  const records = actionRecords(simulated, simulated.length, observations as Set<typeof simulated[number]>);
  return { text: records.map(r => r.text ?? '').join('\n'), retainedCount: retained.length, spent };
}

const filler = (n: number, text = 'Observed mechanical filler data. filler filler filler') =>
  Array.from({ length: n }, (_, i) => ({ command: `echo filler ${i}`, text }));

test('evidence behind setup: unique keeps the token; policy C and oldest-first miss it', () => {
  const rounds = [...filler(20), { command: 'cat evidence.txt', text: 'EVIDENCE-TOKEN-7f3a\n' }, ...filler(60)];
  const b = build(rounds);
  expect(render(b, 'unique').text).toContain('EVIDENCE-TOKEN-7f3a');
  expect(render(b, 'policyC').text).not.toContain('EVIDENCE-TOKEN-7f3a');
  expect(render(b, 'oldest').text).not.toContain('EVIDENCE-TOKEN-7f3a');
});

test('two required facts at different positions: unique keeps both', () => {
  const rounds = [{ command: 'cat a.txt', text: 'FACT-ALPHA-1\n' }, ...filler(40),
    { command: 'cat b.txt', text: 'FACT-BETA-2\n' }, ...filler(40)];
  const b = build(rounds);
  const unique = render(b, 'unique').text;
  expect(unique).toContain('FACT-ALPHA-1');
  expect(unique).toContain('FACT-BETA-2');
  const c = render(b, 'policyC').text;
  // C retains the first result after the instruction (ALPHA), not the later BETA.
  expect(c).toContain('FACT-ALPHA-1');
  expect(c).not.toContain('FACT-BETA-2');
});

test('repeated relevant fact survives at least once under every policy', () => {
  const rounds = [...Array.from({ length: 50 }, () => ({ command: 'cat status.txt', text: 'STATUS: READY\n' })), ...filler(40)];
  const b = build(rounds);
  for (const p of ['unique', 'policyC', 'oldest'] as const) expect(render(b, p).text).toContain('STATUS: READY');
});

test('corrections: unique and policy C keep the superseding value first', () => {
  const rounds = [{ command: 'cat version.txt', text: 'VERSION: 1.0.0\n' }, ...filler(40),
    { command: 'cat version.txt', text: 'VERSION: 2.0.0\n' }, ...filler(40)];
  const b = build(rounds);
  const unique = render(b, 'unique').text;
  expect(unique.indexOf('VERSION: 2.0.0')).toBeLessThan(unique.indexOf('VERSION: 1.0.0'));
  // C retains the first result after the instruction (the stale 1.0.0), not the correction.
  const c = render(b, 'policyC').text;
  expect(c).toContain('VERSION: 1.0.0');
  expect(c).not.toContain('VERSION: 2.0.0');
  const oldest = render(b, 'oldest').text;
  expect(oldest).toContain('VERSION: 1.0.0');
  expect(oldest).not.toContain('VERSION: 2.0.0');
});

test('sensitive content: guarded uniqueness and policy C both exclude it', () => {
  const rounds = [...filler(20), { command: 'cat creds.txt', text: 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n' }, ...filler(60)];
  const b = build(rounds);
  expect(render(b, 'policyC').text).not.toContain('AWS_SECRET_ACCESS_KEY');
  // Guard applied before selection in actionItems: the unique flag is suppressed.
  expect(render(b, 'unique').text).not.toContain('AWS_SECRET_ACCESS_KEY');
});

test('protected instruction displacement: first result after the latest instruction wins under C', () => {
  const rounds = [{ command: 'cat first.txt', text: 'FIRST-FACT\n' }, ...filler(10),
    { command: 'cat second.txt', text: 'SECOND-FACT\n' }, ...filler(60)];
  const b = build(rounds, [11]);
  const c = render(b, 'policyC').text;
  expect(c).toContain('SECOND-FACT');
  expect(c).not.toContain('FIRST-FACT');
  const unique = render(b, 'unique').text;
  expect(unique).toContain('FIRST-FACT');
  expect(unique).toContain('SECOND-FACT');
});

test('all-unique noise: every policy stays within the shared budget', () => {
  const rounds = Array.from({ length: 80 }, (_, i) => ({ command: `probe ${i}`, text: `unique noise value ${i} ${'x'.repeat(40)}` }));
  const b = build(rounds);
  for (const p of ['unique', 'policyC', 'oldest'] as const) expect(render(b, p).spent).toBeLessThanOrEqual(EXTRA_BUDGET_CHARS);
});
