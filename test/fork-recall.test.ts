import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createWriteTool, SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { installCompaction } from '../src/compaction';
import { projectedMessages } from '../src/omissions';
import { answer, call, ctxOf, cut, reply, say, steps } from './fork-fixture';

type Manager = SessionManager;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'pi-d9-')); dirs.push(dir); return dir; };
// A temp agent dir: no session or setting of this file can reach the user's Pi folder.
beforeAll(() => { vi.stubEnv('PI_CODING_AGENT_DIR', tempDir()); });
afterAll(() => { vi.unstubAllEnvs(); });

const PROMPT = 'Work on the ledger. Only follow the most recent value.\nRun: orders get';
/** Abandoned sibling messages before BLUE and GREEN, so a copy that drops them renumbers both. */
function coh4(dir: string, abandoned = 2) {
	const m = SessionManager.create(dir, dir);
	say(m, PROMPT);
	const keep = m.getLeafId()!;
	for (let k = 0; k < abandoned / 2; k++) { reply(m, `abandoned ${k}`); say(m, `abandoned ${k}`); }
	m.branch(keep);
	const blue = call(m, 'r0', 'orders get', 'keep blue'), green = call(m, 'r1', 'orders get', 'keep green');
	steps(m, 0, 8);
	return { m, blue, green };
}
/** A Pi file fork of the current branch (parentSession set, siblings dropped), opened as its own manager. */
function fork(m: Manager, leaf = m.getLeafId()!) {
	const source = SessionManager.open(m.getSessionFile()!, m.getSessionDir());
	return SessionManager.open(source.createBranchedSession(leaf)!, m.getSessionDir());
}
/** The registered tuck_recall tool and pi-tuck's session_start handlers, on a fake host; native writes are counted, never performed. */
let tool: ToolDefinition, starts: ((event: unknown, ctx: unknown) => unknown)[] = [], current: Manager | undefined, writes: string[] = [];
beforeAll(async () => {
	const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { if (name === 'session_start') starts.push(handler); },
		getSettings: () => ({}), registerCommand: () => {}, getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {}, registerTool: (t: ToolDefinition) => { if (t.name === 'tuck_recall') tool = t; },
		appendEntry: (type: string, data: unknown) => current!.appendCustomEntry(type, data) } as unknown as ExtensionAPI;
	await installCompaction(pi, {});
});
type Reply = { status?: string; entries?: { entryId: string; text: string }[]; hits?: Record<string, unknown>[]; notice?: string; entryId?: string; index?: number | null; isError?: boolean };
async function read(m: Pick<Manager, 'getBranch' | 'getEntries' | 'getHeader'>, input: Record<string, unknown>): Promise<Reply> {
	const ctx = { cwd: '/d9', sessionManager: m, executeTool: async (name: string, args: { content: string }) => { expect(name).toBe('write'); writes.push(args.content); return { isError: false, content: [] }; } } as unknown as ExtensionToolContext;
	const out = await tool.execute('d9', input, undefined, undefined, ctx) as { content: { type: 'text'; text: string }[]; isError?: boolean };
	return { ...JSON.parse(out.content[0]!.text), isError: out.isError };
}

async function start(m: Manager, reason: string) {
	current = m;
	for (const handler of starts) await handler({ type: 'session_start', reason }, { cwd: m.getCwd(), sessionManager: m, model: undefined, hasUI: false, ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, setFooter: () => {} } });
}
async function blocked(m: Manager, index: number) {
	const before = writes.length;
	const recalled = await read(m, { index });
	const exported = await read(m, { index, outputPath: 'out.txt' });
	expect(writes).toHaveLength(before);
	expect(recalled).toMatchObject({ status: 'not_found', entries: [] });
	expect(recalled.notice).toMatch(/query.*entryId/);
	expect(exported).toMatchObject({ status: 'not_found', isError: true });
}

