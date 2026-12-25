import { expect, test } from 'vitest';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { CALIBRATION_WINDOW, seedWindow } from '../src/compaction';
import { drive, edge, expectFactor, guarded, CAPACITY, KEY, MODEL, stamp, reporting, sessionWith, stampWindow, SUMMARY } from './calibration-fixture';

const TYPE = 'pi-tuck-calibration';
const entries = (manager: ReturnType<typeof sessionWith>['manager']) => manager.getBranch().filter(e => e.type === 'custom' && e.customType === TYPE);

test('D7: a paired reply before any cut saves only the identity and rolling window, and a cold instance restores it', async () => {
 const { manager } = sessionWith([]), d = await drive(manager);
 try {
  await d.start(); await d.offer(10000); await d.reply(reporting(12500));
  expect(entries(manager).map(e => e.type === 'custom' && e.data)).toEqual([{ calibrationIdentity: KEY, calibrationWindow: [1, 1.25] }]);
 } finally { await d.close(); }
 const factors: number[] = [], cold = await drive(manager, { observeBudget: b => factors.push(b.factor) });
 try { await cold.start(); await cold.offer(10000); expect(factors).toEqual([1.25]); }
 finally { await cold.close(); }
});

test('overflow calibration also survives a cold instance', async () => {
 const { manager } = sessionWith([]), d = await drive(manager);
 const bound = (MODEL.contextWindow + 1) / 220000;
 try {
  await d.start(); await d.offer(220000);
  await d.reply({ stopReason: 'error', errorMessage: 'Your input exceeds the context window of this model.' });
  expect(seedWindow(manager.getBranch(), KEY)).toEqual([1, bound]);
 } finally { await d.close(); }
});

test('a run of turns with a stable full window writes no calibration entries', async () => {
 const { manager } = sessionWith([stampWindow(Array(CALIBRATION_WINDOW).fill(1.25))]), d = await drive(manager);
 try {
  await d.start();
  for (let i = 0; i < 12; i++) { await d.offer(10000); await d.reply(reporting(12500)); }
  expect(entries(manager)).toEqual([]);
 } finally { await d.close(); }
});

test('a changed aging window is saved even while its maximum stays unchanged', async () => {
 const { manager } = sessionWith([stampWindow([1.3, 1.1])]), d = await drive(manager);
 try {
  await d.start(); await d.offer(10000); await d.reply(reporting(11000));
  expect(entries(manager)).toHaveLength(1);
  expect(seedWindow(manager.getBranch(), KEY)).toEqual([1.3, 1.1, 1.1]);
 } finally { await d.close(); }
});

test('D8: a full window of 1.5 plus a paired 2.0 is saved', async () => {
 const { manager } = sessionWith([stampWindow(Array(CALIBRATION_WINDOW).fill(1.5))]), d = await drive(manager);
 try {
  await d.start(); await d.offer(10000); await d.reply(reporting(20000));
  expect(entries(manager)).toHaveLength(1);
  expect(seedWindow(manager.getBranch(), KEY, MODEL.contextWindow).at(-1)).toBe(2);
 } finally { await d.close(); }
});

test('writes compare the seed after the clamps (a full window that is already what a cold start reads writes nothing)', async () => {
 const { manager } = sessionWith([stampWindow(Array(CALIBRATION_WINDOW).fill(1.5))]), d = await drive(manager);
 try {
  await d.start(); await d.offer(10000); await d.reply(reporting(15000));
  expect(entries(manager)).toEqual([]);
 } finally { await d.close(); }
});

test('the newest calibration or compaction wins, sibling entries never seed, and tree moves reseed the active branch', async () => {
 const { manager, first } = sessionWith([stampWindow([1.1])]);
 const kept = manager.getLeafId()!;
 manager.appendCustomEntry(TYPE, { calibrationIdentity: KEY, calibrationWindow: [1.4] });
 expect(seedWindow(manager.getBranch(), KEY)).toEqual([1.4]);
 manager.appendCompaction(SUMMARY, first, 1000, stampWindow([1.2]), true);
 expect(seedWindow(manager.getBranch(), KEY)).toEqual([1.2]);
 const factors: number[] = [], d = await drive(manager, { observeBudget: b => factors.push(b.factor) });
 try {
  await d.start(); await d.offer(10000);
  manager.branch(kept); await d.emit('session_tree', {}); await d.offer(10000);
  expect(factors).toEqual([1.2, 1.1]);
 } finally { await d.close(); }
});

test('a private calibration entry never enters the model projection', () => {
 const { manager } = sessionWith([]), before = manager.buildSessionProjection().messages;
 manager.appendCustomEntry(TYPE, { calibrationIdentity: KEY, calibrationWindow: [1.25] });
 expect(manager.buildSessionProjection().messages).toEqual(before);
});

// D8: live and cold agree on the ratio a paired reply earned.
const factorOf = async (manager: SessionManager) => {
 const f: number[] = [], d = await drive(manager, { observeBudget: b => f.push(b.factor) });
 try { await d.start(); await d.offer(10000); return f.at(-1); } finally { await d.close(); }
};

