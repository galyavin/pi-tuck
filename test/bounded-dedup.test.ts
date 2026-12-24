import { expect, test } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { buildGlobalIndexById } from '../src/tuck/core/global-indices';
import { actionItems, actionRecords } from '../src/ledger';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

type Round = { command: string; blocks: string[] };

function build(rounds: Round[]) {
  const manager = SessionManager.inMemory('/bounded-dedup');
  let clock = 1700000000000;
  const stamp = () => clock += 1000;
  const answer = (content: unknown[]) => manager.appendMessage({ role: 'assistant', content, stopReason: 'toolUse',
    timestamp: stamp(), api: 'openai-completions', provider: 'probe', model: 'probe', usage } as never);
  manager.appendMessage({ role: 'user', content: 'Do the work, then report.', timestamp: stamp() });
  rounds.forEach((r, i) => {
    answer([{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: r.command } }]);
    manager.appendMessage({ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: false,
      content: r.blocks.map(text => ({ type: 'text', text })), timestamp: stamp() });
  });
  return actionItems(manager.getBranch(), buildGlobalIndexById(manager.getEntries()), () => true, new Set());
}

const renderAll = (items: ReturnType<typeof actionItems>) =>
  actionRecords(items, items.length, new Set(items)).map(r => r.text ?? '').join('\n');

const filler = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => ({ command: `echo filler ${start + i}`, blocks: [`filler ${start + i}`] }));

test('credential spanning a block boundary blocks retention', () => {
  // The secret token is split across two text blocks; the streaming scan's
  // carryover must catch it, so the item is never unique and shows no tail.
  const rounds = [...filler(40), { command: 'cat creds.txt', blocks: ['api_key=sk-abc', 'defgh12345678 rest'] }, ...filler(40)];
  const items = build(rounds);
  const target = items.find(item => item.text.includes('cat creds.txt'))!;
  expect(target.unique).toBeUndefined();
  expect(target.outputTail).toBeUndefined();
  expect(renderAll(items)).not.toContain('sk-abcdef');
});

test('credential in a later block of a multi-block result blocks retention', () => {
  const rounds = [...filler(40), { command: 'dump', blocks: ['harmless first block', 'password=hunter2'] }, ...filler(40)];
  const items = build(rounds);
  const target = items.find(item => item.text.includes('dump'))!;
  expect(target.unique).toBeUndefined();
});

test('many empty blocks count separators toward the exact-key bound', () => {
  // 1100 empty blocks join to 1099 separator chars (> 1024): the fingerprint
  // path must still dedup identical results and distinguish different ones.
  const empty = Array.from({ length: 1100 }, () => '');
  const rounds = [...filler(40), { command: 'empties a', blocks: empty }, { command: 'empties b', blocks: empty },
    { command: 'empties c', blocks: [...empty, 'x'] }, ...filler(10)];
  const items = build(rounds);
  // Newest first: c (with 'x'), then b, then a - a duplicates b.
  const byText = (cmd: string) => items.find(item => item.text.includes(cmd))!;
  expect(byText('empties c').unique).toBe(true);
  expect(byText('empties b').unique).toBe(true);
  expect(byText('empties a').unique).toBeUndefined();
});

test('forced same-fingerprint distinct content stays distinct', () => {
  // Two 1200-char texts with identical length, head, tail and FNV hash
  // (mids '7yzl' and 'e6ap' collide at 582911451): the fingerprint alone
  // must not suppress the second; exact comparison decides.
  const mk = (mid: string) => 'H'.repeat(256) + mid + 'M'.repeat(688) + 'T'.repeat(256);
  const rounds = [...filler(40), { command: 'collide a', blocks: [mk('7yzl')] }, { command: 'collide b', blocks: [mk('e6ap')] }, ...filler(10)];
  const items = build(rounds);
  const byText = (cmd: string) => items.find(item => item.text.includes(cmd))!;
  expect(byText('collide b').unique).toBe(true);
  expect(byText('collide a').unique).toBe(true);
});

test('identical large content is suppressed on the second occurrence', () => {
  const big = 'Q'.repeat(2000);
  const rounds = [...filler(40), { command: 'big a', blocks: [big] }, { command: 'big b', blocks: [big] }, ...filler(10)];
  const items = build(rounds);
  const byText = (cmd: string) => items.find(item => item.text.includes(cmd))!;
  // Newest first: 'big b' is the newest occurrence, 'big a' duplicates it.
  expect(byText('big b').unique).toBe(true);
  expect(byText('big a').unique).toBeUndefined();
});

test('same joined content across different block splits is a duplicate', () => {
  const rounds = [...filler(40), { command: 'split a', blocks: ['ab', 'cd'] }, { command: 'split b', blocks: ['ab\ncd'] }, ...filler(10)];
  const items = build(rounds);
  const byText = (cmd: string) => items.find(item => item.text.includes(cmd))!;
  expect(byText('split b').unique).toBe(true);
  expect(byText('split a').unique).toBeUndefined();
});

test('duplicate of a cap item beyond the cap is not retained', () => {
  // Newest first: filler(35, 100) fills the cap; the dup (rank 35) repeats
  // the newest cap item's text, so it is an older duplicate.
  const rounds = [...filler(30), { command: 'echo dup', blocks: ['filler 100'] }, ...filler(35, 100)];
  const items = build(rounds);
  const dup = items.find(item => item.text.includes('echo dup'))!;
  expect(dup.unique).toBeUndefined();
});