test('fork drops siblings: #4 names a different order, but search and ID export still reach blue', async () => {
	const { m, blue, green } = coh4(tempDir());
	const first = cut(m);
	expect(first.summary).toContain('#4 Kept-prompt-output');
	expect((await read(m, { index: 4 })).entries?.[0]).toMatchObject({ entryId: blue, text: 'keep blue' });
	expect(await read(m, { index: 4, outputPath: 'out.txt' })).toMatchObject({ index: 4, entryId: blue });
	expect(writes.at(-1)).toBe('keep blue');
	const copy = fork(m);
	expect(copy.getEntries().filter(e => e.type === 'message')[4]!.id).toBe(green);
	await blocked(copy, 4); // existing file, no extension marker
	await start(copy, 'fork');
	await start(copy, 'reload');
	await blocked(copy, 4);
	const hits = (await read(copy, { query: 'keep blue' })).hits!;
	const hit = hits.find(h => h.entryId === blue)!;
	expect(hit).toBeDefined();
	expect(hit).not.toHaveProperty('index');
	expect((await read(copy, { entryId: hit.entryId })).entries?.[0]?.text).toBe('keep blue');
	const before = writes.length;
	expect(await read(copy, { entryId: hit.entryId, outputPath: 'out.txt' })).toMatchObject({ status: 'write_completed', entryId: blue, index: null });
	expect(writes.slice(before)).toEqual(['keep blue']);
	steps(copy, 8, 16);
	cut(copy);
	await blocked(copy, 4);
	const next = fork(copy);
	await start(next, 'fork');
	await blocked(next, 4);
	expect((await read(next, { entryId: blue })).entries?.[0]?.text).toBe('keep blue');
});

test('a copy also refuses a coincidentally valid number, while the original keeps it', async () => {
	const { m, blue } = coh4(tempDir(), 0);
	cut(m);
	await blocked(fork(m), 2);
	expect((await read(m, { index: 2 })).entries?.[0]?.entryId).toBe(blue);
	expect((await read(m, { query: 'keep blue' })).hits?.find(h => h.entryId === blue)?.index).toBe(2);
});

test('an empty child with a parent can read and export its own numbers after reload', async () => {
	const m = SessionManager.inMemory(tempDir());
	const header = { ...m.getHeader()!, parentSession: 'parent.jsonl' };
	const child = SessionManager.inMemory(m.getCwd(), undefined, [header]);
	await start(child, 'new');
	const id = say(child, 'new source');
	reply(child, 'answer');
	steps(child, 0, 8);
	cut(child);
	await start(child, 'reload');
	expect(JSON.stringify(projectedMessages(child.buildSessionProjection().messages, ctxOf(child)))).not.toContain('Index reads and exports are blocked');
	expect((await read(child, { index: 0 })).entries?.[0]?.entryId).toBe(id);
	expect(await read(child, { index: 0, outputPath: 'out.txt' })).toMatchObject({ entryId: id, index: 0 });
	expect(writes.at(-1)).toBe('new source');
});

test('inherited numbers stay historical and a fresh action opens and exports its exact result across forks', async () => {
	const { m, blue } = coh4(tempDir());
	const original = cut(m), copy = fork(m);
	await start(copy, 'fork');
	const projected = projectedMessages(copy.buildSessionProjection().messages, ctxOf(copy));
	const inherited = projected.find(msg => msg.role === 'compactionSummary')!;
	expect(inherited.summary.split('\n\n---\n\n')[0]).toBe(original.summary.split('\n\n---\n\n')[0]);
	expect(inherited.summary).toContain('In this copy, ignore numbered tool examples. Index reads and exports are blocked.');
	expect(inherited.summary).toContain('search with query');
	expect((await read(copy, { query: 'keep blue' })).hits?.some(h => h.entryId === blue)).toBe(true);
	steps(copy, 8, 16);
	const fresh = cut(copy);
	const delivered = projectedMessages(copy.buildSessionProjection().messages, ctxOf(copy)).find(msg => msg.role === 'compactionSummary')!;
	expect(delivered.summary).toBe(fresh.summary);
	expect(delivered.summary).toContain('In this copy, ignore numbered tool examples. Index reads and exports are blocked.');
	expect(delivered.summary).toContain('Use tuck_recall with entryId or search with query.');
	expect(fresh.summary).not.toContain('tuck_recall {"index"');
	const line = fresh.summary.split('\n').find(l => l.startsWith('#66 Actions:'))!;
	const locator = JSON.parse(/tuck_recall (\{[^}]+\})/.exec(line)![1]!);
	const source = copy.getEntries().filter(e => e.type === 'message')[66]!;
	expect(locator).toEqual({ entryId: source.id });
	const expected = 'recorded output\n'.repeat(1500);
	const nested = fork(copy);
	await start(nested, 'fork');
	for (const session of [copy, nested]) {
		const cwd = tempDir(), outputPath = 'result.txt', file = join(cwd, outputPath);
		const writer = createWriteTool(cwd);
		const ctx = { cwd, sessionManager: session, executeTool: async (name: string, args: Parameters<typeof writer.execute>[1]) => {
			expect(name).toBe('write');
			return writer.execute('native', args);
		} } as unknown as ExtensionToolContext;
		const invoke = async (input: Record<string, unknown>) => {
			const out = await tool.execute('fork', input, undefined, undefined, ctx) as { content: { text: string }[] };
			return JSON.parse(out.content[0]!.text);
		};
		writeFileSync(file, 'untouched');
		expect((await invoke({ index: 66, outputPath })).status).toBe('not_found');
		expect(readFileSync(file, 'utf8')).toBe('untouched');
		let offset = 0, text = '';
		do {
			const page = await invoke({ ...locator, offset, limit: 16000 });
			expect(page.entries[0].entryId).toBe(source.id);
			text += page.entries[0].text;
			offset = page.nextOffset;
		} while (offset !== null);
		expect(text).toBe(expected);
		expect(await invoke({ ...locator, outputPath })).toMatchObject({ status: 'write_completed', entryId: source.id, index: null });
		expect(readFileSync(file, 'utf8')).toBe(expected);
	}
});

