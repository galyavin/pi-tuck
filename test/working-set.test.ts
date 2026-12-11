import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { SessionManager, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { projectedConversationTokens } from '../src/budget';
import { tuck, tuckObservedDraft } from '../src/tuck';
import { CLOSING_INSTRUCTION, DIALOGUE_SUFFIX, WORKING_FILES_INSTRUCTION } from '../src/tuck/core/format';
import { parseRecords, splitSummary } from '../src/tuck/core/transcript';
import { readPath, setWorkingFileReader } from '../src/working-set';

const answer = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant', content, stopReason,
	api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 0,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as never;
type Read = { path: string; text: string; args?: Record<string, unknown> };
/** A write or edit call: `at` says where it sits (before the large outputs, or after them in the native tail); `error` makes its result an error. */
type Touch = { name: 'write' | 'edit'; path: string; at: 'prefix' | 'tail'; error?: boolean };
type Extra = { touches?: Touch[]; tailReads?: Read[]; promptAfterTouches?: boolean };
const dirs: string[] = [];
afterEach(() => { setWorkingFileReader(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/** A session in a real folder: the reads in its compacted prefix, then large outputs that make the cut useful. */
function fixture(reads: Read[], files: Record<string, string>, window = 131072, extra: Extra = {}) {
	const cwd = mkdtempSync(join(tmpdir(), 'working-set-'));
	dirs.push(cwd);
	for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
	const manager = SessionManager.inMemory(cwd);
	manager.getHeader()!.cwd = cwd;
	manager.appendMessage({ role: 'user', content: 'Fix the recorded files.', timestamp: 0 });
	const readCall = (read: Read, id: string) => {
		manager.appendMessage(answer([{ type: 'toolCall', id, name: 'read', arguments: read.args ?? { path: read.path } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, content: [{ type: 'text', text: read.text }], timestamp: 0 });
	};
	const touchCalls = (at: Touch['at']) => (extra.touches ?? []).forEach((touch, i) => {
		if (touch.at !== at) return;
		const id = `t${at}${i}`, args = touch.name === 'write' ? { path: touch.path, content: 'new text' } : { path: touch.path, edits: [{ oldText: 'a', newText: 'b' }] };
		manager.appendMessage(answer([{ type: 'toolCall', id, name: touch.name, arguments: args }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: touch.name, isError: !!touch.error, content: [{ type: 'text', text: 'ok' }], timestamp: 0 });
	});
	reads.forEach((read, i) => readCall(read, `r${i}`));
	touchCalls('prefix');
	if (extra.promptAfterTouches) manager.appendMessage({ role: 'user', content: 'Now the next request.', timestamp: 0 });
	for (let i = 0; i < 8; i++) {
		manager.appendMessage(answer([{ type: 'toolCall', id: `b${i}`, name: 'bash', arguments: { command: `step ${i}` } }], 'toolUse'));
		manager.appendMessage({ role: 'toolResult', toolCallId: `b${i}`, toolName: 'bash', isError: false,
			content: [{ type: 'text', text: 'recorded output\n'.repeat(1500) }], timestamp: 0 });
		manager.appendMessage(answer([{ type: 'text', text: `Finished step ${i}.` }]));
	}
	touchCalls('tail');
	(extra.tailReads ?? []).forEach((read, i) => readCall(read, `tr${i}`));
	if (!extra.touches) manager.appendMessage({ role: 'user', content: 'Continue the task.', timestamp: 0 });
	const ctx = { cwd, sessionManager: manager, model: { contextWindow: window, maxTokens: 8192 } } as unknown as ExtensionContext;
	const measure = (messages: Parameters<typeof projectedConversationTokens>[0]) => projectedConversationTokens(messages, ctx);
	return { cwd, manager, ctx, measure };
}
function draftOf(s: ReturnType<typeof fixture>, reserve = 8192) {
	const draft = tuckObservedDraft(tuck, { branchEntries: s.manager.getBranch(), tokensBefore: s.measure(s.manager.buildSessionProjection().messages) }, s.ctx, reserve, s.measure);
	if (!draft.compaction) throw new Error(draft.unavailable);
	return draft.compaction;
}
const closingOf = (summary: string) => splitSummary(summary)!.closing;
const keptReads = (summary: string) => parseRecords(splitSummary(summary)!.body).filter(r => r.kind === 'section' && r.title === 'Kept-read');
const SOURCE = 'export function a() {\n\treturn "a\\\\b";\n}\n';

test('a re-read file that is unchanged on disk is carried raw, after the closing words, and only its re-read rule is dropped', () => {
	const s = fixture([{ path: 'a.ts', text: SOURCE }, { path: 'a.ts', text: SOURCE }], { 'a.ts': SOURCE });
	const { summary, details } = draftOf(s);
	const closing = closingOf(summary);
	expect(closing.startsWith('\n\n---\n\n' + WORKING_FILES_INSTRUCTION)).toBe(true);
	expect(WORKING_FILES_INSTRUCTION).not.toBe(CLOSING_INSTRUCTION);
	expect(WORKING_FILES_INSTRUCTION).toContain('unless it is one of the working files below');
	// Verbatim: real line breaks and backslashes, so the text can be quoted exactly in an edit.
	expect(closing).toContain(`<file path="a.ts">\n${SOURCE}\n</file>`);
	expect(keptReads(summary)).toEqual([]);
	expect((details as { workingSet?: unknown }).workingSet).toEqual({ carried: ['a.ts'], offered: 1, rejected: 0 });
});

test('a file read once is not a working file: it keeps the escaped kept read and the plain closing', () => {
	const s = fixture([{ path: 'a.ts', text: SOURCE }], { 'a.ts': SOURCE });
	const { summary, details } = draftOf(s);
	expect(closingOf(summary)).toBe(DIALOGUE_SUFFIX);
	expect(keptReads(summary)).toHaveLength(1);
	expect((details as { workingSet?: unknown }).workingSet).toBeUndefined();
});

test('a file changed on disk since its last read is rejected, whatever changed it', () => {
	// No edit or write is recorded: a shell command or generator changed it. The disk check alone catches it.
	const s = fixture([{ path: 'a.ts', text: SOURCE }, { path: 'a.ts', text: SOURCE }], { 'a.ts': SOURCE + '// regenerated\n' });
	const { summary, details } = draftOf(s);
	expect(closingOf(summary)).toBe(DIALOGUE_SUFFIX);
	expect((details as { workingSet?: unknown }).workingSet).toEqual({ carried: [], offered: 0, rejected: 1 });
});

test('a missing file is rejected', () => {
	const s = fixture([{ path: 'gone.ts', text: SOURCE }, { path: 'gone.ts', text: SOURCE }], {});
	expect((draftOf(s).details as { workingSet?: unknown }).workingSet).toEqual({ carried: [], offered: 0, rejected: 1 });
});

test.each([{ offset: 1 }, { limit: 50 }])('a last read that is partial is never carried, even after a whole read: %j', partial => {
	const s = fixture([{ path: 'a.ts', text: SOURCE }, { path: 'a.ts', text: SOURCE, args: { path: 'a.ts', ...partial } }], { 'a.ts': SOURCE });
	const { summary, details } = draftOf(s);
	expect(closingOf(summary)).toBe(DIALOGUE_SUFFIX);
	expect((details as { workingSet?: unknown }).workingSet).toBeUndefined();
});

test('a truncated whole read never matches the file on disk', () => {
	const big = 'line\n'.repeat(3000), shown = 'line\n'.repeat(2000) + '\n[Showing lines 1-2000 of 3001. Use offset=2001 to continue.]';
	const s = fixture([{ path: 'big.txt', text: shown }, { path: 'big.txt', text: shown }], { 'big.txt': big });
	expect((draftOf(s).details as { workingSet?: unknown }).workingSet).toEqual({ carried: [], offered: 0, rejected: 1 });
});

test('working files rank by reads, then by the most recent last read', () => {
	const files = { 'a.ts': 'a\n', 'b.ts': 'b\n', 'c.ts': 'c\n' };
	const s = fixture([{ path: 'a.ts', text: 'a\n' }, { path: 'b.ts', text: 'b\n' }, { path: 'c.ts', text: 'c\n' }, { path: 'b.ts', text: 'b\n' },
		{ path: 'a.ts', text: 'a\n' }, { path: 'b.ts', text: 'b\n' }, { path: 'c.ts', text: 'c\n' }], files);
	expect((draftOf(s).details as { workingSet?: { carried: string[] } }).workingSet!.carried).toEqual(['b.ts', 'c.ts', 'a.ts']);
});

test('the working set is paid for from the summary: the native tail is the same with or without it, and a file over the allowance is skipped whole', () => {
	const huge = 'h'.repeat(60_000) + '\n', small = 'small\n';
	const reads = [{ path: 'huge.txt', text: huge }, { path: 'huge.txt', text: huge }, { path: 'huge.txt', text: huge }, { path: 's.ts', text: small }, { path: 's.ts', text: small }];
	const s = fixture(reads, { 'huge.txt': huge, 's.ts': small }, 32768);
	const withCarry = draftOf(s, 16384);
	expect((withCarry.details as { workingSet?: { carried: string[] } }).workingSet!.carried).toEqual(['s.ts']);
	setWorkingFileReader(() => undefined);
	const without = draftOf(s, 16384);
	expect(closingOf(without.summary)).toBe(DIALOGUE_SUFFIX);
	expect(withCarry.firstKeptEntryId).toBe(without.firstKeptEntryId);
});

const carriedOf = (s: ReturnType<typeof fixture>, reserve?: number) => (draftOf(s, reserve).details as { workingSet?: { carried: string[]; offered: number; rejected: number } }).workingSet;
const NEW = 'export const a = 1;\n';

test('a file the agent edited since the last prompt is carried whole with its current disk text', () => {
	const s = fixture([{ path: 'a.ts', text: SOURCE }], { 'a.ts': NEW }, 131072, { touches: [{ name: 'edit', path: 'a.ts', at: 'prefix' }] });
	const { summary, details } = draftOf(s);
	expect(closingOf(summary)).toContain(`<file path="a.ts">\n${NEW}\n</file>`);
	expect((details as { workingSet?: unknown }).workingSet).toEqual({ carried: ['a.ts'], offered: 1, rejected: 0 });
	expect(keptReads(summary)).toEqual([]);
});

test('a file the agent wrote and never read is carried; a file that cannot be read is skipped without being rejected', () => {
	const s = fixture([], { 'w.ts': NEW }, 131072, { touches: [{ name: 'write', path: 'w.ts', at: 'prefix' }, { name: 'write', path: 'gone.ts', at: 'prefix' }] });
	expect(carriedOf(s)).toEqual({ carried: ['w.ts'], offered: 1, rejected: 0 });
});

test('a failed write or edit changes nothing, so it does not make a working file', () => {
	const s = fixture([], { 'w.ts': NEW }, 131072, { touches: [{ name: 'edit', path: 'w.ts', at: 'prefix', error: true }] });
	expect(carriedOf(s)).toBeUndefined();
});

test('a file edited before the last user prompt is not offered by the new rule', () => {
	const s = fixture([{ path: 'a.ts', text: SOURCE }], { 'a.ts': NEW }, 131072, { touches: [{ name: 'edit', path: 'a.ts', at: 'prefix' }], promptAfterTouches: true });
	expect(carriedOf(s)).toBeUndefined();
});

test('a file whose last write or whole read is in the native tail is not offered; an edit in the tail still is', () => {
	const touch = (name: 'write' | 'edit', at: 'prefix' | 'tail'): Touch => ({ name, path: 'a.ts', at });
	expect(carriedOf(fixture([], { 'a.ts': NEW }, 131072, { touches: [touch('write', 'tail')] }))).toBeUndefined();
	expect(carriedOf(fixture([], { 'a.ts': NEW }, 131072, { touches: [touch('write', 'prefix')], tailReads: [{ path: 'a.ts', text: NEW }] }))).toBeUndefined();
	expect(carriedOf(fixture([], { 'a.ts': NEW }, 131072, { touches: [touch('edit', 'tail')] }))).toEqual({ carried: ['a.ts'], offered: 1, rejected: 0 });
	// A partial read in the tail shows only part of the file.
	expect(carriedOf(fixture([], { 'a.ts': NEW }, 131072, { touches: [touch('write', 'prefix')], tailReads: [{ path: 'a.ts', text: NEW, args: { path: 'a.ts', limit: 1 } }] })))
		.toEqual({ carried: ['a.ts'], offered: 1, rejected: 0 });
});

test('an edited file over the allowance is skipped whole, and edited files rank before read files, once each', () => {
	const huge = 'h'.repeat(60_000) + '\n';
	const s = fixture([{ path: 'huge.txt', text: huge }], { 'huge.txt': huge, 's.ts': 'small\n' }, 32768, { touches: [{ name: 'edit', path: 'huge.txt', at: 'prefix' }, { name: 'edit', path: 's.ts', at: 'prefix' }] });
	expect(carriedOf(s, 16384)).toEqual({ carried: ['s.ts'], offered: 2, rejected: 0 });
	const both = fixture([{ path: 'r.ts', text: 'r\n' }, { path: 'r.ts', text: 'r\n' }, { path: 'a.ts', text: SOURCE }, { path: 'a.ts', text: SOURCE }], { 'r.ts': 'r\n', 'a.ts': NEW },
		131072, { touches: [{ name: 'edit', path: 'a.ts', at: 'prefix' }] });
	expect(carriedOf(both)).toEqual({ carried: ['a.ts', 'r.ts'], offered: 2, rejected: 0 });
});

test('read paths resolve as Pi resolves them', () => {
	expect(readPath('@src/a.ts', '/repo')).toBe('/repo/src/a.ts');
	expect(readPath('/abs/a.ts', '/repo')).toBe('/abs/a.ts');
	expect(readPath('~/a.ts', '/repo').endsWith('/a.ts')).toBe(true);
	expect(readPath('~/a.ts', '/repo').startsWith('/repo')).toBe(false);
});