test('D8: a paired 2.0 gives the same next decision live and after a cold restart', async () => {
 const { manager } = sessionWith([]), d = await drive(manager);
 try {
  await d.start(); await d.offer(10000); await d.reply(reporting(20000));
  const before = d.errors.length; await d.offer(edge(2) + 1);
  expect(d.errors.slice(before).map(String).join(' ')).toContain(CAPACITY);
 } finally { await d.close(); }
 expect(await guarded(manager, edge(2), async () => {})).toEqual([]);
 expect((await guarded(manager, edge(2) + 1, async () => {})).join(' ')).toContain(CAPACITY);
 await expectFactor(2, manager, 'cold');
 expect(await factorOf(manager)).toBe(2);
});

test('D8: ratios around the old ceiling agree live and cold', async () => {
 for (const r of [0.8, 1, 1.25, 1.5, 1.51, 1.99, 2, 3]) {
  const { manager } = sessionWith([]), f: number[] = [], d = await drive(manager, { observeBudget: b => f.push(b.factor) });
  try { await d.start(); await d.offer(10000); await d.reply(reporting(Math.round(10000 * r))); await d.offer(10000); } finally { await d.close(); }
  expect(await factorOf(manager), `ratio ${r}`).toBe(f.at(-1));
  expect(f.at(-1)).toBeCloseTo(Math.max(1, r), 10);
 }
});

test('D8: a stale outlier expires identically live and cold: it leaves after 32 later learned values (pair 33, counting the outlier), not before', async () => {
 for (const [pairs, expected] of [[CALIBRATION_WINDOW, 2], [CALIBRATION_WINDOW + 1, 1.1]] as const) {
  const { manager } = sessionWith([]), f: number[] = [], d = await drive(manager, { observeBudget: b => f.push(b.factor) });
  try {
   await d.start();
   for (let i = 0; i < pairs; i++) { await d.offer(10000); await d.reply(reporting(i === 0 ? 20000 : 11000)); }
   await d.offer(10000);
  } finally { await d.close(); }
  expect(f.at(-1), `live, ${pairs} pairs`).toBeCloseTo(expected, 10);
  expect(await factorOf(manager), `cold, ${pairs} pairs`).toBeCloseTo(expected, 10);
 }
});

test('D8: model switch ignores another model\'s receipt, and switching back restores the ratio', async () => {
 const { manager } = sessionWith([]);
 manager.appendCustomEntry(TYPE, { calibrationIdentity: JSON.stringify(['x', 'y', 'z']), calibrationWindow: [2] });
 expect(await factorOf(manager)).toBe(1);
 manager.appendCustomEntry(TYPE, { calibrationIdentity: KEY, calibrationWindow: [2] });
 expect(await factorOf(manager)).toBe(2);
});

test('D8: return to a branch restores the branch\'s own ratios', async () => {
 const { manager, first } = sessionWith([stampWindow([1.8])]);
 const a = manager.getLeafId()!;
 manager.branch(first); manager.appendCompaction(SUMMARY, first, 1000, stampWindow([1.2]), true);
 const b = manager.getLeafId()!;
 const f: number[] = [], d = await drive(manager, { observeBudget: x => f.push(x.factor) });
 try {
  await d.start(); await d.offer(10000);
  manager.branch(a); await d.emit('session_tree', {}); await d.offer(10000);
  manager.branch(b); await d.emit('session_tree', {}); await d.offer(10000);
  expect(f).toEqual([1.2, 1.8, 1.2]);
 } finally { await d.close(); }
});

test('D8: the pre-cut observation (no compaction entry, only the custom receipt) survives a restart', async () => {
 const { manager } = sessionWith([]), d = await drive(manager);
 try { await d.start(); await d.offer(10000); await d.reply(reporting(20000)); } finally { await d.close(); }
 expect(await factorOf(manager)).toBe(2);
});

test('D8: restore stays bounded by the given bound; a non-number invalidates the window', () => {
 const w = (v: unknown, bound?: number) => seedWindow(sessionWith([stampWindow(v)]).manager.getBranch(), KEY, bound);
 expect(w([9, -2, 1.2, 1.5, Number.MAX_VALUE], 3)).toEqual([3, 0, 1.2, 1.5, 3]);
 expect(w([9, -2, 1.2, 1.5, Number.MAX_VALUE])).toEqual([1.5, 0, 1.2, 1.5, 1.5]);
 expect(w([9, 'x'], 3)).toEqual([1]);
 // The legacy single factor stays at the ceiling whatever the bound.
 expect(seedWindow(sessionWith([stamp(7)]).manager.getBranch(), KEY, 100)).toEqual([1.5]);
});

test('D8: the compactor itself passes the model window (a stored 1.8 is not clamped to 1.5)', async () => {
 expect(await factorOf(sessionWith([stampWindow([1.8])]).manager)).toBe(1.8);
});

test('D8 recovery: a session refused at ratio 9 stays refused after Resume, a refusal adds no pair, and a total input of 10k still passes (l4recover)', async () => {
 const { manager } = sessionWith([]), d = await drive(manager);
 try {
  await d.start(); await d.offer(10000); await d.reply(reporting(90000));
  await d.offer(110000);
  expect(d.errors.map(String).join(' ')).toContain(CAPACITY);
 } finally { await d.close(); }
 expect(seedWindow(manager.getBranch(), KEY, MODEL.contextWindow)).toEqual([1, 9]);
 expect((await guarded(manager, 110000)).join(' ')).toContain(CAPACITY);
 expect(await guarded(manager, 10000)).toEqual([]);
 expect(await factorOf(manager)).toBe(9);
});