test('a duplicated entry ID in a fork refuses reads and exports even with one branch match', async () => {
	const { m, blue } = coh4(tempDir());
	const copy = fork(m), entries = copy.getEntries();
	const ambiguous = { getEntries: () => [...entries, entries.find(e => e.id === blue)!],
		getHeader: () => copy.getHeader(), getBranch: () => copy.getBranch() };
	const before = writes.length;
	expect(await read(ambiguous, { entryId: blue })).toMatchObject({ status: 'not_found', entries: [] });
	expect(await read(ambiguous, { entryId: blue, outputPath: 'ignored' })).toMatchObject({ status: 'not_found', isError: true });
	expect(writes).toHaveLength(before);
});

test('a fork preserves quoted numeric text while generated clips and file references use original IDs', async () => {
	const m = SessionManager.create(tempDir(), tempDir());
	const literal = 'Quoted text: tuck_recall {"index":992}';
	say(m, PROMPT + '\n' + literal);
	reply(m, 'Ready');
	const copy = fork(m);
	await start(copy, 'fork');
	const original = 'a'.repeat(24000) + 'guard' + 'b'.repeat(3000);
	const commandId = call(copy, 'orders', 'orders get', original);
	const fileId = copy.appendMessage(answer([{ type: 'toolCall', id: 'read-file', name: 'read', arguments: { path: 'src/a.ts' } }], 'toolUse'));
	const resultId = copy.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: 'read-file', content: [{ type: 'text', text: 'exact file content' }], timestamp: 0, isError: false });
	steps(copy, 0, 8);
	const { summary } = cut(copy);
	expect(summary).toContain(literal);
	const file = summary.split('\n').find(line => line.includes('Files: - read src/a.ts'))!;
	expect(file).toContain(`tuck_recall {"entryId":"${resultId}"}`);
	expect(file).not.toContain(fileId);
	expect((await read(copy, { entryId: resultId })).entries?.[0]?.text).toBe('exact file content');
	const match = /tuck_recall (\{"entryId":"[^"]+","offset":\d+\})/.exec(summary);
	const locator = JSON.parse(match![1]!);
	expect(locator.entryId).toBe(commandId);
	expect((await read(copy, { ...locator, limit: 64 })).entries?.[0]?.text).toBe(original.slice(locator.offset, locator.offset + 64));
});

test('ordinary sessions retain the general tool help and receive no fork exception', () => {
	expect(tool.description).toContain('{entryId} or {index} (a summary sourceIndex or #N) reads one source');
	const { m } = coh4(tempDir());
	const original = cut(m);
	const sent = projectedMessages(m.buildSessionProjection().messages, ctxOf(m)).find(msg => msg.role === 'compactionSummary')!;
	expect(sent.summary).toBe(original.summary);
	expect(sent.summary).not.toContain('Index reads and exports are blocked');
});
