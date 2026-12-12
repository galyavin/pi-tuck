import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { ACT_NOW as FROM_COMPACTION, actNowsInARow, firstNoActionInStreak } from '../src/compaction';
import { ACT_NOW, isOperatorInput } from '../src/recovery-turn';

const user = (content: unknown) => ({ role: 'user', content: content as never });

test('isOperatorInput: typed text, steer text, image-only content and empty content are operator input', () => {
 expect(isOperatorInput(user('task'))).toBe(true);
 expect(isOperatorInput(user([{ type: 'text', text: 'x' }]))).toBe(true);
 expect(isOperatorInput(user([{ type: 'image' }]))).toBe(true);
 expect(isOperatorInput(user(''))).toBe(true);
 expect(isOperatorInput(user(undefined))).toBe(true);
});

test('isOperatorInput: the act-now turn is not, as a string or as exactly one text block', () => {
 expect(isOperatorInput(user(ACT_NOW))).toBe(false);
 expect(isOperatorInput(user([{ type: 'text', text: ACT_NOW }]))).toBe(false);
});

test('isOperatorInput: act-now with anything added is operator input (extra text, a leading space, an image, a second block)', () => {
 expect(isOperatorInput(user(ACT_NOW + ' Also fix the tests.'))).toBe(true);
 expect(isOperatorInput(user(' ' + ACT_NOW))).toBe(true);
 expect(isOperatorInput(user([{ type: 'text', text: ACT_NOW }, { type: 'image' }]))).toBe(true);
 expect(isOperatorInput(user([{ type: 'image' }, { type: 'text', text: ACT_NOW }]))).toBe(true);
 expect(isOperatorInput(user([{ type: 'text', text: ACT_NOW }, { type: 'text', text: '' }]))).toBe(true);
 expect(isOperatorInput(user([{ type: 'image', text: ACT_NOW }]))).toBe(true);
});

test('isOperatorInput: other roles are never operator input', () => {
 for (const role of ['assistant', 'toolResult', 'custom', 'bashExecution']) expect(isOperatorInput({ role, content: 'task' })).toBe(false);
});

test('one definition: actNowsInARow and firstNoActionInStreak agree with isOperatorInput on every user message of a branch', () => {
 const msg = (m: unknown) => ({ type: 'message', message: m }) as unknown as SessionEntry;
 const stall = { role: 'assistant', stopReason: 'length', content: [{ type: 'thinking', thinking: 'x' }] };
 const empty = { role: 'assistant', stopReason: 'stop', content: [] };
 const turns = [user('task'), user(ACT_NOW), user([{ type: 'text', text: ACT_NOW }]), user('steer'), user([{ type: 'image' }]), user(ACT_NOW + '!')];
 for (const turn of turns) {
  const operator = isOperatorInput(turn);
  // A user message after a stall counts as an act-now exactly when it is not operator input.
  expect(actNowsInARow([msg(stall), msg(turn), msg(stall)].map((e, i) => ({ ...e, id: String(i) }) as SessionEntry)), JSON.stringify(turn)).toBe(operator ? 0 : 1);
  // It ends a no-action streak exactly when it is operator input: after an empty reply and this turn, a second empty reply is first in its streak only then.
  const branch = [empty, turn, empty].map((m, i) => ({ ...msg(m), id: 'e' + i }) as SessionEntry);
  expect(firstNoActionInStreak(branch, 'e2'), JSON.stringify(turn)).toBe(operator);
 }
});

test('firstNoActionInStreak across a restart: the streak is read from the branch alone', () => {
 const msg = (m: unknown, id: string) => ({ type: 'message', id, message: m }) as unknown as SessionEntry;
 const empty = { role: 'assistant', stopReason: 'stop', content: [] };
 const branch = [msg(user('task'), 'u'), msg(empty, 'r1'), msg(user(ACT_NOW), 'a'), msg(empty, 'r2')];
 expect(firstNoActionInStreak(branch, 'r1')).toBe(true);
 expect(firstNoActionInStreak(branch, 'r2')).toBe(false);
});

test('ACT_NOW is still importable from compaction and is the leaf module\'s constant', () => { expect(FROM_COMPACTION).toBe(ACT_NOW); });

test('import cycle guard: the leaf module imports nothing outside src/tuck/core/content', () => {
 const source = readFileSync(new URL('../src/recovery-turn.ts', import.meta.url), 'utf8');
 const imports = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+["']([^"']+)["']/gm)].map(m => m[1]);
 expect(imports.every(spec => spec === './tuck/core/content.js')).toBe(true);
});

test('compaction.ts decides operator input through the predicate, not through its own text comparison', () => {
 const source = readFileSync(new URL('../src/compaction.ts', import.meta.url), 'utf8');
 // The wire-shape comparison in actNowPayload (a payload, not a message) is the one allowed exception.
 const hits = source.split('\n').filter(l => /textOf\([^)]*\)\s*[!=]==\s*ACT_NOW/.test(l));
 expect(hits).toEqual([]);
});
